from __future__ import annotations

import json
from pathlib import Path
from typing import Any, Dict

import pytest

from ai_brain.config import BrainConfig, resolve_runtime_mode
from ai_brain.offline_pipeline import OfflineVoiceAgent
from ai_brain.online_gemini_live import GeminiLiveSession, GroqBackupAgent
from ai_brain.server import AIBrainService
from ai_brain.tool_bridge import PCActionBridge, requires_verbal_confirmation


def test_online_offline_fallback_and_status_badge() -> None:
    cfg = BrainConfig(gemini_api_key="AIza_test", groq_api_key="gsk_test")
    mode_on, label_on = resolve_runtime_mode(cfg, internet_ok=True)
    assert mode_on == "ONLINE"
    assert "gemini_live" in label_on

    # Drop internet -> automatic OFFLINE fallback (faster-whisper + qwen2.5:3b + kokoro)
    mode_off, label_off = resolve_runtime_mode(cfg, internet_ok=False)
    assert mode_off == "OFFLINE"
    assert "qwen2.5:3b" in label_off
    assert "kokoro" in label_off

    # Groq backup when Gemini key missing
    cfg_groq = BrainConfig(gemini_api_key="", groq_api_key="gsk_test")
    mode_g, label_g = resolve_runtime_mode(cfg_groq, internet_ok=True)
    assert mode_g == "ONLINE"
    assert "openai/gpt-oss-120b" in label_g


def test_verbal_confirmation_guard_for_destructive_delete_and_send(tmp_path: Path) -> None:
    assert requires_verbal_confirmation("run_cli_command", {"command": "rmdir /s /q C:\\temp"}) is not None
    assert requires_verbal_confirmation("run_cli_command", {"command": "del /s /q foo.txt"}) is not None
    assert requires_verbal_confirmation("uia_click", {"element_name": "Send", "window_title": "WhatsApp"}) is not None
    assert requires_verbal_confirmation("unicode_paste", {"text": "नमस्ते", "is_send_message": True}) is not None
    assert requires_verbal_confirmation("run_cli_command", {"command": "notepad.exe"}) is None

    bridge = PCActionBridge(bridge_url="http://127.0.0.1:9420", logs_dir=tmp_path)
    blocked = bridge.execute_tool("run_cli_command", {"command": "del secret.txt"}, confirmed=False)
    assert blocked["status"] == "needs_verbal_confirmation"
    assert "confirm" in blocked["prompt"].lower()

    log_lines = (tmp_path / "actions.jsonl").read_text(encoding="utf-8").splitlines()
    assert len(log_lines) == 1
    assert json.loads(log_lines[0])["level"] == "GUARD"


def test_gemini_live_payload_and_barge_in(tmp_path: Path) -> None:
    cfg = BrainConfig(gemini_api_key="AIza_test", logs_dir=tmp_path)
    svc = AIBrainService(cfg)
    svc.refresh_mode(internet_ok=True)
    assert svc.status_badge()["badge"] == "ONLINE"

    session = GeminiLiveSession(cfg, svc.bridge, on_barge_in=svc.cancel_current_speech)
    setup = session.build_setup_payload()
    assert "AUDIO" in setup["setup"]["generationConfig"]["responseModalities"]
    assert len(setup["setup"]["tools"][0]["functionDeclarations"]) == 6

    import asyncio

    asyncio.run(session._handle_server_message({"serverContent": {"interrupted": True}}))
    assert svc.speech_cancelled is True


def test_groq_backup_model_fallback_and_offline_tts_mocked(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    cfg = BrainConfig(groq_api_key="gsk_test", logs_dir=tmp_path)
    bridge = PCActionBridge(logs_dir=tmp_path)
    groq = GroqBackupAgent(cfg, bridge)

    seen_models = []

    class _FakeResp:
        def __init__(self, status_code: int, body: Dict[str, Any]) -> None:
            self.status_code = status_code
            self._body = body

        def raise_for_status(self) -> None:
            if self.status_code >= 400:
                raise RuntimeError(f"HTTP {self.status_code}")

        def json(self) -> Dict[str, Any]:
            return self._body

    class _FakeClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> "_FakeClient":
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def post(self, url: str, headers: Any = None, json: Dict[str, Any] = None):
            del headers
            if "groq.com" in url:
                model = json["model"]
                seen_models.append(model)
                if model == "openai/gpt-oss-120b":
                    return _FakeResp(404, {})
                return _FakeResp(200, {"choices": [{"message": {"content": "OK", "tool_calls": []}}]})
            return _FakeResp(200, {})

    monkeypatch.setattr("ai_brain.online_gemini_live.httpx.Client", _FakeClient)
    res = groq.chat_with_tools("Open Notepad")
    assert seen_models == ["openai/gpt-oss-120b", "llama-3.3-70b-versatile"]
    assert res["model"] == "llama-3.3-70b-versatile"

    # Offline TTS mock
    offline = OfflineVoiceAgent(cfg, bridge)

    class _FakeTTSClient:
        def __init__(self, *args: Any, **kwargs: Any) -> None:
            pass

        def __enter__(self) -> "_FakeTTSClient":
            return self

        def __exit__(self, *args: object) -> None:
            return None

        def post(self, url: str, json: Dict[str, Any] = None):
            assert url.endswith("/audio/speech")
            assert json["voice"] == "af_heart"

            class _R:
                content = b"RIFFmockwav"

                def raise_for_status(self) -> None:
                    return None

            return _R()

    monkeypatch.setattr("ai_brain.offline_pipeline.httpx.Client", _FakeTTSClient)
    wav = offline.synthesize_speech("नमस्ते", tmp_path / "reply.wav")
    assert wav.exists() and wav.read_bytes() == b"RIFFmockwav"
