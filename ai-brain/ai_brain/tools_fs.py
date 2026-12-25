from __future__ import annotations

import fnmatch
import os
import shutil
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

_DEFAULT_FOLDER_NAMES = ("Desktop", "Documents", "Downloads")
_SKIP_DIR_NAMES = frozenset(
    {
        ".git",
        ".hg",
        ".svn",
        "node_modules",
        "__pycache__",
        ".venv",
        "venv",
        "$recycle.bin",
        "system volume information",
    }
)
_BLOCKED_SYSTEM_PREFIXES = (
    "c:\\windows",
    "c:\\program files",
    "c:\\program files (x86)",
    "c:\\programdata",
    "/etc",
    "/proc",
    "/sys",
    "/usr",
    "/bin",
    "/sbin",
    "/dev",
    "/boot",
    "/root",
)
_MAX_SCAN_ENTRIES = 5000
_MAX_SCAN_DEPTH = 6
_MAX_READ_FILE_BYTES = 2 * 1024 * 1024  # 2 MB cap before reading excerpt

FS_TOOL_DECLARATIONS: List[Dict[str, Any]] = [
    {
        "name": "fs_search",
        "description": (
            "Search allowed local user folders (Desktop, Documents, Downloads, or configured roots) "
            "for files by name, substring, or extension (e.g. 'invoice', '*.pdf', '.mp3')."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "query": {"type": "string", "description": "Filename substring, extension, or glob pattern."},
                "folder": {
                    "type": "string",
                    "description": "Optional subfolder or shortcut ('desktop', 'documents', 'downloads').",
                },
                "max_results": {"type": "integer", "default": 10},
            },
            "required": ["query"],
        },
    },
    {
        "name": "fs_read_text",
        "description": "Safely read a small text, code, log, or Markdown file inside allowed user folders.",
        "parameters": {
            "type": "object",
            "properties": {
                "path": {"type": "string", "description": "Path to a text file inside allowed user folders."},
                "max_chars": {"type": "integer", "default": 4000},
            },
            "required": ["path"],
        },
    },
    {
        "name": "fs_move",
        "description": (
            "Move or rename a file inside allowed user folders. "
            "Never overwrites an existing destination without explicit confirmation."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "src": {"type": "string", "description": "Source file path inside allowed user folders."},
                "dst": {"type": "string", "description": "Destination file or folder path inside allowed user folders."},
                "overwrite": {"type": "boolean", "default": False},
            },
            "required": ["src", "dst"],
        },
    },
]


def _is_blocked_system_path(path: Path) -> bool:
    norm = str(path).replace("/", "\\").lower() if os.name == "nt" else str(path).lower()
    for prefix in _BLOCKED_SYSTEM_PREFIXES:
        p_norm = prefix.replace("/", "\\").lower() if os.name == "nt" else prefix.lower()
        if norm == p_norm or norm.startswith(p_norm + (os.sep if not p_norm.endswith(os.sep) else "")):
            return True
    return False


def _is_within_root(candidate: Path, root: Path) -> bool:
    try:
        candidate.relative_to(root)
        return True
    except ValueError:
        return False


def get_allowed_roots(extra_roots: Optional[Sequence[str]] = None) -> List[Path]:
    """Return deduplicated, resolved safe user folders (Desktop, Documents, Downloads + configured roots)."""
    home = Path.home()
    candidates: List[Path] = [home / name for name in _DEFAULT_FOLDER_NAMES]
    if extra_roots:
        for raw in extra_roots:
            cleaned = str(raw or "").strip()
            if cleaned:
                candidates.append(Path(cleaned).expanduser())

    roots: List[Path] = []
    seen: set[str] = set()
    for cand in candidates:
        try:
            resolved = cand.resolve(strict=False)
        except OSError:
            continue
        if _is_blocked_system_path(resolved):
            continue
        if not resolved.exists() or not resolved.is_dir():
            continue
        key = str(resolved).lower() if os.name == "nt" else str(resolved)
        if key not in seen:
            seen.add(key)
            roots.append(resolved)
    return roots


def _resolve_folder_shortcut(folder: str, roots: Sequence[Path]) -> Optional[Path]:
    cleaned = folder.strip()
    lower = cleaned.lower()
    shortcut_names = {"desktop": "desktop", "documents": "documents", "docs": "documents", "downloads": "downloads"}
    if lower in shortcut_names:
        want = shortcut_names[lower]
        for root in roots:
            if root.name.lower() == want:
                return root
        return None
    cand = Path(cleaned).expanduser().resolve(strict=False)
    if _is_blocked_system_path(cand):
        return None
    if any(_is_within_root(cand, r) for r in roots):
        return cand
    return None


def _resolve_within_roots(raw_path: str, roots: Sequence[Path]) -> Tuple[Optional[Path], Optional[str]]:
    cleaned = str(raw_path or "").strip()
    if not cleaned:
        return None, "Path cannot be empty."
    if not roots:
        return None, "No allowed user folders are available."
    try:
        resolved = Path(cleaned).expanduser().resolve(strict=False)
    except OSError as exc:
        return None, f"Invalid path: {exc}"
    if _is_blocked_system_path(resolved):
        return None, "Access to system directories is blocked."
    if not any(_is_within_root(resolved, r) for r in roots):
        allowed_list = ", ".join(r.name for r in roots)
        return None, f"Path is outside allowed folders ({allowed_list})."
    return resolved, None


def _matches_query(name: str, query_lower: str, is_glob: bool, ext_filter: str) -> bool:
    name_lower = name.lower()
    if not query_lower:
        return True
    if is_glob:
        return fnmatch.fnmatch(name_lower, query_lower)
    if ext_filter:
        return name_lower.endswith(ext_filter)
    return query_lower in name_lower


def fs_search(
    query: str,
    folder: Optional[str] = None,
    max_results: int = 10,
    allowed_roots: Optional[Sequence[str]] = None,
) -> Dict[str, Any]:
    """Quickly find files inside allowed user folders using os.scandir with strict bounds."""
    roots = get_allowed_roots(allowed_roots)
    if not roots:
        return {"status": "error", "error": "No allowed user folders found.", "results": []}

    search_roots: List[Path]
    if folder and str(folder).strip():
        target = _resolve_folder_shortcut(str(folder), roots)
        if target is None or not target.is_dir():
            allowed_names = ", ".join(str(r) for r in roots)
            return {
                "status": "error",
                "error": f"Folder '{folder}' is not accessible or outside allowed roots ({allowed_names}).",
                "results": [],
            }
        search_roots = [target]
    else:
        search_roots = roots

    limit = max(1, min(int(max_results or 10), 25))
    q_raw = str(query or "").strip()
    q_lower = q_raw.lower()
    is_glob = any(ch in q_lower for ch in ("*", "?", "["))
    ext_filter = q_lower if (q_lower.startswith(".") and "/" not in q_lower and "\\" not in q_lower and " " not in q_lower) else ""

    matches: List[Dict[str, Any]] = []
    scanned = 0
    truncated = False

    stack: List[Tuple[Path, int]] = [(r, 0) for r in reversed(search_roots)]
    while stack:
        current_dir, depth = stack.pop()
        if depth > _MAX_SCAN_DEPTH:
            continue
        try:
            with os.scandir(current_dir) as it:
                for entry in it:
                    scanned += 1
                    if scanned > _MAX_SCAN_ENTRIES:
                        truncated = True
                        break
                    name = entry.name
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if name.lower() not in _SKIP_DIR_NAMES and depth < _MAX_SCAN_DEPTH:
                                stack.append((Path(entry.path), depth + 1))
                            continue
                        if not entry.is_file(follow_symlinks=False):
                            continue
                    except OSError:
                        continue

                    if _matches_query(name, q_lower, is_glob, ext_filter):
                        try:
                            stat = entry.stat(follow_symlinks=False)
                            size_bytes = int(stat.st_size)
                            modified_ts = float(stat.st_mtime)
                        except OSError:
                            size_bytes = 0
                            modified_ts = 0.0
                        matches.append(
                            {
                                "name": name,
                                "path": str(Path(entry.path).resolve(strict=False)),
                                "size_bytes": size_bytes,
                                "modified_ts": round(modified_ts, 1),
                            }
                        )
                        if len(matches) >= limit:
                            truncated = True
                            break
        except OSError:
            continue
        if len(matches) >= limit or scanned > _MAX_SCAN_ENTRIES:
            break

    matches.sort(key=lambda item: item.get("modified_ts", 0.0), reverse=True)
    return {
        "status": "ok",
        "query": q_raw,
        "roots": [str(r) for r in search_roots],
        "count": len(matches),
        "truncated": truncated,
        "results": matches[:limit],
    }


def fs_read_text(
    path: str,
    max_chars: int = 4000,
    allowed_roots: Optional[Sequence[str]] = None,
) -> Dict[str, Any]:
    """Safely read small text, code, or Markdown files strictly inside allowed user folders."""
    roots = get_allowed_roots(allowed_roots)
    target, err = _resolve_within_roots(path, roots)
    if err or target is None:
        return {"status": "error", "error": err or "Invalid path."}
    if not target.exists():
        return {"status": "error", "error": f"File not found: {target.name}"}
    if not target.is_file():
        return {"status": "error", "error": "Target path is a directory, not a file."}

    try:
        size_bytes = target.stat().st_size
    except OSError as exc:
        return {"status": "error", "error": f"Could not inspect file: {exc}"}
    if size_bytes > _MAX_READ_FILE_BYTES:
        return {
            "status": "error",
            "error": f"File is too large to read directly ({size_bytes} bytes; max {_MAX_READ_FILE_BYTES}).",
        }

    limit = max(200, min(int(max_chars or 4000), 12000))
    try:
        with target.open("rb") as fh:
            head = fh.read(1024)
            if b"\x00" in head:
                return {"status": "error", "error": "File appears to be binary and cannot be read as text."}
            rest = fh.read(max(0, limit * 4 - len(head)))
        raw_bytes = head + rest
        text = raw_bytes.decode("utf-8", errors="replace")
    except OSError as exc:
        return {"status": "error", "error": f"Could not read file: {exc}"}

    truncated = len(text) > limit or size_bytes > len(raw_bytes)
    return {
        "status": "ok",
        "path": str(target),
        "size_bytes": int(size_bytes),
        "truncated": truncated,
        "content": text[:limit],
    }


def fs_move(
    src: str,
    dst: str,
    overwrite: bool = False,
    allowed_roots: Optional[Sequence[str]] = None,
) -> Dict[str, Any]:
    """Move or rename a file strictly within allowed user folders with overwrite confirmation."""
    roots = get_allowed_roots(allowed_roots)
    src_path, src_err = _resolve_within_roots(src, roots)
    if src_err or src_path is None:
        return {"status": "error", "error": f"Source rejected: {src_err}"}
    dst_path, dst_err = _resolve_within_roots(dst, roots)
    if dst_err or dst_path is None:
        return {"status": "error", "error": f"Destination rejected: {dst_err}"}

    if not src_path.exists():
        return {"status": "error", "error": f"Source not found: {src_path.name}"}
    if not src_path.is_file():
        return {"status": "error", "error": "Only regular files can be moved with fs_move."}

    if dst_path.exists() and dst_path.is_dir():
        final_dst = (dst_path / src_path.name).resolve(strict=False)
        if not any(_is_within_root(final_dst, r) for r in roots):
            return {"status": "error", "error": "Resolved destination escapes allowed folders."}
    else:
        final_dst = dst_path

    if src_path == final_dst:
        return {"status": "ok", "src": str(src_path), "dst": str(final_dst), "note": "Source and destination are identical."}

    if final_dst.exists() and not overwrite:
        return {
            "status": "needs_confirmation",
            "confirm_overwrite": True,
            "src": str(src_path),
            "dst": str(final_dst),
            "prompt": f"'{final_dst.name}' already exists in '{final_dst.parent.name}'. Overwrite it?",
        }

    try:
        final_dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(src_path), str(final_dst))
    except OSError as exc:
        return {"status": "error", "error": f"Move failed: {exc}"}

    return {
        "status": "ok",
        "src": str(src_path),
        "dst": str(final_dst),
        "overwritten": bool(overwrite),
    }
