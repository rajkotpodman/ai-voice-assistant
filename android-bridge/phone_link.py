from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Literal, Optional, Tuple

PhoneMode = Literal["bluetooth", "cable", "ask"]
PHONE_MODES: Tuple[str, ...] = ("bluetooth", "cable", "ask")
DEFAULT_POLL_INTERVAL_SEC = 2.0
DEFAULT_AUTO_ANSWER_DELAY_SEC = 2

_BT_HFP_RE = re.compile(r"(hands[- ]?free|hfp|ag\s+audio|bthhf|bluetooth)", re.I)
_VB_CABLE_RE = re.compile(r"(cable\s+(?:input|output)|vb[- ]?audio)", re.I)
_USB_PHONE_RE = re.compile(r"(android|usb\s+audio|phone|pixel|samsung|oneplus|xiaomi|redmi|realme|oppo|vivo)", re.I)


def normalize_phone_mode(value: Any, fallback: PhoneMode = "bluetooth") -> PhoneMode:
    cleaned = str(value or "").strip().lower()
    if cleaned in PHONE_MODES:
        return cleaned  # type: ignore[return-value]
    return fallback


def clamp_answer_delay(value: Any, default: int = DEFAULT_AUTO_ANSWER_DELAY_SEC) -> int:
    try:
        num = int(round(float(value)))
    except (TypeError, ValueError):
        return default
    return max(0, min(15, num))


def parse_adb_devices(output: str) -> List[str]:
    """Return online ADB device serials from `adb devices` output."""
    serials: List[str] = []
    for raw_line in (output or "").splitlines():
        line = raw_line.strip()
        if not line or line.lower().startswith("list of devices"):
            continue
        parts = line.split()
        if len(parts) >= 2 and parts[1].lower() == "device":
            serials.append(parts[0])
    return serials


def _is_usb_serial(serial: str) -> bool:
    """Heuristic: TCP/IP wireless debugging serials contain host:port or _adb-tls-connect."""
    lower = serial.lower()
    if ":" in serial or "_adb-tls" in lower:
        return False
    return True


def detect_adb_devices(timeout: float = 2.0) -> Tuple[bool, List[str]]:
    """Probe `adb devices` safely with a fixed argv list (no shell=True)."""
    adb = shutil.which("adb")
    if not adb:
        return False, []
    try:
        proc = subprocess.run(
            [adb, "devices"],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
        if proc.returncode != 0:
            return True, []
        return True, parse_adb_devices(proc.stdout)
    except Exception:
        return True, []


def detect_audio_endpoints() -> Dict[str, Any]:
    """Detect Windows Bluetooth Hands-Free (HFP), VB-Cable, and USB audio endpoints with low CPU."""
    bt_devices: List[str] = []
    vb_cable_in: Optional[str] = None
    vb_cable_out: Optional[str] = None
    usb_devices: List[str] = []

    try:
        import sounddevice as sd  # type: ignore[import-not-found]

        for idx, dev in enumerate(sd.query_devices()):
            name = str(dev.get("name") or "").strip()
            if not name:
                continue
            max_in = int(dev.get("max_input_channels") or 0)
            max_out = int(dev.get("max_output_channels") or 0)
            label = f"{name} (#{idx})"
            if _VB_CABLE_RE.search(name):
                if "input" in name.lower() and max_out > 0 and vb_cable_in is None:
                    vb_cable_in = label
                elif "output" in name.lower() and max_in > 0 and vb_cable_out is None:
                    vb_cable_out = label
            elif _BT_HFP_RE.search(name):
                if name not in bt_devices:
                    bt_devices.append(name)
            elif _USB_PHONE_RE.search(name):
                if name not in usb_devices:
                    usb_devices.append(name)
    except Exception:
        # Lightweight Windows fallback if sounddevice is not installed yet
        if sys.platform == "win32":
            try:
                proc = subprocess.run(
                    [
                        "powershell",
                        "-NoProfile",
                        "-NonInteractive",
                        "-Command",
                        "Get-PnpDevice -Class AudioEndpoint,Bluetooth -Status OK -ErrorAction SilentlyContinue "
                        "| Select-Object -ExpandProperty FriendlyName",
                    ],
                    capture_output=True,
                    text=True,
                    timeout=2.5,
                    check=False,
                )
                if proc.returncode == 0:
                    for raw in proc.stdout.splitlines():
                        name = raw.strip()
                        if not name:
                            continue
                        if _VB_CABLE_RE.search(name):
                            if "input" in name.lower() and vb_cable_in is None:
                                vb_cable_in = name
                            elif "output" in name.lower() and vb_cable_out is None:
                                vb_cable_out = name
                        elif _BT_HFP_RE.search(name):
                            if name not in bt_devices:
                                bt_devices.append(name)
                        elif _USB_PHONE_RE.search(name):
                            if name not in usb_devices:
                                usb_devices.append(name)
            except Exception:
                pass

    return {
        "bt_devices": bt_devices,
        "vb_cable_input": vb_cable_in,
        "vb_cable_output": vb_cable_out,
        "vb_cable_present": bool(vb_cable_in or vb_cable_out),
        "usb_devices": usb_devices,
    }


def classify_phone_connection(
    bt_devices: List[str],
    usb_devices: List[str],
    adb_serials: List[str],
    preferred_mode: PhoneMode = "bluetooth",
) -> Tuple[str, str, Optional[str]]:
    """Apply connection priority:

    Priority 1: Bluetooth Hands-Free (HFP) when available (default).
    Priority 2: USB Cable ADB / USB audio fallback.
    If preferred_mode == "cable", check Cable first and still report Bluetooth as fallback.
    """
    usb_serials = [s for s in adb_serials if _is_usb_serial(s)]
    any_adb = adb_serials[0] if adb_serials else None
    usb_serial = usb_serials[0] if usb_serials else None

    def _pick_bt() -> Optional[Tuple[str, str, Optional[str]]]:
        if bt_devices:
            return "bluetooth", bt_devices[0], any_adb
        return None

    def _pick_cable() -> Optional[Tuple[str, str, Optional[str]]]:
        if usb_serial:
            return "cable", f"Android USB ({usb_serial})", usb_serial
        if usb_devices:
            return "cable", usb_devices[0], any_adb
        return None

    if preferred_mode == "cable":
        picked = _pick_cable() or _pick_bt()
    else:
        picked = _pick_bt() or _pick_cable()

    return picked if picked is not None else ("none", "", any_adb)


@dataclass
class PhoneDeviceSnapshot:
    connected: bool = False
    transport: str = "none"  # "none" | "bluetooth" | "cable"
    device_name: str = ""
    adb_serial: Optional[str] = None
    adb_available: bool = False
    vb_cable_present: bool = False
    vb_cable_input: Optional[str] = None
    vb_cable_output: Optional[str] = None
    audio_route: str = ""
    scrcpy_available: bool = False
    scrcpy_running: bool = False
    checked_at: float = field(default_factory=time.time)

    def connection_label(self) -> str:
        if not self.connected:
            return "Disconnected"
        if self.transport == "bluetooth":
            return "Bluetooth Connected"
        if self.transport == "cable":
            return "Cable Connected"
        return "Connected"

    def connect_prompt(self) -> str:
        via = "Bluetooth" if self.transport == "bluetooth" else "Cable"
        return f"Your phone is connected via {via}. Should I enable auto-answer Call Mode?"

    def to_dict(self) -> Dict[str, Any]:
        return {
            "connected": self.connected,
            "transport": self.transport,
            "label": self.connection_label(),
            "device_name": self.device_name,
            "adb_serial": self.adb_serial,
            "adb_available": self.adb_available,
            "vb_cable_present": self.vb_cable_present,
            "audio_route": self.audio_route,
            "scrcpy_available": self.scrcpy_available,
            "scrcpy_running": self.scrcpy_running,
        }


class AudioRouteManager:
    """Safely switches to VB-Cable or Bluetooth HFP during Call Mode and restores PC defaults on disconnect."""

    def __init__(self) -> None:
        self._saved_default: Any = None
        self._active_route: str = ""

    @property
    def active_route(self) -> str:
        return self._active_route

    def configure_for_phone(self, snapshot: PhoneDeviceSnapshot) -> str:
        if snapshot.vb_cable_present:
            route = "VB-Cable (CABLE Input / CABLE Output)"
        elif snapshot.transport == "bluetooth" and snapshot.device_name:
            route = f"Bluetooth HFP ({snapshot.device_name})"
        elif snapshot.transport == "cable" and snapshot.device_name:
            route = f"USB / Phone Audio ({snapshot.device_name})"
        else:
            return ""

        try:
            import sounddevice as sd  # type: ignore[import-not-found]

            if self._saved_default is None:
                self._saved_default = tuple(sd.default.device)
            target_in: Optional[int] = None
            target_out: Optional[int] = None
            for idx, dev in enumerate(sd.query_devices()):
                name = str(dev.get("name") or "")
                max_in = int(dev.get("max_input_channels") or 0)
                max_out = int(dev.get("max_output_channels") or 0)
                if snapshot.vb_cable_present and _VB_CABLE_RE.search(name):
                    if "output" in name.lower() and max_in > 0 and target_in is None:
                        target_in = idx
                    if "input" in name.lower() and max_out > 0 and target_out is None:
                        target_out = idx
                elif snapshot.transport == "bluetooth" and _BT_HFP_RE.search(name):
                    if max_in > 0 and target_in is None:
                        target_in = idx
                    if max_out > 0 and target_out is None:
                        target_out = idx
            if target_in is not None or target_out is not None:
                cur_in, cur_out = self._saved_default
                sd.default.device = (
                    target_in if target_in is not None else cur_in,
                    target_out if target_out is not None else cur_out,
                )
        except Exception:
            pass

        self._active_route = route
        return route

    def restore_pc_defaults(self) -> None:
        if self._saved_default is not None:
            try:
                import sounddevice as sd  # type: ignore[import-not-found]

                sd.default.device = self._saved_default
            except Exception:
                pass
            self._saved_default = None
        self._active_route = ""


class ScrcpyController:
    """Completely optional scrcpy launcher (off by default, never blocks call answering)."""

    def __init__(self) -> None:
        self._proc: Optional[subprocess.Popen[Any]] = None

    @staticmethod
    def is_available() -> bool:
        return shutil.which("scrcpy") is not None

    def is_running(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    def start(self, adb_serial: Optional[str] = None) -> bool:
        if self.is_running():
            return True
        exe = shutil.which("scrcpy")
        if not exe:
            return False
        cmd = [exe, "--no-audio", "--window-title", "Phone Link"]
        if adb_serial:
            cmd.extend(["-s", adb_serial])
        try:
            self._proc = subprocess.Popen(
                cmd,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return True
        except Exception:
            self._proc = None
            return False

    def stop(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None or proc.poll() is not None:
            return
        try:
            proc.terminate()
            proc.wait(timeout=1.0)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass


class PhoneLinkMonitor:
    """Low-CPU (~2s poll) Bluetooth-first / Cable-fallback Android phone detector with safe cleanup."""

    def __init__(
        self,
        auto_connect_phone: bool = True,
        preferred_phone_mode: PhoneMode = "bluetooth",
        use_scrcpy: bool = False,
        poll_interval_sec: float = DEFAULT_POLL_INTERVAL_SEC,
        on_connect: Optional[Callable[[PhoneDeviceSnapshot, str, bool], None]] = None,
        on_disconnect: Optional[Callable[[PhoneDeviceSnapshot], None]] = None,
        on_status_change: Optional[Callable[[Dict[str, Any]], None]] = None,
    ) -> None:
        self.auto_connect_phone = bool(auto_connect_phone)
        self.preferred_phone_mode: PhoneMode = normalize_phone_mode(preferred_phone_mode)
        self.use_scrcpy = bool(use_scrcpy)
        self.poll_interval_sec = max(1.0, float(poll_interval_sec))

        self.on_connect = on_connect
        self.on_disconnect = on_disconnect
        self.on_status_change = on_status_change

        self.audio_router = AudioRouteManager()
        self.scrcpy = ScrcpyController()
        self.snapshot = PhoneDeviceSnapshot(scrcpy_available=self.scrcpy.is_available())
        self.prompt_pending: bool = False
        self.last_prompt: str = ""

        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def set_preferences(
        self,
        auto_connect_phone: Optional[bool] = None,
        preferred_phone_mode: Optional[str] = None,
        use_scrcpy: Optional[bool] = None,
    ) -> Dict[str, Any]:
        with self._lock:
            if auto_connect_phone is not None:
                self.auto_connect_phone = bool(auto_connect_phone)
            if preferred_phone_mode is not None:
                self.preferred_phone_mode = normalize_phone_mode(preferred_phone_mode, self.preferred_phone_mode)
            if use_scrcpy is not None:
                self.use_scrcpy = bool(use_scrcpy)
                if not self.use_scrcpy:
                    self.scrcpy.stop()
                elif self.snapshot.connected:
                    self.scrcpy.start(self.snapshot.adb_serial)
        self._emit_status()
        return self.status()

    def probe_once(self) -> PhoneDeviceSnapshot:
        audio = detect_audio_endpoints()
        adb_available, adb_serials = detect_adb_devices()
        transport, dev_name, adb_serial = classify_phone_connection(
            bt_devices=audio["bt_devices"],
            usb_devices=audio["usb_devices"],
            adb_serials=adb_serials,
            preferred_mode=self.preferred_phone_mode,
        )
        next_snap = PhoneDeviceSnapshot(
            connected=(transport != "none"),
            transport=transport,
            device_name=dev_name,
            adb_serial=adb_serial,
            adb_available=adb_available,
            vb_cable_present=bool(audio["vb_cable_present"]),
            vb_cable_input=audio["vb_cable_input"],
            vb_cable_output=audio["vb_cable_output"],
            scrcpy_available=self.scrcpy.is_available(),
            scrcpy_running=self.scrcpy.is_running(),
        )
        return self.evaluate_snapshot(next_snap)

    def evaluate_snapshot(self, next_snap: PhoneDeviceSnapshot) -> PhoneDeviceSnapshot:
        """Apply state transitions deterministically (safe for both real polling and unit tests)."""
        connect_event: Optional[Tuple[PhoneDeviceSnapshot, str, bool]] = None
        disconnect_event: Optional[PhoneDeviceSnapshot] = None
        changed = False

        with self._lock:
            prev = self.snapshot
            if next_snap.connected and (not prev.connected or next_snap.transport != prev.transport):
                changed = True
                if self.auto_connect_phone:
                    route = self.audio_router.configure_for_phone(next_snap)
                    next_snap.audio_route = route
                if self.use_scrcpy and next_snap.adb_serial:
                    self.scrcpy.start(next_snap.adb_serial)
                    next_snap.scrcpy_running = self.scrcpy.is_running()
                prompt = next_snap.connect_prompt()
                auto_configure = self.auto_connect_phone and self.preferred_phone_mode != "ask"
                self.prompt_pending = not auto_configure
                self.last_prompt = prompt
                self.snapshot = next_snap
                connect_event = (next_snap, prompt, auto_configure)
            elif not next_snap.connected and prev.connected:
                changed = True
                self.prompt_pending = False
                self.last_prompt = ""
                self.scrcpy.stop()
                self.audio_router.restore_pc_defaults()
                next_snap.audio_route = ""
                next_snap.scrcpy_running = False
                self.snapshot = next_snap
                disconnect_event = prev
            else:
                # Keep active route & scrcpy state synced without churning callbacks
                next_snap.audio_route = prev.audio_route if next_snap.connected else ""
                next_snap.scrcpy_running = self.scrcpy.is_running()
                if (
                    next_snap.connected != prev.connected
                    or next_snap.transport != prev.transport
                    or next_snap.adb_serial != prev.adb_serial
                    or next_snap.scrcpy_running != prev.scrcpy_running
                ):
                    changed = True
                self.snapshot = next_snap

        if connect_event is not None and self.on_connect is not None:
            self.on_connect(*connect_event)
        if disconnect_event is not None and self.on_disconnect is not None:
            self.on_disconnect(disconnect_event)
        if changed:
            self._emit_status()
        return next_snap

    def clear_prompt(self) -> None:
        with self._lock:
            self.prompt_pending = False
            self.last_prompt = ""
        self._emit_status()

    def status(self) -> Dict[str, Any]:
        with self._lock:
            snap = self.snapshot.to_dict()
            return {
                **snap,
                "auto_connect_phone": self.auto_connect_phone,
                "preferred_phone_mode": self.preferred_phone_mode,
                "use_scrcpy": self.use_scrcpy,
                "prompt_pending": self.prompt_pending,
                "last_prompt": self.last_prompt,
            }

    def _emit_status(self) -> None:
        if self.on_status_change is not None:
            try:
                self.on_status_change(self.status())
            except Exception:
                pass

    def _loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.probe_once()
            except Exception:
                pass
            self._stop_event.wait(timeout=self.poll_interval_sec)

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop_event.clear()
        self._thread = threading.Thread(target=self._loop, daemon=True, name="phone-link-monitor")
        self._thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None
        self.scrcpy.stop()
        self.audio_router.restore_pc_defaults()


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Android Phone Link Auto-Detector (Bluetooth First + Cable Fallback)")
    parser.add_argument("--check-only", action="store_true", help="Run one detection pass and exit")
    parser.add_argument("--mode", default="bluetooth", choices=PHONE_MODES)
    parser.add_argument("--use-scrcpy", action="store_true")
    args = parser.parse_args(argv)

    monitor = PhoneLinkMonitor(
        preferred_phone_mode=args.mode,
        use_scrcpy=bool(args.use_scrcpy),
    )
    snap = monitor.probe_once()
    print(f"[PHONE-LINK] {snap.connection_label()} | transport={snap.transport} | vb_cable={snap.vb_cable_present}")
    if args.check_only:
        return 0
    monitor.start()
    try:
        while True:
            time.sleep(1.0)
    except KeyboardInterrupt:
        monitor.stop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
