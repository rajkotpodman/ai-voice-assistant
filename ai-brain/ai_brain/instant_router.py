from __future__ import annotations

import re
import time
from typing import Any, Dict, List, Optional, Tuple

from ai_brain.skills_store import SkillsStore

# Dual-Brain Instant Router (<50ms local matcher).
# Matches simple single-step commands (English, Hindi, Gujarati) and saved skills
# without burning a Groq API round-trip. Complex multi-step commands return None.

_APP_MAP: Dict[str, Tuple[str, str]] = {
    "chrome": ("start chrome", "Opening Google Chrome."),
    "google chrome": ("start chrome", "Opening Google Chrome."),
    "edge": ("start msedge", "Opening Microsoft Edge."),
    "microsoft edge": ("start msedge", "Opening Microsoft Edge."),
    "notepad": ("start notepad", "Opening Notepad."),
    "calculator": ("start calc", "Opening Calculator."),
    "calc": ("start calc", "Opening Calculator."),
    "explorer": ("start explorer", "Opening File Explorer."),
    "file explorer": ("start explorer", "Opening File Explorer."),
    "files": ("start explorer", "Opening File Explorer."),
    "terminal": ("start wt", "Opening Windows Terminal."),
    "cmd": ("start cmd", "Opening Command Prompt."),
    "powershell": ("start powershell", "Opening PowerShell."),
    "vscode": ("start code", "Opening VS Code."),
    "vs code": ("start code", "Opening VS Code."),
    "settings": ("start ms-settings:", "Opening Windows Settings."),
    "task manager": ("start taskmgr", "Opening Task Manager."),
}

_SHORTCUT_RULES: List[Tuple[re.Pattern[str], List[str], str]] = [
    (
        re.compile(r"^(?:volume\s+up|increase\s+volume|louder|turn\s+up(?:\s+the)?\s+volume|awaz\s+badhao|awaaz\s+badhao|અવાજ\s+વધારો)$", re.I),
        ["VOLUME_UP"],
        "Volume turned up.",
    ),
    (
        re.compile(r"^(?:volume\s+down|decrease\s+volume|quieter|lower\s+volume|turn\s+down(?:\s+the)?\s+volume|awaz\s+kam\s+karo|awaaz\s+kam\s+karo|અવાજ\s+ઓછો\s+કરો)$", re.I),
        ["VOLUME_DOWN"],
        "Volume turned down.",
    ),
    (
        re.compile(r"^(?:mute|unmute|toggle\s+mute|silence|awaz\s+band\s+karo|મ્યૂટ\s+કરો)$", re.I),
        ["VOLUME_MUTE"],
        "Audio mute toggled.",
    ),
    (
        re.compile(r"^(?:pause|play|resume|pause\s+music|play\s+music|pause\s+video|play\s+video|roko|chalu\s+karo)$", re.I),
        ["MEDIA_PLAY_PAUSE"],
        "Toggled play/pause.",
    ),
    (
        re.compile(r"^(?:next\s+track|next\s+song|skip\s+song|agla\s+gana)$", re.I),
        ["MEDIA_NEXT_TRACK"],
        "Skipped to next track.",
    ),
    (
        re.compile(r"^(?:previous\s+track|previous\s+song|prev\s+song|pichla\s+gana)$", re.I),
        ["MEDIA_PREV_TRACK"],
        "Went back to previous track.",
    ),
    (
        re.compile(r"^(?:new\s+tab|open\s+new\s+tab)$", re.I),
        ["CTRL", "T"],
        "Opened a new tab.",
    ),
    (
        re.compile(r"^(?:close\s+tab|close\s+this\s+tab)$", re.I),
        ["CTRL", "W"],
        "Closed the current tab.",
    ),
    (
        re.compile(r"^(?:minimize(?:\s+window)?|minimise(?:\s+window)?)$", re.I),
        ["WIN", "DOWN"],
        "Minimized active window.",
    ),
    (
        re.compile(r"^(?:maximize(?:\s+window)?|maximise(?:\s+window)?)$", re.I),
        ["WIN", "UP"],
        "Maximized active window.",
    ),
    (
        re.compile(r"^(?:show\s+desktop|minimize\s+all)$", re.I),
        ["WIN", "D"],
        "Showing desktop.",
    ),
    (
        re.compile(r"^(?:take\s+(?:a\s+)?screenshot|screenshot|capture\s+screen)$", re.I),
        ["WIN", "SHIFT", "S"],
        "Opened screenshot snipping tool.",
    ),
    (
        re.compile(r"^(?:switch\s+window|alt\s+tab|next\s+window)$", re.I),
        ["ALT", "TAB"],
        "Switched window.",
    ),
]

_OPEN_APP_RE = re.compile(
    r"^(?:open|launch|start|kholo|khol)\s+(?:the\s+)?([a-zA-Z0-9 ]{2,24}?)(?:\s+(?:kholo|khol|please))?$",
    re.I,
)
_COMPLEX_CONJUNCTION_RE = re.compile(r"\b(?:and\s+then|then|after\s+that|also|search\s+for|type|write|send|email|message|reply|summarize|read|check|find)\b", re.I)


def route_instant_command(
    text: str,
    skills_store: Optional[SkillsStore] = None,
) -> Optional[Dict[str, Any]]:
    """Return a zero-lag local execution plan in <50ms, or None to fall through to Groq."""
    t0 = time.perf_counter()
    cleaned = re.sub(r"[.!?,]+$", "", (text or "").strip())
    if not cleaned or len(cleaned) > 90:
        return None

    # 1. Exact saved voice skill match takes top priority (allows one-phrase multi-step workflows!)
    if skills_store is not None:
        skill = skills_store.find_matching_skill(cleaned)
        if skill is not None:
            return {
                "route": "instant_skill",
                "skill": skill,
                "reply": f"Running skill '{skill['name']}'.",
                "router_latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            }

    # Skip local shortcut routing if the utterance contains multi-step instructions.
    if _COMPLEX_CONJUNCTION_RE.search(cleaned):
        return None

    # 2. Instant keyboard/media shortcuts
    for pattern, keys, reply in _SHORTCUT_RULES:
        if pattern.match(cleaned):
            return {
                "route": "instant_shortcut",
                "tool": "press_shortcut",
                "args": {"keys": keys},
                "reply": reply,
                "router_latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            }

    # 3. Instant app launchers (allowlisted strictly against _APP_MAP — zero arbitrary shell commands!)
    m = _OPEN_APP_RE.match(cleaned)
    if m:
        app_key = m.group(1).strip().lower()
        # Handle Hindi suffix "chrome kholo"
        if app_key in _APP_MAP:
            cmd, reply = _APP_MAP[app_key]
            return {
                "route": "instant_app",
                "tool": "run_cli_command",
                "args": {"command": cmd, "explicit_approval": False},
                "reply": reply,
                "router_latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            }

    # Handle "<app> kholo" Hindi/Gujarati order
    m_hi = re.match(r"^([a-zA-Z0-9 ]{2,20})\s+(?:kholo|khol|chalu\s+karo|ખોલો)$", cleaned, re.I)
    if m_hi:
        app_key = m_hi.group(1).strip().lower()
        if app_key in _APP_MAP:
            cmd, reply = _APP_MAP[app_key]
            return {
                "route": "instant_app",
                "tool": "run_cli_command",
                "args": {"command": cmd, "explicit_approval": False},
                "reply": reply,
                "router_latency_ms": round((time.perf_counter() - t0) * 1000.0, 2),
            }

    return None
