from __future__ import annotations

import array
import io
import json
import math
import wave
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Literal, Optional, Tuple

WhisperMode = Literal["auto", "on", "off"]

WAKE_WORD_DEFAULT_MODEL = "hey_jarvis"
WAKE_WORD_DEFAULT_THRESHOLD = 0.55
WHISPER_MODE_DEFAULT: WhisperMode = "auto"
WHISPER_VOLUME_DEFAULT = 0.35
WHISPER_START_HOUR = 0   # 00:00 local time
WHISPER_END_HOUR = 6     # 06:00 local time
VOICE_PREFS_FILENAME = "voice_prefs.json"

_REPO_ROOT = Path(__file__).resolve().parents[2]


def clamp_threshold(value: float) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return WAKE_WORD_DEFAULT_THRESHOLD
    if math.isnan(num):
        return WAKE_WORD_DEFAULT_THRESHOLD
    return max(0.10, min(0.99, num))


def clamp_volume(value: float) -> float:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return WHISPER_VOLUME_DEFAULT
    if math.isnan(num):
        return WHISPER_VOLUME_DEFAULT
    return max(0.05, min(1.0, num))


def normalize_whisper_mode(value: str) -> WhisperMode:
    cleaned = (value or "").strip().lower()
    if cleaned in ("on", "off", "auto"):
        return cleaned  # type: ignore[return-value]
    return WHISPER_MODE_DEFAULT


def _coerce_bool(value: Any, fallback: bool) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        cleaned = value.strip().lower()
        if cleaned in ("1", "true", "yes", "on"):
            return True
        if cleaned in ("0", "false", "no", "off"):
            return False
    return fallback


def normalize_wake_word_model(value: Any, fallback: str = WAKE_WORD_DEFAULT_MODEL) -> str:
    cleaned = str(value or "").strip()[:120]
    if cleaned:
        return cleaned
    return (fallback or "").strip()[:120] or WAKE_WORD_DEFAULT_MODEL


PHONE_MODES = ("bluetooth", "cable", "ask")


def normalize_phone_mode(value: Any, fallback: str = "bluetooth") -> str:
    cleaned = str(value or "").strip().lower()
    if cleaned in PHONE_MODES:
        return cleaned
    return fallback if fallback in PHONE_MODES else "bluetooth"


def clamp_answer_delay(value: Any, default: int = 2) -> int:
    try:
        num = int(round(float(value)))
    except (TypeError, ValueError):
        return default
    return max(0, min(15, num))


def normalize_voice_prefs(
    raw: Optional[Dict[str, Any]] = None,
    defaults: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Normalize voice & Phone Link prefs using the camelCase schema shared with server.ts (logs/voice_prefs.json).

    Also accepts snake_case keys when loading existing configs.
    """
    base = defaults if isinstance(defaults, dict) else {}
    src = raw if isinstance(raw, dict) else {}

    default_enabled = _coerce_bool(
        base.get("wakeWordEnabled", base.get("wake_word_enabled")), True
    )
    default_model = normalize_wake_word_model(
        base.get("wakeWordModel", base.get("wake_word_model")),
        WAKE_WORD_DEFAULT_MODEL,
    )
    default_threshold = clamp_threshold(
        base.get("wakeWordThreshold", base.get("wake_word_threshold", WAKE_WORD_DEFAULT_THRESHOLD))
    )
    default_mode = normalize_whisper_mode(
        str(base.get("whisperMode", base.get("whisper_mode", WHISPER_MODE_DEFAULT)))
    )
    default_volume = clamp_volume(
        base.get("whisperVolume", base.get("whisper_volume", WHISPER_VOLUME_DEFAULT))
    )
    default_auto_connect_phone = _coerce_bool(
        base.get("autoConnectPhone", base.get("auto_connect_phone")), True
    )
    default_phone_mode = normalize_phone_mode(
        base.get("preferredPhoneMode", base.get("preferred_phone_mode", "bluetooth"))
    )
    default_answer_delay = clamp_answer_delay(
        base.get("autoAnswerDelaySec", base.get("auto_answer_delay_sec", 2))
    )
    default_use_scrcpy = _coerce_bool(
        base.get("useScrcpy", base.get("use_scrcpy")), False
    )
    default_enable_fs_tool = _coerce_bool(
        base.get("enableFsTool", base.get("enable_fs_tool")), True
    )
    default_enable_web_tool = _coerce_bool(
        base.get("enableWebTool", base.get("enable_web_tool")), True
    )
    default_allowed_roots_raw = base.get("allowedRoots", base.get("allowed_roots"))
    default_allowed_roots = (
        [str(p).strip() for p in default_allowed_roots_raw if str(p).strip()][:10]
        if isinstance(default_allowed_roots_raw, list)
        else []
    )

    raw_enabled = src.get("wakeWordEnabled", src.get("wake_word_enabled"))
    raw_model = src.get("wakeWordModel", src.get("wake_word_model"))
    raw_threshold = src.get("wakeWordThreshold", src.get("wake_word_threshold"))
    raw_mode = src.get("whisperMode", src.get("whisper_mode"))
    raw_volume = src.get("whisperVolume", src.get("whisper_volume"))
    raw_auto_connect = src.get("autoConnectPhone", src.get("auto_connect_phone"))
    raw_phone_mode = src.get("preferredPhoneMode", src.get("preferred_phone_mode"))
    raw_answer_delay = src.get("autoAnswerDelaySec", src.get("auto_answer_delay_sec"))
    raw_use_scrcpy = src.get("useScrcpy", src.get("use_scrcpy"))
    raw_enable_fs_tool = src.get("enableFsTool", src.get("enable_fs_tool"))
    raw_enable_web_tool = src.get("enableWebTool", src.get("enable_web_tool"))
    raw_allowed_roots = src.get("allowedRoots", src.get("allowed_roots"))

    allowed_roots = (
        [str(p).strip() for p in raw_allowed_roots if str(p).strip()][:10]
        if isinstance(raw_allowed_roots, list)
        else default_allowed_roots
    )

    result: Dict[str, Any] = {
        "wakeWordEnabled": _coerce_bool(raw_enabled, default_enabled) if raw_enabled is not None else default_enabled,
        "wakeWordModel": normalize_wake_word_model(raw_model, default_model) if raw_model is not None else default_model,
        "wakeWordThreshold": round(
            clamp_threshold(raw_threshold) if raw_threshold is not None else default_threshold, 2
        ),
        "whisperMode": normalize_whisper_mode(str(raw_mode)) if raw_mode is not None else default_mode,
        "whisperVolume": round(
            clamp_volume(raw_volume) if raw_volume is not None else default_volume, 2
        ),
        "autoConnectPhone": (
            _coerce_bool(raw_auto_connect, default_auto_connect_phone)
            if raw_auto_connect is not None
            else default_auto_connect_phone
        ),
        "preferredPhoneMode": (
            normalize_phone_mode(raw_phone_mode, default_phone_mode)
            if raw_phone_mode is not None
            else default_phone_mode
        ),
        "autoAnswerDelaySec": (
            clamp_answer_delay(raw_answer_delay, default_answer_delay)
            if raw_answer_delay is not None
            else default_answer_delay
        ),
        "useScrcpy": (
            _coerce_bool(raw_use_scrcpy, default_use_scrcpy)
            if raw_use_scrcpy is not None
            else default_use_scrcpy
        ),
        "enableFsTool": (
            _coerce_bool(raw_enable_fs_tool, default_enable_fs_tool)
            if raw_enable_fs_tool is not None
            else default_enable_fs_tool
        ),
        "enableWebTool": (
            _coerce_bool(raw_enable_web_tool, default_enable_web_tool)
            if raw_enable_web_tool is not None
            else default_enable_web_tool
        ),
    }
    if allowed_roots:
        result["allowedRoots"] = allowed_roots
    return result


def load_voice_prefs(
    logs_dir: Path,
    defaults: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Load persisted HUD voice toggles from logs/voice_prefs.json with safe fallback."""
    path = Path(logs_dir) / VOICE_PREFS_FILENAME
    try:
        if path.is_file():
            parsed = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                return normalize_voice_prefs(parsed, defaults=defaults)
    except Exception:
        pass
    return normalize_voice_prefs(None, defaults=defaults)


def save_voice_prefs(logs_dir: Path, prefs: Dict[str, Any]) -> Dict[str, Any]:
    """Atomically persist HUD voice toggles to logs/voice_prefs.json."""
    normalized = normalize_voice_prefs(prefs)
    target_dir = Path(logs_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    target_path = target_dir / VOICE_PREFS_FILENAME
    tmp_path = target_dir / f".{VOICE_PREFS_FILENAME}.tmp"
    tmp_path.write_text(json.dumps(normalized, indent=2) + "\n", encoding="utf-8")
    tmp_path.replace(target_path)
    return normalized


def is_whisper_active(mode: str, now: Optional[datetime] = None) -> bool:
    """Return True when Midnight Whisper Mode should soften TTS volume and tone."""
    normalized = normalize_whisper_mode(mode)
    if normalized == "on":
        return True
    if normalized == "off":
        return False
    current = now if now is not None else datetime.now()
    return WHISPER_START_HOUR <= current.hour < WHISPER_END_HOUR


def compute_tts_profile(
    mode: str,
    whisper_volume: float = WHISPER_VOLUME_DEFAULT,
    now: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Compute effective playback volume and speech rate for Kokoro, SAPI, and browser TTS."""
    normalized = normalize_whisper_mode(mode)
    active = is_whisper_active(normalized, now=now)
    vol = clamp_volume(whisper_volume) if active else 1.0
    return {
        "mode": normalized,
        "active": active,
        "volume": round(vol, 2),
        "rate": 0.88 if active else 1.0,
        "kokoro_speed": 0.90 if active else 1.0,
        "sapi_volume": int(round(vol * 100)),
        "sapi_rate": -2 if active else 0,
    }


def scale_wav_pcm16_volume(wav_bytes: bytes, volume: float) -> bytes:
    """Scale 16-bit PCM WAV amplitude safely using Python stdlib only (no audioop)."""
    factor = max(0.05, min(1.0, float(volume)))
    if factor >= 0.99 or not wav_bytes:
        return wav_bytes
    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as reader:
            params = reader.getparams()
            if params.sampwidth != 2:
                return wav_bytes
            frames = reader.readframes(params.nframes)
        samples = array.array("h")
        samples.frombytes(frames)
        for i in range(len(samples)):
            scaled = int(samples[i] * factor)
            if scaled > 32767:
                scaled = 32767
            elif scaled < -32768:
                scaled = -32768
            samples[i] = scaled
        out = io.BytesIO()
        with wave.open(out, "wb") as writer:
            writer.setparams(params)
            writer.writeframes(samples.tobytes())
        return out.getvalue()
    except Exception:
        return wav_bytes


def resolve_wake_word_model_path(model_spec: str) -> Tuple[Optional[Path], str]:
    """Resolve a custom `.onnx` wake word file path or return (None, pretrained_name)."""
    raw = (model_spec or "").strip() or WAKE_WORD_DEFAULT_MODEL
    if raw.lower().endswith(".onnx"):
        candidate = Path(raw).expanduser()
        if candidate.is_file():
            return candidate.resolve(), candidate.stem
        for base in (_REPO_ROOT / "models", _REPO_ROOT / "ai-brain" / "models"):
            alt = (base / Path(raw).name).resolve()
            try:
                alt.relative_to(base.resolve())
            except ValueError:
                continue
            if alt.is_file():
                return alt, alt.stem
        return None, Path(raw).stem
    # Also check if a matching `<name>.onnx` file was dropped into models/
    for base in (_REPO_ROOT / "models", _REPO_ROOT / "ai-brain" / "models"):
        alt = base / f"{raw}.onnx"
        if alt.is_file():
            return alt.resolve(), raw
    return None, raw


class WakeWordDetector:
    """Optional lightweight openWakeWord detector (~50-100 MB RAM ONNX CPU).

    Falls back cleanly (`available=False`) when `openwakeword` is not installed.
    """

    def __init__(
        self,
        model_name: str = WAKE_WORD_DEFAULT_MODEL,
        threshold: float = WAKE_WORD_DEFAULT_THRESHOLD,
    ) -> None:
        self.model_spec = (model_name or "").strip() or WAKE_WORD_DEFAULT_MODEL
        self.threshold = clamp_threshold(threshold)
        self.available = False
        self.label = self.model_spec
        self.error: Optional[str] = None
        self._model: Any = None
        self._load()

    def _load(self) -> None:
        try:
            from openwakeword.model import Model  # type: ignore[import-not-found]
        except ImportError:
            self.available = False
            self.error = "openwakeword not installed (pip install openwakeword)"
            return

        custom_path, label = resolve_wake_word_model_path(self.model_spec)
        self.label = label
        try:
            if custom_path is not None:
                self._model = Model(wakeword_models=[str(custom_path)], inference_framework="onnx")
            else:
                # Try user-requested pretrained model name; fall back to default model set if absent.
                try:
                    self._model = Model(wakeword_models=[self.model_spec], inference_framework="onnx")
                except Exception:
                    self._model = Model(inference_framework="onnx")
            self.available = True
            self.error = None
        except Exception as exc:
            self.available = False
            self.error = f"openwakeword load failed: {exc}"

    def set_threshold(self, threshold: float) -> float:
        self.threshold = clamp_threshold(threshold)
        return self.threshold

    def reload(self, model_name: Optional[str] = None, threshold: Optional[float] = None) -> Dict[str, Any]:
        if model_name is not None:
            self.model_spec = model_name.strip() or WAKE_WORD_DEFAULT_MODEL
        if threshold is not None:
            self.threshold = clamp_threshold(threshold)
        self._model = None
        self._load()
        return self.status()

    def reset(self) -> None:
        if self._model is not None and hasattr(self._model, "reset"):
            try:
                self._model.reset()
            except Exception:
                pass

    def predict_pcm16(self, pcm16_samples: Any) -> Tuple[bool, float, str]:
        """Score a 16 kHz mono int16 audio frame (~80 ms / 1280 samples)."""
        if not self.available or self._model is None:
            return False, 0.0, self.label
        try:
            scores = self._model.predict(pcm16_samples)
            if not isinstance(scores, dict) or not scores:
                return False, 0.0, self.label
            best_label, best_score = max(scores.items(), key=lambda kv: float(kv[1]))
            score_val = float(best_score)
            return score_val >= self.threshold, score_val, str(best_label)
        except Exception:
            return False, 0.0, self.label

    def status(self) -> Dict[str, Any]:
        return {
            "available": self.available,
            "model": self.model_spec,
            "label": self.label,
            "threshold": self.threshold,
            "error": self.error,
        }


class SileroVadDetector:
    """Optional lightweight Silero VAD (~10-20 MB RAM) with RMS energy fallback.

    Ignores fans, keyboard clicks, and short noise bursts when capturing post-wake speech.
    """

    def __init__(self, threshold: float = 0.50, rms_fallback_threshold: float = 0.015) -> None:
        self.threshold = clamp_threshold(threshold)
        self.rms_fallback_threshold = float(rms_fallback_threshold)
        self.available = False
        self.error: Optional[str] = None
        self._model: Any = None
        self._torch: Any = None
        self._load()

    def _load(self) -> None:
        try:
            import torch  # type: ignore[import-not-found]
            from silero_vad import load_silero_vad  # type: ignore[import-not-found]

            self._torch = torch
            self._model = load_silero_vad()
            self.available = True
            self.error = None
        except ImportError:
            self.available = False
            self.error = "silero-vad not installed (using RMS energy fallback)"
        except Exception as exc:
            self.available = False
            self.error = f"silero-vad load failed: {exc}"

    def is_speech(self, float32_chunk: Any, sample_rate: int = 16000) -> Tuple[bool, float]:
        """Return (is_speech, confidence) for a mono float32 chunk at 16 kHz."""
        if self.available and self._model is not None and self._torch is not None:
            try:
                tensor = self._torch.from_numpy(float32_chunk.reshape(-1))
                # Silero expects 512-sample frames at 16 kHz (or 256 at 8 kHz); score max window.
                win = 512 if sample_rate == 16000 else 256
                if tensor.numel() < win:
                    return False, 0.0
                best_prob = 0.0
                for start in range(0, tensor.numel() - win + 1, win):
                    prob = float(self._model(tensor[start : start + win], sample_rate).item())
                    if prob > best_prob:
                        best_prob = prob
                return best_prob >= self.threshold, best_prob
            except Exception:
                pass

        # Safe RMS energy fallback if silero-vad is not installed or throws
        try:
            flat = float32_chunk.reshape(-1)
            energy = float((flat * flat).mean() ** 0.5)
            return energy >= self.rms_fallback_threshold, energy
        except Exception:
            return False, 0.0

    def status(self) -> Dict[str, Any]:
        return {
            "available": self.available,
            "backend": "silero-vad" if self.available else "rms-energy-fallback",
            "threshold": self.threshold,
            "error": self.error,
        }
