from copy import deepcopy
from decimal import Decimal
import json
from pathlib import Path
import tempfile
import unittest

from build_index import build
from planning import aggregate, load_detail, read_index, resolve_food, search

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = {
    "burritos": "buffalo-chicken-2026-11/frozen-cheesy-buffalo-chicken-burritos-freezer-optimized.json",
    "dip": "buffalo-chicken-2026-11/cheesy-buffalo-chicken-game-day-dip.json",
    "marinara": "rileys-stupid-recipes-2026/slow-cooker-cheesy-marinara-alfredo-chicken.json",
    "salad": "amateurprochef-2026/mexican-chicken-corn-salad-ep06.json",
}


class MuseExperiment(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.index = read_index(ROOT / "indexes")
        cls.catalog = cls.index["foods.json"]
        cls.rows = cls.index["recipes-compact.jsonl"]
        cls.fixtures = {key: ROOT / "personal-recipes" / path for key, path in FIXTURES.items()}

    def food(self, name):
        matches = resolve_food(name, self.catalog)
        self.assertEqual(len(matches), 1, name)
        return matches[0]

    def fixture_row(self, key):
        data = json.loads(self.fixtures[key].read_text())
        return next(row for row in self.rows if row["record"] == data["extras"]["importRecordId"])

    def test_four_recipe_report(self):
        rows, postings = [], {}
        for key, path in self.fixtures.items():
            detail = json.loads(path.read_text())
            ids = {food_id for item in detail["recipeIngredient"]
                   for food_id in resolve_food(item["food"]["name"], self.catalog)}
            rows.append({"id": key, "name": detail["name"], "foods": sorted(ids),
                         "categories": [], "methods": [], "protein_g": None, "calories": None})
            for food_id in ids:
                postings.setdefault(food_id, []).append(key)

        pantry = [self.food(name) for name in
                  ("boneless skinless chicken thigh", "2% cottage cheese", "2% cheddar")]
        hits = search(rows, postings, self.catalog, pantry)
        self.assertEqual({hit["recipe"]["id"] for hit in hits}, {"burritos", "dip"})
        self.assertTrue(all(len(hit["matched"]) == 3 for hit in hits))

    def test_live_index_discovery(self):
        terms = self.index["discovery-terms.json"]
        possible = {term: terms[term] for term in ("chicken thighs", "cottage cheese", "cheddar")}
        hits = search(self.rows, self.index["ingredient-index.json"],
                      self.catalog, [], possible=possible, limit=len(self.rows))
        hit_by_id = {hit["recipe"]["id"]: hit for hit in hits}
        for key in ("burritos", "dip"):
            row = self.fixture_row(key)
            self.assertEqual(hit_by_id[row["id"]]["possible_term_count"], 3)
            self.assertIsNone(row["protein_g"])
        self.assertNotEqual(self.food("2% cottage cheese"), self.food("fat-free cottage cheese"))
        self.assertNotEqual(self.food("1/3-fat cream cheese"), self.food("cream cheese"))

    def test_broad_terms_preserve_identity(self):
        terms = self.index["discovery-terms.json"]
        broccoli = self.food("broccoli")
        self.assertIn(broccoli, terms["frozen broccoli"])
        self.assertEqual(resolve_food("frozen broccoli", self.catalog), [])
        self.assertEqual(terms["cheddar cheese"], terms["cheddar"])
        for name in ["2% cheddar", "fat-free cheddar", "cheddar cheese"]:
            self.assertIn(self.food(name), terms["cheddar cheese"])
        self.assertNotIn(self.food("cheddar cheese powder"), terms["cheddar cheese"])
        self.assertNotIn(self.food("ground chicken thigh"), terms["chicken thighs"])
        postings = self.index["ingredient-index.json"]
        one = search(self.rows, postings, self.catalog, [], possible={"cheddar": terms["cheddar"]})
        both = search(self.rows, postings, self.catalog, [], possible={
            "cheddar": terms["cheddar"], "cheddar cheese": terms["cheddar cheese"],
        })
        self.assertEqual(one, both)

    def test_report_totals_and_scaling(self):
        burritos = load_detail(self.fixtures["burritos"], self.fixture_row("burritos"), self.catalog)
        dip = load_detail(self.fixtures["dip"], self.fixture_row("dip"), self.catalog)
        self.assertIsNone(dip["recipeServings"])
        estimates = [line for line in dip["recipeIngredient"]
                     if line["food"]["name"] in {"2% cheddar", "1/3-fat cream cheese"}]
        self.assertEqual(len(estimates), 2)
        for line in estimates:
            self.assertEqual(line["quantity"], 227)
            self.assertIn("estimated", line["note"])
        pantry = [(self.food("boneless skinless chicken thigh"), 500, "gram"),
                  (self.food("2% cottage cheese"), 200, "gram")]
        output = aggregate([("burritos", burritos, 7), ("dip", dip, None)], pantry)
        grams = {line["food_id"]: line for line in output if line["unit"] == "gram"}
        for name, total, need in [
            ("buffalo sauce", 450, 450), ("butter", 45, 45), ("2% cheddar", 327, 327),
            ("boneless skinless chicken thigh", 2087, 1587), ("2% cottage cheese", 1055, 855),
            ("1/3-fat cream cheese", 327, 327), ("honey", 90, 90),
        ]:
            line = grams[self.food(name)]
            self.assertEqual((line["needed"], line["to_buy"]), (total, need))
        self.assertEqual(len(grams[self.food("buffalo sauce")]["sources"]), 4)
        tortillas = next(line for line in output if line["food_id"] == self.food("flour tortilla"))
        self.assertEqual((tortillas["needed"], tortillas["unit"]), (7, "each"))
        self.assertTrue(any(line["needed"] is None for line in output))
        self.assertTrue(any(line["optional"] for line in output))
        with self.assertRaises(ValueError):
            aggregate([("dip", dip, 4)])
        with self.assertRaises(ValueError):
            load_detail(self.fixtures["dip"], self.fixture_row("burritos"), self.catalog)

    def test_incompatible_units_distinct_foods_and_pantry_conversion(self):
        detail = {"recipeServings": 4, "recipeIngredient": [
            {"food_id": "full-fat", "quantity": 1, "unit": {"name": "pound"}},
            {"food_id": "full-fat", "quantity": 1, "unit": {"name": "cup"}},
            {"food_id": "low-fat", "quantity": 1, "unit": {"name": "pound"}},
            {"food_id": "low-fat", "quantity": 1, "unit": {"name": "tablespoon"},
             "optional": True},
        ]}
        items = aggregate([("r", detail, 2)], [("full-fat", 2, "ounce")])
        by_key = {(x["food_id"], x["unit"]): x for x in items}
        self.assertEqual(by_key["full-fat", "gram"]["to_buy"], Decimal("170.097138750"))
        self.assertEqual(by_key["full-fat", "milliliter"]["pantry_used"], 0)
        self.assertEqual(by_key["full-fat", "gram"]["uncertainty"], "incompatible_units")
        self.assertEqual(by_key["low-fat", "gram"]["pantry_used"], 0)
        self.assertTrue(by_key["low-fat", "milliliter"]["optional"])

    def test_generation_determinism_and_privacy(self):
        row = self.fixture_row("burritos")
        doc = json.loads(self.fixtures["burritos"].read_text())
        doc.update(id=row["id"], slug="burritos", image="PRIVATE IMAGE")
        doc["recipeInstructions"] = [{"text": "PRIVATE DIRECTIONS"}]
        doc["orgURL"] = "https://drive.google.com/private"
        doc["extras"]["sourceFileName"] = "PRIVATE PDF"
        doc["settings"] = {"showNutrition": False}
        export = {"foods": [], "recipes": [doc, dict(deepcopy(doc), id="second", slug="test-fixture")]}
        files, review = build(export)
        export["recipes"].reverse()
        self.assertEqual(files, build(export)[0])
        self.assertEqual(review["excluded"], ["test-fixture"])
        self.assertNotIn("PRIVATE", "".join(files.values()))
        self.assertNotIn("drive.google.com", "".join(files.values()))
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            for name, content in files.items():
                (path / name).write_text(content, encoding="utf-8")
            self.assertEqual(len(read_index(path)["recipes-compact.jsonl"]), 1)
            (path / "foods.json").write_text("{}", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "checksum"):
                read_index(path)


if __name__ == "__main__":
    unittest.main()
