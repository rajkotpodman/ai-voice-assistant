from __future__ import annotations

import json
import re
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

_SLUG_RE = re.compile(r"[^a-z0-9]+")
_ALLOWED_SKILL_LEVELS = {"L0", "L1", "L2", "L3"}
_ALLOWED_ACTION_KINDS = {"cli_command", "uia_click", "shortcut", "unicode_paste"}


def slugify(name: str) -> str:
    return _SLUG_RE.sub("_", name.strip().lower()).strip("_")[:48]


def _audit_entry_to_action(entry: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    level = str(entry.get("level") or "").upper()
    target = str(entry.get("target") or "").strip()
    if not target or level not in _ALLOWED_SKILL_LEVELS:
        return None
    if level == "L0":
        return {"kind": "cli_command", "command": target, "explicit_approval": False}
    if level == "L1":
        if "::" in target:
            win, elem = target.split("::", 1)
            return {
                "kind": "uia_click",
                "element_name": elem,
                "window_title": None if win == "*" else win,
            }
        return {"kind": "uia_click", "element_name": target, "window_title": None}
    if level == "L2":
        keys = [k for k in target.split("+") if k]
        return {"kind": "shortcut", "keys": keys} if keys else None
    if level == "L3":
        text = target
        if text.startswith("paste(") and text.endswith(")"):
            text = text[6:-1]
        return {"kind": "unicode_paste", "text": text}
    return None


class SkillsStore:
    """Self-Writing Voice Skills store (`logs/skills.json`) & Hermes-style Routine Compiler."""

    def __init__(self, logs_dir: Optional[Path] = None) -> None:
        self.logs_dir = logs_dir or (Path(__file__).resolve().parents[2] / "logs")
        self.skills_path = self.logs_dir / "skills.json"
        self.actions_path = self.logs_dir / "actions.jsonl"

    def list_skills(self) -> List[Dict[str, Any]]:
        if not self.skills_path.exists():
            return []
        try:
            data = json.loads(self.skills_path.read_text(encoding="utf-8"))
            return data if isinstance(data, list) else []
        except Exception:
            return []

    def _write_all(self, skills: List[Dict[str, Any]]) -> None:
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        tmp = self.skills_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(skills, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp.replace(self.skills_path)

    def save_skill(
        self,
        name: str,
        actions: List[Dict[str, Any]],
        description: str = "",
        trigger_phrases: Optional[List[str]] = None,
    ) -> Dict[str, Any]:
        cleaned_name = name.strip()
        slug = slugify(cleaned_name)
        if not slug:
            raise ValueError("Skill name must contain letters or numbers.")
        if not actions:
            raise ValueError("Skill must contain at least one L0-L3 action.")

        validated_actions: List[Dict[str, Any]] = []
        for act in actions:
            kind = str(act.get("kind") or "")
            if kind not in _ALLOWED_ACTION_KINDS:
                raise ValueError(f"Unsupported skill action kind '{kind}'. Only L0-L3 actions are allowed.")
            validated_actions.append(dict(act))

        triggers = [t.strip().lower() for t in (trigger_phrases or []) if t and t.strip()]
        if not triggers:
            triggers = [cleaned_name.lower()]

        skill: Dict[str, Any] = {
            "slug": slug,
            "name": cleaned_name,
            "description": description.strip()
            or f"Runs saved {len(validated_actions)}-step PC workflow '{cleaned_name}'.",
            "trigger_phrases": triggers,
            "actions": validated_actions,
            "created_at_utc": datetime.now(timezone.utc).isoformat(),
            "run_count": 0,
        }

        skills = self.list_skills()
        for idx, existing in enumerate(skills):
            if existing.get("slug") == slug:
                skill["run_count"] = int(existing.get("run_count") or 0)
                skills[idx] = skill
                self._write_all(skills)
                return skill
        skills.append(skill)
        self._write_all(skills)
        return skill

    def delete_skill(self, slug_or_name: str) -> bool:
        target = slugify(slug_or_name)
        skills = self.list_skills()
        kept = [
            s
            for s in skills
            if s.get("slug") != target and str(s.get("name") or "").strip().lower() != slug_or_name.strip().lower()
        ]
        if len(kept) == len(skills):
            return False
        self._write_all(kept)
        return True

    def get_skill(self, slug_or_name: str) -> Optional[Dict[str, Any]]:
        target = slugify(slug_or_name)
        low = slug_or_name.strip().lower()
        for s in self.list_skills():
            if s.get("slug") == target or str(s.get("name") or "").strip().lower() == low:
                return s
            triggers = [str(t).strip().lower() for t in (s.get("trigger_phrases") or [])]
            if low in triggers:
                return s
        return None

    def increment_run_count(self, slug: str) -> None:
        skills = self.list_skills()
        for s in skills:
            if s.get("slug") == slug:
                s["run_count"] = int(s.get("run_count") or 0) + 1
                self._write_all(skills)
                return

    def find_matching_skill(self, utterance: str) -> Optional[Dict[str, Any]]:
        low = re.sub(r"[.!?,]+$", "", utterance.strip().lower())
        if not low:
            return None
        # Strip polite trigger prefixes like "run ", "start ", "activate ", "do my "
        stripped = re.sub(r"^(?:run|start|execute|activate|trigger|launch|do(?:\s+my)?)\s+", "", low).strip()
        for s in self.list_skills():
            name = str(s.get("name") or "").strip().lower()
            slug_words = str(s.get("slug") or "").replace("_", " ").strip()
            triggers = [str(t).strip().lower() for t in (s.get("trigger_phrases") or [])]
            candidates = {name, slug_words, *triggers}
            if low in candidates or stripped in candidates:
                return s
        return None

    def compile_candidates(self, min_repeats: int = 2, max_candidates: int = 5) -> List[Dict[str, Any]]:
        """Detect repeated L0-L3 action sequences in `logs/actions.jsonl` ready to become voice skills."""
        if not self.actions_path.exists():
            return []
        entries: List[Dict[str, Any]] = []
        for line in self.actions_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError:
                continue
            if item.get("success") and str(item.get("level") or "").upper() in _ALLOWED_SKILL_LEVELS:
                entries.append(item)

        counter: Counter[str] = Counter()
        seq_actions: Dict[str, List[Dict[str, Any]]] = {}
        for win_len in (2, 3):
            if len(entries) < win_len:
                continue
            for i in range(len(entries) - win_len + 1):
                chunk = entries[i : i + win_len]
                sig = " -> ".join(f"{c.get('level')}:{c.get('target')}" for c in chunk)
                counter[sig] += 1
                if sig not in seq_actions:
                    actions = [a for c in chunk if (a := _audit_entry_to_action(c)) is not None]
                    if actions:
                        seq_actions[sig] = actions

        candidates: List[Dict[str, Any]] = []
        for idx, (sig, count) in enumerate(counter.most_common()):
            if count < min_repeats:
                break
            actions = seq_actions.get(sig)
            if not actions:
                continue
            candidates.append(
                {
                    "suggested_name": f"Routine {idx + 1}",
                    "signature": sig,
                    "occurrences": count,
                    "actions": actions,
                }
            )
            if len(candidates) >= max_candidates:
                break
        return candidates

    def build_groq_tool_declarations(self) -> List[Dict[str, Any]]:
        """Expose every saved voice skill as a callable Groq function tool."""
        decls: List[Dict[str, Any]] = []
        for skill in self.list_skills()[:24]:
            slug = slugify(str(skill.get("slug") or skill.get("name") or ""))
            if not slug:
                continue
            name = str(skill.get("name") or slug)
            triggers = ", ".join(str(t) for t in (skill.get("trigger_phrases") or [])[:4])
            desc = str(skill.get("description") or f"Runs saved skill '{name}'.")
            if triggers:
                desc = f"{desc} Trigger phrases: {triggers}"
            decls.append(
                {
                    "name": f"run_skill_{slug}",
                    "description": desc,
                    "parameters": {"type": "object", "properties": {}},
                }
            )
        return decls
