from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict, Optional

import httpx

from ai_brain.config import (
    KOKORO_DEFAULT_BASE_URL,
    OLLAMA_DEFAULT_BASE_URL,
    BrainConfig,
    ensure_v1_base_url,
)
from ai_brain.online_gemini_live import SYSTEM_INSTRUCTION
from ai_brain.tool_bridge import TOOL_DECLARATIONS, PCActionBridge


class OfflineVoiceAgent:
    """Offline fallback pipeline: faster-whisper (CPU) -> Ollama (qwen2.5:3b) -> Kokoro-FastAPI (CPU)."""

    def __init__(self, config: BrainConfig, bridge: PCActionBridge) -> None:
        self.config = config
        self.bridge = bridge
        self._whisper_model: Any = None

    def _get_whisper(self) -> Any:
        if self._whisper_model is None:
            from faster_whisper import WhisperModel

            self._whisper_model = WhisperModel(
                self.config.whisper_model,
                device="cpu",
                compute_type="int8",
                cpu_threads=4,
            )
        return self._whisper_model

    def transcribe_audio(self, audio_path: Path, language: Optional[str] = None) -> str:
        """Transcribe English, Hindi, or Gujarati speech locally via faster-whisper CPU."""
        model = self._get_whisper()
        segments, _ = model.transcribe(
            str(audio_path),
            language=language,
            vad_filter=True,
        )
        return " ".join(seg.text.strip() for seg in segments if seg.text.strip()).strip()

    def reason_and_act(self, user_text: str, uia_summary: str = "") -> Dict[str, Any]:
        """Run local Ollama qwen2.5:3b reasoning and dispatch any requested PC Robot tool."""
        endpoint = f"{ensure_v1_base_url(self.config.ollama_base_url, OLLAMA_DEFAULT_BASE_URL)}/chat/completions"
        tools = [{"type": "function", "function": t} for t in TOOL_DECLARATIONS]
        messages = [
            {"role": "system", "content": SYSTEM_INSTRUCTION},
            {
                "role": "user",
                "content": f"ACTIVE UIA:\n{uia_summary}\n\nUSER:\n{user_text}"
                if uia_summary
                else user_text,
            },
        ]
        with httpx.Client(timeout=45.0) as client:
            resp = client.post(
                endpoint,
                json={
                    "model": self.config.ollama_model,
                    "messages": messages,
                    "tools": tools,
                    "temperature": 0.2,
                },
            )
            resp.raise_for_status()
            data = resp.json()

        msg = data["choices"][0]["message"]
        tool_results = []
        for tc in msg.get("tool_calls") or []:
            fn = tc.get("function") or {}
            name = str(fn.get("name", ""))
            raw_args = fn.get("arguments", "{}")
            args = json.loads(raw_args) if isinstance(raw_args, str) else dict(raw_args)
            tool_results.append(self.bridge.execute_tool(name, args, confirmed=False))

        return {
            "model": self.config.ollama_model,
            "reply": msg.get("content") or "",
            "tool_results": tool_results,
        }

    def synthesize_speech(self, text: str, output_wav: Path) -> Path:
        """Synthesize reply audio via local remsky/Kokoro-FastAPI on CPU."""
        endpoint = f"{ensure_v1_base_url(self.config.kokoro_base_url, KOKORO_DEFAULT_BASE_URL)}/audio/speech"
        with httpx.Client(timeout=30.0) as client:
            resp = client.post(
                endpoint,
                json={
                    "model": "kokoro",
                    "input": text,
                    "voice": self.config.kokoro_voice,
                    "response_format": "wav",
                },
            )
            resp.raise_for_status()
            output_wav.parent.mkdir(parents=True, exist_ok=True)
            output_wav.write_bytes(resp.content)
        return output_wav
