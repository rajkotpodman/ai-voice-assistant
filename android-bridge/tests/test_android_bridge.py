from __future__ import annotations

import asyncio
import json
from pathlib import Path

from pc_ws_bridge import AndroidPCBridge


def test_android_bridge_auto_answer_and_calls_jsonl(tmp_path: Path) -> None:
    bridge = AndroidPCBridge(
        logs_dir=tmp_path,
        on_voice_command=lambda speaker, text: f"AI checked PC for {speaker}: {text}",
    )

    class _FakeWS:
        def __init__(self) -> None:
            self.sent = []

        async def send(self, msg: str) -> None:
            self.sent.append(msg)

    phone_ws = _FakeWS()
    hud_ws = _FakeWS()

    async def _run() -> None:
        r_hud = await bridge.handle_message(hud_ws, json.dumps({"type": "register_hud"}))
        assert r_hud is not None and r_hud["android_connected"] is False

        r_phone = await bridge.handle_message(phone_ws, json.dumps({"type": "register_android"}))
        assert r_phone is not None and r_phone["android_connected"] is True

        await bridge.handle_message(
            hud_ws, json.dumps({"type": "set_ai_call_auto_answer", "enabled": True})
        )
        assert bridge.ai_call_auto_answer is True

        decision = await bridge.handle_message(
            phone_ws, json.dumps({"type": "incoming_call", "caller": "+919898048483"})
        )
        assert decision == {
            "type": "call_decision",
            "auto_answer": True,
            "caller": "+919898048483",
        }

        reply = await bridge.handle_message(
            phone_ws, json.dumps({"type": "caller_utterance", "text": "Check my invoice file"})
        )
        assert reply["type"] == "ai_reply"
        assert "Check my invoice file" in reply["text"]

        logged = await bridge.handle_message(
            phone_ws,
            json.dumps(
                {
                    "type": "call_ended",
                    "summary": "Caller asked about invoice; AI checked PC.",
                    "pc_actions_checked": ["read_uia_snapshot"],
                }
            ),
        )
        assert logged["type"] == "call_logged"

    asyncio.run(_run())

    calls_file = tmp_path / "calls.jsonl"
    assert calls_file.exists()
    row = json.loads(calls_file.read_text(encoding="utf-8").splitlines()[0])
    assert row["caller"] == "+919898048483"
    assert row["turn_count"] == 2
    assert row["pc_actions_checked"] == ["read_uia_snapshot"]
