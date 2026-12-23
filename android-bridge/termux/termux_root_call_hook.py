#!/usr/bin/env python3
"""Termux + Root Call-Answering & Voice/Screen Bridge for rooted Android phones (LAN / USB tether)."""

from __future__ import annotations

import argparse
import asyncio
import json
import subprocess
import time
from typing import Optional


def run_root(cmd: str) -> str:
    """Execute a shell command as root (`su -c`) on Android."""
    proc = subprocess.run(["su", "-c", cmd], capture_output=True, text=True, timeout=5)
    return (proc.stdout or "").strip()


def get_call_state() -> int:
    """Return Android telephony call state: 0=IDLE, 1=RINGING, 2=OFFHOOK."""
    out = run_root("dumpsys telephony.registry | grep mCallState")
    for line in out.splitlines():
        if "mCallState=" in line:
            try:
                return int(line.split("mCallState=")[1].strip()[0])
            except Exception:
                continue
    return 0


def answer_incoming_call_root() -> None:
    """Automatically answer an incoming call via root telecom/keyevent."""
    run_root("cmd telecom accept-call || input keyevent KEYCODE_HEADSETHOOK")


def play_ai_reply_audio(wav_path: str) -> None:
    """Play AI voice reply audio on the device / call path."""
    subprocess.run(["termux-media-player", "play", wav_path], capture_output=True)


async def run_termux_bridge(pc_ip: str, port: int = 9455) -> None:
    import websockets

    uri = f"ws://{pc_ip}:{port}"
    ai_call_mode = False
    in_ai_call = False

    async with websockets.connect(uri, max_size=4 * 1024 * 1024) as ws:
        await ws.send(json.dumps({"type": "register_android"}))
        print(f"[TERMUX-BRIDGE] Connected to PC Robot at {uri}")

        async def _recv_loop() -> None:
            nonlocal ai_call_mode
            async for raw in ws:
                msg = json.loads(raw)
                kind = msg.get("type")
                if kind == "ai_call_mode":
                    ai_call_mode = bool(msg.get("enabled", False))
                    print(f"[TERMUX-BRIDGE] AI Call Auto-Answer: {ai_call_mode}")
                elif kind == "screen_frame":
                    # Frame received (base64 JPEG) for local display
                    pass
                elif kind == "ai_reply":
                    print(f"[AI REPLY] {msg.get('text', '')}")

        async def _call_poll_loop() -> None:
            nonlocal in_ai_call
            while True:
                state = get_call_state()
                if state == 1 and ai_call_mode and not in_ai_call:
                    await ws.send(json.dumps({"type": "incoming_call", "caller": "Incoming"}))
                    answer_incoming_call_root()
                    in_ai_call = True
                    print("[TERMUX-BRIDGE] Auto-answered incoming call via root.")
                elif state == 0 and in_ai_call:
                    in_ai_call = False
                    await ws.send(json.dumps({"type": "call_ended"}))
                    print("[TERMUX-BRIDGE] Call ended; logged transcript to PC.")
                await asyncio.sleep(0.8)

        await asyncio.gather(_recv_loop(), _call_poll_loop())


def main() -> int:
    parser = argparse.ArgumentParser(description="Termux Root Call & Voice Bridge")
    parser.add_argument("--pc-ip", required=True, help="Windows PC LAN / USB tether IP (e.g. 192.168.1.100)")
    parser.add_argument("--port", type=int, default=9455)
    args = parser.parse_args()
    asyncio.run(run_termux_bridge(args.pc_ip, args.port))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
