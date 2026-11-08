"""Local job journal and single-instance lock.

The journal survives restarts and records, per recipe, the artifact hash and the Mealie slug
of the last import, so a crash between the Mealie write and the tracker write resumes as an
update of the same recipe instead of a second copy.
"""

from __future__ import annotations

import fcntl
import json
import os
import sqlite3
from pathlib import Path

JOB_FIELDS = (
    "import_record_id",
    "sha256",
    "status",
    "slug",
    "mealie_id",
    "attempts",
    "review_kind",
    "catalog_fp",
    "detail",
    "updated_at",
)


class AlreadyRunning(Exception):
    pass


class WorkerLock:
    def __init__(self, path: Path):
        self.path = path
        self.handle = None

    def __enter__(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.handle = open(self.path, "a+")
        try:
            fcntl.flock(self.handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            self.handle.close()
            raise AlreadyRunning(f"Another import worker holds {self.path}") from exc
        self.handle.seek(0)
        self.handle.truncate()
        self.handle.write(str(os.getpid()))
        self.handle.flush()
        return self

    def __exit__(self, *exc):
        fcntl.flock(self.handle, fcntl.LOCK_UN)
        self.handle.close()


class State:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        self.db = sqlite3.connect(str(path), timeout=30)
        self.db.row_factory = sqlite3.Row
        self.db.executescript(
            """
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS jobs (
                recipe_id TEXT PRIMARY KEY,
                import_record_id TEXT, sha256 TEXT, status TEXT, slug TEXT, mealie_id TEXT,
                attempts INTEGER DEFAULT 0, review_kind TEXT, catalog_fp TEXT, detail TEXT, updated_at TEXT
            );
            CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT);
            CREATE TABLE IF NOT EXISTS events (
                ts TEXT, recipe_id TEXT, status TEXT, detail TEXT
            );
            CREATE TABLE IF NOT EXISTS backups (name TEXT PRIMARY KEY, kind TEXT, created_at TEXT);
            """
        )
        self.db.commit()

    def job(self, recipe_id: str) -> dict:
        row = self.db.execute("SELECT * FROM jobs WHERE recipe_id = ?", (recipe_id,)).fetchone()
        return dict(row) if row else {}

    def save_job(self, recipe_id: str, **fields) -> None:
        unknown = set(fields) - set(JOB_FIELDS)
        if unknown:
            raise KeyError(f"unknown job fields: {unknown}")
        current = self.job(recipe_id)
        current.update(fields)
        current["recipe_id"] = recipe_id
        columns = ["recipe_id", *JOB_FIELDS]
        self.db.execute(
            f"INSERT OR REPLACE INTO jobs ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
            [current.get(c) for c in columns],
        )
        self.db.commit()

    def jobs(self) -> list[dict]:
        return [dict(r) for r in self.db.execute("SELECT * FROM jobs ORDER BY recipe_id")]

    def get(self, key: str, default=None):
        row = self.db.execute("SELECT value FROM kv WHERE key = ?", (key,)).fetchone()
        return json.loads(row["value"]) if row else default

    def set(self, key: str, value) -> None:
        self.db.execute("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", (key, json.dumps(value)))
        self.db.commit()

    def delete(self, key: str) -> None:
        self.db.execute("DELETE FROM kv WHERE key = ?", (key,))
        self.db.commit()

    def event(self, ts: str, recipe_id: str, status: str, detail: str) -> None:
        self.db.execute("INSERT INTO events VALUES (?, ?, ?, ?)", (ts, recipe_id, status, detail))
        self.db.commit()

    def record_backup(self, name: str, kind: str, created_at: str) -> None:
        self.db.execute("INSERT OR REPLACE INTO backups VALUES (?, ?, ?)", (name, kind, created_at))
        self.db.commit()

    def backups(self, kind: str) -> list[str]:
        return [r["name"] for r in self.db.execute("SELECT name FROM backups WHERE kind = ? ORDER BY created_at", (kind,))]

    def forget_backup(self, name: str) -> None:
        self.db.execute("DELETE FROM backups WHERE name = ?", (name,))
        self.db.commit()

    def close(self) -> None:
        self.db.close()
