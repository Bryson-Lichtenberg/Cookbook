"""Backups taken before the first Mealie write of a cycle, at most once per configured interval.

Same two safeguards used for Pilot 01 and Batch 02: a Mealie admin backup (restorable from
the Mealie UI) and an online SQLite snapshot that passes PRAGMA integrity_check. Mealie keeps
running. Only backups this worker created are pruned.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta
from pathlib import Path

import import_recipe as ir


class BackupError(Exception):
    pass


class Backups:
    def __init__(self, state, db_path: Path, snapshot_dir: Path, min_interval_hours: float, keep_snapshots: int, keep_mealie: int):
        self.state = state
        self.db_path = db_path
        self.snapshot_dir = snapshot_dir
        self.min_interval = timedelta(hours=min_interval_hours)
        self.keep_snapshots = keep_snapshots
        self.keep_mealie = keep_mealie
        self.done = False

    def ensure(self, client: ir.MealieClient, now: datetime) -> str | None:
        """Return a description of the backup taken, or None if a recent one is still current."""
        if self.done:
            return None
        last = self.state.get("last_backup_at")
        if last and now - datetime.fromisoformat(last) < self.min_interval:
            self.done = True
            return None
        try:
            mealie_name = self._mealie_backup(client)
            snapshot = self._snapshot(now)
        except (ir.ImportError, OSError, sqlite3.Error) as exc:
            raise BackupError(f"backup failed, no recipes imported this cycle: {exc}") from exc
        stamp = now.isoformat(timespec="seconds")
        self.state.record_backup(mealie_name, "mealie", stamp)
        self.state.record_backup(str(snapshot), "sqlite", stamp)
        self.state.set("last_backup_at", stamp)
        self._prune(client)
        self.done = True
        return f"Mealie backup {mealie_name}; SQLite snapshot {snapshot.name}"

    def _mealie_backup(self, client: ir.MealieClient) -> str:
        before = {item["name"] for item in client.call("GET", "/api/admin/backups").get("imports", [])}
        client.call("POST", "/api/admin/backups")
        after = client.call("GET", "/api/admin/backups").get("imports", [])
        created = [item["name"] for item in after if item["name"] not in before]
        if len(created) != 1:
            raise ir.ImportError(f"could not identify the new Mealie backup (found {len(created)})")
        return created[0]

    def _snapshot(self, now: datetime) -> Path:
        self.snapshot_dir.mkdir(parents=True, exist_ok=True)
        target = self.snapshot_dir / f"mealie-{now.strftime('%Y%m%d-%H%M%S')}.db"
        if target.exists():
            raise OSError(f"refusing to overwrite {target}")
        source = sqlite3.connect(str(self.db_path), timeout=30)
        dest = sqlite3.connect(str(target))
        try:
            source.backup(dest)
            result = dest.execute("PRAGMA integrity_check").fetchone()[0]
        finally:
            dest.close()
            source.close()
        if result != "ok":
            raise sqlite3.DatabaseError(f"snapshot integrity_check returned {result!r}")
        return target

    def _prune(self, client: ir.MealieClient) -> None:
        snapshots = self.state.backups("sqlite")
        for name in snapshots[: max(0, len(snapshots) - self.keep_snapshots)]:
            Path(name).unlink(missing_ok=True)
            self.state.forget_backup(name)
        archives = self.state.backups("mealie")
        for name in archives[: max(0, len(archives) - self.keep_mealie)]:
            try:
                client.call("DELETE", f"/api/admin/backups/{name}")
            except ir.ImportError:
                continue
            self.state.forget_backup(name)
