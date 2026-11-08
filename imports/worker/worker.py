#!/usr/bin/env python3
"""Cookbook import worker: imports recipes Work marks ready in the tracker into local Mealie.

Commands (run with the repo's .venv Python from the repo root):
  check-access              read-only check of Google, Drive, tracker columns and Mealie
  init-tracker [--apply]    add the worker columns and the Import Log / Mealie Foods tabs (preview without --apply)
  run-once [--only IDS] [--limit N] [--dry-run]
  status                    queue counts and local journal
  progress                  migration progress (what the Migration Progress tab shows)
  requeue ID [ID ...]       set Review needed / Failed / Imported rows back to Ready for import
  decide-food NAME (--alias-of EXISTING | --distinct REASON)
  approve-unit NAME --reason TEXT
  digest                    Markdown summary of rows needing attention, for the handoff doc
  install-service [--interval-minutes N] / uninstall-service
"""

from __future__ import annotations

import argparse
import json
import logging
import logging.handlers
import os
import plistlib
import signal
import socket
import subprocess
import sys
import urllib.parse
from datetime import datetime, timedelta
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
for path in (ROOT, ROOT / "imports" / "tools", HERE):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

import checks  # noqa: E402
import import_recipe as ir  # noqa: E402
import tracker as t  # noqa: E402
from backups import Backups  # noqa: E402
from google_api import DriveApi, GoogleError, GoogleSession, SheetsApi, load_credentials  # noqa: E402
from processor import CycleAbort, Processor  # noqa: E402
from state import AlreadyRunning, State, WorkerLock  # noqa: E402

LABEL = "com.cookbook.import-worker"
PLIST = Path.home() / "Library" / "LaunchAgents" / f"{LABEL}.plist"


class CycleTimeout(BaseException):
    pass


def load_config() -> dict:
    path = Path(os.environ.get("COOKBOOK_WORKER_CONFIG", HERE / "config.json"))
    return json.loads(path.read_text())


def state_dir(config: dict) -> Path:
    return (ROOT / config["state_dir"]).resolve()


def setup_logging(config: dict) -> logging.Logger:
    log_dir = state_dir(config) / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    for name in ("launchd.out.log", "launchd.err.log"):
        path = log_dir / name
        if path.is_file() and path.stat().st_size > 1_000_000:
            path.replace(path.with_name(name + ".1"))
    logger = logging.getLogger("import-worker")
    logger.setLevel(logging.INFO)
    if not logger.handlers:
        handler = logging.handlers.RotatingFileHandler(log_dir / "worker.log", maxBytes=1_000_000, backupCount=5)
        handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
        logger.addHandler(handler)
        if sys.stderr.isatty():
            console = logging.StreamHandler(sys.stderr)
            console.setFormatter(logging.Formatter("%(levelname)s %(message)s"))
            logger.addHandler(console)
    return logger


def mealie_token() -> str:
    return ir.load_token(os.environ.get("MEALIE_TOKEN") or _file_token())


def _file_token() -> str | None:
    path = ROOT / ".mealie-token"
    return path.read_text().strip() if path.is_file() else None


def worker_id() -> str:
    return f"cursor-worker@{socket.gethostname().split('.')[0]}"


def google(config: dict):
    session = GoogleSession(load_credentials(config["credentials_path"]))
    sheets = SheetsApi(session, config["spreadsheet_id"])
    return session, sheets, DriveApi(session), t.Tracker(sheets, config["inventory_tab"], config["log_tab"])


# Outages that usually clear on their own (Wi-Fi after wake, Docker still starting) alert only
# once passes have been failing for this long.
OUTAGE_KEYS = ("google", "tracker", "mealie")
OUTAGE_GRACE = timedelta(minutes=20)


def make_notifier(config: dict, state: State, logger: logging.Logger):
    def notify(key: str, message: str) -> None:
        logger.warning("%s: %s", key, message)
        if not config.get("notify"):
            return
        since = state.get("failing_since")
        if key in OUTAGE_KEYS and (not since or datetime.now().astimezone() - datetime.fromisoformat(since) < OUTAGE_GRACE):
            return
        last = state.get(f"notified:{key}")
        now = datetime.now().astimezone()
        if last and now - datetime.fromisoformat(last) < timedelta(hours=6):
            return
        state.set(f"notified:{key}", now.isoformat())
        script = f"display notification {json.dumps(message[:200])} with title \"Cookbook import worker\""
        subprocess.run(["osascript", "-e", script], check=False, capture_output=True)

    return notify


def build_processor(config: dict, logger: logging.Logger, state: State) -> Processor:
    _, _, drive, tracker = google(config)
    token = mealie_token()
    backups = Backups(
        state,
        ROOT / "data" / "mealie" / "mealie.db",
        ROOT / "backups" / "worker",
        config["backup_min_interval_hours"],
        config["keep_sqlite_snapshots"],
        config["keep_mealie_backups"],
    )
    return Processor(
        config=config,
        tracker=tracker,
        drive=drive,
        state=state,
        mealie_factory=lambda: ir.MealieClient(config["mealie_base_url"], token),
        backups=backups,
        decisions=checks.Decisions(HERE / "catalog_decisions.json"),
        worker_id=worker_id(),
        artifact_dir=state_dir(config) / "artifacts",
        notify=make_notifier(config, state, logger),
        log=logger,
    )


def cmd_run_once(args, config: dict) -> int:
    logger = setup_logging(config)
    directory = state_dir(config)
    try:
        with WorkerLock(directory / "worker.lock"):
            state = State(directory / "state.db")

            def on_alarm(signum, frame):
                raise CycleTimeout(f"cycle exceeded {config['cycle_timeout_minutes']} minutes")

            signal.signal(signal.SIGALRM, on_alarm)
            signal.alarm(int(config["cycle_timeout_minutes"] * 60))
            try:
                processor = build_processor(config, logger, state)
                only = set(args.only.split(",")) if args.only else None
                report = processor.run(only=only, limit=args.limit, dry_run=args.dry_run)
            except GoogleError as exc:
                make_notifier(config, state, logger)("google", f"Google access failed: {exc}")
                logger.error("Google access failed: %s", exc)
                mark_failing(state)
                return 1
            except CycleAbort as exc:
                logger.error("cycle aborted: %s", exc)
                mark_failing(state)
                return 1
            finally:
                signal.alarm(0)
            if report.aborted:
                mark_failing(state)
            else:
                state.delete("failing_since")
    except AlreadyRunning as exc:
        logger.info("%s; nothing to do", exc)
        return 0
    except CycleTimeout as exc:
        logger.error("%s; claims stay in place and resume next cycle", exc)
        return 1
    for o in report.outcomes:
        print(f"{o.status:<16} {o.candidate.row.recipe_id:<16} {o.detail}")
    for line in report.deferred:
        print(f"deferred         {line}")
    for line in report.conflicts:
        print(f"conflict         {line}")
    for line in report.warnings:
        print(f"warning          {line}")
    logger.info(report.summary())
    attention = [o for o in report.outcomes if o.status in (t.REVIEW, t.FAILED)]
    if attention and not args.dry_run:
        make_notifier(config, state, logger)(
            f"attention-{datetime.now():%Y%m%d%H%M}", f"{len(attention)} recipe(s) need attention in the tracker"
        )
    return 1 if report.aborted else 0


def mark_failing(state: State) -> None:
    if not state.get("failing_since"):
        state.set("failing_since", datetime.now().astimezone().isoformat())


def cmd_check_access(args, config: dict) -> int:
    ok = True
    try:
        session, sheets, drive, tracker = google(config)
        print(f"service account: {session.service_account_email}")
        meta = sheets.metadata()
        print(f"tracker: {meta['properties']['title']!r}; tabs: {', '.join(s['properties']['title'] for s in meta['sheets'])}")
        rows = tracker.load()
        print(f"{config['inventory_tab']}: {len(rows)} recipe rows; worker columns missing: {tracker.missing_worker_columns() or 'none'}")
        children = drive.list_children(config["conversion_folder_id"], folders_only=True)
        print(f"conversion folder: {len(children)} subfolders ({', '.join(sorted(c['name'] for c in children))})")
        from processor import Manifests

        manifests = Manifests(drive, config["conversion_folder_id"])
        for batch in config.get("manifest_bridge_batches") or []:
            print(f"manifest bridge {batch!r}: {len(manifests.for_batch(batch))} entries")
    except GoogleError as exc:
        ok = False
        print(f"GOOGLE PROBLEM: {exc}")
    except t.TrackerError as exc:
        ok = False
        print(f"TRACKER PROBLEM: {exc}")
    try:
        client = ir.MealieClient(config["mealie_base_url"], mealie_token())
        user = client.call("GET", "/api/users/self")
        total = client.call("GET", "/api/recipes", query={"page": 1, "perPage": 1}).get("total")
        print(f"mealie: ok as {user.get('username')}; {total} recipes")
    except Exception as exc:  # noqa: BLE001
        ok = False
        print(f"MEALIE PROBLEM: {exc}")
    return 0 if ok else 1


def cmd_init_tracker(args, config: dict) -> int:
    _, _, _, tracker = google(config)
    actions = tracker.ensure_schema(apply=args.apply)
    for action in actions:
        print(("applied: " if args.apply else "would ") + action)
    if not args.apply:
        print("Preview only. Re-run with --apply to make these cell-level changes.")
    return 0


def cmd_status(args, config: dict) -> int:
    _, _, _, tracker = google(config)
    rows = tracker.load()
    counts: dict[str, int] = {}
    for row in rows:
        if row.status or row.get(t.JSON_CREATED).lower() == "yes":
            key = row.status or f"(blank, JSON created, {row.get(t.BATCH)})"
            counts[key] = counts.get(key, 0) + 1
    for key, value in sorted(counts.items()):
        print(f"{value:>5}  {key}")
    state = State(state_dir(config) / "state.db")
    print(f"last backup: {state.get('last_backup_at') or 'never'}")
    print(f"local journal: {len(state.jobs())} recipes")
    return 0


def cmd_progress(args, config: dict) -> int:
    import progress

    _, _, drive, tracker = google(config)
    state = State(state_dir(config) / "state.db")
    print(progress.Summary(tracker.load(), progress.held_ids(drive, config["conversion_folder_id"], state)).text())
    final = state.get("final_reconciliation")
    if final:
        print(f"\nfinal reconciliation {final['at']}: {final['result']}")
    return 0


def cmd_requeue(args, config: dict) -> int:
    _, _, _, tracker = google(config)
    rows = {r.recipe_id: r for r in tracker.load()}
    state = State(state_dir(config) / "state.db")
    updates = {}
    stamp = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S")
    for rid in args.ids:
        row = rows.get(rid)
        if not row:
            print(f"{rid}: not in the tracker")
            continue
        if row.status not in (t.REVIEW, t.FAILED, t.IMPORTED):
            print(f"{rid}: status is {row.status!r}; only Review needed, Failed or Imported rows are requeued")
            continue
        current = tracker.read_cells([row.number], (t.ID, t.STATUS))[row.number]
        if current[t.ID] != rid or current[t.STATUS] != row.status:
            print(f"{rid}: row changed meanwhile; not requeued")
            continue
        updates[(row.number, t.STATUS)] = t.READY
        updates[(row.number, t.DETAIL)] = f"Requeued {stamp}: {args.reason}"
        updates[(row.number, t.UPDATED)] = stamp
        state.save_job(rid, attempts=0)
        print(f"{rid}: Ready for import")
    tracker.write(updates)
    return 0


def cmd_decide_food(args, config: dict) -> int:
    decisions = checks.Decisions(HERE / "catalog_decisions.json")
    if args.distinct:
        decisions.save(distinct_foods={args.name: args.distinct})
        print(f"recorded {args.name!r} as a distinct food: {args.distinct}")
        return 0
    client = ir.MealieClient(config["mealie_base_url"], mealie_token())
    if ir.normalize(args.name) in client.load_foods():
        print(f"{args.name!r} already resolves to {client.load_foods()[ir.normalize(args.name)]['name']!r}")
        return 1
    try:
        target = checks.add_alias(client, decisions, args.name, args.alias_of)
    except checks.CatalogError as exc:
        print(exc)
        return 1
    print(f"alias {args.name!r} -> {target!r} added in Mealie")
    return 0


def cmd_approve_unit(args, config: dict) -> int:
    checks.Decisions(HERE / "catalog_decisions.json").save(approved_units={args.name: args.reason})
    print(f"approved new unit {args.name!r}")
    return 0


def cmd_digest(args, config: dict) -> int:
    _, _, _, tracker = google(config)
    rows = tracker.load()
    counts: dict[str, int] = {}
    for row in rows:
        if row.status:
            counts[row.status] = counts.get(row.status, 0) + 1
    print(f"## Import worker digest ({datetime.now():%Y-%m-%d %H:%M})\n")
    print(", ".join(f"{s}: {counts.get(s, 0)}" for s in t.STATUSES) + "\n")
    for status in (t.REVIEW, t.FAILED):
        listed = [r for r in rows if r.status == status]
        if listed:
            print(f"### {status}\n")
            for row in listed:
                print(f"- **{row.recipe_id}** {row.get(t.NAME)}: {row.get(t.DETAIL)}")
            print()
    return 0


def cmd_install_service(args, config: dict) -> int:
    interval = int((args.interval_minutes or config["interval_minutes"]) * 60)
    logs = state_dir(config) / "logs"
    logs.mkdir(parents=True, exist_ok=True)
    python = ROOT / ".venv" / "bin" / "python"
    if not python.exists():
        print(f"missing {python}; create it first (see README)")
        return 1
    plist = {
        "Label": LABEL,
        "ProgramArguments": [str(python), str(HERE / "worker.py"), "run-once"],
        "WorkingDirectory": str(ROOT),
        "StartInterval": interval,
        "RunAtLoad": True,
        "ProcessType": "Background",
        "StandardOutPath": str(logs / "launchd.out.log"),
        "StandardErrorPath": str(logs / "launchd.err.log"),
        "EnvironmentVariables": {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin"},
    }
    PLIST.parent.mkdir(parents=True, exist_ok=True)
    domain = f"gui/{os.getuid()}"
    subprocess.run(["launchctl", "bootout", f"{domain}/{LABEL}"], capture_output=True)
    PLIST.write_bytes(plistlib.dumps(plist))
    result = subprocess.run(["launchctl", "bootstrap", domain, str(PLIST)], capture_output=True, text=True)
    if result.returncode:
        print(result.stderr.strip())
        return 1
    print(f"installed {PLIST}; runs every {interval // 60} minutes and at login")
    return 0


def cmd_uninstall_service(args, config: dict) -> int:
    subprocess.run(["launchctl", "bootout", f"gui/{os.getuid()}/{LABEL}"], capture_output=True)
    PLIST.unlink(missing_ok=True)
    print("service removed")
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    sub.add_parser("check-access")
    p = sub.add_parser("init-tracker")
    p.add_argument("--apply", action="store_true")
    p = sub.add_parser("run-once")
    p.add_argument("--only", help="comma-separated Recipe IDs")
    p.add_argument("--limit", type=int)
    p.add_argument("--dry-run", action="store_true", help="no Mealie or tracker writes")
    sub.add_parser("status")
    sub.add_parser("progress")
    p = sub.add_parser("requeue")
    p.add_argument("ids", nargs="+")
    p.add_argument("--reason", default="manual requeue")
    p = sub.add_parser("decide-food")
    p.add_argument("name")
    group = p.add_mutually_exclusive_group(required=True)
    group.add_argument("--alias-of")
    group.add_argument("--distinct", metavar="REASON")
    p = sub.add_parser("approve-unit")
    p.add_argument("name")
    p.add_argument("--reason", required=True)
    sub.add_parser("digest")
    p = sub.add_parser("install-service")
    p.add_argument("--interval-minutes", type=float)
    sub.add_parser("uninstall-service")
    args = parser.parse_args(argv)
    config = load_config()
    handler = globals()["cmd_" + args.command.replace("-", "_")]
    return handler(args, config)


if __name__ == "__main__":
    raise SystemExit(main())
