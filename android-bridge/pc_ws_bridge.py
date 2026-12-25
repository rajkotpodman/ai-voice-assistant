from __future__ import annotations

import argparse
import asyncio
import base64
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Set

try:
    from call_handler import CallHandler, DEFAULT_CALL_GREETING, build_call_summary
    from phone_link import (
        PhoneDeviceSnapshot,
        PhoneLinkMonitor,
        clamp_answer_delay,
        normalize_phone_mode,
    )
except ImportError:
    CallHandler = None  # type: ignore[assignment,misc]
    PhoneLinkMonitor = None  # type: ignore[assignment,misc]
    PhoneDeviceSnapshot = Any  # type: ignore[assignment,misc]
    DEFAULT_CALL_GREETING = "Hello, this is Jignesh's AI assistant. How can I help you?"

    def normalize_phone_mode(value: Any, fallback: str = "bluetooth") -> str:  # type: ignore[misc]
        cleaned = str(value or "").strip().lower()
        return cleaned if cleaned in ("bluetooth", "cable", "ask") else fallback

    def clamp_answer_delay(value: Any, default: int = 2) -> int:  # type: ignore[misc]
        try:
            return max(0, min(15, int(round(float(value)))))
        except (TypeError, ValueError):
            return default

    def build_call_summary(caller: str, transcript: List[Dict[str, str]], duration_sec: float = 0.0) -> str:  # type: ignore[misc]
        return f"Call from {caller or 'Unknown'} ({len(transcript)} turn(s))."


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
        brain_ws_url: str = "ws://127.0.0.1:8765",
        enable_phone_link: bool = False,
    ) -> None:
        self.host = host
        self.port = port
        self.logs_dir = logs_dir or (Path(__file__).resolve().parents[1] / "logs")
        self.call_logger = CallTranscriptLogger(logs_dir=self.logs_dir)
        self.on_voice_command = on_voice_command
        self.brain_ws_url = brain_ws_url
        self.enable_phone_link = bool(enable_phone_link)

        self.android_connected: bool = False
        self.ai_call_auto_answer: bool = False
        self.preferred_phone_mode: str = "bluetooth"
        self.auto_connect_phone: bool = True
        self.auto_answer_delay_sec: int = 2
        self.use_scrcpy: bool = False
        self.phone_transport: str = "none"
        self.phone_state_label: str = "Disconnected"
        self.phone_prompt: str = ""
        self.phone_toast: str = ""
        self._load_phone_prefs()

        self._phone_clients: Set[Any] = set()
        self._hud_clients: Set[Any] = set()
        self._active_call_transcript: List[Dict[str, str]] = []
        self._active_caller: str = "Unknown"
        self._ws_loop: Optional[asyncio.AbstractEventLoop] = None
        self.phone_monitor: Any = None
        self.call_handler: Any = None

    def _voice_prefs_path(self) -> Path:
        return self.logs_dir / "voice_prefs.json"

    def _load_phone_prefs(self) -> None:
        path = self._voice_prefs_path()
        try:
            if not path.is_file():
                return
            data = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(data, dict):
                return
            if "autoConnectPhone" in data or "auto_connect_phone" in data:
                self.auto_connect_phone = bool(data.get("autoConnectPhone", data.get("auto_connect_phone", True)))
            if "preferredPhoneMode" in data or "preferred_phone_mode" in data:
                self.preferred_phone_mode = normalize_phone_mode(
                    data.get("preferredPhoneMode", data.get("preferred_phone_mode", "bluetooth"))
                )
            if "autoAnswerDelaySec" in data or "auto_answer_delay_sec" in data:
                self.auto_answer_delay_sec = clamp_answer_delay(
                    data.get("autoAnswerDelaySec", data.get("auto_answer_delay_sec", 2))
                )
            if "useScrcpy" in data or "use_scrcpy" in data:
                self.use_scrcpy = bool(data.get("useScrcpy", data.get("use_scrcpy", False)))
        except Exception:
            pass

    def _save_phone_prefs(self) -> None:
        path = self._voice_prefs_path()
        try:
            path.parent.mkdir(parents=True, exist_ok=True)
            existing: Dict[str, Any] = {}
            if path.is_file():
                parsed = json.loads(path.read_text(encoding="utf-8"))
                if isinstance(parsed, dict):
                    existing = parsed
            existing["autoConnectPhone"] = bool(self.auto_connect_phone)
            existing["preferredPhoneMode"] = normalize_phone_mode(self.preferred_phone_mode)
            existing["autoAnswerDelaySec"] = clamp_answer_delay(self.auto_answer_delay_sec)
            existing["useScrcpy"] = bool(self.use_scrcpy)
            tmp = path.parent / f".{path.name}.tmp"
            tmp.write_text(json.dumps(existing, indent=2) + "\n", encoding="utf-8")
            tmp.replace(path)
        except Exception:
            pass

    def status_payload(self) -> Dict[str, Any]:
        return {
            "type": "android_bridge_status",
            "android_connected": self.android_connected,
            "ai_call_auto_answer": self.ai_call_auto_answer,
            "phone_status": self.phone_state_label,
            "phone_transport": self.phone_transport,
            "preferred_phone_mode": self.preferred_phone_mode,
            "auto_connect_phone": self.auto_connect_phone,
            "auto_answer_delay_sec": self.auto_answer_delay_sec,
            "use_scrcpy": self.use_scrcpy,
            "caller": self._active_caller if self.phone_state_label in ("Ringing", "In Call") else "",
            "phone_prompt": self.phone_prompt,
            "phone_toast": self.phone_toast,
            "ws_port": self.port,
        }

    def _schedule_broadcast_hud(self) -> None:
        loop = self._ws_loop
        if loop is not None:
            try:
                asyncio.run_coroutine_threadsafe(self._broadcast_hud(), loop)
            except Exception:
                pass

    def _forward_to_brain(self, event_payload: Dict[str, Any]) -> None:
        loop = self._ws_loop
        if loop is None:
            return

        async def _send() -> None:
            try:
                import websockets

                async with websockets.connect(self.brain_ws_url, open_timeout=1.5, close_timeout=1.0) as ws:
                    await ws.send(json.dumps(event_payload))
            except Exception:
                pass

        try:
            asyncio.run_coroutine_threadsafe(_send(), loop)
        except Exception:
            pass

    def _init_phone_link(self) -> None:
        if PhoneLinkMonitor is None or CallHandler is None:
            return

        def _on_connect(snap: Any, prompt: str, auto_configure: bool) -> None:
            self.android_connected = True
            self.phone_transport = snap.transport
            self.phone_state_label = snap.connection_label()
            self.phone_prompt = prompt if not auto_configure else ""
            self.phone_toast = prompt
            if auto_configure:
                self.ai_call_auto_answer = True
                self.call_handler.set_auto_answer(True, delay_sec=self.auto_answer_delay_sec)
            self._schedule_broadcast_hud()
            self._forward_to_brain(
                {
                    "type": "phone_link_event",
                    "event": "connected",
                    "transport": snap.transport,
                    "label": self.phone_state_label,
                    "device_name": snap.device_name,
                    "audio_route": snap.audio_route,
                    "auto_configure": auto_configure,
                    "prompt": prompt,
                }
            )

        def _on_disconnect(_prev: Any) -> None:
            if self.call_handler is not None:
                self.call_handler.reset_on_disconnect()
            self.android_connected = len(self._phone_clients) > 0
            self.ai_call_auto_answer = False
            self.phone_transport = "none"
            self.phone_state_label = "Disconnected"
            self.phone_prompt = ""
            self.phone_toast = "Phone disconnected. Restored PC mic and speaker defaults."
            self._schedule_broadcast_hud()
            self._forward_to_brain(
                {
                    "type": "phone_link_event",
                    "event": "disconnected",
                    "label": "Disconnected",
                }
            )

        def _on_ringing(caller: str, delay_sec: int) -> None:
            self._active_caller = caller or "Unknown"
            self.phone_state_label = "Ringing"
            self.phone_toast = f"Incoming call from {self._active_caller} (auto-answer in {delay_sec}s)."
            self._schedule_broadcast_hud()
            self._forward_to_brain(
                {
                    "type": "phone_link_event",
                    "event": "ringing",
                    "caller": self._active_caller,
                    "delay_sec": delay_sec,
                    "label": "Ringing",
                }
            )

        def _on_call_started(caller: str, greeting: str) -> None:
            self._active_caller = caller or "Unknown"
            self.phone_state_label = "In Call"
            self.phone_toast = f"In Call with {self._active_caller} (AI Call Mode active)."
            self._schedule_broadcast_hud()
            self._forward_to_brain(
                {
                    "type": "phone_link_event",
                    "event": "call_started",
                    "caller": self._active_caller,
                    "greeting": greeting,
                    "label": "In Call",
                }
            )

        def _on_call_ended(summary: str, caller: str, transcript: List[Dict[str, str]]) -> None:
            self.call_logger.log_call(
                caller=caller or "Unknown",
                transcript=transcript,
                summary=summary,
            )
            self.phone_state_label = (
                self.phone_monitor.snapshot.connection_label()
                if self.phone_monitor is not None and self.phone_monitor.snapshot.connected
                else "Disconnected"
            )
            self.phone_toast = summary
            self._schedule_broadcast_hud()
            self._forward_to_brain(
                {
                    "type": "phone_link_event",
                    "event": "call_ended",
                    "caller": caller or "Unknown",
                    "summary": summary,
                    "transcript": transcript,
                    "label": self.phone_state_label,
                }
            )

        self.call_handler = CallHandler(
            auto_answer_enabled=self.ai_call_auto_answer,
            auto_answer_delay_sec=self.auto_answer_delay_sec,
            greeting=DEFAULT_CALL_GREETING,
            on_ringing=_on_ringing,
            on_call_started=_on_call_started,
            on_call_ended=_on_call_ended,
        )
        self.phone_monitor = PhoneLinkMonitor(
            auto_connect_phone=self.auto_connect_phone,
            preferred_phone_mode=self.preferred_phone_mode,
            use_scrcpy=self.use_scrcpy,
            poll_interval_sec=2.0,
            on_connect=_on_connect,
            on_disconnect=_on_disconnect,
        )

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
            if self.call_handler is not None:
                self.call_handler.set_auto_answer(self.ai_call_auto_answer, delay_sec=self.auto_answer_delay_sec)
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

        if kind == "set_phone_mode":
            self.preferred_phone_mode = normalize_phone_mode(msg.get("mode", self.preferred_phone_mode))
            if "auto_connect_phone" in msg:
                self.auto_connect_phone = bool(msg["auto_connect_phone"])
            if "auto_answer_delay_sec" in msg:
                self.auto_answer_delay_sec = clamp_answer_delay(msg["auto_answer_delay_sec"])
            self._save_phone_prefs()
            if self.phone_monitor is not None:
                self.phone_monitor.set_preferences(
                    auto_connect_phone=self.auto_connect_phone,
                    preferred_phone_mode=self.preferred_phone_mode,
                )
            if self.call_handler is not None:
                self.call_handler.set_auto_answer(self.ai_call_auto_answer, delay_sec=self.auto_answer_delay_sec)
            self._forward_to_brain(
                {
                    "type": "set_phone_prefs",
                    "autoConnectPhone": self.auto_connect_phone,
                    "preferredPhoneMode": self.preferred_phone_mode,
                    "autoAnswerDelaySec": self.auto_answer_delay_sec,
                    "useScrcpy": self.use_scrcpy,
                }
            )
            await self._broadcast_hud()
            return self.status_payload()

        if kind == "set_use_scrcpy":
            self.use_scrcpy = bool(msg.get("enabled", False))
            self._save_phone_prefs()
            if self.phone_monitor is not None:
                self.phone_monitor.set_preferences(use_scrcpy=self.use_scrcpy)
            self._forward_to_brain(
                {
                    "type": "set_phone_prefs",
                    "useScrcpy": self.use_scrcpy,
                }
            )
            await self._broadcast_hud()
            return self.status_payload()

        if kind == "confirm_phone_call_mode":
            enable = bool(msg.get("enabled", False))
            self.phone_prompt = ""
            self.ai_call_auto_answer = enable
            if self.phone_monitor is not None:
                self.phone_monitor.clear_prompt()
            if self.call_handler is not None:
                self.call_handler.set_auto_answer(enable, delay_sec=self.auto_answer_delay_sec)
            self.phone_toast = "Auto-answer Call Mode enabled." if enable else "Auto-answer Call Mode left off."
            await self._broadcast_hud()
            return self.status_payload()

        if kind in ("cancel_incoming_call", "reject_incoming_call"):
            reject = kind == "reject_incoming_call" or bool(msg.get("reject", False))
            if self.call_handler is not None:
                self.call_handler.cancel_pending_answer(reject_via_adb=reject)
            self.phone_toast = "Incoming call rejected." if reject else "Auto-answer cancelled."
            self.phone_state_label = (
                self.phone_monitor.snapshot.connection_label()
                if self.phone_monitor is not None and self.phone_monitor.snapshot.connected
                else "Disconnected"
            )
            await self._broadcast_hud()
            return self.status_payload()

        if kind == "incoming_call":
            self._active_caller = str(msg.get("caller", "Unknown"))
            self._active_call_transcript = []
            self.phone_state_label = "Ringing"
            await self._broadcast_hud()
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
                if self.call_handler is not None:
                    self.call_handler.record_turn(speaker, text)
            reply = (
                self.on_voice_command(speaker, text)
                if self.on_voice_command is not None
                else f"Acknowledged: {text}"
            )
            self._active_call_transcript.append({"speaker": "ai", "text": reply})
            if self.call_handler is not None:
                self.call_handler.record_turn("ai", reply)
            return {"type": "ai_reply", "text": reply}

        if kind == "call_ended":
            summary = str(
                msg.get("summary")
                or build_call_summary(self._active_caller, self._active_call_transcript)
            )
            pc_checked = list(msg.get("pc_actions_checked") or [])
            log_path = self.call_logger.log_call(
                caller=self._active_caller,
                transcript=self._active_call_transcript,
                summary=summary,
                pc_actions_checked=pc_checked,
            )
            self._active_call_transcript = []
            self.phone_state_label = (
                self.phone_monitor.snapshot.connection_label()
                if self.phone_monitor is not None and self.phone_monitor.snapshot.connected
                else "Disconnected"
            )
            self.phone_toast = summary
            await self._broadcast_hud()
            return {"type": "call_logged", "path": str(log_path)}

        return {"type": "error", "error": f"Unknown message type: {kind}"}

    async def _poll_adb_calls_loop(self) -> None:
        while self.enable_phone_link and self.phone_monitor is not None and self.call_handler is not None:
            try:
                snap = self.phone_monitor.snapshot
                if snap.connected and snap.adb_serial:
                    await asyncio.to_thread(self.call_handler.poll_once, snap.adb_serial)
            except Exception:
                pass
            await asyncio.sleep(2.0)

    async def serve(self) -> None:
        import websockets

        self._ws_loop = asyncio.get_running_loop()
        poll_task: Optional[asyncio.Task[None]] = None
        if self.enable_phone_link:
            self._init_phone_link()
            if self.phone_monitor is not None:
                self.phone_monitor.start()
                poll_task = asyncio.create_task(self._poll_adb_calls_loop())

        async def _handler(websocket: Any) -> None:
            try:
                async for raw in websocket:
                    resp = await self.handle_message(websocket, raw)
                    if resp is not None:
                        await websocket.send(json.dumps(resp))
            finally:
                self._phone_clients.discard(websocket)
                self._hud_clients.discard(websocket)
                bt_or_cable = self.phone_monitor is not None and self.phone_monitor.snapshot.connected
                self.android_connected = len(self._phone_clients) > 0 or bt_or_cable
                await self._broadcast_hud()

        try:
            async with websockets.serve(_handler, self.host, self.port, max_size=4 * 1024 * 1024):
                print(
                    f"[ANDROID-BRIDGE] Listening on ws://{self.host}:{self.port} "
                    f"(phone_link={'ON' if self.enable_phone_link else 'OFF'})",
                    flush=True,
                )
                await asyncio.Future()
        finally:
            if poll_task is not None:
                poll_task.cancel()
            if self.phone_monitor is not None:
                self.phone_monitor.stop()


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Android LAN/USB & Phone Link WebSocket Bridge")
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=9455)
    parser.add_argument("--enable-phone-link", action="store_true", help="Enable Bluetooth/Cable phone auto-detection")
    parser.add_argument("--brain-ws", default="ws://127.0.0.1:8765", help="ai-brain WebSocket URL")
    parser.add_argument("--check-only", action="store_true")
    args = parser.parse_args(argv)

    bridge = AndroidPCBridge(
        host=args.host,
        port=args.port,
        brain_ws_url=args.brain_ws,
        enable_phone_link=bool(args.enable_phone_link),
    )
    print(
        f"[ANDROID-BRIDGE] ready port={bridge.port} auto_answer={bridge.ai_call_auto_answer} "
        f"phone_link={bridge.enable_phone_link} mode={bridge.preferred_phone_mode}"
    )
    if args.check_only:
        return 0
    asyncio.run(bridge.serve())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
