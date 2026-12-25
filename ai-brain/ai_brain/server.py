from __future__ import annotations

import argparse
import asyncio
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import wave
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

import httpx

from ai_brain.config import (
    KOKORO_DEFAULT_BASE_URL,
    BrainConfig,
    NetworkMode,
    ensure_v1_base_url,
    resolve_runtime_mode,
)
from ai_brain.handoff import HandoffCoordinator, inspect_dom_for_handoff
from ai_brain.instant_router import route_instant_command
from ai_brain.memory_store import LocalMemoryStore
from ai_brain.offline_pipeline import OfflineVoiceAgent
from ai_brain.online_gemini_live import (
    SYSTEM_INSTRUCTION,
    GeminiLiveSession,
    GroqBackupAgent,
)
from ai_brain.skills_store import SkillsStore
from ai_brain.tool_bridge import PCActionBridge, requires_verbal_confirmation
from ai_brain.wake_word import (
    SileroVadDetector,
    WakeWordDetector,
    clamp_threshold,
    clamp_volume,
    compute_tts_profile,
    normalize_whisper_mode,
    scale_wav_pcm16_volume,
)
from ai_brain.watchers import BackgroundWatcherManager

_MAX_TOOL_TURNS = 6
_MAX_HISTORY_MESSAGES = 12
_AFFIRMATIVE_RE = re.compile(
    r"^(?:yes|yeah|yep|yup|confirm|confirmed|proceed|do it|go ahead|sure|ok|okay|haan|ha|ji|हां|हाँ|હા)(?:[\s.,!]+(?:please|confirm|proceed|kar do|kardo|karo))?[\s.,!]*$",
    re.I,
)
_NEGATIVE_RE = re.compile(
    r"^(?:no|nope|cancel|stop|abort|don'?t|never mind|nahi|nahin|mat|नहीं|ના)(?:[\s.,!]+.*)?$",
    re.I,
)


def _is_affirmative(text: str) -> bool:
    return bool(_AFFIRMATIVE_RE.match(text.strip()))


def _is_negative(text: str) -> bool:
    return bool(_NEGATIVE_RE.match(text.strip()))


def _parse_tool_args(raw_args: Any) -> Dict[str, Any]:
    if isinstance(raw_args, dict):
        return raw_args
    if isinstance(raw_args, str) and raw_args.strip():
        try:
            parsed = json.loads(raw_args)
            return parsed if isinstance(parsed, dict) else {}
        except json.JSONDecodeError:
            return {}
    return {}


class AIBrainService:
    """AI Brain v0.2.0: Instant Router, Groq Tool Loop, Voice Skills, Browser DOM + Handoff, Memory & Watchers."""

    def __init__(self, config: Optional[BrainConfig] = None) -> None:
        self.config = config or BrainConfig()
        self.bridge = PCActionBridge(
            bridge_url=self.config.desktop_bridge_url,
            logs_dir=self.config.logs_dir,
        )
        self.skills = SkillsStore(logs_dir=self.config.logs_dir)
        self.memory = LocalMemoryStore(logs_dir=self.config.logs_dir)
        self.handoff = HandoffCoordinator()
        self.watchers = BackgroundWatcherManager(
            on_event=self._on_watcher_event,
            logs_dir=self.config.logs_dir,
        )
        self.wake_word = WakeWordDetector(
            model_name=self.config.wake_word_model,
            threshold=self.config.wake_word_threshold,
        )
        self.vad = SileroVadDetector()
        self._ws_clients: Set[Any] = set()
        self._ws_loop: Optional[asyncio.AbstractEventLoop] = None

        self.speech_cancelled = False
        self.mode: NetworkMode = "OFFLINE"
        self.backend_label: str = ""
        self.pending_confirmation: Optional[Dict[str, Any]] = None
        self.conversation_history: List[Dict[str, Any]] = []
        self._loop_lock = threading.Lock()
        self.refresh_mode()

        self.gemini_live = GeminiLiveSession(
            config=self.config,
            bridge=self.bridge,
            on_barge_in=self.cancel_current_speech,
        )
        self.groq_backup = GroqBackupAgent(config=self.config, bridge=self.bridge)
        self.offline_agent = OfflineVoiceAgent(config=self.config, bridge=self.bridge)

    def _on_watcher_event(self, event: Dict[str, Any]) -> None:
        msg = str(event.get("message") or "Watcher alert.")
        print(f"[WATCHER] {msg}", flush=True)
        threading.Thread(target=self.speak_text, args=(msg,), daemon=True).start()
        loop = self._ws_loop
        if loop and self._ws_clients:
            payload = json.dumps({"type": "watcher_event", **event})
            for ws in list(self._ws_clients):
                try:
                    asyncio.run_coroutine_threadsafe(ws.send(payload), loop)
                except Exception:
                    pass

    def refresh_mode(self, internet_ok: Optional[bool] = None) -> Dict[str, Any]:
        self.mode, self.backend_label = resolve_runtime_mode(self.config, internet_ok=internet_ok)
        return self.status_badge()

    def status_badge(self) -> Dict[str, Any]:
        """Return ONLINE / OFFLINE status badge + v0.2.0 subsystem snapshot."""
        tts_profile = compute_tts_profile(self.config.whisper_mode, self.config.whisper_volume)
        return {
            "version": "0.2.0",
            "badge": self.mode,
            "backend": self.backend_label,
            "bridge_url": self.config.desktop_bridge_url,
            "pending_confirmation": bool(self.pending_confirmation),
            "skills_count": len(self.skills.list_skills()),
            "handoff": self.handoff.status(),
            "watchers_count": len(self.watchers.list_watchers()),
            "wake_word_enabled": bool(self.config.wake_word_enabled),
            "wake_word_model": self.config.wake_word_model,
            "wake_word_threshold": float(self.config.wake_word_threshold),
            "wake_word_available": bool(self.wake_word.available),
            "silero_vad_available": bool(self.vad.available),
            "whisper_mode": tts_profile["mode"],
            "whisper_active": bool(tts_profile["active"]),
            "whisper_volume": float(self.config.whisper_volume),
            "tts_volume": float(tts_profile["volume"]),
            "tts_rate": float(tts_profile["rate"]),
        }

    def cancel_current_speech(self) -> None:
        """Immediate barge-in cancellation when user interrupts AI playback."""
        self.speech_cancelled = True

    def _trim_history(self) -> None:
        if len(self.conversation_history) > _MAX_HISTORY_MESSAGES:
            self.conversation_history = self.conversation_history[-_MAX_HISTORY_MESSAGES:]

    def _run_saved_skill(self, skill: Dict[str, Any]) -> Dict[str, Any]:
        results: List[Dict[str, Any]] = []
        for idx, action in enumerate(skill.get("actions") or []):
            res = self.bridge.execute_action_request(action)
            results.append({"step": idx + 1, "action": action, "output": res})
            if res.get("status") == "USER_CONTROL":
                return {
                    "status": "USER_CONTROL",
                    "user_override": True,
                    "reply": f"Paused skill '{skill.get('name')}' — control handed back to you.",
                    "tool_results": results,
                }
            if res.get("status") != "ok":
                return {
                    "status": "error",
                    "reply": f"Skill '{skill.get('name')}' stopped at step {idx + 1}: {res.get('error', 'failed')}",
                    "tool_results": results,
                }
        self.skills.increment_run_count(str(skill.get("slug") or ""))
        return {
            "status": "ok",
            "reply": f"Completed skill '{skill.get('name')}' ({len(results)} step(s)).",
            "tool_results": results,
        }

    def _execute_local_tool(
        self,
        tool_name: str,
        args: Dict[str, Any],
        confirmed: bool = False,
    ) -> Dict[str, Any]:
        # Dynamic voice skill tools (`run_skill_<slug>`)
        if tool_name.startswith("run_skill_"):
            slug = tool_name[len("run_skill_") :]
            skill = self.skills.get_skill(slug)
            if skill is None:
                return {"status": "error", "error": f"Skill '{slug}' not found."}
            return self._run_saved_skill(skill)

        if tool_name == "run_saved_skill":
            name = str(args.get("name") or "")
            skill = self.skills.get_skill(name)
            if skill is None:
                return {"status": "error", "error": f"Skill '{name}' not found."}
            return self._run_saved_skill(skill)

        if tool_name == "remember_fact":
            try:
                saved = self.memory.remember(
                    content=str(args.get("content") or ""),
                    kind=str(args.get("kind") or "fact"),
                    tags=str(args.get("tags") or ""),
                )
                return {"status": "ok", "saved": saved}
            except Exception as exc:
                return {"status": "error", "error": str(exc)}

        if tool_name == "recall_memory":
            hits = self.memory.recall(str(args.get("query") or ""), limit=6)
            return {"status": "ok", "memories": hits}

        if tool_name == "add_watcher":
            try:
                w = self.watchers.add_watcher(
                    kind=str(args.get("kind") or "file_change"),
                    target=str(args.get("target") or ""),
                    pattern=str(args.get("pattern") or ""),
                    message=str(args.get("message") or ""),
                )
                return {"status": "ok", "watcher": w}
            except Exception as exc:
                return {"status": "error", "error": str(exc)}

        res = self.bridge.execute_tool(tool_name, args, confirmed=confirmed)
        if tool_name == "read_browser_dom" and res.get("status") == "ok":
            dom = res.get("dom") or {}
            sig = inspect_dom_for_handoff(dom)
            if sig["needed"]:
                self.handoff.trigger(sig["reason"], sig["message"])
                res["handoff_triggered"] = sig
        return res

    def _execute_pending_confirmation(self, pending: Dict[str, Any]) -> Dict[str, Any]:
        tool_name = str(pending["tool_name"])
        args = dict(pending["args"])
        call_id = str(pending.get("call_id") or "confirmed_call")
        result = self._execute_local_tool(tool_name, args, confirmed=True)
        tool_results = [{"tool": tool_name, "args": args, "output": result}]

        if result.get("status") == "USER_CONTROL":
            return {
                "status": "USER_CONTROL",
                "user_override": True,
                "reply": "Paused — handing control back to you.",
                "tool_results": tool_results,
            }

        if self.mode == "ONLINE" and self.config.groq_api_key:
            try:
                messages = list(pending.get("messages") or [])
                messages.append(
                    {
                        "role": "tool",
                        "tool_call_id": call_id,
                        "content": json.dumps(result, ensure_ascii=False),
                    }
                )
                followup = self.groq_backup.chat_messages_with_tools(messages, allow_tools=False)
                reply = (followup.get("content") or "").strip() or (
                    "Done." if result.get("status") == "ok" else f"Action failed: {result.get('error', 'unknown error')}"
                )
                self.conversation_history.append({"role": "assistant", "content": reply})
                self._trim_history()
                return {
                    "status": "ok" if result.get("status") == "ok" else "error",
                    "reply": reply,
                    "model": followup.get("model"),
                    "backend": self.backend_label,
                    "tool_results": tool_results,
                }
            except Exception:
                pass

        reply = (
            f"Done, I ran {tool_name}."
            if result.get("status") == "ok"
            else f"Could not complete {tool_name}: {result.get('error', 'bridge unreachable')}"
        )
        return {
            "status": "ok" if result.get("status") == "ok" else "error",
            "reply": reply,
            "backend": self.backend_label,
            "tool_results": tool_results,
        }

    def run_command_loop(self, user_text: str, confirmed: bool = False) -> Dict[str, Any]:
        """Run one voice/text prompt through Instant Router (<50ms) or Groq tool loop + memory + handoff."""
        cleaned = (user_text or "").strip()
        if not cleaned:
            return {"status": "empty", "reply": "", "tool_results": []}

        with self._loop_lock:
            self.speech_cancelled = False

            # Handle pending verbal confirmation first.
            if self.pending_confirmation is not None:
                if confirmed or _is_affirmative(cleaned):
                    pending = self.pending_confirmation
                    self.pending_confirmation = None
                    return self._execute_pending_confirmation(pending)
                if _is_negative(cleaned):
                    self.pending_confirmation = None
                    reply = "Okay, cancelled that action."
                    self.conversation_history.append({"role": "assistant", "content": reply})
                    self._trim_history()
                    return {
                        "status": "cancelled",
                        "reply": reply,
                        "backend": self.backend_label,
                        "tool_results": [],
                    }
                self.pending_confirmation = None

            # Quick explicit local memory save: "remember that ..."
            mem_match = re.match(r"^(?:remember(?:\s+that)?|yaad\s+rakhna)\s+(.+)$", cleaned, re.I)
            if mem_match:
                fact = mem_match.group(1).strip()
                saved = self.memory.remember(fact, kind="preference", tags="voice")
                reply = f"Got it, I'll remember: {saved['content']}"
                return {
                    "status": "ok",
                    "route": "local_memory",
                    "reply": reply,
                    "memory_saved": saved,
                    "tool_results": [],
                }

            # Dual-Brain Instant Router (<50ms zero-lag commands & saved voice skills)
            instant = route_instant_command(cleaned, skills_store=self.skills)
            if instant is not None:
                if instant["route"] == "instant_skill":
                    res = self._run_saved_skill(instant["skill"])
                    res["route"] = "instant_skill"
                    res["router_latency_ms"] = instant["router_latency_ms"]
                    return res
                tool_res = self._execute_local_tool(instant["tool"], instant["args"], confirmed=False)
                if tool_res.get("status") == "USER_CONTROL":
                    return {
                        "status": "USER_CONTROL",
                        "user_override": True,
                        "route": instant["route"],
                        "router_latency_ms": instant["router_latency_ms"],
                        "reply": "Paused — you have control.",
                        "tool_results": [{"tool": instant["tool"], "args": instant["args"], "output": tool_res}],
                    }
                return {
                    "status": "ok" if tool_res.get("status") == "ok" else "error",
                    "route": instant["route"],
                    "router_latency_ms": instant["router_latency_ms"],
                    "reply": instant["reply"]
                    if tool_res.get("status") == "ok"
                    else f"Tried {instant['reply'].rstrip('.')} but the PC bridge returned: {tool_res.get('error', 'offline')}",
                    "tool_results": [{"tool": instant["tool"], "args": instant["args"], "output": tool_res}],
                }

            self.refresh_mode()
            uia_summary = self.bridge.read_uia_summary(max_elements=80)
            memory_ctx = self.memory.build_context_block(cleaned, limit=5)

            if self.mode == "ONLINE" and self.config.groq_api_key:
                return self._run_groq_tool_loop(cleaned, uia_summary, memory_ctx, confirmed=confirmed)
            return self._run_offline_loop(cleaned, uia_summary)

    def _run_groq_tool_loop(
        self,
        user_text: str,
        uia_summary: str,
        memory_ctx: str = "",
        confirmed: bool = False,
    ) -> Dict[str, Any]:
        context_parts = []
        if memory_ctx:
            context_parts.append(memory_ctx)
        if uia_summary:
            context_parts.append(f"ACTIVE UIA:\n{uia_summary}")
        context_parts.append(f"USER COMMAND:\n{user_text}")
        user_content = "\n\n".join(context_parts)

        messages: List[Dict[str, Any]] = [
            {"role": "system", "content": SYSTEM_INSTRUCTION},
            *self.conversation_history,
            {"role": "user", "content": user_content},
        ]

        skill_tools = self.skills.build_groq_tool_declarations()
        tool_results: List[Dict[str, Any]] = []
        used_model = self.config.groq_models[0]

        try:
            for _ in range(_MAX_TOOL_TURNS):
                response = self.groq_backup.chat_messages_with_tools(
                    messages,
                    allow_tools=True,
                    extra_tools=skill_tools,
                )
                used_model = str(response.get("model") or used_model)
                tool_calls = response.get("tool_calls") or []
                content = (response.get("content") or "").strip()

                if not tool_calls:
                    reply = content or "Done."
                    self.conversation_history.append({"role": "user", "content": user_text})
                    self.conversation_history.append({"role": "assistant", "content": reply})
                    self._trim_history()
                    return {
                        "status": "ok",
                        "route": "groq",
                        "reply": reply,
                        "model": used_model,
                        "backend": self.backend_label,
                        "tool_results": tool_results,
                    }

                assistant_msg = response.get("raw_message") or {
                    "role": "assistant",
                    "content": content or None,
                    "tool_calls": tool_calls,
                }
                messages.append(assistant_msg)

                for tc in tool_calls:
                    fn = tc.get("function") or {}
                    tool_name = str(fn.get("name") or "")
                    call_id = str(tc.get("id") or f"call_{len(tool_results)}")
                    args = _parse_tool_args(fn.get("arguments"))

                    prompt = requires_verbal_confirmation(tool_name, args)
                    if prompt and not confirmed:
                        self.bridge._audit("GUARD", tool_name, False, f"Awaiting verbal confirmation: {prompt}")
                        self.pending_confirmation = {
                            "tool_name": tool_name,
                            "args": args,
                            "call_id": call_id,
                            "prompt": prompt,
                            "user_text": user_text,
                            "messages": messages,
                        }
                        self.conversation_history.append({"role": "user", "content": user_text})
                        self.conversation_history.append({"role": "assistant", "content": prompt})
                        self._trim_history()
                        return {
                            "status": "needs_verbal_confirmation",
                            "route": "groq",
                            "tool": tool_name,
                            "prompt": prompt,
                            "reply": prompt,
                            "model": used_model,
                            "backend": self.backend_label,
                            "tool_results": tool_results,
                        }

                    exec_result = self._execute_local_tool(tool_name, args, confirmed=confirmed)
                    tool_results.append({"tool": tool_name, "args": args, "output": exec_result})

                    # Instant USER_CONTROL hand-back guard!
                    if exec_result.get("status") == "USER_CONTROL":
                        reply = "I noticed you moved the mouse or pressed a key, so I paused immediately. You have control."
                        return {
                            "status": "USER_CONTROL",
                            "user_override": True,
                            "route": "groq",
                            "reply": reply,
                            "model": used_model,
                            "backend": self.backend_label,
                            "tool_results": tool_results,
                        }

                    # Human-in-the-loop CAPTCHA/OTP/Login handoff pause!
                    if isinstance(exec_result, dict) and exec_result.get("handoff_triggered"):
                        sig = exec_result["handoff_triggered"]
                        return {
                            "status": "handoff_required",
                            "handoff": sig,
                            "route": "groq",
                            "reply": sig["message"],
                            "model": used_model,
                            "backend": self.backend_label,
                            "tool_results": tool_results,
                        }

                    messages.append(
                        {
                            "role": "tool",
                            "tool_call_id": call_id,
                            "content": json.dumps(exec_result, ensure_ascii=False),
                        }
                    )

            fallback_reply = "I ran those steps on your PC."
            self.conversation_history.append({"role": "user", "content": user_text})
            self.conversation_history.append({"role": "assistant", "content": fallback_reply})
            self._trim_history()
            return {
                "status": "ok",
                "route": "groq",
                "reply": fallback_reply,
                "model": used_model,
                "backend": self.backend_label,
                "tool_results": tool_results,
            }
        except Exception as exc:
            return {
                "status": "error",
                "route": "groq",
                "reply": f"Sorry, I hit an error contacting Groq: {exc}",
                "error": str(exc),
                "model": used_model,
                "backend": self.backend_label,
                "tool_results": tool_results,
            }

    def _run_offline_loop(self, user_text: str, uia_summary: str) -> Dict[str, Any]:
        try:
            res = self.offline_agent.reason_and_act(user_text, uia_summary=uia_summary)
            tool_results = res.get("tool_results") or []
            for item in tool_results:
                if isinstance(item, dict) and item.get("status") == "needs_verbal_confirmation":
                    prompt = str(item.get("prompt") or "Please confirm before I run that action.")
                    self.pending_confirmation = {
                        "tool_name": str(item.get("tool") or ""),
                        "args": {},
                        "prompt": prompt,
                        "user_text": user_text,
                        "messages": [],
                    }
                    return {
                        "status": "needs_verbal_confirmation",
                        "tool": item.get("tool"),
                        "prompt": prompt,
                        "reply": prompt,
                        "model": res.get("model"),
                        "backend": self.backend_label,
                        "tool_results": tool_results,
                    }
            reply = str(res.get("reply") or "Done.").strip()
            return {
                "status": "ok",
                "route": "ollama",
                "reply": reply,
                "model": res.get("model"),
                "backend": self.backend_label,
                "tool_results": tool_results,
            }
        except Exception as exc:
            return {
                "status": "error",
                "route": "ollama",
                "reply": "Offline model Ollama is not reachable right now. Set GROQ_API_KEY for online mode or start Ollama locally.",
                "error": str(exc),
                "backend": self.backend_label,
                "tool_results": [],
            }

    def speak_text(self, text: str) -> str:
        """Speak reply via local Kokoro-FastAPI, falling back safely to Windows SAPI if Kokoro is offline."""
        cleaned = (text or "").strip()
        if not cleaned or self.speech_cancelled:
            return "skipped"

        profile = compute_tts_profile(self.config.whisper_mode, self.config.whisper_volume)
        kokoro_url = f"{ensure_v1_base_url(self.config.kokoro_base_url, KOKORO_DEFAULT_BASE_URL)}/audio/speech"
        try:
            with httpx.Client(timeout=httpx.Timeout(connect=2.0, read=15.0, write=5.0, pool=2.0)) as client:
                resp = client.post(
                    kokoro_url,
                    json={
                        "model": "kokoro",
                        "input": cleaned,
                        "voice": self.config.kokoro_voice,
                        "speed": profile["kokoro_speed"],
                        "response_format": "wav",
                    },
                )
                resp.raise_for_status()
                wav_bytes = scale_wav_pcm16_volume(resp.content, profile["volume"])
            if self.speech_cancelled:
                return "cancelled"
            if self._play_wav_bytes(wav_bytes):
                return "kokoro"
        except Exception:
            pass

        if self.speech_cancelled:
            return "cancelled"

        if sys.platform == "win32":
            try:
                env = os.environ.copy()
                env["SPEAKOFLOW_TTS_TEXT"] = cleaned
                env["SPEAKOFLOW_TTS_VOL"] = str(profile["sapi_volume"])
                env["SPEAKOFLOW_TTS_RATE"] = str(profile["sapi_rate"])
                subprocess.run(
                    [
                        "powershell",
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "Add-Type -AssemblyName System.Speech; "
                        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
                        "$s.Volume = [int]$env:SPEAKOFLOW_TTS_VOL; "
                        "$s.Rate = [int]$env:SPEAKOFLOW_TTS_RATE; "
                        "$s.Speak($env:SPEAKOFLOW_TTS_TEXT)",
                    ],
                    env=env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=30,
                    check=False,
                )
                return "sapi"
            except Exception:
                return "none"

        return "none"

    def _play_wav_bytes(self, wav_bytes: bytes) -> bool:
        if sys.platform == "win32":
            try:
                import winsound

                winsound.PlaySound(wav_bytes, winsound.SND_MEMORY)
                return True
            except Exception:
                return False
        try:
            import numpy as np
            import sounddevice as sd

            with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
                sample_rate = wf.getframerate()
                frames = wf.readframes(wf.getnframes())
                audio = np.frombuffer(frames, dtype=np.int16)
            sd.play(audio, samplerate=sample_rate)
            sd.wait()
            return True
        except Exception:
            return False

    def transcribe_wav_bytes(self, wav_bytes: bytes) -> str:
        self.refresh_mode()
        if self.mode == "ONLINE" and self.config.groq_api_key:
            return self.groq_backup.transcribe_audio_bytes(wav_bytes, filename="mic.wav", mime_type="audio/wav")
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
            tmp.write(wav_bytes)
            tmp_path = Path(tmp.name)
        try:
            return self.offline_agent.transcribe_audio(tmp_path)
        finally:
            tmp_path.unlink(missing_ok=True)

    def _run_hands_free_voice_loop(self, stop_event: threading.Event) -> None:
        try:
            import numpy as np
            import sounddevice as sd
        except ImportError:
            print(
                "[AI-BRAIN] Voice loop disabled (optional packages missing). "
                "Install with: pip install sounddevice numpy",
                flush=True,
            )
            return

        sample_rate = 16000
        block_size = 1280  # 80 ms @ 16 kHz (ideal for openwakeword + 2x 512-sample Silero VAD windows)
        min_speech_blocks = 3
        silence_blocks_to_end = 15  # ~1.2 s of silence after speech
        max_wait_after_wake_blocks = 75  # ~6.0 s to start speaking after wake word
        max_blocks = 188  # ~15 s max utterance length

        if self.wake_word.available:
            print(
                f"[AI-BRAIN] Wake word ready: model='{self.wake_word.model_spec}' "
                f"threshold={self.wake_word.threshold:.2f} enabled={self.config.wake_word_enabled}",
                flush=True,
            )
        else:
            print(
                f"[AI-BRAIN] Wake word fallback active ({self.wake_word.error}). "
                "Using direct VAD/energy listening.",
                flush=True,
            )

        if self.vad.available:
            print("[AI-BRAIN] Silero VAD active (ignores fans, typing, and noise bursts).", flush=True)
        else:
            print(f"[AI-BRAIN] VAD fallback active ({self.vad.error}).", flush=True)

        print("[AI-BRAIN] Hands-free voice loop active (Instant Router + Groq v0.2.0).", flush=True)

        while not stop_event.is_set():
            buffered: List[Any] = []
            pre_roll: List[Any] = []
            speaking = False
            voiced_count = 0
            silent_count = 0
            wait_after_wake_count = 0
            use_wake_gate = bool(self.config.wake_word_enabled and self.wake_word.available)
            awake = not use_wake_gate

            try:
                with sd.InputStream(samplerate=sample_rate, channels=1, dtype="float32", blocksize=block_size) as stream:
                    while not stop_event.is_set():
                        chunk, _ = stream.read(block_size)
                        use_wake_gate = bool(self.config.wake_word_enabled and self.wake_word.available)
                        if not use_wake_gate:
                            awake = True

                        # Stage 1: Stay silent and do NOT hit Groq Whisper until wake word is heard.
                        if not awake:
                            pcm16_frame = np.clip(chunk.reshape(-1) * 32767.0, -32768, 32767).astype(np.int16)
                            hit, score, label = self.wake_word.predict_pcm16(pcm16_frame)
                            if hit:
                                awake = True
                                wait_after_wake_count = 0
                                voiced_count = 0
                                silent_count = 0
                                pre_roll.clear()
                                self.wake_word.reset()
                                print(
                                    f"[WAKE] Detected '{label}' (score={score:.2f}) — listening for command...",
                                    flush=True,
                                )
                            continue

                        # Stage 2: Silero VAD (or RMS energy fallback) detects exact speech start & stop.
                        is_voice, _conf = self.vad.is_speech(chunk, sample_rate)
                        if not speaking:
                            if is_voice:
                                pre_roll.append(chunk.copy())
                                if len(pre_roll) > 4:
                                    pre_roll.pop(0)
                                voiced_count += 1
                                if voiced_count >= 2:
                                    speaking = True
                                    silent_count = 0
                                    buffered.extend(pre_roll)
                                    pre_roll.clear()
                            else:
                                voiced_count = 0
                                pre_roll.clear()
                                if use_wake_gate:
                                    wait_after_wake_count += 1
                                    if wait_after_wake_count >= max_wait_after_wake_blocks:
                                        awake = False
                                        wait_after_wake_count = 0
                        else:
                            buffered.append(chunk.copy())
                            if is_voice:
                                voiced_count += 1
                                silent_count = 0
                            else:
                                silent_count += 1
                            if silent_count >= silence_blocks_to_end or len(buffered) >= max_blocks:
                                break
            except Exception as exc:
                print(f"[AI-BRAIN] Microphone read warning: {exc}", flush=True)
                stop_event.wait(2.0)
                continue

            if not buffered or voiced_count < min_speech_blocks or stop_event.is_set():
                continue

            audio = np.concatenate(buffered, axis=0)
            pcm16 = np.clip(audio * 32767.0, -32768, 32767).astype(np.int16)
            buf = io.BytesIO()
            with wave.open(buf, "wb") as wf:
                wf.setnchannels(1)
                wf.setsampwidth(2)
                wf.setframerate(sample_rate)
                wf.writeframes(pcm16.tobytes())
            wav_bytes = buf.getvalue()

            try:
                transcript = self.transcribe_wav_bytes(wav_bytes)
            except Exception as exc:
                print(f"[AI-BRAIN] Transcription error: {exc}", flush=True)
                continue

            if len(transcript.strip()) < 2:
                continue

            print(f"[YOU] {transcript}", flush=True)
            result = self.run_command_loop(transcript)
            reply = str(result.get("reply") or "").strip()
            if reply:
                print(f"[ASSISTANT ({result.get('route', 'ai')})] {reply}", flush=True)
                self.speak_text(reply)

    async def serve(self, enable_voice_loop: bool = False) -> None:
        import websockets

        self._ws_loop = asyncio.get_running_loop()
        self.watchers.start()

        badge = self.status_badge()
        health = await asyncio.to_thread(self.bridge.check_bridge_health, 1.5)
        print(f"[AI-BRAIN v0.2.0] Status: {badge['badge']} | Backend: {badge['backend']}", flush=True)
        print(
            f"[AI-BRAIN v0.2.0] Skills: {badge['skills_count']} | Watchers: {badge['watchers_count']} | "
            f"PC Bridge: {'ONLINE' if health.get('ok') else 'OFFLINE'}",
            flush=True,
        )

        stop_event = threading.Event()
        voice_thread: Optional[threading.Thread] = None
        if enable_voice_loop:
            voice_thread = threading.Thread(
                target=self._run_hands_free_voice_loop,
                args=(stop_event,),
                daemon=True,
            )
            voice_thread.start()

        async def _ws_handler(websocket: Any) -> None:
            self._ws_clients.add(websocket)
            try:
                bridge_health = await asyncio.to_thread(self.bridge.check_bridge_health, 1.5)
                await websocket.send(
                    json.dumps({"type": "status_badge", **self.status_badge(), "bridge_health": bridge_health})
                )
                async for raw in websocket:
                    try:
                        msg = json.loads(raw)
                    except json.JSONDecodeError:
                        await websocket.send(json.dumps({"type": "error", "error": "Invalid JSON message"}))
                        continue
                    if not isinstance(msg, dict):
                        continue
                    kind = msg.get("type")

                    if kind == "barge_in":
                        self.cancel_current_speech()
                        await websocket.send(json.dumps({"type": "barge_in_ack"}))
                    elif kind == "ping_status":
                        self.refresh_mode()
                        bridge_health = await asyncio.to_thread(self.bridge.check_bridge_health, 1.5)
                        await websocket.send(
                            json.dumps({"type": "status_badge", **self.status_badge(), "bridge_health": bridge_health})
                        )
                    elif kind == "run_prompt":
                        text = str(msg.get("text") or "").strip()
                        confirmed = bool(msg.get("confirmed", False))
                        speak = bool(msg.get("speak", True))
                        if not text:
                            await websocket.send(json.dumps({"type": "error", "error": "Empty prompt"}))
                            continue
                        result = await asyncio.to_thread(self.run_command_loop, text, confirmed)
                        for action in result.get("tool_results") or []:
                            await websocket.send(json.dumps({"type": "action_result", **action}))
                        if result.get("status") == "needs_verbal_confirmation":
                            await websocket.send(
                                json.dumps(
                                    {
                                        "type": "confirmation_required",
                                        "tool": result.get("tool"),
                                        "prompt": result.get("prompt"),
                                    }
                                )
                            )
                        if result.get("status") == "handoff_required":
                            await websocket.send(json.dumps({"type": "handoff_required", **result["handoff"]}))
                        await websocket.send(json.dumps({"type": "assistant_reply", **result}))
                        if speak and result.get("reply"):
                            asyncio.create_task(asyncio.to_thread(self.speak_text, str(result["reply"])))
                    elif kind == "confirm_pending":
                        approved = bool(msg.get("approved", False))
                        speak = bool(msg.get("speak", True))
                        result = await asyncio.to_thread(
                            self.run_command_loop, "yes" if approved else "no", approved
                        )
                        for action in result.get("tool_results") or []:
                            await websocket.send(json.dumps({"type": "action_result", **action}))
                        await websocket.send(json.dumps({"type": "assistant_reply", **result}))
                        if speak and result.get("reply"):
                            asyncio.create_task(asyncio.to_thread(self.speak_text, str(result["reply"])))
                    elif kind == "list_skills":
                        await websocket.send(json.dumps({"type": "skills_list", "skills": self.skills.list_skills()}))
                    elif kind == "get_skill_candidates":
                        await websocket.send(
                            json.dumps({"type": "skill_candidates", "candidates": self.skills.compile_candidates(2)})
                        )
                    elif kind == "save_skill":
                        try:
                            sk = self.skills.save_skill(
                                name=str(msg.get("name") or ""),
                                actions=list(msg.get("actions") or []),
                                description=str(msg.get("description") or ""),
                                trigger_phrases=list(msg.get("trigger_phrases") or []),
                            )
                            await websocket.send(json.dumps({"type": "skill_saved", "skill": sk}))
                        except Exception as exc:
                            await websocket.send(json.dumps({"type": "error", "error": str(exc)}))
                    elif kind == "delete_skill":
                        deleted = self.skills.delete_skill(str(msg.get("slug") or msg.get("name") or ""))
                        await websocket.send(json.dumps({"type": "skill_deleted", "deleted": deleted}))
                    elif kind == "read_browser_dom":
                        dom = await asyncio.to_thread(self.bridge.read_browser_dom, int(msg.get("max_elements", 100)))
                        await websocket.send(json.dumps({"type": "browser_dom", **dom}))
                    elif kind == "resume_handoff":
                        await websocket.send(json.dumps({"type": "handoff_cleared", **self.handoff.clear()}))
                    elif kind == "takeover_status":
                        st = await asyncio.to_thread(self.bridge.get_takeover_status)
                        await websocket.send(json.dumps({"type": "takeover_status", **st}))
                    elif kind == "list_watchers":
                        await websocket.send(
                            json.dumps({"type": "watchers_list", "watchers": self.watchers.list_watchers()})
                        )
                    elif kind == "add_watcher":
                        try:
                            w = self.watchers.add_watcher(
                                kind=str(msg.get("kind") or "file_change"),
                                target=str(msg.get("target") or ""),
                                pattern=str(msg.get("pattern") or ""),
                                message=str(msg.get("message") or ""),
                            )
                            await websocket.send(json.dumps({"type": "watcher_added", "watcher": w}))
                        except Exception as exc:
                            await websocket.send(json.dumps({"type": "error", "error": str(exc)}))
                    elif kind == "remove_watcher":
                        ok = self.watchers.remove_watcher(str(msg.get("id") or ""))
                        await websocket.send(json.dumps({"type": "watcher_removed", "deleted": ok}))
                    elif kind == "recall_memory":
                        items = self.memory.recall(str(msg.get("query") or ""), limit=10)
                        await websocket.send(json.dumps({"type": "memory_results", "memories": items}))
                    elif kind == "save_memory":
                        try:
                            saved = self.memory.remember(
                                content=str(msg.get("content") or ""),
                                kind=str(msg.get("kind") or "fact"),
                                tags=str(msg.get("tags") or ""),
                            )
                            await websocket.send(json.dumps({"type": "memory_saved", "memory": saved}))
                        except Exception as exc:
                            await websocket.send(json.dumps({"type": "error", "error": str(exc)}))
                    elif kind == "set_whisper_mode":
                        if "mode" in msg:
                            self.config.whisper_mode = normalize_whisper_mode(str(msg.get("mode") or "auto"))
                        if "volume" in msg:
                            self.config.whisper_volume = clamp_volume(msg.get("volume"))
                        await websocket.send(json.dumps({"type": "status_badge", **self.status_badge()}))
                    elif kind == "set_wake_word":
                        if "enabled" in msg:
                            self.config.wake_word_enabled = bool(msg.get("enabled"))
                        new_threshold = None
                        if "threshold" in msg:
                            new_threshold = clamp_threshold(msg.get("threshold"))
                            self.config.wake_word_threshold = new_threshold
                            self.wake_word.set_threshold(new_threshold)
                        if "model" in msg and str(msg.get("model") or "").strip():
                            new_model = str(msg["model"]).strip()[:120]
                            if new_model != self.config.wake_word_model:
                                self.config.wake_word_model = new_model
                                self.wake_word.reload(model_name=new_model, threshold=new_threshold)
                        await websocket.send(json.dumps({"type": "status_badge", **self.status_badge()}))
            finally:
                self._ws_clients.discard(websocket)

        try:
            async with websockets.serve(_ws_handler, self.config.brain_ws_host, self.config.brain_ws_port):
                print(
                    f"[AI-BRAIN v0.2.0] Listening on ws://{self.config.brain_ws_host}:{self.config.brain_ws_port}",
                    flush=True,
                )
                await asyncio.Future()
        finally:
            self.watchers.stop()
            stop_event.set()
            if voice_thread is not None:
                voice_thread.join(timeout=2.0)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run AI Brain v0.2.0 Service")
    parser.add_argument("--check-only", action="store_true", help="Validate imports/mode and exit")
    parser.add_argument("--offline", action="store_true", help="Force OFFLINE mode")
    parser.add_argument("--voice-loop", action="store_true", help="Enable hands-free microphone command loop")
    args = parser.parse_args(argv)

    cfg = BrainConfig(force_offline=bool(args.offline))
    svc = AIBrainService(cfg)
    badge = svc.status_badge()
    print(f"[AI-BRAIN v0.2.0] badge={badge['badge']} backend={badge['backend']}")
    if args.check_only:
        return 0
    asyncio.run(svc.serve(enable_voice_loop=bool(args.voice_loop)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
