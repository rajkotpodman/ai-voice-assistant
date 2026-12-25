from __future__ import annotations

import json
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional


class BackgroundWatcherManager:
    """Proactive event-driven background watchers (builds, failed downloads, file changes, window titles)."""

    def __init__(
        self,
        on_event: Optional[Callable[[Dict[str, Any]], None]] = None,
        logs_dir: Optional[Path] = None,
        poll_interval_secs: float = 2.5,
    ) -> None:
        self.on_event = on_event
        self.logs_dir = logs_dir or (Path(__file__).resolve().parents[2] / "logs")
        self.watchers_path = self.logs_dir / "watchers.json"
        self.poll_interval_secs = max(0.5, float(poll_interval_secs))
        self._watchers: List[Dict[str, Any]] = self._load()
        self._snapshots: Dict[str, Any] = {}
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None

    def _load(self) -> List[Dict[str, Any]]:
        if not self.watchers_path.exists():
            return []
        try:
            data = json.loads(self.watchers_path.read_text(encoding="utf-8"))
            return data if isinstance(data, list) else []
        except Exception:
            return []

    def _save(self) -> None:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.watchers_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(self._watchers, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp.replace(self.watchers_path)

    def list_watchers(self) -> List[Dict[str, Any]]:
        with self._lock:
            return list(self._watchers)

    def add_watcher(
        self,
        kind: str,
        target: str,
        message: str = "",
        pattern: str = "",
    ) -> Dict[str, Any]:
        allowed = {"file_change", "build_log", "downloads_dir"}
        if kind not in allowed:
            raise ValueError(f"Watcher kind must be one of {sorted(allowed)}")
        watcher: Dict[str, Any] = {
            "id": uuid.uuid4().hex[:10],
            "kind": kind,
            "target": target.strip(),
            "pattern": pattern.strip(),
            "message": message.strip() or f"Watcher triggered for {target.strip()}",
            "enabled": True,
            "triggered_count": 0,
            "created_at_utc": datetime.now(timezone.utc).isoformat(),
            "last_triggered_utc": None,
        }
        with self._lock:
            self._watchers.append(watcher)
            self._save()
        return watcher

    def remove_watcher(self, watcher_id: str) -> bool:
        with self._lock:
            before = len(self._watchers)
            self._watchers = [w for w in self._watchers if w.get("id") != watcher_id]
            self._snapshots.pop(watcher_id, None)
            if len(self._watchers) != before:
                self._save()
                return True
        return False

    def start(self) -> None:
        if self._thread is not None and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(
            target=self._run_loop,
            name="ai-brain-watchers",
            daemon=True,
        )
        self._thread.start()

    def stop(self) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=2.0)

    def check_once(self) -> List[Dict[str, Any]]:
        events: List[Dict[str, Any]] = []
        with self._lock:
            active = [w for w in self._watchers if w.get("enabled")]

        for w in active:
            ev = self._evaluate_watcher(w)
            if ev is not None:
                events.append(ev)
                with self._lock:
                    for item in self._watchers:
                        if item.get("id") == w["id"]:
                            item["triggered_count"] = int(item.get("triggered_count") or 0) + 1
                            item["last_triggered_utc"] = ev["timestamp_utc"]
                    self._save()
                if self.on_event is not None:
                    try:
                        self.on_event(ev)
                    except Exception:
                        pass
        return events

    def _evaluate_watcher(self, w: Dict[str, Any]) -> Optional[Dict[str, Any]]:
        wid = str(w["id"])
        kind = str(w["kind"])
        target = Path(str(w["target"])).expanduser()
        now = datetime.now(timezone.utc).isoformat()

        if kind == "file_change":
            if not target.exists():
                return None
            mtime = target.stat().st_mtime
            prev = self._snapshots.get(wid)
            self._snapshots[wid] = mtime
            if prev is not None and mtime != prev:
                return {
                    "watcher_id": wid,
                    "kind": kind,
                    "target": str(target),
                    "message": f"{w['message']} ({target.name} updated)",
                    "timestamp_utc": now,
                }
            return None

        if kind == "build_log":
            if not target.exists() or not target.is_file():
                return None
            size = target.stat().st_size
            prev_size = int(self._snapshots.get(wid) or 0)
            self._snapshots[wid] = size
            if size <= prev_size:
                return None
            try:
                with target.open("r", encoding="utf-8", errors="ignore") as fh:
                    fh.seek(max(0, prev_size))
                    chunk = fh.read(16384)
            except OSError:
                return None
            needle = (w.get("pattern") or "build succeeded|build failed|error").lower()
            tokens = [t.strip() for t in needle.split("|") if t.strip()]
            low_chunk = chunk.lower()
            hit = next((tok for tok in tokens if tok in low_chunk), None)
            if hit:
                return {
                    "watcher_id": wid,
                    "kind": kind,
                    "target": str(target),
                    "matched": hit,
                    "message": f"{w['message']} (matched '{hit}' in {target.name})",
                    "timestamp_utc": now,
                }
            return None

        if kind == "downloads_dir":
            if not target.exists() or not target.is_dir():
                return None
            partials = sorted(
                p.name for p in target.iterdir() if p.suffix.lower() in (".crdownload", ".part", ".tmp")
            )
            prev_partials = set(self._snapshots.get(wid) or [])
            self._snapshots[wid] = partials
            # Alert when a partial download vanishes without matching final file or stays stuck
            disappeared = [name for name in prev_partials if name not in partials]
            for name in disappeared:
                final_name = name.rsplit(".", 1)[0]
                if not (target / final_name).exists():
                    return {
                        "watcher_id": wid,
                        "kind": kind,
                        "target": str(target),
                        "message": f"Download may have failed or been cancelled: {final_name}",
                        "timestamp_utc": now,
                    }
            return None

        return None

    def _run_loop(self) -> None:
        while not self._stop.is_set():
            self.check_once()
            self._stop.wait(self.poll_interval_secs)
