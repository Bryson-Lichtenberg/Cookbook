"""parse_detail coverage for import-worker triage. No network."""

from __future__ import annotations

import ast
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

WORKER = Path(__file__).resolve().parent.parent
if str(WORKER) not in sys.path:
    sys.path.insert(0, str(WORKER))

import tracker as t
import triage

CATALOG = (
    "new food 'sharp cheddar' is a less specific name for existing 'extra sharp cheddar cheese', "
    "new food 'ancho chili powder' is spelled like existing 'ancho chile powder'. "
    "Same product: add an Alias row ..."
)
NAME_CLASH = (
    "name 'Greek Salad' is already used by Mealie recipe 'greek-salad' from another source, "
    "and Mealie needs unique names. Fix the JSON with a distinct name (for example add the book or variant), "
    "then set Ready for import."
)
UNIT = (
    "new unit 'scoop' (Mealie cannot convert it; map it to an existing unit or approve it). "
    "Same product: add an Alias row on the Catalog Decisions tab. Different product: add a Distinct row. "
    "The worker retries on its own."
)
MIXED = (
    "new food 'sharp cheddar' is a less specific name for existing 'extra sharp cheddar cheese', "
    "'milk' appears in cup, tablespoon in one recipe; Mealie adds the raw numbers. "
    "Fix the JSON, then set Ready for import."
)


class ParseDetailTests(unittest.TestCase):
    def test_catalog_review(self):
        self.assertEqual(
            triage.parse_detail(CATALOG),
            {
                "new_foods": ["sharp cheddar", "ancho chili powder"],
                "existing": ["extra sharp cheddar cheese", "ancho chile powder"],
                "units": [],
                "other": False,
            },
        )

    def test_name_clash(self):
        parsed = triage.parse_detail(NAME_CLASH)
        self.assertEqual(parsed["new_foods"], [])
        self.assertEqual(parsed["existing"], [])
        self.assertEqual(parsed["units"], [])
        self.assertTrue(parsed["other"])

    def test_new_unit(self):
        parsed = triage.parse_detail(UNIT)
        self.assertEqual(parsed["new_foods"], [])
        self.assertEqual(parsed["existing"], [])
        self.assertEqual(parsed["units"], ["scoop"])
        self.assertFalse(parsed["other"])

    def test_mixed_catalog_and_source_fix(self):
        parsed = triage.parse_detail(MIXED)
        self.assertEqual(parsed["new_foods"], ["sharp cheddar"])
        self.assertEqual(parsed["existing"], ["extra sharp cheddar cheese"])
        self.assertEqual(parsed["units"], [])
        self.assertTrue(parsed["other"])

    def test_schema_and_manifest_are_other(self):
        schema = "JSON fails mealie_import.schema.json v1.1: recipeIngredient/0: missing food"
        manifest = "MANIFEST.csv marks this recipe Held / Pass; not imported"
        self.assertTrue(triage.parse_detail(schema)["other"])
        self.assertTrue(triage.parse_detail(manifest)["other"])
        self.assertEqual(triage.parse_detail(schema)["new_foods"], [])

    def test_duplicates_keep_first_seen_order(self):
        detail = (
            "new food 'salt' is spelled like existing 'salt', "
            "new unit 'scoop' (Mealie cannot convert it; map it to an existing unit or approve it), "
            "new food 'salt' has the same words as existing 'kosher salt', "
            "new unit 'scoop' (Mealie cannot convert it; map it to an existing unit or approve it)"
        )
        parsed = triage.parse_detail(detail)
        self.assertEqual(parsed["new_foods"], ["salt"])
        self.assertEqual(parsed["existing"], ["salt", "kosher salt"])
        self.assertEqual(parsed["units"], ["scoop"])
        self.assertFalse(parsed["other"])

    def test_import_does_not_load_google(self):
        tree = ast.parse(Path(triage.__file__).read_text())
        imported = []
        for node in tree.body:
            if isinstance(node, ast.Import):
                imported.extend(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.append(node.module.split(".")[0])
        for name in imported:
            self.assertNotIn(name, {"worker", "google", "google_api", "processor", "checks"})
        self.assertNotIn("worker", triage.__dict__)


class ReportTests(unittest.TestCase):
    def test_decided_food_and_existing_uses(self):
        record = "creami-cravings-2025-p001-soup-recipe-extra"
        document = {
            "extras": {"importRecordId": record},
            "recipeIngredient": [
                {"food": {"name": "Brie Cheese"}, "originalText": "2 oz brie cheese", "note": "cold"},
                {"food": {"name": "brie cheese"}, "originalText": "2 oz brie cheese", "note": None},
            ],
        }
        row = t.Row(
            2,
            {
                t.ID: "B01-001",
                t.STATUS: t.REVIEW,
                t.BATCH: "Batch 01",
                t.NAME: "Soup",
                t.DETAIL: "new food 'brie' is a less specific name for existing 'brie cheese'. Same product: add an Alias row ...",
                t.ARTIFACT: "",
            },
        )

        class Drive:
            def download(self, file_id):
                raise AssertionError(file_id)

        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / "cached.json").write_text(json.dumps(document))
            buf = io.StringIO()
            with mock.patch("sys.stdout", buf):
                triage.report([row], Path(tmp), Drive(), {"brie"})
        out = buf.getvalue()
        self.assertIn("== B01-001 [Review needed] Batch 01 | Soup", out)
        self.assertIn("   (already decided: brie)", out)
        self.assertNotIn("new 'brie'", out)
        self.assertIn(f"   existing 'brie cheese' used as: {record[:40]} '2 oz brie cheese'", out)
        self.assertTrue(out.endswith("1 rows: 1 catalog-only, 0 need a source/JSON fix.\n"))

    def test_source_fix_summary(self):
        row = t.Row(
            3,
            {
                t.ID: "B01-002",
                t.STATUS: t.FAILED,
                t.BATCH: "Batch 01",
                t.NAME: "Salad",
                t.DETAIL: NAME_CLASH,
                t.ARTIFACT: "",
            },
        )
        buf = io.StringIO()
        with mock.patch("sys.stdout", buf):
            triage.report([row], Path("/no/such/artifacts"), object(), set())
        self.assertTrue(buf.getvalue().endswith("1 rows: 0 catalog-only, 1 need a source/JSON fix.\n"))


if __name__ == "__main__":
    unittest.main()
