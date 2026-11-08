"""Read-only reconciliation of tracker worker state against Mealie, the Import Log, the local
journal and the batch manifests. Prints mismatches; changes nothing.

Run from the repo root: .venv/bin/python imports/worker/reconcile.py [--batch "Batch 03"]
The worker also runs check() on its own once every indexed recipe has been processed.
"""

from __future__ import annotations

import argparse
import collections
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
for path in (HERE.parents[1], HERE.parents[1] / "imports" / "tools", HERE):
    if str(path) not in sys.path:
        sys.path.insert(0, str(path))

import import_recipe as ir  # noqa: E402
import tracker as t  # noqa: E402
from processor import Manifests, OK_QA  # noqa: E402


def check(rows, tracker, manifests, state, client, bridge_batches, batch: str | None = None):
    """Returns (status counts, problems)."""
    problems: list[str] = []
    by_record: dict[str, list[dict]] = collections.defaultdict(list)
    page = 1
    while True:
        data = client.call("GET", "/api/recipes", query={"page": page, "perPage": 200})
        for summary in ir.items_of(data):
            recipe = client.call("GET", f"/api/recipes/{summary['slug']}")
            by_record[(recipe.get("extras") or {}).get("importRecordId") or ""].append(recipe)
        if page >= int(data.get("total_pages") or 1):
            break
        page += 1
    by_id = {r["id"]: r for recipes in by_record.values() for r in recipes}
    for record, recipes in by_record.items():
        if record and len(recipes) > 1:
            problems.append(f"duplicate Mealie recipes for {record}: {[r['slug'] for r in recipes]}")
    for recipe in by_record.get("", []):
        problems.append(f"Mealie recipe without importRecordId: {recipe['slug']}")

    log = tracker.sheets.get_values([f"{t.quote_tab(tracker.log_tab)}!A2:I"], render="FORMATTED_VALUE")[0]
    last_logged = {}
    for entry in log:
        if len(entry) > 4:
            last_logged[entry[1]] = entry[4]

    counts = collections.Counter()
    for row in rows:
        row_batch = row.get(t.BATCH)
        if batch and row_batch != batch:
            continue
        status = row.status
        counts[status or "(blank)"] += 1
        job = state.job(row.recipe_id)
        if status == t.IMPORTED:
            recipe = by_id.get(row.get(t.MEALIE_ID))
            if recipe is None:
                problems.append(f"{row.recipe_id}: tracker says Imported but Mealie id {row.get(t.MEALIE_ID)!r} not found")
            else:
                if recipe["slug"] != row.get(t.SLUG):
                    problems.append(f"{row.recipe_id}: tracker slug {row.get(t.SLUG)!r} != Mealie {recipe['slug']!r}")
                if job.get("import_record_id") and (recipe.get("extras") or {}).get("importRecordId") != job["import_record_id"]:
                    problems.append(f"{row.recipe_id}: Mealie record id differs from the journal")
            if row.get(t.IMPORTED_FLAG).lower() != "yes":
                problems.append(f"{row.recipe_id}: Imported but 'Imported to Mealie?' is {row.get(t.IMPORTED_FLAG)!r}")
            if job.get("status") != "imported":
                problems.append(f"{row.recipe_id}: Imported in tracker, journal says {job.get('status')!r}")
        if status in (t.IMPORTED, t.REVIEW, t.FAILED) and last_logged.get(row.recipe_id) != status:
            problems.append(f"{row.recipe_id}: tracker {status!r}, last Import Log entry {last_logged.get(row.recipe_id)!r}")
        if status == t.IMPORTING:
            problems.append(f"{row.recipe_id}: still Importing (claim {row.get(t.CLAIM)!r})")
        if status == "" and row.get(t.JSON_CREATED).lower() == "yes":
            entry = manifests.for_batch(row_batch).get(row.recipe_id) if row_batch else None
            why = "no manifest row" if not entry else f"manifest {entry.get('validationResult')}/{entry.get('qaStatus')}"
            eligible = bool(entry) and entry.get("validationResult") == "Pass" and entry.get("qaStatus") in OK_QA
            counts[f"blank: {why}"] += 1
            if eligible and row_batch in bridge_batches:
                problems.append(f"{row.recipe_id}: blank but eligible for the bridge ({why}); should import next cycle")
    counts["Mealie recipes"] = len(by_id)
    return counts, problems


def main(argv: list[str] | None = None) -> int:
    import worker as w
    from state import State

    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--batch", default=None, help="limit tracker rows to one batch label")
    args = parser.parse_args(argv)
    config = w.load_config()
    _, _, drive, tracker = w.google(config)
    rows = tracker.load()
    state = State(w.state_dir(config) / "state.db")
    client = ir.MealieClient(config["mealie_base_url"], w.mealie_token())
    manifests = Manifests(drive, config["conversion_folder_id"])
    counts, problems = check(rows, tracker, manifests, state, client, config.get("manifest_bridge_batches") or [], args.batch)
    for key, value in sorted(counts.items()):
        print(f"{value:5}  {key}")
    if problems:
        print(f"\n{len(problems)} issue(s):")
        for problem in problems:
            print(f"  - {problem}")
    else:
        print("\nno issues")
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
