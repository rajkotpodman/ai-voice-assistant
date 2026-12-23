from __future__ import annotations

import argparse
import asyncio
import json
from typing import Any, Dict, Optional

from ai_brain.config import BrainConfig, NetworkMode, resolve_runtime_mode
from ai_brain.offline_pipeline import OfflineVoiceAgent
from ai_brain.online_gemini_live import GeminiLiveSession, GroqBackupAgent
from ai_brain.tool_bridge import PCActionBridge


class AIBrainService:
    """Unified Pipecat-ready AI Brain orchestrating Online Gemini Live/Groq & Offline fallback."""

    def __init__(self, config: Optional[BrainConfig] = None) -> None:
        self.config = config or BrainConfig()
        self.bridge = PCActionBridge(
            bridge_url=self.config.desktop_bridge_url,
            logs_dir=self.config.logs_dir,
        )
        self.speech_cancelled = False
        self.mode: NetworkMode = "OFFLINE"
        self.backend_label: str = ""
        self.refresh_mode()

        self.gemini_live = GeminiLiveSession(
            config=self.config,
            bridge=self.bridge,
            on_barge_in=self.cancel_current_speech,
        )
        self.groq_backup = GroqBackupAgent(config=self.config, bridge=self.bridge)
        self.offline_agent = OfflineVoiceAgent(config=self.config, bridge=self.bridge)

    def refresh_mode(self, internet_ok: Optional[bool] = None) -> Dict[str, str]:
        self.mode, self.backend_label = resolve_runtime_mode(self.config, internet_ok=internet_ok)
        return self.status_badge()

    def status_badge(self) -> Dict[str, str]:
        """Return ONLINE / OFFLINE status badge payload for the desktop UI."""
        return {
            "badge": self.mode,
            "backend": self.backend_label,
            "bridge_url": self.config.desktop_bridge_url,
        }

    def cancel_current_speech(self) -> None:
        """Immediate barge-in cancellation when user interrupts AI playback."""
        self.speech_cancelled = True

    async def serve(self) -> None:
        import websockets

        badge = self.status_badge()
        print(f"[AI-BRAIN] Status: {badge['badge']} | Backend: {badge['backend']}", flush=True)

        async def _ws_handler(websocket: Any) -> None:
            await websocket.send(json.dumps({"type": "status_badge", **self.status_badge()}))
            async for raw in websocket:
                msg = json.loads(raw)
                kind = msg.get("type")
                if kind == "barge_in":
                    self.cancel_current_speech()
                    await websocket.send(json.dumps({"type": "barge_in_ack"}))
                elif kind == "ping_status":
                    self.refresh_mode()
                    await websocket.send(json.dumps({"type": "status_badge", **self.status_badge()}))

        async with websockets.serve(_ws_handler, self.config.brain_ws_host, self.config.brain_ws_port):
            print(
                f"[AI-BRAIN] Listening on ws://{self.config.brain_ws_host}:{self.config.brain_ws_port}",
                flush=True,
            )
            await asyncio.Future()


def main(argv: Optional[list[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Run Pipecat AI Brain Service")
    parser.add_argument("--check-only", action="store_true", help="Validate imports/mode and exit")
    parser.add_argument("--offline", action="store_true", help="Force OFFLINE mode")
    args = parser.parse_args(argv)

    cfg = BrainConfig(force_offline=bool(args.offline))
    svc = AIBrainService(cfg)
    badge = svc.status_badge()
    print(f"[AI-BRAIN] badge={badge['badge']} backend={badge['backend']}")
    if args.check_only:
        return 0
    asyncio.run(svc.serve())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
