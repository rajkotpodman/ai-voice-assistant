from __future__ import annotations

import argparse
import asyncio
import base64
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set


class CallTranscriptLogger:
    """Appends completed AI-answered call transcripts and summaries to logs/calls.jsonl."""

    def __init__(self, logs_dir: Optional[Path] = None) -> None:
        self.logs_dir = logs_dir or (Path(__file__).resolve().parents[1] / "logs")

    def log_call(
        self,
        caller: str,
        transcript: List[Dict[str, str]],
        summary: str,
        pc_actions_checked: Optional[List[str]] = None,
    ) -> Path:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        out_path = self.logs_dir / "calls.jsonl"
        entry = {
            "timestamp_utc": datetime.now(timezone.utc).isoformat(),
            "caller": caller,
            "turn_count": len(transcript),
            "transcript": transcript,
            "summary": summary,
            "pc_actions_checked": pc_actions_checked or [],
        }
        with out_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
        return out_path


class AndroidPCBridge:
    """Lightweight LAN/USB-tether WebSocket bridge (192.168.x.x) between PC Robot and Android."""

    def __init__(
        self,
        host: str = "0.0.0.0",
        port: int = 9455,
        logs_dir: Optional[Path] = None,
        on_voice_command: Optional[Callable[[str, str], str]] = None,
    ) -> None:
        self.host = host
        self.port = port
        self.call_logger = CallTranscriptLogger(logs_dir=logs_dir)
        self.on_voice_command = on_voice_command

        self.android_connected: bool = False
        self.ai_call_auto_answer: bool = False
        self._phone_clients: Set[Any] = set()
        self._hud_clients: Set[Any] = set()
        self._active_call_transcript: List[Dict[str, str]] = []
        self._active_caller: str = "Unknown"

    def status_payload(self) -> Dict[str, Any]:
        return {
            "type": "android_bridge_status",
            "android_connected": self.android_connected,
            "ai_call_auto_answer": self.ai_call_auto_answer,
            "ws_port": self.port,
        }

    async def _broadcast_hud(self) -> None:
        payload = json.dumps(self.status_payload())
        for ws in list(self._hud_clients):
            try:
                await ws.send(payload)
            except Exception:
                self._hud_clients.discard(ws)

    async def push_screen_frame(self, jpeg_bytes: bytes) -> None:
        """Stream 960x540 JPEG PC screen frame to connected Android phone(s)."""
        if not self._phone_clients:
            return
        msg = json.dumps(
            {
                "type": "screen_frame",
                "mime": "image/jpeg",
                "data": base64.b64encode(jpeg_bytes).decode("ascii"),
            }
        )
        for ws in list(self._phone_clients):
            try:
                await ws.send(msg)
            except Exception:
                self._phone_clients.discard(ws)

    async def handle_message(self, websocket: Any, raw: str) -> Optional[Dict[str, Any]]:
        msg = json.loads(raw)
        kind = msg.get("type")

        if kind == "register_hud":
            self._hud_clients.add(websocket)
            return self.status_payload()

        if kind == "register_android":
            self._phone_clients.add(websocket)
            self.android_connected = True
            await self._broadcast_hud()
            return self.status_payload()

        if kind == "set_ai_call_auto_answer":
            self.ai_call_auto_answer = bool(msg.get("enabled", False))
            await self._broadcast_hud()
            for ws in list(self._phone_clients):
                try:
                    await ws.send(
                        json.dumps(
                            {
                                "type": "ai_call_mode",
                                "enabled": self.ai_call_auto_answer,
                            }
                        )
                    )
                except Exception:
                    pass
            return self.status_payload()

        if kind == "incoming_call":
            self._active_caller = str(msg.get("caller", "Unknown"))
            self._active_call_transcript = []
            return {
                "type": "call_decision",
                "auto_answer": self.ai_call_auto_answer,
                "caller": self._active_caller,
            }

        if kind in ("voice_text", "caller_utterance"):
            text = str(msg.get("text", "")).strip()
            speaker = "caller" if kind == "caller_utterance" else "user"
            if text:
                self._active_call_transcript.append({"speaker": speaker, "text": text})
            reply = (
                self.on_voice_command(speaker, text)
                if self.on_voice_command is not None
                else f"Acknowledged: {text}"
            )
            self._active_call_transcript.append({"speaker": "ai", "text": reply})
            return {"type": "ai_reply", "text": reply}

        if kind == "call_ended":
            summary = str(msg.get("summary") or f"Call with {self._active_caller} ({len(self._active_call_transcript)} turns)")
            pc_checked = list(msg.get("pc_actions_checked") or [])
            log_path = self.call_logger.log_call(
                caller=self._active_caller,
                transcript=self._active_call_transcript,
                summary=summary,
                pc_actions_checked=pc_checked,
            )
            self._active_call_transcript = []
            return {"type": "call_logged", "path": str(log_path)}

        return {"type": "error", "error": f"Unknown message type: {kind}"}

    async def serve(self) -> None:
        import websockets

        async def _handler(websocket: Any) -> None:
            try:
                async for raw in websocket:
                    resp = await self.handle_message(websocket, raw)
                    if resp is not None:
                        await websocket.send(json.dumps(resp))
            finally:
                self._phone_clients.discard(websocket)
                self._hud_clients.discard(websocket)
                self.android_connected = len(self._phone_clients) > 0
                await self._broadcast_hud()

        async with websockets.serve(_handler, self.host, self.port, max_size=4 * 1024 * 1024):
            print(f"[ANDROID-BRIDGE] Listening on ws://{self.host}:{self.port} (LAN / USB Tether)", flush=True)
            await asyncio.Future()


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Android LAN/USB WebSocket Bridge")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=9455)
    parser.add_argument("--check-only", action="store_true")
    args = parser.parse_args(argv)

    bridge = AndroidPCBridge(host=args.host, port=args.port)
    print(f"[ANDROID-BRIDGE] ready port={bridge.port} auto_answer={bridge.ai_call_auto_answer}")
    if args.check_only:
        return 0
    asyncio.run(bridge.serve())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
