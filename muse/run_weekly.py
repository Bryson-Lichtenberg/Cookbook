"""Run the cloud review, or prepare a private manual decision."""
import argparse
import json
import os
from pathlib import Path

from family import read_json, write_private
from family_weekly import bundle, make_decision, private_index, report, review
from planning import read_index
from weekly_io import Drive, push_indexes, send_email


def run(drive, index, publish, notify, *, public_enabled=False, dry=False):
    previous = drive.load("ledger")
    updated = review(index, previous, drive.submissions(), drive.load("decisions"),
                     public_enabled=public_enabled)
    files = bundle(index, updated)
    summary = report(updated)
    if dry:
        return files, summary
    # Persist decisions and pending notifications before any release. On a fresh
    # runner a failed push can be rebuilt from the ledger and current public data.
    if updated != previous:
        drive.save("ledger", updated)
    family = private_index(updated)
    if drive.load("private_index") != family:
        drive.save("private_index", family)
    if files:
        publish(files)
    if summary:
        notify(summary)
        if updated["unreported"]:
            updated["unreported"] = {}
            drive.save("ledger", updated)
    return files, summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    weekly = modes.add_parser("review")
    weekly.add_argument("--index", type=Path, default=Path("indexes"))
    weekly.add_argument("--dry-run", action="store_true")
    seed = modes.add_parser("seed-sources")
    seed.add_argument("private_export", type=Path)
    seed.add_argument("ledger", type=Path)
    seed.add_argument("--index", type=Path, default=Path("indexes"))
    manual = modes.add_parser("decide")
    manual.add_argument("submission", type=Path)
    manual.add_argument("decisions", type=Path)
    manual.add_argument("action", choices=["approve", "reject", "duplicate", "variation"])
    manual.add_argument("--reason", required=True)
    manual.add_argument("--reference")
    args = parser.parse_args()
    if args.mode == "seed-sources":
        from build_index import family_context

        _, _, _, sources = family_context(read_json(args.private_export), read_index(args.index))
        ledger = read_json(args.ledger) if args.ledger.exists() else {}
        ledger["curated_sources"] = sources
        write_private(args.ledger, ledger)
        print("Prepared private source reconciliation data.")
        return
    if args.mode == "decide":
        document = read_json(args.submission)
        decisions = read_json(args.decisions) if args.decisions.exists() else {}
        decisions[document["submission_id"]] = make_decision(document, args.action, args.reason, args.reference)
        write_private(args.decisions, decisions)
        print("Decision prepared. Replace the authorized decisions file before triggering review.")
        return

    step = "load index and Drive settings"
    try:
        index = read_index(args.index)
        drive = Drive(json.loads(os.environ["COOKBOOK_DRIVE"]))
        step = "review, store, publish, or notify"
        files, summary = run(drive, index, lambda files: push_indexes(args.index, files), send_email,
                             public_enabled=os.environ.get("COOKBOOK_PUBLIC_FAMILY") == "true",
                             dry=args.dry_run)
        print(f"Review finished. Index update: {bool(files)}. Activity: {bool(summary)}.")
        if summary:
            print("\n".join(summary.splitlines()[:5]))
    except Exception as error:
        # Exception text can contain Drive locators or untrusted private fields.
        message = f"Cookbook weekly review failed during {step} ({type(error).__name__})."
        print(message, flush=True)
        if not args.dry_run:
            try:
                run_url = (f"https://github.com/{os.environ['GITHUB_REPOSITORY']}/actions/runs/"
                           f"{os.environ['GITHUB_RUN_ID']}") if os.environ.get("GITHUB_RUN_ID") else ""
                send_email(message + "\n" + run_url, failed=True)
            except Exception:
                print("Failure notification could not be sent.", flush=True)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
