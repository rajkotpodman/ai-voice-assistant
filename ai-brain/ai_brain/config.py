from __future__ import annotations

import os
import socket
import sys
from pathlib import Path
from typing import Literal, Tuple

from pydantic import BaseModel, Field

NetworkMode = Literal["ONLINE", "OFFLINE"]

GROQ_MODELS: Tuple[str, ...] = ("openai/gpt-oss-120b", "llama-3.3-70b-versatile")
GROQ_VISION_MODELS: Tuple[str, ...] = (
    "meta-llama/llama-4-scout-17b-16e-instruct",
    "meta-llama/llama-4-maverick-17b-128e-instruct",
    "llama-3.2-11b-vision-preview",
)
GEMINI_LIVE_MODEL = "gemini-2.0-flash-exp"
OLLAMA_DEFAULT_BASE_URL = "http://localhost:11434"
OLLAMA_DEFAULT_MODEL = "qwen2.5:3b"
KOKORO_DEFAULT_BASE_URL = "http://localhost:8880"
KOKORO_DEFAULT_VOICE = "af_heart"
WHISPER_DEFAULT_MODEL = "whisper-large-v3-turbo"
PC_ROBOT_DEFAULT_BRIDGE_URL = "http://127.0.0.1:9420"
WAKE_WORD_DEFAULT_MODEL = "hey_jarvis"
WAKE_WORD_DEFAULT_THRESHOLD = 0.55
WHISPER_MODE_DEFAULT = "auto"
WHISPER_VOLUME_DEFAULT = 0.35
PHONE_MODE_DEFAULT: Literal["bluetooth", "cable", "ask"] = "bluetooth"
CALL_GREETING_DEFAULT = "Hello, this is Jignesh's AI assistant. How can I help you?"


def _env_or_default(name: str, default: str) -> str:
    value = os.environ.get(name, "").strip()
    return value if value else default


def _env_float(name: str, default: float, min_val: float, max_val: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        parsed = float(raw)
    except ValueError:
        return default
    return max(min_val, min(max_val, parsed))


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name, "").strip().lower()
    if raw in ("1", "true", "yes", "on"):
        return True
    if raw in ("0", "false", "no", "off"):
        return False
    return default


def _env_whisper_mode(name: str, default: str) -> Literal["auto", "on", "off"]:
    raw = os.environ.get(name, "").strip().lower()
    if raw in ("auto", "on", "off"):
        return raw  # type: ignore[return-value]
    return default  # type: ignore[return-value]


def ensure_v1_base_url(base_url: str, fallback: str) -> str:
    """Normalize an OpenAI-compatible base URL so empty vars never crash and /v1 is appended once."""
    cleaned = (base_url or "").strip() or fallback
    cleaned = cleaned.rstrip("/")
    return cleaned if cleaned.endswith("/v1") else f"{cleaned}/v1"


# Ensure vendored BSD-2 Pipecat is importable without requiring PyPI install
_VENDOR_PIPECAT_SRC = Path(__file__).resolve().parents[2] / "vendor" / "pipecat" / "src"
if _VENDOR_PIPECAT_SRC.exists() and str(_VENDOR_PIPECAT_SRC) not in sys.path:
    sys.path.insert(0, str(_VENDOR_PIPECAT_SRC))


class BrainConfig(BaseModel):
    """Runtime configuration for Online (Groq primary / optional Gemini Live) and Offline (Whisper / Ollama / Kokoro)."""

    groq_api_key: str = Field(default_factory=lambda: os.environ.get("GROQ_API_KEY", "").strip())
    gemini_api_key: str = Field(default_factory=lambda: os.environ.get("GEMINI_API_KEY", "").strip())
    gemini_live_model: str = GEMINI_LIVE_MODEL
    groq_models: Tuple[str, ...] = GROQ_MODELS
    groq_vision_models: Tuple[str, ...] = Field(
        default_factory=lambda: (
            (os.environ.get("GROQ_VISION_MODEL", "").strip(),) + GROQ_VISION_MODELS
            if os.environ.get("GROQ_VISION_MODEL", "").strip()
            else GROQ_VISION_MODELS
        )
    )
    ollama_base_url: str = Field(
        default_factory=lambda: _env_or_default("OLLAMA_BASE_URL", OLLAMA_DEFAULT_BASE_URL)
    )
    ollama_model: str = Field(
        default_factory=lambda: _env_or_default("OLLAMA_MODEL", OLLAMA_DEFAULT_MODEL)
    )
    kokoro_base_url: str = Field(
        default_factory=lambda: _env_or_default("KOKORO_BASE_URL", KOKORO_DEFAULT_BASE_URL)
    )
    kokoro_voice: str = Field(
        default_factory=lambda: _env_or_default("KOKORO_VOICE", KOKORO_DEFAULT_VOICE)
    )
    whisper_model: str = Field(
        default_factory=lambda: _env_or_default("WHISPER_MODEL", WHISPER_DEFAULT_MODEL)
    )
    desktop_bridge_url: str = Field(
        default_factory=lambda: _env_or_default("PC_ROBOT_BRIDGE_URL", PC_ROBOT_DEFAULT_BRIDGE_URL)
    )
    wake_word_enabled: bool = Field(
        default_factory=lambda: _env_bool("WAKE_WORD_ENABLED", True)
    )
    wake_word_model: str = Field(
        default_factory=lambda: _env_or_default("WAKE_WORD_MODEL", WAKE_WORD_DEFAULT_MODEL)
    )
    wake_word_threshold: float = Field(
        default_factory=lambda: _env_float("WAKE_WORD_THRESHOLD", WAKE_WORD_DEFAULT_THRESHOLD, 0.10, 0.99)
    )
    whisper_mode: Literal["auto", "on", "off"] = Field(
        default_factory=lambda: _env_whisper_mode("WHISPER_MODE", WHISPER_MODE_DEFAULT)
    )
    whisper_volume: float = Field(
        default_factory=lambda: _env_float("WHISPER_VOLUME", WHISPER_VOLUME_DEFAULT, 0.05, 1.0)
    )
    auto_connect_phone: bool = Field(
        default_factory=lambda: _env_bool("AUTO_CONNECT_PHONE", True)
    )
    preferred_phone_mode: Literal["bluetooth", "cable", "ask"] = PHONE_MODE_DEFAULT
    auto_answer_delay_sec: int = 2
    use_scrcpy: bool = Field(
        default_factory=lambda: _env_bool("USE_SCRCPY", False)
    )
    call_greeting: str = Field(
        default_factory=lambda: _env_or_default("CALL_GREETING", CALL_GREETING_DEFAULT)
    )
    firecrawl_api_key: str = Field(
        default_factory=lambda: os.environ.get("FIRECRAWL_API_KEY", "").strip()
    )
    enable_fs_tool: bool = Field(
        default_factory=lambda: _env_bool("ENABLE_FS_TOOL", True)
    )
    enable_web_tool: bool = Field(
        default_factory=lambda: _env_bool("ENABLE_WEB_TOOL", True)
    )
    brain_ws_host: str = "127.0.0.1"
    brain_ws_port: int = 8765
    logs_dir: Path = Field(
        default_factory=lambda: Path(__file__).resolve().parents[2] / "logs"
    )
    force_offline: bool = False


def check_internet_available(host: str = "api.groq.com", port: int = 443, timeout: float = 2.0) -> bool:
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
    if config.groq_api_key:
        return "ONLINE", f"groq ({config.groq_models[0]})"
    if config.gemini_api_key:
        return "ONLINE", f"gemini_live ({config.gemini_live_model})"
    return "OFFLINE", f"offline (no GROQ_API_KEY: faster-whisper/{config.whisper_model} + ollama/{config.ollama_model} + kokoro)"
