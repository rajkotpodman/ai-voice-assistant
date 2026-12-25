from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

import httpx

_DESTRUCTIVE_CLI_RE = re.compile(
    r"\b(?:format|rmdir|rd|del|erase|shutdown|diskpart|bcdedit|cipher\s+/w|remove-item|rm\s+-rf?)\b",
    re.I,
)
_SEND_MESSAGE_RE = re.compile(
    r"\b(?:send|whatsapp|telegram|email|mail|sms|dm|post|submit|tweet|reply)\b",
    re.I,
)

TOOL_DECLARATIONS: List[Dict[str, Any]] = [
    {
        "name": "read_uia_snapshot",
        "description": "Read visible buttons, text fields, and window title of the active Windows app.",
        "parameters": {
            "type": "object",
            "properties": {
                "max_elements": {"type": "integer", "default": 80},
            },
        },
    },
    {
        "name": "read_browser_dom",
        "description": "DOM Mode (use_dom=True): When Chrome, Edge, Firefox, or Brave is active, extract clean web page links, buttons, inputs, URL, and CAPTCHA/login handoff signals instead of raw pixel coordinates.",
        "parameters": {
            "type": "object",
            "properties": {
                "max_elements": {"type": "integer", "default": 100},
            },
        },
    },
    {
        "name": "capture_screen",
        "description": "On-demand live screenshot vision (max 960x540 JPEG). Call ONLY when UIA text or browser DOM cannot inspect visual/canvas apps (e.g., Paint, MP3/audio editors, video editors, Blender, Word/Excel layout, charts). Do NOT call for ordinary text or voice chat.",
        "parameters": {
            "type": "object",
            "properties": {
                "reason": {"type": "string", "description": "Short reason why visual inspection is needed."},
                "max_width": {"type": "integer", "default": 960},
                "max_height": {"type": "integer", "default": 540},
            },
        },
    },
    {
        "name": "run_saved_skill",
        "description": "Execute a named reusable voice skill saved in logs/skills.json (multi-step L0-L3 workflow).",
        "parameters": {
            "type": "object",
            "properties": {
                "name": {"type": "string"},
            },
            "required": ["name"],
        },
    },
    {
        "name": "remember_fact",
        "description": "Save a user preference, habit, or fact to persistent local SQLite memory.",
        "parameters": {
            "type": "object",
            "properties": {
                "content": {"type": "string"},
                "kind": {"type": "string", "default": "fact"},
                "tags": {"type": "string", "default": ""},
            },
            "required": ["content"],
        },
    },
    {
        "name": "recall_memory",
        "description": "Search persistent local SQLite FTS5 memory for saved facts, preferences, or habits.",
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string"},
            },
            "required": ["query"],
        },
    },
    {
        "name": "add_watcher",
        "description": "Create a proactive background watcher (file_change, build_log, downloads_dir) that alerts the user verbally when triggered.",
        "parameters": {
            "type": "object",
            "properties": {
                "kind": {"type": "string", "enum": ["file_change", "build_log", "downloads_dir"]},
                "target": {"type": "string"},
                "pattern": {"type": "string", "default": ""},
                "message": {"type": "string", "default": ""},
            },
            "required": ["kind", "target"],
        },
    },
    {
        "name": "run_cli_command",
        "description": "L0: Run an OS/CLI command on Windows (destructive/delete commands require verbal confirmation).",
        "parameters": {
            "type": "object",
            "properties": {
                "command": {"type": "string"},
                "explicit_approval": {"type": "boolean", "default": False},
            },
            "required": ["command"],
        },
    },
    {
        "name": "uia_click",
        "description": "L1: Semantic Windows UI Automation click by element_name and optional window_title.",
        "parameters": {
            "type": "object",
            "properties": {
                "element_name": {"type": "string"},
                "window_title": {"type": "string"},
            },
            "required": ["element_name"],
        },
    },
    {
        "name": "press_shortcut",
        "description": "L2: Send a keyboard shortcut (Ctrl, Alt, Shift, Win, Enter, Tab, Esc).",
        "parameters": {
            "type": "object",
            "properties": {
                "keys": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["keys"],
        },
    },
    {
        "name": "unicode_paste",
        "description": "L3: Paste English, Hindi, or Gujarati Unicode text cleanly via Windows clipboard.",
        "parameters": {
            "type": "object",
            "properties": {
                "text": {"type": "string"},
                "is_send_message": {"type": "boolean", "default": False},
            },
            "required": ["text"],
        },
    },
    {
        "name": "raw_click",
        "description": "L4: Raw mouse click fallback at (x, y) only when UIA cannot see a custom/canvas element.",
        "parameters": {
            "type": "object",
            "properties": {
                "x": {"type": "integer"},
                "y": {"type": "integer"},
                "right_button": {"type": "boolean", "default": False},
                "double_click": {"type": "boolean", "default": False},
            },
            "required": ["x", "y"],
        },
    },
]


def requires_verbal_confirmation(tool_name: str, args: Dict[str, Any]) -> Optional[str]:
    """Return a verbal confirmation question if the action is destructive, deletes files, or sends a message."""
    if tool_name == "run_cli_command":
        cmd = str(args.get("command", "")).strip()
        if _DESTRUCTIVE_CLI_RE.search(cmd):
            return f"Are you sure you want me to run this command: '{cmd}'? Please say yes to confirm."
    if tool_name == "uia_click":
        target = f"{args.get('window_title', '')} {args.get('element_name', '')}"
        if _SEND_MESSAGE_RE.search(target) or re.search(r"\b(?:delete|remove|trash|erase)\b", target, re.I):
            return f"Should I click '{args.get('element_name')}' to send or delete? Please confirm verbally."
    if tool_name == "unicode_paste" and bool(args.get("is_send_message")):
        preview = str(args.get("text", ""))[:40]
        return f"Should I paste and send the message '{preview}'? Please confirm verbally."
    if tool_name == "fs_move" and bool(args.get("overwrite")):
        dst = Path(str(args.get("dst", "")).strip()).name or str(args.get("dst", ""))
        return f"'{dst}' may already exist. Should I overwrite it? Please confirm verbally."
    if tool_name == "press_shortcut":
        keys = [str(k).upper() for k in (args.get("keys") or [])]
        if "DELETE" in keys or ("CTRL" in keys and "ENTER" in keys and bool(args.get("is_send_message"))):
            return f"Should I press {'+'.join(keys)}? Please confirm verbally."
    return None


class PCActionBridge:
    """Forwards AI tool calls to the Rust desktop-app PC Robot bridge with verbal confirmation & audit logging."""

    def __init__(
        self,
        bridge_url: str = "http://127.0.0.1:9420",
        logs_dir: Optional[Path] = None,
    ) -> None:
        self.bridge_url = bridge_url.rstrip("/")
        self.logs_dir = logs_dir or (Path(__file__).resolve().parents[2] / "logs")

    def _audit(self, level: str, target: str, success: bool, detail: str) -> None:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        entry = {
            "timestamp_utc": datetime.now(timezone.utc).isoformat(),
            "level": level,
            "target": target,
            "success": success,
            "detail": detail,
            "source": "ai_brain",
        }
        log_file = self.logs_dir / "actions.jsonl"
        with log_file.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")

    def check_bridge_health(self, timeout: float = 2.0) -> Dict[str, Any]:
        """Probe GET /health on the localhost PC Robot HTTP bridge without crashing if offline."""
        try:
            with httpx.Client(timeout=timeout) as client:
                resp = client.get(f"{self.bridge_url}/health")
                resp.raise_for_status()
                data = resp.json()
            return {"ok": True, **data}
        except Exception as exc:
            return {"ok": False, "error": str(exc), "bridge_url": self.bridge_url}

    def read_uia_summary(self, max_elements: int = 80, timeout: float = 2.5) -> str:
        """Fetch active window UIA snapshot as compact prompt context (returns '' if bridge offline)."""
        try:
            with httpx.Client(timeout=timeout) as client:
                resp = client.get(
                    f"{self.bridge_url}/uia",
                    params={"max_elements": max(1, min(int(max_elements), 300))},
                )
                resp.raise_for_status()
                snap = resp.json()
        except Exception:
            return ""

        title = str(snap.get("window_title") or "").strip()
        elements = snap.get("elements") or []
        lines: List[str] = []
        if title:
            lines.append(f"Window: {title}")
        for el in elements[:40]:
            if not isinstance(el, dict):
                continue
            name = str(el.get("name") or "").strip()
            role = str(el.get("control_type") or "").strip()
            if name:
                lines.append(f"- [{role or 'Element'}] {name}")
        return "\n".join(lines)

    def read_browser_dom(self, max_elements: int = 100, timeout: float = 3.5) -> Dict[str, Any]:
        """Call GET /dom on the PC Robot bridge to extract clean web links, buttons, inputs & handoff status."""
        try:
            with httpx.Client(timeout=timeout) as client:
                resp = client.get(
                    f"{self.bridge_url}/dom",
                    params={"max_elements": max(1, min(int(max_elements), 250))},
                )
                resp.raise_for_status()
                return {"status": "ok", "dom": resp.json()}
        except Exception as exc:
            return {"status": "error", "error": str(exc)}

    def capture_screen(
        self,
        max_width: int = 960,
        max_height: int = 540,
        quality: int = 75,
        timeout: float = 5.0,
    ) -> Dict[str, Any]:
        """Call GET /screen on the PC Robot bridge for an on-demand max 960x540 JPEG screenshot."""
        w = max(160, min(int(max_width), 960))
        h = max(90, min(int(max_height), 540))
        q = max(30, min(int(quality), 92))
        try:
            with httpx.Client(timeout=timeout) as client:
                resp = client.get(
                    f"{self.bridge_url}/screen",
                    params={"max_width": w, "max_height": h, "quality": q},
                )
                resp.raise_for_status()
                data = resp.json()
            mime_type = str(data.get("mime_type") or "image/jpeg")
            image_b64 = str(data.get("image_base64") or "").strip()
            data_url = str(data.get("data_url") or "").strip()
            if not data_url and image_b64:
                data_url = f"data:{mime_type};base64,{image_b64}"
            if not data_url:
                return {"status": "error", "error": "Bridge /screen returned empty image payload."}
            return {
                "status": "ok",
                "mime_type": mime_type,
                "width": int(data.get("width") or w),
                "height": int(data.get("height") or h),
                "size_bytes": int(data.get("size_bytes") or 0),
                "image_base64": image_b64,
                "data_url": data_url,
                "source": "pc_robot_bridge",
            }
        except Exception as exc:
            return {"status": "error", "error": str(exc)}

    def get_takeover_status(self, timeout: float = 1.5) -> Dict[str, Any]:
        try:
            with httpx.Client(timeout=timeout) as client:
                resp = client.get(f"{self.bridge_url}/takeover")
                resp.raise_for_status()
                return {"status": "ok", **resp.json()}
        except Exception as exc:
            return {"status": "error", "error": str(exc)}

    def reset_takeover(self, timeout: float = 1.5) -> Dict[str, Any]:
        try:
            with httpx.Client(timeout=timeout) as client:
                resp = client.post(f"{self.bridge_url}/takeover", json={"mode": "reset"})
                resp.raise_for_status()
                return {"status": "ok", **resp.json()}
        except Exception as exc:
            return {"status": "error", "error": str(exc)}

    def execute_action_request(self, action_payload: Dict[str, Any]) -> Dict[str, Any]:
        """Dispatch a raw L0-L3 ActionRequest dictionary (used by saved voice skills)."""
        try:
            with httpx.Client(timeout=15.0) as client:
                resp = client.post(f"{self.bridge_url}/action", json=action_payload)
                if resp.status_code == 423:
                    return {"status": "USER_CONTROL", "user_override": True, "error": "USER_CONTROL"}
                resp.raise_for_status()
                return {"status": "ok", "result": resp.json()}
        except httpx.HTTPStatusError as exc:
            detail = exc.response.text[:300] if exc.response is not None else str(exc)
            return {
                "status": "USER_CONTROL" if exc.response is not None and exc.response.status_code == 423 else "error",
                "error": detail,
            }
        except Exception as exc:
            return {"status": "error", "error": str(exc)}

    def execute_tool(
        self,
        tool_name: str,
        args: Dict[str, Any],
        confirmed: bool = False,
    ) -> Dict[str, Any]:
        """Execute a tool call on the Rust PC Robot bridge, enforcing verbal confirmation & USER_CONTROL."""
        if tool_name == "read_browser_dom":
            res = self.read_browser_dom(int(args.get("max_elements", 100)))
            self._audit("read_browser_dom", "active_browser", res.get("status") == "ok", "DOM Mode extraction")
            return res

        if tool_name == "capture_screen":
            reason = str(args.get("reason") or "on-demand visual inspection")[:120]
            res = self.capture_screen(
                max_width=int(args.get("max_width", 960)),
                max_height=int(args.get("max_height", 540)),
            )
            detail = (
                f"{reason} ({res.get('width')}x{res.get('height')}, {res.get('size_bytes')}B)"
                if res.get("status") == "ok"
                else str(res.get("error") or "capture failed")
            )
            self._audit("capture_screen", "active_screen", res.get("status") == "ok", detail)
            return res

        prompt = requires_verbal_confirmation(tool_name, args)
        if prompt and not confirmed:
            self._audit("GUARD", tool_name, False, f"Awaiting verbal confirmation: {prompt}")
            return {
                "status": "needs_verbal_confirmation",
                "tool": tool_name,
                "prompt": prompt,
            }

        try:
            with httpx.Client(timeout=15.0) as client:
                if tool_name == "read_uia_snapshot":
                    max_el = max(1, min(int(args.get("max_elements", 80)), 300))
                    resp = client.get(
                        f"{self.bridge_url}/uia",
                        params={"max_elements": max_el},
                    )
                else:
                    payload = self._to_rust_payload(tool_name, args, confirmed=confirmed)
                    resp = client.post(f"{self.bridge_url}/action", json=payload)

                if resp.status_code == 423:
                    self._audit(tool_name, str(args)[:120], False, "USER_CONTROL override")
                    return {
                        "status": "USER_CONTROL",
                        "user_override": True,
                        "error": "USER_CONTROL: paused because you moved the mouse or pressed a key.",
                    }

                resp.raise_for_status()
                data = resp.json()
            self._audit(tool_name, str(args)[:120], True, "Dispatched to Rust pc_robot")
            return {"status": "ok", "result": data}
        except httpx.HTTPStatusError as exc:
            detail = exc.response.text[:300] if exc.response is not None else str(exc)
            self._audit(tool_name, str(args)[:120], False, detail)
            status = "USER_CONTROL" if exc.response is not None and exc.response.status_code == 423 else "error"
            return {"status": status, "error": detail, "http_status": exc.response.status_code if exc.response is not None else None}
        except Exception as exc:
            self._audit(tool_name, str(args)[:120], False, str(exc))
            return {"status": "error", "error": str(exc)}

    @staticmethod
    def _to_rust_payload(tool_name: str, args: Dict[str, Any], confirmed: bool) -> Dict[str, Any]:
        if tool_name == "read_uia_snapshot":
            return {"max_elements": int(args.get("max_elements", 80))}
        if tool_name == "run_cli_command":
            return {
                "kind": "cli_command",
                "command": str(args.get("command", "")),
                "explicit_approval": bool(confirmed or args.get("explicit_approval", False)),
            }
        if tool_name == "uia_click":
            return {
                "kind": "uia_click",
                "element_name": str(args.get("element_name", "")),
                "window_title": args.get("window_title"),
            }
        if tool_name == "press_shortcut":
            return {
                "kind": "shortcut",
                "keys": list(args.get("keys") or []),
            }
        if tool_name == "unicode_paste":
            return {
                "kind": "unicode_paste",
                "text": str(args.get("text", "")),
            }
        if tool_name == "raw_click":
            return {
                "kind": "raw_click",
                "x": int(args.get("x", 0)),
                "y": int(args.get("y", 0)),
                "right_button": bool(args.get("right_button", False)),
                "double_click": bool(args.get("double_click", False)),
            }
        raise ValueError(f"Unknown PC Robot tool: {tool_name}")
