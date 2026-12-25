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
from typing import Any, Dict, List, Optional

import httpx

from ai_brain.config import (
    KOKORO_DEFAULT_BASE_URL,
    BrainConfig,
    NetworkMode,
    ensure_v1_base_url,
    resolve_runtime_mode,
)
from ai_brain.offline_pipeline import OfflineVoiceAgent
from ai_brain.online_gemini_live import (
    SYSTEM_INSTRUCTION,
    GeminiLiveSession,
    GroqBackupAgent,
)
from ai_brain.tool_bridge import PCActionBridge, requires_verbal_confirmation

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
    """Unified AI Brain orchestrating Groq tool-calling voice-to-action loop, Gemini Live, & Offline fallback."""

    def __init__(self, config: Optional[BrainConfig] = None) -> None:
        self.config = config or BrainConfig()
        self.bridge = PCActionBridge(
            bridge_url=self.config.desktop_bridge_url,
            logs_dir=self.config.logs_dir,
        )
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

    def refresh_mode(self, internet_ok: Optional[bool] = None) -> Dict[str, str]:
        self.mode, self.backend_label = resolve_runtime_mode(self.config, internet_ok=internet_ok)
        return self.status_badge()

    def status_badge(self) -> Dict[str, Any]:
        """Return ONLINE / OFFLINE status badge payload for the desktop UI."""
        return {
            "badge": self.mode,
            "backend": self.backend_label,
            "bridge_url": self.config.desktop_bridge_url,
            "pending_confirmation": bool(self.pending_confirmation),
        }

    def cancel_current_speech(self) -> None:
        """Immediate barge-in cancellation when user interrupts AI playback."""
        self.speech_cancelled = True

    def _trim_history(self) -> None:
        if len(self.conversation_history) > _MAX_HISTORY_MESSAGES:
            self.conversation_history = self.conversation_history[-_MAX_HISTORY_MESSAGES:]

    def _execute_pending_confirmation(self, pending: Dict[str, Any]) -> Dict[str, Any]:
        tool_name = str(pending["tool_name"])
        args = dict(pending["args"])
        call_id = str(pending.get("call_id") or "confirmed_call")
        result = self.bridge.execute_tool(tool_name, args, confirmed=True)
        tool_results = [{"tool": tool_name, "args": args, "output": result}]

        # Feed the approved action result back to Groq so it replies naturally.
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
        """Run one voice/text prompt through Groq tool-calling (or offline Ollama) -> PC Robot bridge."""
        cleaned = (user_text or "").strip()
        if not cleaned:
            return {"status": "empty", "reply": "", "tool_results": []}

        with self._loop_lock:
            self.speech_cancelled = False

            # Handle any pending verbal confirmation before starting a new turn.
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
                # New unrelated utterance clears the stale confirmation request.
                self.pending_confirmation = None

            self.refresh_mode()
            uia_summary = self.bridge.read_uia_summary(max_elements=80)

            if self.mode == "ONLINE" and self.config.groq_api_key:
                return self._run_groq_tool_loop(cleaned, uia_summary, confirmed=confirmed)
            return self._run_offline_loop(cleaned, uia_summary)

    def _run_groq_tool_loop(
        self,
        user_text: str,
        uia_summary: str,
        confirmed: bool = False,
    ) -> Dict[str, Any]:
        user_content = (
            f"ACTIVE UIA:\n{uia_summary}\n\nUSER COMMAND:\n{user_text}"
            if uia_summary
            else user_text
        )
        messages: List[Dict[str, Any]] = [
            {"role": "system", "content": SYSTEM_INSTRUCTION},
            *self.conversation_history,
            {"role": "user", "content": user_content},
        ]

        tool_results: List[Dict[str, Any]] = []
        used_model = self.config.groq_models[0]

        try:
            for _ in range(_MAX_TOOL_TURNS):
                response = self.groq_backup.chat_messages_with_tools(messages, allow_tools=True)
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
                            "tool": tool_name,
                            "prompt": prompt,
                            "reply": prompt,
                            "model": used_model,
                            "backend": self.backend_label,
                            "tool_results": tool_results,
                        }

                    exec_result = self.bridge.execute_tool(tool_name, args, confirmed=confirmed)
                    tool_results.append({"tool": tool_name, "args": args, "output": exec_result})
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
                "reply": fallback_reply,
                "model": used_model,
                "backend": self.backend_label,
                "tool_results": tool_results,
            }
        except Exception as exc:
            return {
                "status": "error",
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
                "reply": reply,
                "model": res.get("model"),
                "backend": self.backend_label,
                "tool_results": tool_results,
            }
        except Exception as exc:
            return {
                "status": "error",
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

        # 1. Try local Kokoro-FastAPI (CPU/offline voice).
        kokoro_url = f"{ensure_v1_base_url(self.config.kokoro_base_url, KOKORO_DEFAULT_BASE_URL)}/audio/speech"
        try:
            with httpx.Client(timeout=httpx.Timeout(connect=2.0, read=15.0, write=5.0, pool=2.0)) as client:
                resp = client.post(
                    kokoro_url,
                    json={
                        "model": "kokoro",
                        "input": cleaned,
                        "voice": self.config.kokoro_voice,
                        "response_format": "wav",
                    },
                )
                resp.raise_for_status()
                wav_bytes = resp.content
            if self.speech_cancelled:
                return "cancelled"
            if self._play_wav_bytes(wav_bytes):
                return "kokoro"
        except Exception:
            pass

        if self.speech_cancelled:
            return "cancelled"

        # 2. Safe Windows SAPI fallback (passes text via environment variable, never shell interpolation).
        if sys.platform == "win32":
            try:
                env = os.environ.copy()
                env["SPEAKOFLOW_TTS_TEXT"] = cleaned
                subprocess.run(
                    [
                        "powershell",
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "Add-Type -AssemblyName System.Speech; "
                        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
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
        """Transcribe utterance via Groq Whisper online or faster-whisper offline."""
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
        """Continuous local microphone VAD loop: listen -> transcribe -> run_command_loop -> speak."""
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
        block_size = 1600  # 100ms chunks
        energy_threshold = 0.015
        silence_blocks_to_end = 12  # ~1.2s pause ends utterance
        max_blocks = 150  # 15s max per utterance

        print("[AI-BRAIN] Hands-free voice loop active. Speak anytime (Ctrl+Shift+X halts PC actions).", flush=True)

        while not stop_event.is_set():
            buffered: List[Any] = []
            speaking = False
            silent_count = 0

            try:
                with sd.InputStream(samplerate=sample_rate, channels=1, dtype="float32", blocksize=block_size) as stream:
                    while not stop_event.is_set():
                        chunk, _ = stream.read(block_size)
                        rms = float(np.sqrt(np.mean(np.square(chunk))))
                        if not speaking:
                            if rms >= energy_threshold:
                                speaking = True
                                silent_count = 0
                                buffered.append(chunk.copy())
                        else:
                            buffered.append(chunk.copy())
                            if rms < energy_threshold:
                                silent_count += 1
                            else:
                                silent_count = 0
                            if silent_count >= silence_blocks_to_end or len(buffered) >= max_blocks:
                                break
            except Exception as exc:
                print(f"[AI-BRAIN] Microphone read warning: {exc}", flush=True)
                stop_event.wait(2.0)
                continue

            if not buffered or stop_event.is_set():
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
                print(f"[ASSISTANT] {reply}", flush=True)
                self.speak_text(reply)

    async def serve(self, enable_voice_loop: bool = False) -> None:
        import websockets

        badge = self.status_badge()
        health = await asyncio.to_thread(self.bridge.check_bridge_health, 1.5)
        print(f"[AI-BRAIN] Status: {badge['badge']} | Backend: {badge['backend']}", flush=True)
        print(
            f"[AI-BRAIN] PC Robot bridge ({self.config.desktop_bridge_url}): "
            f"{'ONLINE' if health.get('ok') else 'OFFLINE (start desktop app to enable PC actions)'}",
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
            bridge_health = await asyncio.to_thread(self.bridge.check_bridge_health, 1.5)
            await websocket.send(
                json.dumps(
                    {
                        "type": "status_badge",
                        **self.status_badge(),
                        "bridge_health": bridge_health,
                    }
                )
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
                        json.dumps(
                            {
                                "type": "status_badge",
                                **self.status_badge(),
                                "bridge_health": bridge_health,
                            }
                        )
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
                    await websocket.send(json.dumps({"type": "assistant_reply", **result}))
                    if speak and result.get("reply"):
                        asyncio.create_task(asyncio.to_thread(self.speak_text, str(result["reply"])))
                elif kind == "confirm_pending":
                    approved = bool(msg.get("approved", False))
                    speak = bool(msg.get("speak", True))
                    result = await asyncio.to_thread(
                        self.run_command_loop,
                        "yes" if approved else "no",
                        approved,
                    )
                    for action in result.get("tool_results") or []:
                        await websocket.send(json.dumps({"type": "action_result", **action}))
                    await websocket.send(json.dumps({"type": "assistant_reply", **result}))
                    if speak and result.get("reply"):
                        asyncio.create_task(asyncio.to_thread(self.speak_text, str(result["reply"])))

        try:
            async with websockets.serve(_ws_handler, self.config.brain_ws_host, self.config.brain_ws_port):
                print(
                    f"[AI-BRAIN] Listening on ws://{self.config.brain_ws_host}:{self.config.brain_ws_port}",
                    flush=True,
                )
                await asyncio.Future()
        finally:
            stop_event.set()
            if voice_thread is not None:
                voice_thread.join(timeout=2.0)


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run AI Brain Service with Voice-to-PC Action Loop")
    parser.add_argument("--check-only", action="store_true", help="Validate imports/mode and exit")
    parser.add_argument("--offline", action="store_true", help="Force OFFLINE mode")
    parser.add_argument("--voice-loop", action="store_true", help="Enable hands-free microphone command loop")
    args = parser.parse_args(argv)

    cfg = BrainConfig(force_offline=bool(args.offline))
    svc = AIBrainService(cfg)
    badge = svc.status_badge()
    print(f"[AI-BRAIN] badge={badge['badge']} backend={badge['backend']}")
    if args.check_only:
        return 0
    asyncio.run(svc.serve(enable_voice_loop=bool(args.voice_loop)))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
