"""Worker tests against in-memory Sheets, Drive and Mealie. The real importer, planner and
verifier run unchanged. Run: .venv/bin/python -m unittest discover -s imports/worker/tests -v"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import sqlite3
import tempfile
import unittest
import urllib.error
from datetime import datetime, timedelta, timezone
from pathlib import Path

from fakes import Crash, FakeClient, FakeDrive, FakeMealie, FakeSheets

import checks
import tracker as t
from backups import Backups
from processor import Processor
from state import AlreadyRunning, State, WorkerLock

HEADERS = [
    "Recipe ID", "Cookbook", "Section", "Recipe name", "PDF page (start)", "PDF page (end)", "Source PDF link", "Batch",
    "JSON created?", "JSON artifact link", "Imported to Mealie?", "Mealie slug", "Index basis", "Notes / QA", "Creator", "Source book ID",
]
CONFIG = {
    "conversion_folder_id": "conv",
    "manifest_bridge_batches": ["Batch 03"],
    "max_recipes_per_cycle": 40,
    "group_size": 2,
    "max_attempts": 3,
    "claim_timeout_minutes": 60,
    "missing_artifact_grace_minutes": 30,
}
FILE_IDS = {
    "B03-001": "file000000000000000000001",
    "B03-002": "file000000000000000000002",
    "B03-003": "file000000000000000000003",
    "B03-004": "file000000000000000000004",
}


def ingredient(quantity, unit, food, note=None):
    return {
        "title": None, "quantity": quantity, "unit": {"name": unit} if unit else None, "food": {"name": food},
        "note": note, "originalText": f"{quantity or ''} {unit or ''} {food}".strip(), "optional": False, "substitutions": [],
    }


def recipe(record_id, name, ingredients, steps=("Mix everything.",)):
    return {
        "name": name, "description": None, "recipeServings": 2, "recipeYieldQuantity": None, "recipeYield": None,
        "prepTime": None, "cookTime": None, "performTime": None, "totalTime": None, "orgURL": None,
        "recipeCategory": [], "tags": [{"name": "Test"}], "tools": [], "recipeIngredient": ingredients,
        "recipeInstructions": [{"title": None, "text": s, "durationSeconds": None} for s in steps],
        "nutrition": {"calories": "100", "proteinContent": "10"}, "notes": [],
        "extras": {"importRecordId": record_id, "sourceBookId": "test-book-2026"}, "settings": {"public": False, "showNutrition": True},
    }


def as_bytes(document) -> bytes:
    return (json.dumps(document, indent=2) + "\n").encode()


GOOD = {
    "B03-001": recipe("test-book-2026-p001-chicken-bowl", "Chicken Bowl", [ingredient(200, "gram", "chicken breast"), ingredient(1, "pinch", "salt")]),
    "B03-002": recipe("test-book-2026-p002-soy-glaze", "Soy Glaze", [ingredient(2, "tablespoon", "soy sauce"), ingredient(1, "tablespoon", "dark soy sauce")]),
    "B03-004": recipe("test-book-2026-p004-milk-shake", "Milk Shake", [ingredient(1, "cup", "milk")]),
}


class Clock:
    def __init__(self):
        self.value = datetime(2026, 11, 7, 17, 0, tzinfo=timezone(timedelta(hours=-7)))

    def __call__(self):
        return self.value

    def advance(self, **kw):
        self.value += timedelta(**kw)


class WorkerTestCase(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.clock = Clock()
        self.mealie = FakeMealie(
            foods=["chicken breast", "salt", "soy sauce", "milk", "feta cheese", "cumin", "mozzarella"],
            units=[("gram", "g"), ("cup", "c"), ("tablespoon", "tbsp"), ("teaspoon", "tsp"), ("pinch", None), ("ounce", "oz")],
        )
        self.drive = FakeDrive()
        self.drive.add_folder("conv", "_Mealie_Conversion")
        self.drive.add_folder("fold03", "Batch_03", "conv")
        self.manifest_rows = {}
        for rid, document in GOOD.items():
            self.publish(rid, document)
        self.manifest_rows["B03-003"] = {"validationResult": "No artifact", "qaStatus": "Held", "sha256": "", "importRecordId": ""}
        self.write_manifest()
        rows = [HEADERS]
        rows.append(self.inventory_row("B03-001", "Chicken Bowl", "Batch 03"))
        rows.append(self.inventory_row("B03-002", "Soy Glaze", "Batch 03"))
        rows.append(self.inventory_row("B03-003", "Held Thing", "Batch 03", json_created="No", link=False))
        rows.append(self.inventory_row("B03-004", "Milk Shake", "Batch 03"))
        rows.append(["BL-001", "Book", "Sec", "Backlog Recipe", 1, 1, "", "Backlog", "No", "", "No", "", "", "", "", ""])
        self.sheets = FakeSheets({"Overview": [["Total", "=COUNTA('Recipe Inventory'!A2:A1006)"]], "Recipe Inventory": rows})
        tracker = t.Tracker(self.sheets, "Recipe Inventory", "Import Log")
        tracker.ensure_schema(apply=True)
        self.db = self.tmp / "mealie.db"
        sqlite3.connect(self.db).executescript("CREATE TABLE recipes (id TEXT); INSERT INTO recipes VALUES ('x');")
        self.decisions_path = self.tmp / "catalog_decisions.json"
        self.decisions_path.write_text('{"version": 1, "distinct_foods": {}, "approved_units": {}}')
        self.hooks = {}

    def inventory_row(self, rid, name, batch, json_created="Yes", link=True):
        cell = f'=HYPERLINK("https://drive.google.com/file/d/{FILE_IDS[rid]}/view?usp=drivesdk","Open JSON")' if link else ""
        return [rid, "Book", "Sec", name, 1, 1, "https://drive.google.com/file/d/src/view", batch, json_created, cell, "No", "", "TOC", "Work QA note.", "", ""]

    def publish(self, rid, document, manifest=True, qa="Ready"):
        data = as_bytes(document)
        self.drive.put(FILE_IDS[rid], f"{rid}.json", data, "fold03")
        if manifest:
            self.manifest_rows[rid] = {
                "validationResult": "Pass", "qaStatus": qa, "sha256": hashlib.sha256(data).hexdigest(),
                "importRecordId": document["extras"]["importRecordId"],
            }

    def write_manifest(self):
        out = io.StringIO()
        writer = csv.DictWriter(out, fieldnames=["recipeId", "validationResult", "qaStatus", "importRecordId", "sha256"])
        writer.writeheader()
        for rid, row in self.manifest_rows.items():
            writer.writerow({"recipeId": rid, **row})
        self.drive.put("manifest03", "MANIFEST.csv", out.getvalue().encode(), "fold03")

    def processor(self, worker_id="cursor-worker@test"):
        state = State(self.tmp / "state" / "state.db")
        tracker = t.Tracker(self.sheets, "Recipe Inventory", "Import Log")
        return Processor(
            config=CONFIG,
            tracker=tracker,
            drive=self.drive,
            state=state,
            mealie_factory=lambda: FakeClient(self.mealie),
            backups=Backups(state, self.db, self.tmp / "backups", 2, 3, 2),
            decisions=checks.Decisions(self.decisions_path),
            worker_id=worker_id,
            artifact_dir=self.tmp / "artifacts",
            now=self.clock,
            hooks=self.hooks,
        )

    def run_cycle(self, **kw):
        return self.processor().run(**kw)

    def row(self, rid) -> t.Row:
        tracker = t.Tracker(self.sheets, "Recipe Inventory", "Import Log")
        return next(r for r in tracker.load() if r.recipe_id == rid)

    def set_status(self, rid, status, claim=None):
        tracker = t.Tracker(self.sheets, "Recipe Inventory", "Import Log")
        row = next(r for r in tracker.load() if r.recipe_id == rid)
        updates = {(row.number, t.STATUS): status}
        if claim is not None:
            updates[(row.number, t.CLAIM)] = claim
        tracker.write(updates)

    def non_progress_writes(self) -> int:
        return sum(1 for range_, _ in self.sheets.writes if not range_.startswith(f"'{t.PROGRESS_TAB}'"))

    def work_columns(self):
        """Columns A-P (Work's) of every inventory row."""
        return [r[:16] for r in self.sheets.grids["Recipe Inventory"]]


class QueueTests(WorkerTestCase):
    def test_ready_and_manifest_bridge_import_exactly_once(self):
        self.set_status("B03-001", t.READY)
        report = self.run_cycle()
        self.assertEqual(report.counts(), {t.IMPORTED: 3})
        for rid, document in GOOD.items():
            row = self.row(rid)
            self.assertEqual(row.status, t.IMPORTED, rid)
            self.assertEqual(row.get(t.IMPORTED_FLAG), "Yes")
            self.assertEqual(len(self.mealie.by_record(document["extras"]["importRecordId"])), 1)
            self.assertEqual(row.get(t.SLUG), self.mealie.by_record(document["extras"]["importRecordId"])[0]["slug"])
            self.assertEqual(row.get(t.SHA), hashlib.sha256(as_bytes(document)).hexdigest())
            self.assertEqual(row.get(t.CLAIM), "")
        recipes_before = len(self.mealie.recipes)
        writes_before = self.non_progress_writes()
        report = self.run_cycle()
        self.assertEqual(report.outcomes, [])
        self.assertEqual(len(self.mealie.recipes), recipes_before)
        self.assertEqual(self.non_progress_writes(), writes_before)
        self.assertEqual(len(self.sheets.grids["Import Log"]), 1 + 3)

    def test_rows_work_has_not_marked_ready_are_untouched(self):
        before = self.work_columns()
        self.run_cycle()
        held, backlog = self.row("B03-003"), self.row("BL-001")
        self.assertEqual(held.status, "")
        self.assertEqual(backlog.status, "")
        self.assertEqual(held.get(t.DETAIL), "")
        after = self.work_columns()
        for index, (old, new) in enumerate(zip(before, after)):
            old_cells = [c for i, c in enumerate(old) if HEADERS[i] not in (t.IMPORTED_FLAG, t.SLUG)]
            new_cells = [c for i, c in enumerate(new) if HEADERS[i] not in (t.IMPORTED_FLAG, t.SLUG)]
            self.assertEqual(old_cells, new_cells, f"row {index + 1} Work columns changed")
        self.assertEqual(self.sheets.grids["Overview"], [["Total", "=COUNTA('Recipe Inventory'!A2:A1006)"]])

    def test_bridge_only_for_configured_batches(self):
        tracker = t.Tracker(self.sheets, "Recipe Inventory", "Import Log")
        row = next(r for r in tracker.load() if r.recipe_id == "B03-004")
        tracker.write({(row.number, t.BATCH): "Batch 04"})
        self.run_cycle()
        self.assertEqual(self.row("B03-004").status, "")
        self.assertEqual(self.mealie.by_record(GOOD["B03-004"]["extras"]["importRecordId"]), [])

    def test_batch_04_ready_row_imports_once_without_a_manifest(self):
        self.drive.add_folder("fold04", "Batch_04", "conv")
        self.drive.put(FILE_IDS["B03-004"], "B03-004.json", as_bytes(GOOD["B03-004"]), "fold04")
        tracker = t.Tracker(self.sheets, "Recipe Inventory", "Import Log")
        row = next(r for r in tracker.load() if r.recipe_id == "B03-004")
        tracker.write({(row.number, t.BATCH): "Batch 04"})
        self.run_cycle()
        self.assertEqual(self.row("B03-004").status, "")
        self.set_status("B03-004", t.READY)
        self.run_cycle()
        self.run_cycle()
        self.assertEqual(self.row("B03-004").status, t.IMPORTED)
        self.assertEqual(len(self.mealie.by_record(GOOD["B03-004"]["extras"]["importRecordId"])), 1)

    def test_invalid_recipe_is_isolated_and_others_import(self):
        broken = json.loads(json.dumps(GOOD["B03-002"]))
        broken["recipeIngredient"][0]["quantity"] = None  # unit without quantity breaks contract v1.1
        self.publish("B03-002", broken)
        self.write_manifest()
        report = self.run_cycle()
        self.assertEqual(self.row("B03-002").status, t.FAILED)
        self.assertIn("schema", self.row("B03-002").get(t.DETAIL))
        self.assertEqual(self.mealie.by_record(broken["extras"]["importRecordId"]), [])
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)
        self.assertEqual(self.row("B03-004").status, t.IMPORTED)
        self.assertEqual(report.counts(), {t.IMPORTED: 2, t.FAILED: 1})

    def test_manifest_sha_mismatch_waits_then_fails(self):
        changed = json.loads(json.dumps(GOOD["B03-001"]))
        changed["recipeServings"] = 4
        self.drive.put(FILE_IDS["B03-001"], "B03-001.json", as_bytes(changed), "fold03")  # manifest still has the old hash
        self.set_status("B03-001", t.READY)
        report = self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.READY)
        self.assertTrue(any("sha256" in d for d in report.deferred))
        self.clock.advance(minutes=31)
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.FAILED)
        self.assertEqual(self.mealie.by_record(changed["extras"]["importRecordId"]), [])

    def test_missing_artifact_on_ready_row_fails_after_grace(self):
        del self.drive.files[FILE_IDS["B03-001"]]
        self.set_status("B03-001", t.READY)
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.READY)
        self.clock.advance(minutes=31)
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.FAILED)
        self.assertIn("not found", self.row("B03-001").get(t.DETAIL))

    def test_dry_run_writes_nothing(self):
        writes = len(self.sheets.writes)
        report = self.run_cycle(dry_run=True)
        self.assertEqual(len(self.sheets.writes), writes)
        self.assertEqual(self.mealie.recipes, {})
        self.assertEqual({o.status for o in report.outcomes}, {"Would import"})


class RestartTests(WorkerTestCase):
    def test_crash_after_mealie_write_resumes_without_duplicate(self):
        def crash(item):
            raise Crash("killed after upsert")

        self.hooks["after_upsert"] = crash
        with self.assertRaises(Crash):
            self.run_cycle(only={"B03-001"})
        record = GOOD["B03-001"]["extras"]["importRecordId"]
        self.assertEqual(len(self.mealie.by_record(record)), 1)
        self.assertEqual(self.row("B03-001").status, t.IMPORTING)
        self.hooks.clear()
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)
        self.assertEqual(len(self.mealie.by_record(record)), 1)
        self.assertEqual(len(self.mealie.recipes), 1)

    def test_crash_between_create_and_update_adopts_half_created_recipe(self):
        self.mealie.fail("PUT", "/api/recipes/", Crash("killed inside the importer"))
        with self.assertRaises(Crash):
            self.run_cycle(only={"B03-001"})
        self.assertEqual(len(self.mealie.recipes), 1)
        self.assertEqual(self.mealie.by_record(GOOD["B03-001"]["extras"]["importRecordId"]), [])
        self.run_cycle(only={"B03-001"})
        self.assertEqual(len(self.mealie.recipes), 1)
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)
        self.assertIn("half-created", self.row("B03-001").get(t.DETAIL))

    def test_tracker_write_failure_after_import_does_not_duplicate(self):
        state = {"armed": True}

        def fail_result_write(range_, values):
            if state["armed"] and values == [[t.IMPORTED]]:
                state["armed"] = False
                raise Crash("network dropped while writing results")

        self.sheets.on_write = fail_result_write
        with self.assertRaises(Crash):
            self.run_cycle(only={"B03-004"})
        self.sheets.on_write = None
        self.assertEqual(self.row("B03-004").status, t.IMPORTING)
        self.run_cycle(only={"B03-004"})
        self.assertEqual(self.row("B03-004").status, t.IMPORTED)
        self.assertIn("already imported", self.row("B03-004").get(t.DETAIL))
        self.assertEqual(len(self.mealie.by_record(GOOD["B03-004"]["extras"]["importRecordId"])), 1)

    def test_transient_mealie_errors_retry_then_fail(self):
        import import_recipe as ir

        self.mealie.fail("PUT", "/api/recipes/", ir.ImportError("PUT /api/recipes/x -> HTTP 503: busy"), times=10)
        self.run_cycle(only={"B03-001"})
        row = self.row("B03-001")
        self.assertEqual(row.status, t.IMPORTING)
        self.assertIn("Retry pending (attempt 1/3)", row.get(t.DETAIL))
        self.run_cycle(only={"B03-001"})
        self.assertIn("attempt 2/3", self.row("B03-001").get(t.DETAIL))
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.FAILED)
        self.assertEqual(len(self.mealie.recipes), 1)

    def test_mealie_down_claims_nothing(self):
        self.mealie.down = True
        from processor import CycleAbort

        with self.assertRaises(CycleAbort):
            self.run_cycle()
        self.assertEqual(self.row("B03-001").status, "")
        self.assertEqual(self.row("B03-002").status, "")

    def test_republished_json_updates_the_same_recipe(self):
        self.run_cycle(only={"B03-001"})
        recipe_id = self.row("B03-001").get(t.MEALIE_ID)
        changed = json.loads(json.dumps(GOOD["B03-001"]))
        changed["name"] = "Chicken Rice Bowl"  # renamed: the name search alone would miss the old recipe
        changed["recipeIngredient"][0]["quantity"] = 250
        self.publish("B03-001", changed)
        self.write_manifest()
        self.set_status("B03-001", t.READY)
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)
        recipes = self.mealie.by_record(changed["extras"]["importRecordId"])
        self.assertEqual(len(recipes), 1)
        self.assertEqual(recipes[0]["id"], recipe_id)
        self.assertEqual(self.row("B03-001").get(t.SLUG), "chicken-rice-bowl")
        self.assertEqual(recipes[0]["recipeIngredient"][0]["quantity"], 250)

    def test_name_taken_by_another_recipe_goes_to_review_before_any_write(self):
        self.run_cycle(only={"B03-001"})
        twin = json.loads(json.dumps(GOOD["B03-002"]))
        twin["name"] = GOOD["B03-001"]["name"]
        self.publish("B03-002", twin)
        self.write_manifest()
        before = set(self.mealie.recipes)
        self.run_cycle(only={"B03-002"})
        row = self.row("B03-002")
        self.assertEqual(row.status, t.REVIEW)
        self.assertIn("distinct name", row.get(t.DETAIL))
        self.assertEqual(set(self.mealie.recipes), before)
        renamed = dict(twin, name=f"{twin['name']} (Slow Cooker)")
        self.publish("B03-002", renamed)
        self.write_manifest()
        self.set_status("B03-002", t.READY)
        self.run_cycle(only={"B03-002"})
        self.assertEqual(self.row("B03-002").status, t.IMPORTED)
        self.assertEqual(len(self.mealie.recipes), len(before) + 1)


class ClaimTests(WorkerTestCase):
    def test_lock_allows_one_worker(self):
        lock = self.tmp / "worker.lock"
        with WorkerLock(lock):
            with self.assertRaises(AlreadyRunning):
                with WorkerLock(lock):
                    pass
        with WorkerLock(lock):
            pass

    def test_foreign_claim_respected_until_stale(self):
        claim = f"cursor-worker@other | {self.clock().isoformat(timespec='seconds')} | attempt 1"
        self.set_status("B03-001", t.IMPORTING, claim)
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").get(t.CLAIM), claim)
        self.assertEqual(self.mealie.recipes, {})
        self.clock.advance(minutes=61)
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)

    def test_row_changed_by_someone_else_during_import_is_not_overwritten(self):
        def work_edits(items):
            self.set_status("B03-001", t.REVIEW)

        self.hooks["after_claim"] = work_edits
        report = self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.REVIEW)
        self.assertTrue(report.conflicts)
        self.assertEqual(self.mealie.recipes, {})

    def test_result_not_written_over_an_edit_made_during_the_import(self):
        def work_edits(item):
            self.set_status("B03-001", t.READY, claim="")

        self.hooks["after_upsert"] = work_edits
        report = self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.READY)
        self.assertEqual(self.row("B03-001").get(t.SLUG), "")
        self.assertTrue(any("row changed while processing" in c for c in report.conflicts))
        self.hooks.clear()
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)
        self.assertEqual(len(self.mealie.by_record(GOOD["B03-001"]["extras"]["importRecordId"])), 1)

    def test_status_cleared_by_work_between_read_and_claim(self):
        tracker = t.Tracker(self.sheets, "Recipe Inventory", "Import Log")
        original_read = tracker.read_cells
        processor = self.processor()
        processor.tracker = tracker

        def read_then_change(rows, headers):
            if headers == (t.ID, t.STATUS, t.CLAIM) and not getattr(read_then_change, "done", False):
                read_then_change.done = True
                self.set_status("B03-001", "")
            return original_read(rows, headers)

        self.set_status("B03-001", t.READY)
        tracker.read_cells = read_then_change
        report = processor.run(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, "")
        self.assertTrue(report.conflicts)


class CatalogTests(WorkerTestCase):
    def test_lookalike_food_goes_to_review_then_imports_after_alias(self):
        feta = recipe("test-book-2026-p005-greek-salad", "Greek Salad", [ingredient(50, "gram", "feta")])
        self.publish("B03-001", feta)
        self.write_manifest()
        self.run_cycle(only={"B03-001"})
        row = self.row("B03-001")
        self.assertEqual(row.status, t.REVIEW)
        self.assertIn("feta cheese", row.get(t.DETAIL))
        self.assertEqual(self.mealie.recipes, {})
        writes = len(self.sheets.writes)
        self.run_cycle(only={"B03-001"})  # nothing changed: no churn
        self.assertEqual(len(self.sheets.writes), writes)
        self.mealie.add_alias("feta cheese", "feta")
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)
        imported = self.mealie.by_record("test-book-2026-p005-greek-salad")[0]
        self.assertEqual(imported["recipeIngredient"][0]["food"]["name"], "feta cheese")

    def test_recheck_rewrites_detail_when_the_remaining_question_changes(self):
        both = recipe("test-book-2026-p007-salad", "Salad", [ingredient(50, "gram", "feta"), ingredient(1, "teaspoon", "ground cumin")])
        self.publish("B03-001", both)
        self.write_manifest()
        self.run_cycle(only={"B03-001"})
        self.assertIn("'feta'", self.row("B03-001").get(t.DETAIL))
        self.mealie.add_alias("feta cheese", "feta")
        self.run_cycle(only={"B03-001"})
        row = self.row("B03-001")
        self.assertEqual(row.status, t.REVIEW)
        self.assertNotIn("'feta'", row.get(t.DETAIL))
        self.assertIn("'ground cumin'", row.get(t.DETAIL))
        writes = len(self.sheets.writes)
        self.run_cycle(only={"B03-001"})
        self.assertEqual(len(self.sheets.writes), writes)

    def test_resolved_review_is_not_starved_by_new_work(self):
        feta = recipe("test-book-2026-p005-greek-salad", "Greek Salad", [ingredient(50, "gram", "feta")])
        self.publish("B03-001", feta)
        self.write_manifest()
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.REVIEW)
        self.mealie.add_alias("feta cheese", "feta")
        self.run_cycle(limit=1)
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)
        self.assertEqual(self.row("B03-002").status, "")

    def test_new_unit_review_then_approved(self):
        scoop = recipe("test-book-2026-p006-protein-shake", "Protein Shake", [ingredient(1, "scoop", "protein powder")])
        self.publish("B03-001", scoop)
        self.write_manifest()
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.REVIEW)
        self.assertIn("new unit 'scoop'", self.row("B03-001").get(t.DETAIL))
        checks.Decisions(self.decisions_path).save(approved_units={"scoop": "count unit, contract v1.2"})
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)

    def test_same_food_in_two_convertible_units_needs_a_json_fix(self):
        doubled = recipe("test-book-2026-p007-double-milk", "Double Milk", [ingredient(1, "cup", "milk"), ingredient(2, "tablespoon", "milk")])
        self.publish("B03-001", doubled)
        self.write_manifest()
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.REVIEW)
        self.assertIn("Fix the JSON", self.row("B03-001").get(t.DETAIL))
        self.mealie.foods.append({"id": "new", "name": "anything", "aliases": []})
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.REVIEW)  # json problems are not retried on catalog change

    def test_manifest_held_but_marked_ready_goes_to_review(self):
        self.publish("B03-004", GOOD["B03-004"], qa="Held")
        self.manifest_rows["B03-004"]["validationResult"] = "Pass"
        self.write_manifest()
        self.set_status("B03-004", t.READY)
        self.run_cycle(only={"B03-004"})
        self.assertEqual(self.row("B03-004").status, t.REVIEW)
        self.assertEqual(self.mealie.recipes, {})

    def test_legacy_manifest_with_review_imports_as_review_before_cooking(self):
        document = GOOD["B03-001"]
        out = io.StringIO()
        fields = [
            "recipeId", "recipe", "cookbook", "sourcePdf", "sourcePages", "importRecordId",
            "jsonFilename", "artifactUrl", "validationResult", "sourceFidelity", "review",
        ]
        writer = csv.DictWriter(out, fieldnames=fields)
        writer.writeheader()
        writer.writerow({
            "recipeId": "B03-001",
            "recipe": "Chicken Bowl",
            "validationResult": "Pass",
            "importRecordId": document["extras"]["importRecordId"],
            "review": "Check the salt before serving.",
        })
        self.drive.put("manifest03", "MANIFEST.csv", out.getvalue().encode(), "fold03")
        self.set_status("B03-001", t.READY)
        self.run_cycle(only={"B03-001"})
        row = self.row("B03-001")
        self.assertEqual(row.status, t.IMPORTED, row.get(t.DETAIL))
        self.assertIn("Work QA: review before cooking", row.get(t.DETAIL))
        self.assertEqual(len(self.mealie.by_record(document["extras"]["importRecordId"])), 1)

    def test_blank_qa_status_column_still_needs_review(self):
        self.manifest_rows["B03-004"]["qaStatus"] = ""
        self.write_manifest()
        self.set_status("B03-004", t.READY)
        self.run_cycle(only={"B03-004"})
        row = self.row("B03-004")
        self.assertEqual(row.status, t.REVIEW)
        self.assertIn("MANIFEST.csv marks this recipe ? / Pass", row.get(t.DETAIL))
        self.assertEqual(self.mealie.recipes, {})

    def test_mealie_foods_tab_tracks_catalog_and_skips_unchanged(self):
        self.mealie.add_alias("feta cheese", "feta")
        self.run_cycle(only={"B03-002"})
        foods = {r[0]: r[1] for r in self.sheets.grids[t.CATALOG_TAB][1:] if r and r[0]}
        self.assertIn("dark soy sauce", foods)
        self.assertEqual(foods["feta cheese"], "feta")
        writes = len(self.sheets.writes)
        self.run_cycle(only={"B03-002"})
        self.assertEqual(len(self.sheets.writes), writes)

    def test_lookalike_rules(self):
        catalog = {"feta cheese": "feta cheese", "soy sauce": "soy sauce", "cumin": "cumin", "mozzarella": "mozzarella", "basil": "basil"}
        self.assertTrue(checks.lookalikes("feta", catalog))
        self.assertTrue(checks.lookalikes("ground cumin", catalog))
        self.assertTrue(checks.lookalikes("mozarella", catalog))
        self.assertTrue(checks.lookalikes("cheese feta", catalog))
        self.assertEqual(checks.lookalikes("dark soy sauce", catalog), [])
        self.assertEqual(checks.lookalikes("gochujang", catalog), [])


    def test_spelling_variant_is_aliased_and_imported(self):
        self.mealie.foods.append({"id": "crumb", "name": "bread crumb", "pluralName": None, "aliases": []})
        doc = recipe("test-book-2026-p008-meatballs", "Meatballs", [ingredient(30, "gram", "breadcrumbs"), ingredient(1, "pinch", "salt")])
        self.publish("B03-001", doc)
        self.write_manifest()
        self.run_cycle(only={"B03-001"})
        row = self.row("B03-001")
        self.assertEqual(row.status, t.IMPORTED, row.get(t.DETAIL))
        self.assertIn("'breadcrumbs' -> 'bread crumb'", row.get(t.DETAIL))
        food = next(f for f in self.mealie.foods if f["id"] == "crumb")
        self.assertEqual(food["aliases"], [{"name": "breadcrumbs"}])
        imported = self.mealie.by_record("test-book-2026-p008-meatballs")[0]
        self.assertEqual(imported["recipeIngredient"][0]["food"]["name"], "bread crumb")
        self.assertEqual(json.loads(self.decisions_path.read_text())["aliases_added"], {"breadcrumbs": "bread crumb"})

    def test_variant_rules(self):
        def foods(*names):
            return {checks.ir.normalize(n): {"id": n, "name": n} for n in names}

        self.assertEqual(checks.variant_twin("canned san marzano tomatoes", foods("canned san marzano tomato"))["name"], "canned san marzano tomato")
        self.assertEqual(
            checks.variant_twin("roasted garlic brown butter seasoning", foods("roasted garlic and brown butter seasoning"))["name"],
            "roasted garlic and brown butter seasoning",
        )
        self.assertEqual(checks.variant_twin("half & half", foods("half and half"))["name"], "half and half")
        self.assertIsNone(checks.variant_twin("tomatoes", foods("tomato")))  # single words wait for a decision
        self.assertIsNone(checks.variant_twin("red peppers", foods("red pepper")))  # pepper(s) can be a spice or a vegetable
        self.assertIsNone(checks.variant_twin("2% american cheese", foods("american cheese")))
        self.assertIsNone(checks.variant_twin("sweet relish", foods("sweet pickle relish")))
        self.assertIsNone(checks.variant_twin("bread crumbs", foods("bread crumb", "breadcrumb")))  # two candidates

    def test_decisions_tab_alias_and_distinct_rows(self):
        both = recipe("test-book-2026-p009-salad", "Salad", [ingredient(50, "gram", "feta"), ingredient(1, "teaspoon", "ground cumin")])
        self.publish("B03-001", both)
        self.write_manifest()
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.REVIEW)
        self.assertIn("Catalog Decisions tab", self.row("B03-001").get(t.DETAIL))
        tab = self.sheets.grids[t.DECISIONS_TAB]
        self.assertEqual(tab[0], list(t.DECISIONS_HEADERS))
        tab.append(["feta", "Alias", "feta cheese", "Panel says feta cheese crumbles", "Work", ""])
        tab.append(["ground cumin", "Distinct", "", "Ground spice, not whole seed", "Work", ""])
        tab.append(["mystery", "Alias", "no such food", "", "Work", ""])
        tab.append(["old", "Distinct", "", "", "Work", "Applied earlier"])
        self.run_cycle()
        self.assertEqual(self.row("B03-001").status, t.IMPORTED, self.row("B03-001").get(t.DETAIL))
        self.assertTrue(tab[1][5].startswith("Applied"), tab[1])
        self.assertTrue(tab[2][5].startswith("Applied"), tab[2])
        self.assertTrue(tab[3][5].startswith("Rejected: no existing food"), tab[3])
        self.assertEqual(tab[4][5], "Applied earlier")
        self.assertNotIn("old", checks.Decisions(self.decisions_path).distinct_foods)
        names = [i["food"]["name"] for i in self.mealie.by_record("test-book-2026-p009-salad")[0]["recipeIngredient"]]
        self.assertEqual(names, ["feta cheese", "ground cumin"])


class OperationTests(WorkerTestCase):
    def test_held_status_is_never_imported(self):
        self.set_status("B03-001", t.HELD)
        self.run_cycle()
        self.assertEqual(self.row("B03-001").status, t.HELD)
        self.assertEqual(self.mealie.by_record(GOOD["B03-001"]["extras"]["importRecordId"]), [])

    def test_time_budget_leaves_the_rest_for_the_next_pass(self):
        processor = self.processor()
        processor.config = dict(CONFIG, max_cycle_minutes=0)
        report = processor.run()
        self.assertEqual(report.outcomes, [])
        self.assertTrue(any("time budget" in w for w in report.warnings))
        self.run_cycle()
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)

    def test_progress_distinguishes_empty_queue_from_completion(self):
        self.run_cycle()
        values = {r[0]: r[1] for r in self.sheets.grids[t.PROGRESS_TAB] if r and r[0]}
        self.assertEqual(values["Total indexed recipes"], 5)
        self.assertEqual(values["Imported"], 3)
        self.assertEqual(values["Not yet converted"], 2)
        self.assertIn("not completion", values["Migration state"])
        self.assertIsNone(processor_state(self).get("final_reconciliation"))

        self.set_status("B03-003", t.HELD)
        grid = self.sheets.grids["Recipe Inventory"]
        notes = HEADERS.index("Notes / QA")
        grid[5][notes] = "Batch 05 QA: Held — panel and method disagree."
        self.run_cycle()
        values = {r[0]: r[1] for r in self.sheets.grids[t.PROGRESS_TAB] if r and r[0]}
        self.assertEqual(values["Held for source review"], 2)
        self.assertTrue(values["Migration state"].startswith("Complete"), values["Migration state"])
        self.assertIn("passed", values["Final reconciliation"])
        calls = len(self.mealie.calls)
        self.run_cycle()
        self.assertLess(len(self.mealie.calls) - calls, 20)  # reconciliation is not repeated while counts are unchanged


    def test_holds_listed_only_in_held_recipes_md_count_as_held(self):
        text = "# Batch 03 held recipes\n\n- **BL-001 · Backlog Recipe** (PDF p. 1). Panel and steps disagree; see B03-001.\n"
        self.drive.put("held03", "HELD_RECIPES.md", text.encode(), "fold03")
        import progress

        state = processor_state(self)
        self.assertEqual(progress.held_ids(self.drive, "conv", state), {"BL-001"})
        self.drive.files["held03"]["data"] = b"# none\n"
        self.assertEqual(progress.held_ids(self.drive, "conv", state), set())
        self.drive.files["held03"]["data"] = text.encode()
        self.run_cycle()
        values = {r[0]: r[1] for r in self.sheets.grids[t.PROGRESS_TAB] if r and r[0]}
        self.assertEqual(values["Held for source review"], 1)
        self.assertEqual(values["Not yet converted"], 1)


def processor_state(case) -> State:
    return State(case.tmp / "state" / "state.db")


class TrackerSetupTests(WorkerTestCase):
    def test_init_appends_columns_and_log_tab_without_touching_existing_cells(self):
        header = self.sheets.grids["Recipe Inventory"][0]
        self.assertEqual(header[:16], HEADERS)
        self.assertEqual(header[16:], list(t.WORKER_COLUMNS))
        self.assertEqual(self.sheets.grids["Import Log"][0], list(t.LOG_HEADERS))
        self.assertEqual(self.sheets.grids[t.CATALOG_TAB][0], list(t.CATALOG_HEADERS))
        self.assertEqual(self.sheets.validations[0]["range"]["startColumnIndex"], 16)
        before = [list(r) for r in self.sheets.grids["Recipe Inventory"]]
        actions = t.Tracker(self.sheets, "Recipe Inventory", "Import Log").ensure_schema(apply=True)
        self.assertEqual(self.sheets.grids["Recipe Inventory"], before)
        self.assertFalse(any(a.startswith("add columns") or a.startswith("create tab") for a in actions))

    def test_columns_found_by_header_after_work_inserts_a_column(self):
        for row in self.sheets.grids["Recipe Inventory"]:
            row.insert(3, "Inserted by Work" if row is self.sheets.grids["Recipe Inventory"][0] else "")
        self.set_status("B03-001", t.READY)
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)
        self.assertEqual(self.sheets.grids["Recipe Inventory"][1][4], "Chicken Bowl")


class BackupTests(WorkerTestCase):
    def test_backup_before_first_write_and_throttled(self):
        self.run_cycle(only={"B03-001"})
        self.assertEqual(len(self.mealie.backups), 1)
        self.assertEqual(len(list((self.tmp / "backups").glob("*.db"))), 1)
        self.run_cycle(only={"B03-002"})
        self.assertEqual(len(self.mealie.backups), 1)
        self.clock.advance(hours=3)
        self.run_cycle(only={"B03-004"})
        self.assertEqual(len(self.mealie.backups), 2)

    def test_backup_failure_imports_nothing_and_keeps_claim(self):
        import import_recipe as ir

        self.mealie.fail("POST", "/api/admin/backups", ir.ImportError("POST /api/admin/backups -> HTTP 500: disk full"))
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.mealie.recipes, {})
        self.assertEqual(self.row("B03-001").status, t.IMPORTING)
        self.run_cycle(only={"B03-001"})
        self.assertEqual(self.row("B03-001").status, t.IMPORTED)


if __name__ == "__main__":
    unittest.main()
