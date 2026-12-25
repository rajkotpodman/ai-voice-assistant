from __future__ import annotations

import array
import io
import math
import wave
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, Literal, Optional, Tuple

WhisperMode = Literal["auto", "on", "off"]

WAKE_WORD_DEFAULT_MODEL = "HEY_jIGNESH"
WAKE_WORD_DEFAULT_THRESHOLD = 0.55
WHISPER_MODE_DEFAULT: WhisperMode = "auto"
WHISPER_VOLUME_DEFAULT = 0.35
WHISPER_START_HOUR = 0   # 00:00 local time
WHISPER_END_HOUR = 6     # 06:00 local time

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
