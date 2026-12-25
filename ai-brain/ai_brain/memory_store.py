from __future__ import annotations

import json
import sqlite3
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional


class LocalMemoryStore:
    """Zero-cloud persistent local memory using SQLite + FTS5 + lightweight knowledge graph.

    Stores user facts, preferences, and workflow habits locally with <2MB overhead
    for 8GB RAM Windows PCs.
    """

    def __init__(self, logs_dir: Optional[Path] = None) -> None:
        self.logs_dir = logs_dir or (Path(__file__).resolve().parents[2] / "logs")
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.logs_dir / "memory.sqlite3"
        self._init_schema()

    def _connect(self) -> sqlite3.Connection:
        conn = sqlite3.connect(str(self.db_path))
        conn.row_factory = sqlite3.Row
        return conn

    def _init_schema(self) -> None:
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS memories (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    kind TEXT NOT NULL DEFAULT 'fact',
                    content TEXT NOT NULL UNIQUE,
                    tags TEXT NOT NULL DEFAULT '',
                    created_at_utc TEXT NOT NULL,
                    updated_at_utc TEXT NOT NULL,
                    access_count INTEGER NOT NULL DEFAULT 0
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
                    content,
                    tags,
                    content='memories',
                    content_rowid='id'
                );
                CREATE TABLE IF NOT EXISTS relations (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    subject TEXT NOT NULL,
                    predicate TEXT NOT NULL,
                    object TEXT NOT NULL,
                    updated_at_utc TEXT NOT NULL,
                    UNIQUE(subject, predicate, object)
                );
                CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
                    INSERT INTO memories_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
                END;
                CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
                    INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES('delete', old.id, old.content, old.tags);
                END;
                CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
                    INSERT INTO memories_fts(memories_fts, rowid, content, tags) VALUES('delete', old.id, old.content, old.tags);
                    INSERT INTO memories_fts(rowid, content, tags) VALUES (new.id, new.content, new.tags);
                END;
                """
            )

    def remember(
        self,
        content: str,
        kind: str = "fact",
        tags: str = "",
    ) -> Dict[str, Any]:
        cleaned = content.strip()
        if not cleaned:
            raise ValueError("Memory content cannot be empty.")
        now = datetime.now(timezone.utc).isoformat()
        with self._connect() as conn:
            existing = conn.execute("SELECT id FROM memories WHERE content = ?", (cleaned,)).fetchone()
            if existing:
                conn.execute(
                    "UPDATE memories SET kind = ?, tags = ?, updated_at_utc = ?, access_count = access_count + 1 WHERE id = ?",
                    (kind.strip() or "fact", tags.strip(), now, existing["id"]),
                )
                row_id = int(existing["id"])
            else:
                cur = conn.execute(
                    "INSERT INTO memories (kind, content, tags, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, ?)",
                    (kind.strip() or "fact", cleaned, tags.strip(), now, now),
                )
                row_id = int(cur.lastrowid)
        return {"id": row_id, "kind": kind, "content": cleaned, "tags": tags, "updated_at_utc": now}

    def add_relation(self, subject: str, predicate: str, obj: str) -> Dict[str, Any]:
        s, p, o = subject.strip(), predicate.strip(), obj.strip()
        if not (s and p and o):
            raise ValueError("Relation requires subject, predicate, and object.")
        now = datetime.now(timezone.utc).isoformat()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO relations (subject, predicate, object, updated_at_utc)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(subject, predicate, object) DO UPDATE SET updated_at_utc = excluded.updated_at_utc
                """,
                (s, p, o, now),
            )
        return {"subject": s, "predicate": p, "object": o, "updated_at_utc": now}

    def recall(self, query: str = "", limit: int = 8) -> List[Dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 50))
        q = query.strip()
        with self._connect() as conn:
            if not q:
                rows = conn.execute(
                    "SELECT id, kind, content, tags, updated_at_utc, access_count FROM memories ORDER BY updated_at_utc DESC LIMIT ?",
                    (safe_limit,),
                ).fetchall()
            else:
                # Parameterized FTS5 query with safe token quoting
                tokens = [t for t in q.replace('"', " ").split() if len(t) >= 2]
                if not tokens:
                    rows = []
                else:
                    fts_query = " OR ".join(f'"{t}"*' for t in tokens[:8])
                    try:
                        rows = conn.execute(
                            """
                            SELECT m.id, m.kind, m.content, m.tags, m.updated_at_utc, m.access_count
                            FROM memories_fts f
                            JOIN memories m ON m.id = f.rowid
                            WHERE memories_fts MATCH ?
                            ORDER BY bm25(memories_fts), m.updated_at_utc DESC
                            LIMIT ?
                            """,
                            (fts_query, safe_limit),
                        ).fetchall()
                    except sqlite3.OperationalError:
                        like_q = f"%{q}%"
                        rows = conn.execute(
                            "SELECT id, kind, content, tags, updated_at_utc, access_count FROM memories WHERE content LIKE ? OR tags LIKE ? LIMIT ?",
                            (like_q, like_q, safe_limit),
                        ).fetchall()
            return [dict(r) for r in rows]

    def list_relations(self, subject: str = "", limit: int = 20) -> List[Dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 50))
        with self._connect() as conn:
            if subject.strip():
                rows = conn.execute(
                    "SELECT subject, predicate, object, updated_at_utc FROM relations WHERE lower(subject) = lower(?) ORDER BY updated_at_utc DESC LIMIT ?",
                    (subject.strip(), safe_limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT subject, predicate, object, updated_at_utc FROM relations ORDER BY updated_at_utc DESC LIMIT ?",
                    (safe_limit,),
                ).fetchall()
            return [dict(r) for r in rows]

    def forget(self, memory_id: int) -> bool:
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM memories WHERE id = ?", (int(memory_id),))
            return cur.rowcount > 0

    def build_context_block(self, user_text: str, limit: int = 5) -> str:
        items = self.recall(user_text, limit=limit)
        if not items:
            return ""
        lines = ["RELEVANT LOCAL MEMORY:"]
        for item in items:
            lines.append(f"- ({item['kind']}) {item['content']}")
        return "\n".join(lines)

    def consolidate(self) -> Dict[str, int]:
        """Deduplicate exact case-insensitive memories and prune stale whitespace."""
        removed = 0
        with self._connect() as conn:
            rows = conn.execute("SELECT id, content FROM memories ORDER BY id ASC").fetchall()
            seen = set()
            for row in rows:
                norm = str(row["content"]).strip().lower()
                if norm in seen:
                    conn.execute("DELETE FROM memories WHERE id = ?", (int(row["id"]),))
                    removed += 1
                else:
                    seen.add(norm)
        return {"removed_duplicates": removed, "total": len(seen)}

    def export_json(self) -> str:
        return json.dumps(
            {"memories": self.recall("", limit=50), "relations": self.list_relations("", limit=50)},
            indent=2,
            ensure_ascii=False,
        )
