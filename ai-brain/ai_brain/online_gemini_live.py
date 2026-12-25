from __future__ import annotations

import base64
import json
from typing import Any, Callable, Dict, Optional

import httpx

from ai_brain.config import GROQ_MODELS, GROQ_VISION_MODELS, BrainConfig
from ai_brain.tool_bridge import TOOL_DECLARATIONS, PCActionBridge

SYSTEM_INSTRUCTION = (
    "You are an ultra-fast Windows 10/11 AI Voice Assistant & PC Robot (v0.2.0). "
    "Understand and reply concisely (1-3 natural spoken sentences) in English, Hindi, or Gujarati "
    "depending on what the user speaks. "
    "You receive active window UIA snapshots and relevant local memory. "
    "When Chrome, Edge, Firefox, or Brave is active, prefer read_browser_dom (use_dom=True) over raw pixels. "
    "Call capture_screen (max 960x540) ONLY when UIA text/DOM is not enough to inspect visual or canvas apps "
    "(e.g., Paint, MP3/audio editors, video editors, Blender, Word/Excel visual layouts). "
    "Prefer L0-L3 semantic tools and saved voice skills (run_skill_*, run_saved_skill) over raw_click. "
    "If any tool returns USER_CONTROL, STOP immediately and tell the user you handed control back. "
    "If a browser DOM snapshot reports a CAPTCHA/OTP/login handoff, pause and politely ask the user to complete it. "
    "Use remember_fact/recall_memory for persistent user preferences and add_watcher for proactive alerts. "
    "CRITICAL SAFETY: Before running any destructive L0 command, deleting files, or sending a message, "
    "ALWAYS ask the user verbally for confirmation first."
)


class GeminiLiveSession:
    """Single-WebSocket Gemini Live session streaming mic PCM16 audio + 960x540 JPEG screen frames with barge-in."""

    def __init__(
        self,
        config: BrainConfig,
        bridge: PCActionBridge,
        on_audio_out: Optional[Callable[[bytes], None]] = None,
        on_barge_in: Optional[Callable[[], None]] = None,
    ) -> None:
        self.config = config
        self.bridge = bridge
        self.on_audio_out = on_audio_out
        self.on_barge_in = on_barge_in
        self._ws: Any = None

    def build_ws_url(self) -> str:
        return (
            "wss://generativelanguage.googleapis.com/ws/"
            "google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"
            f"?key={self.config.gemini_api_key}"
        )

    def build_setup_payload(self) -> Dict[str, Any]:
        return {
            "setup": {
                "model": f"models/{self.config.gemini_live_model}",
                "generationConfig": {
                    "responseModalities": ["AUDIO", "TEXT"],
                    "speechConfig": {
                        "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": "Aoede"}}
                    },
                },
                "systemInstruction": {"parts": [{"text": SYSTEM_INSTRUCTION}]},
                "tools": [{"functionDeclarations": TOOL_DECLARATIONS}],
            }
        }

    async def connect_and_run(self) -> None:
        import websockets

        async with websockets.connect(self.build_ws_url(), max_size=8 * 1024 * 1024) as ws:
            self._ws = ws
            await ws.send(json.dumps(self.build_setup_payload()))
            async for raw in ws:
                msg = json.loads(raw)
                await self._handle_server_message(msg)

    async def send_mic_pcm16(self, pcm_bytes: bytes, sample_rate: int = 16000) -> None:
        if self._ws is None:
            return
        payload = {
            "realtimeInput": {
                "mediaChunks": [
                    {
                        "mimeType": f"audio/pcm;rate={sample_rate}",
                        "data": base64.b64encode(pcm_bytes).decode("ascii"),
                    }
                ]
            }
        }
        await self._ws.send(json.dumps(payload))

    async def send_screen_jpeg(self, jpeg_bytes: bytes) -> None:
        if self._ws is None:
            return
        payload = {
            "realtimeInput": {
                "mediaChunks": [
                    {
                        "mimeType": "image/jpeg",
                        "data": base64.b64encode(jpeg_bytes).decode("ascii"),
                    }
                ]
            }
        }
        await self._ws.send(json.dumps(payload))

    async def _handle_server_message(self, msg: Dict[str, Any]) -> None:
        server_content = msg.get("serverContent") or {}
        if server_content.get("interrupted") and self.on_barge_in is not None:
            self.on_barge_in()

        model_turn = server_content.get("modelTurn") or {}
        for part in model_turn.get("parts") or []:
            inline = part.get("inlineData") or {}
            if inline.get("mimeType", "").startswith("audio/") and inline.get("data"):
                if self.on_audio_out is not None:
                    self.on_audio_out(base64.b64decode(inline["data"]))

        tool_call = msg.get("toolCall") or {}
        for call in tool_call.get("functionCalls") or []:
            name = str(call.get("name", ""))
            args = call.get("args") or {}
            result = self.bridge.execute_tool(name, args, confirmed=False)
            if self._ws is not None:
                await self._ws.send(
                    json.dumps(
                        {
                            "toolResponse": {
                                "functionResponses": [
                                    {
                                        "id": call.get("id"),
                                        "name": name,
                                        "response": result,
                                    }
                                ]
                            }
                        }
                    )
                )


class GroqBackupAgent:
    """Fast reasoning, tool-calling & Whisper STT via Groq (openai/gpt-oss-120b -> llama-3.3-70b-versatile)."""

    def __init__(self, config: BrainConfig, bridge: PCActionBridge) -> None:
        self.config = config
        self.bridge = bridge

    def chat_with_tools(self, user_text: str, uia_summary: str = "") -> Dict[str, Any]:
        messages = [
            {"role": "system", "content": SYSTEM_INSTRUCTION},
            {
                "role": "user",
                "content": f"ACTIVE UIA:\n{uia_summary}\n\nUSER COMMAND:\n{user_text}"
                if uia_summary
                else user_text,
            },
        ]
        return self.chat_messages_with_tools(messages)

    def chat_messages_with_tools(
        self,
        messages: list[Dict[str, Any]],
        allow_tools: bool = True,
        extra_tools: Optional[list[Dict[str, Any]]] = None,
        require_vision: bool = False,
    ) -> Dict[str, Any]:
        if not self.config.groq_api_key:
            raise RuntimeError("GROQ_API_KEY is not configured.")

        url = "https://api.groq.com/openai/v1/chat/completions"
        headers = {
            "Authorization": f"Bearer {self.config.groq_api_key}",
            "Content-Type": "application/json",
        }
        all_decls = list(TOOL_DECLARATIONS) + list(extra_tools or [])
        tools = [{"type": "function", "function": t} for t in all_decls]

        if require_vision:
            candidates = tuple(getattr(self.config, "groq_vision_models", ()) or GROQ_VISION_MODELS)
        else:
            candidates = tuple(self.config.groq_models or GROQ_MODELS)

        last_exc: Optional[Exception] = None
        for model_name in candidates:
            try:
                body: Dict[str, Any] = {
                    "model": model_name,
                    "messages": messages,
                    "temperature": 0.2,
                }
                if allow_tools:
                    body["tools"] = tools
                    body["tool_choice"] = "auto"

                with httpx.Client(timeout=30.0) as client:
                    resp = client.post(url, headers=headers, json=body)
                    if resp.status_code in (400, 404):
                        last_exc = RuntimeError(f"Groq model {model_name} returned {resp.status_code}: {resp.text[:240]}")
                        # If a vision model rejects combined tools + image_url, retry once without tools.
                        if require_vision and allow_tools and resp.status_code == 400:
                            retry_body = {k: v for k, v in body.items() if k not in ("tools", "tool_choice")}
                            retry_resp = client.post(url, headers=headers, json=retry_body)
                            if retry_resp.is_success:
                                data = retry_resp.json()
                                choice = data["choices"][0]["message"]
                                return {
                                    "model": model_name,
                                    "vision_used": True,
                                    "content": choice.get("content") or "",
                                    "tool_calls": choice.get("tool_calls") or [],
                                    "raw_message": choice,
                                }
                        continue
                    resp.raise_for_status()
                    data = resp.json()
                choice = data["choices"][0]["message"]
                return {
                    "model": model_name,
                    "vision_used": require_vision,
                    "content": choice.get("content") or "",
                    "tool_calls": choice.get("tool_calls") or [],
                    "raw_message": choice,
                }
            except Exception as exc:
                last_exc = exc
        assert last_exc is not None
        raise last_exc

    def transcribe_audio_bytes(
        self,
        audio_bytes: bytes,
        filename: str = "utterance.wav",
        mime_type: str = "audio/wav",
        language: Optional[str] = None,
    ) -> str:
        """Transcribe recorded mic audio via Groq Whisper (whisper-large-v3-turbo)."""
        if not self.config.groq_api_key:
            raise RuntimeError("GROQ_API_KEY is not configured.")
        url = "https://api.groq.com/openai/v1/audio/transcriptions"
        headers = {"Authorization": f"Bearer {self.config.groq_api_key}"}
        data: Dict[str, str] = {"model": self.config.whisper_model}
        if language:
            data["language"] = language
        files = {"file": (filename, audio_bytes, mime_type)}
        with httpx.Client(timeout=30.0) as client:
            resp = client.post(url, headers=headers, data=data, files=files)
            resp.raise_for_status()
            payload = resp.json()
        return str(payload.get("text") or "").strip()
