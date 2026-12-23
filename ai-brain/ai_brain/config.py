from __future__ import annotations

import os
import socket
import sys
from pathlib import Path
from typing import Literal, Tuple

from pydantic import BaseModel, Field

NetworkMode = Literal["ONLINE", "OFFLINE"]

GROQ_MODELS: Tuple[str, ...] = ("openai/gpt-oss-120b", "llama-3.3-70b-versatile")
GEMINI_LIVE_MODEL = "gemini-2.0-flash-exp"
OLLAMA_DEFAULT_MODEL = "qwen2.5:3b"
WHISPER_DEFAULT_MODEL = "base"

# Ensure vendored BSD-2 Pipecat is importable without requiring PyPI install
_VENDOR_PIPECAT_SRC = Path(__file__).resolve().parents[2] / "vendor" / "pipecat" / "src"
if _VENDOR_PIPECAT_SRC.exists() and str(_VENDOR_PIPECAT_SRC) not in sys.path:
    sys.path.insert(0, str(_VENDOR_PIPECAT_SRC))


class BrainConfig(BaseModel):
    """Runtime configuration for Online (Gemini Live / Groq) and Offline (Whisper / Ollama / Kokoro)."""

    gemini_api_key: str = Field(default_factory=lambda: os.environ.get("GEMINI_API_KEY", "").strip())
    groq_api_key: str = Field(default_factory=lambda: os.environ.get("GROQ_API_KEY", "").strip())
    gemini_live_model: str = GEMINI_LIVE_MODEL
    groq_models: Tuple[str, ...] = GROQ_MODELS

    ollama_base_url: str = Field(
        default_factory=lambda: os.environ.get("OLLAMA_BASE_URL", "http://localhost:11434/v1").strip()
    )
    ollama_model: str = Field(
        default_factory=lambda: os.environ.get("OLLAMA_MODEL", OLLAMA_DEFAULT_MODEL).strip()
    )
    kokoro_base_url: str = Field(
        default_factory=lambda: os.environ.get("KOKORO_BASE_URL", "http://localhost:8880/v1").strip()
    )
    kokoro_voice: str = Field(
        default_factory=lambda: os.environ.get("KOKORO_VOICE", "af_heart").strip()
    )
    whisper_model: str = Field(
        default_factory=lambda: os.environ.get("WHISPER_MODEL", WHISPER_DEFAULT_MODEL).strip()
    )

    desktop_bridge_url: str = Field(
        default_factory=lambda: os.environ.get("PC_ROBOT_BRIDGE_URL", "http://127.0.0.1:9420").strip()
    )
    brain_ws_host: str = "127.0.0.1"
    brain_ws_port: int = 8765
    logs_dir: Path = Field(
        default_factory=lambda: Path(__file__).resolve().parents[2] / "logs"
    )
    force_offline: bool = False


def check_internet_available(host: str = "generativelanguage.googleapis.com", port: int = 443, timeout: float = 2.0) -> bool:
    """Fast TCP reachability probe to detect internet drop for automatic offline fallback."""
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def resolve_runtime_mode(config: BrainConfig, internet_ok: bool | None = None) -> Tuple[NetworkMode, str]:
    """Return ('ONLINE' | 'OFFLINE', backend_label) based on connectivity and keys."""
    if config.force_offline:
        return "OFFLINE", f"offline (forced: faster-whisper/{config.whisper_model} + ollama/{config.ollama_model} + kokoro)"

    online = check_internet_available() if internet_ok is None else internet_ok
    if not online:
        return "OFFLINE", f"offline (no internet: faster-whisper/{config.whisper_model} + ollama/{config.ollama_model} + kokoro)"

    if config.gemini_api_key:
        return "ONLINE", f"gemini_live ({config.gemini_live_model})"
    if config.groq_api_key:
        return "ONLINE", f"groq_backup ({config.groq_models[0]})"

    return "OFFLINE", f"offline (no online keys: faster-whisper/{config.whisper_model} + ollama/{config.ollama_model} + kokoro)"
