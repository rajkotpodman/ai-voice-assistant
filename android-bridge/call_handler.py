from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

from phone_link import (
    DEFAULT_AUTO_ANSWER_DELAY_SEC,
    clamp_answer_delay,
)

CALL_STATE_IDLE = 0
CALL_STATE_RINGING = 1
CALL_STATE_OFFHOOK = 2

DEFAULT_CALL_GREETING = "Hello, this is Jignesh's AI assistant. How can I help you?"

_CALL_STATE_RE = re.compile(r"\bmCallState\s*=\s*([012])\b")
_INCOMING_NUMBER_RE = re.compile(r"\bm(?:Call)?IncomingNumber\s*=\s*([^\s,\r\n]*)")
_ACTION_HINT_RE = re.compile(
    r"\b(call\s+back|callback|send|invoice|file|meeting|schedule|remind|tomorrow|today|check|email|message|urgent|asap)\b",
    re.I,
)


def parse_telephony_registry(output: str) -> Tuple[int, str]:
    """Parse `adb shell dumpsys telephony.registry` -> (call_state, caller_number).

    Returns (0, "") when idle or unreadable.
    """
    text = output or ""
    state_match = _CALL_STATE_RE.search(text)
    state = int(state_match.group(1)) if state_match else CALL_STATE_IDLE
    caller = ""
    num_match = _INCOMING_NUMBER_RE.search(text)
    if num_match:
        candidate = num_match.group(1).strip()
        if candidate and candidate.lower() not in ("null", "none", "unknown", ""):
            caller = candidate
    return state, caller


def build_call_summary(
    caller: str,
    transcript: List[Dict[str, str]],
    duration_sec: float = 0.0,
) -> str:
    """Build a crisp 2-3 line plain-text call summary for SQLite FTS5 memory & HUD toast."""
    clean_caller = (caller or "").strip() or "Unknown caller"
    caller_lines = [
        str(t.get("text") or "").strip()
        for t in transcript
        if str(t.get("speaker") or "").lower() in ("caller", "user") and str(t.get("text") or "").strip()
    ]
    dur_label = f"{int(round(max(0.0, duration_sec)))}s" if duration_sec > 0 else "brief"
    line1 = f"Call from {clean_caller} ({dur_label}, {len(transcript)} turn(s))."

    if caller_lines:
        reason = caller_lines[0]
        if len(reason) > 120:
            reason = reason[:117].rstrip() + "..."
        line2 = f"Reason: {reason}"
    else:
        line2 = "Reason: No spoken message captured."

    action_items = [ln for ln in caller_lines if _ACTION_HINT_RE.search(ln)]
    if action_items:
        item = action_items[-1]
        if len(item) > 120:
            item = item[:117].rstrip() + "..."
        line3 = f"Action item: {item}"
        return "\n".join((line1, line2, line3))
    return "\n".join((line1, line2))


def poll_adb_call_state(adb_serial: Optional[str] = None, timeout: float = 2.0) -> Optional[Tuple[int, str]]:
    """Query Android call state via ADB using a fixed argv list (no shell=True)."""
    adb = shutil.which("adb")
    if not adb:
        return None
    cmd = [adb]
    if adb_serial:
        cmd.extend(["-s", adb_serial])
    cmd.extend(["shell", "dumpsys", "telephony.registry"])
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if proc.returncode != 0:
            return None
        return parse_telephony_registry(proc.stdout)
    except Exception:
        return None


def _adb_keyevent(keycode: str, adb_serial: Optional[str] = None, timeout: float = 2.5) -> bool:
    adb = shutil.which("adb")
    if not adb:
        return False
    cmd = [adb]
    if adb_serial:
        cmd.extend(["-s", adb_serial])
    cmd.extend(["shell", "input", "keyevent", str(keycode)])
    try:
        proc = subprocess.run(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            timeout=timeout,
            check=False,
        )
        return proc.returncode == 0
    except Exception:
        return False


def answer_call_via_adb(adb_serial: Optional[str] = None) -> bool:
    """Answer an incoming call with KEYCODE_CALL (keyevent 5)."""
    return _adb_keyevent("5", adb_serial=adb_serial)


def reject_call_via_adb(adb_serial: Optional[str] = None) -> bool:
    """Reject / hang up a call with KEYCODE_ENDCALL (keyevent 6)."""
    return _adb_keyevent("6", adb_serial=adb_serial)


class CallHandler:
    """Detects incoming Android calls (ADB telephony.registry + HFP fallback), auto-answers after delay,
    enters Call Mode, and saves a 2-3 line summary on hangup."""

    def __init__(
        self,
        auto_answer_enabled: bool = False,
        auto_answer_delay_sec: int = DEFAULT_AUTO_ANSWER_DELAY_SEC,
        greeting: str = DEFAULT_CALL_GREETING,
        on_ringing: Optional[Callable[[str, int], None]] = None,
        on_call_started: Optional[Callable[[str, str], None]] = None,
        on_call_ended: Optional[Callable[[str, str, List[Dict[str, str]]], None]] = None,
        on_status_change: Optional[Callable[[Dict[str, Any]], None]] = None,
        kill_switch_check: Optional[Callable[[], bool]] = None,
        answer_fn: Optional[Callable[[Optional[str]], bool]] = None,
        reject_fn: Optional[Callable[[Optional[str]], bool]] = None,
    ) -> None:
        self.auto_answer_enabled = bool(auto_answer_enabled)
        self.auto_answer_delay_sec = clamp_answer_delay(auto_answer_delay_sec)
        self.greeting = (greeting or "").strip() or DEFAULT_CALL_GREETING

        self.on_ringing = on_ringing
        self.on_call_started = on_call_started
        self.on_call_ended = on_call_ended
        self.on_status_change = on_status_change
        self.kill_switch_check = kill_switch_check
        self._answer_fn = answer_fn or answer_call_via_adb
        self._reject_fn = reject_fn or reject_call_via_adb

        self.call_state: int = CALL_STATE_IDLE
        self.caller_number: str = ""
        self.call_active: bool = False
        self.auto_answer_cancelled: bool = False
        self.transcript: List[Dict[str, str]] = []
        self._call_started_at: float = 0.0
        self._active_adb_serial: Optional[str] = None
        self._answer_timer: Optional[threading.Timer] = None
        self._hfp_voice_hits: int = 0
        self._hfp_silence_hits: int = 0
        self._lock = threading.Lock()

    def set_auto_answer(self, enabled: bool, delay_sec: Optional[int] = None) -> Dict[str, Any]:
        with self._lock:
            self.auto_answer_enabled = bool(enabled)
            if delay_sec is not None:
                self.auto_answer_delay_sec = clamp_answer_delay(delay_sec)
            if not self.auto_answer_enabled:
                self._cancel_timer_locked()
        self._emit_status()
        return self.status()

    def record_turn(self, speaker: str, text: str) -> None:
        cleaned = (text or "").strip()
        if not cleaned:
            return
        with self._lock:
            self.transcript.append({"speaker": speaker, "text": cleaned})

    def _cancel_timer_locked(self) -> None:
        if self._answer_timer is not None:
            self._answer_timer.cancel()
            self._answer_timer = None

    def _auto_answer_fire(self, adb_serial: Optional[str]) -> None:
        with self._lock:
            if self.call_state != CALL_STATE_RINGING or self.auto_answer_cancelled or not self.auto_answer_enabled:
                return
            if self.kill_switch_check is not None and self.kill_switch_check():
                return
            self._answer_timer = None
        self._answer_fn(adb_serial)

    def cancel_pending_answer(self, reject_via_adb: bool = False) -> bool:
        """Cancel auto-answer countdown from HUD; optionally reject/hang up via ADB."""
        with self._lock:
            self.auto_answer_cancelled = True
            self._cancel_timer_locked()
            serial = self._active_adb_serial
        rejected = self._reject_fn(serial) if reject_via_adb else False
        self._emit_status()
        return rejected

    def handle_call_state(
        self,
        new_state: int,
        caller: str = "",
        adb_serial: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Process Android call state transition (0=IDLE, 1=RINGING, 2=OFFHOOK)."""
        fire_ringing: Optional[Tuple[str, int]] = None
        fire_started: Optional[Tuple[str, str]] = None
        fire_ended: Optional[Tuple[str, str, List[Dict[str, str]]]] = None
        changed = False

        with self._lock:
            if adb_serial is not None:
                self._active_adb_serial = adb_serial
            prev = self.call_state
            clean_caller = (caller or "").strip() or self.caller_number

            if new_state == CALL_STATE_RINGING and prev != CALL_STATE_RINGING:
                changed = True
                self.call_state = CALL_STATE_RINGING
                self.caller_number = clean_caller
                self.call_active = False
                self.auto_answer_cancelled = False
                self.transcript = []
                self._cancel_timer_locked()
                fire_ringing = (self.caller_number, self.auto_answer_delay_sec)

                halted = self.kill_switch_check() if self.kill_switch_check is not None else False
                if self.auto_answer_enabled and not halted:
                    delay = float(self.auto_answer_delay_sec)
                    if delay <= 0:
                        self._answer_timer = threading.Timer(0.05, self._auto_answer_fire, args=(adb_serial,))
                    else:
                        self._answer_timer = threading.Timer(delay, self._auto_answer_fire, args=(adb_serial,))
                    self._answer_timer.daemon = True
                    self._answer_timer.start()

            elif new_state == CALL_STATE_OFFHOOK and prev != CALL_STATE_OFFHOOK:
                changed = True
                self._cancel_timer_locked()
                self.call_state = CALL_STATE_OFFHOOK
                self.caller_number = clean_caller
                self.call_active = True
                self._call_started_at = time.monotonic()
                if prev != CALL_STATE_RINGING:
                    self.transcript = []
                fire_started = (self.caller_number, self.greeting)

            elif new_state == CALL_STATE_IDLE and prev != CALL_STATE_IDLE:
                changed = True
                self._cancel_timer_locked()
                was_active = prev == CALL_STATE_OFFHOOK or self.call_active
                duration = (time.monotonic() - self._call_started_at) if self._call_started_at > 0 else 0.0
                captured_caller = self.caller_number
                captured_transcript = list(self.transcript)
                self.call_state = CALL_STATE_IDLE
                self.call_active = False
                self.auto_answer_cancelled = False
                self.caller_number = ""
                self.transcript = []
                self._call_started_at = 0.0
                if was_active:
                    summary = build_call_summary(captured_caller, captured_transcript, duration_sec=duration)
                    fire_ended = (summary, captured_caller, captured_transcript)

        if fire_ringing is not None and self.on_ringing is not None:
            self.on_ringing(*fire_ringing)
        if fire_started is not None and self.on_call_started is not None:
            self.on_call_started(*fire_started)
        if fire_ended is not None and self.on_call_ended is not None:
            self.on_call_ended(*fire_ended)
        if changed:
            self._emit_status()
        return self.status()

    def feed_hfp_audio_activity(self, is_active: bool, adb_available: bool = False) -> Optional[Dict[str, Any]]:
        """Graceful fallback when ADB isn't attached: detect call start/end from sustained HFP audio."""
        if adb_available:
            return None
        with self._lock:
            if is_active:
                self._hfp_voice_hits += 1
                self._hfp_silence_hits = 0
            else:
                self._hfp_silence_hits += 1
                self._hfp_voice_hits = 0
            hits = self._hfp_voice_hits
            sil = self._hfp_silence_hits
            cur = self.call_state

        if cur == CALL_STATE_IDLE and hits >= 4:
            return self.handle_call_state(CALL_STATE_OFFHOOK, caller="Bluetooth HFP Caller")
        if cur == CALL_STATE_OFFHOOK and sil >= 20:
            return self.handle_call_state(CALL_STATE_IDLE)
        return None

    def reset_on_disconnect(self) -> None:
        """Exit Call Mode, disable auto-answer, and clear any pending countdown when phone disconnects."""
        self.handle_call_state(CALL_STATE_IDLE)
        with self._lock:
            self.auto_answer_enabled = False
            self.auto_answer_cancelled = False
            self._active_adb_serial = None
            self._cancel_timer_locked()
            self._hfp_voice_hits = 0
            self._hfp_silence_hits = 0
        self._emit_status()

    def poll_once(self, adb_serial: Optional[str] = None) -> Optional[Dict[str, Any]]:
        res = poll_adb_call_state(adb_serial=adb_serial)
        if res is None:
            return None
        state, caller = res
        return self.handle_call_state(state, caller=caller, adb_serial=adb_serial)

    def state_label(self) -> str:
        if self.call_state == CALL_STATE_RINGING:
            return "Ringing"
        if self.call_state == CALL_STATE_OFFHOOK:
            return "In Call"
        return "Idle"

    def status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "call_state": self.call_state,
                "call_label": self.state_label(),
                "call_active": self.call_active,
                "caller_number": self.caller_number,
                "auto_answer_enabled": self.auto_answer_enabled,
                "auto_answer_delay_sec": self.auto_answer_delay_sec,
                "auto_answer_cancelled": self.auto_answer_cancelled,
                "greeting": self.greeting,
                "turn_count": len(self.transcript),
            }

    def _emit_status(self) -> None:
        if self.on_status_change is not None:
            try:
                self.on_status_change(self.status())
            except Exception:
                pass


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Android Incoming Call Handler (ADB + HFP fallback)")
    parser.add_argument("--check-only", action="store_true")
    parser.add_argument("--delay", type=int, default=DEFAULT_AUTO_ANSWER_DELAY_SEC)
    args = parser.parse_args(argv)

    handler = CallHandler(auto_answer_delay_sec=args.delay)
    print(f"[CALL-HANDLER] ready delay={handler.auto_answer_delay_sec}s state={handler.state_label()}")
    if args.check_only:
        return 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
