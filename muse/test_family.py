from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from build_index import build, family_context
from family import approval_rows, digest, load_submissions, validate
from family_drive import download
from planning import aggregate, load_detail, search

CHICKEN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
SUGAR = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
CHEDDAR = "cccccccc-cccc-4ccc-8ccc-cccccccccccc"
LOW_CHEDDAR = "dddddddd-dddd-4ddd-8ddd-dddddddddddd"
CURATED = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"
FIRST = "11111111-1111-4111-8111-111111111111"
SECOND = "22222222-2222-4222-8222-222222222222"
UNKNOWN = {"value": None, "basis": "unknown"}


def submission(recipe_id=FIRST, title="Slow Cooker Lemon Chicken Test", food="chicken breast"):
    return {
        "schema": 1, "submission_id": recipe_id, "name": title, "contributor": "Private Example",
        "submitted_on": "2026-11-29", "source": {
            "type": "website", "url": "https://example.org/chicken?utm_source=test", "stable_id": None,
        },
        "rights": "metadata_allowed", "status": {"validation": "submitted", "publication": "pending"},
        "recipeServings": 4, "prep_minutes": 10, "cook_minutes": 200,
        "recipeIngredient": [{"food": {"name": food}, "quantity": 600, "unit": {"name": "g"},
                              "note": "Private prep notes"}],
        "recipeInstructions": [{"text": "Cook 600 g using private synthetic directions."}],
        "meal_type": "dinner", "methods": [{"name": "Slow Cooker", "basis": "creator_reported"}],
        "meal_prep": {"value": True, "basis": "verified"},
        "freezer": {"value": True, "basis": "estimated"},
        "nutrition": {"calories": 440, "protein_g": 42, "basis": "verified"},
        "duplicate_refs": [],
    }


def dessert():
    doc = submission(SECOND, "Family Dessert Test", "sugar")
    doc.update(source={"type": "family_recipe", "url": None, "stable_id": None},
               meal_type="dessert", methods=[], nutrition={
                   "calories": None, "protein_g": None, "basis": "unknown"},
               meal_prep=UNKNOWN, freezer=UNKNOWN, recipeServings=None)
    return doc


class FamilyPipeline(unittest.TestCase):
    def setUp(self):
        self.export = {
            "recipes": [{
                "id": CURATED, "slug": "original-chicken", "name": "Cookbook Chicken Test",
                "orgURL": "https://example.org/original", "recipeServings": 4,
                "recipeIngredient": [{"food": {"id": CHICKEN}}],
                "extras": {"sourceBookId": "stealth-health-original", "importRecordId": "stable-original"},
            }],
            "foods": [{"id": i, "name": name} for i, name in [
                (CHICKEN, "chicken breast"), (SUGAR, "sugar"),
                (CHEDDAR, "cheddar"), (LOW_CHEDDAR, "2% cheddar"),
            ]],
        }
        self.baseline = build(self.export)[0]
        index = {
            "recipes-compact.jsonl": [json.loads(line) for line in self.baseline["recipes-compact.jsonl"].splitlines()],
            "foods.json": json.loads(self.baseline["foods.json"]),
            "discovery-terms.json": {"cheddar": [LOW_CHEDDAR]},
        }
        self.curated, self.catalog, self.broad, self.records = family_context(self.export, index)

    def check(self, doc):
        return validate(doc, self.catalog, self.broad, self.curated, self.records)

    def test_classification_and_unknown_data(self):
        high_protein = self.check(submission())
        self.assertEqual(high_protein["state"], "validated")
        self.assertEqual(high_protein["row"]["protein_g"], 42)
        self.assertEqual(high_protein["row"]["methods"], ["Slow Cooker"])
        self.assertEqual(high_protein["detail"]["recipeIngredient"][0]["unit"]["name"], "gram")
        sweet = self.check(dessert())
        self.assertEqual(sweet["state"], "validated")
        self.assertIsNone(sweet["row"]["protein_g"])
        self.assertIsNone(sweet["row"]["servings"])
        handwritten = dessert()
        handwritten["source"]["type"] = "photo"
        handwritten["recipeIngredient"][0]["quantity"] = None
        self.assertIn("ingredient 1: unknown quantity", self.check(handwritten)["warnings"])
        handwritten["recipeIngredient"][0]["quantity"] = -2
        self.assertEqual(self.check(handwritten)["state"], "submitted")

    def test_ambiguous_ingredient_needs_confirmation(self):
        doc = submission(food="cheddar")
        self.assertIn("ingredient 1: ambiguous food", self.check(doc)["errors"])
        doc["recipeIngredient"][0]["food"]["id"] = LOW_CHEDDAR
        self.assertEqual(self.check(doc)["row"]["foods"], [LOW_CHEDDAR])
        doc["recipeIngredient"][0]["food"]["id"] = SUGAR
        self.assertEqual(self.check(doc)["state"], "submitted")

    def test_duplicate_signals(self):
        doc = submission()
        for title, stable, url in (
            ("cookbook chicken test!", None, None),
            ("Cookbook Chicken Test Revised", None, None),
            ("Different name", "stable-original", None),
            ("Different name", None, "https://www.example.org/original/?utm_campaign=x#recipe"),
        ):
            doc["name"] = title
            doc["source"].update(stable_id=stable, url=url)
            self.assertEqual(self.check(doc)["duplicates"], [CURATED])

    def test_publish_gate_privacy_and_filters(self):
        doc, sweet = submission(), dessert()
        docs = {FIRST: doc, SECOND: sweet}
        self.assertEqual(build(self.export, docs, {})[0], self.baseline)
        approvals = {FIRST: digest(doc), SECOND: digest(sweet)}
        output = build(self.export, docs, approvals)[0]
        self.assertEqual(output, build(self.export, dict(reversed(list(docs.items()))), approvals)[0])
        rows = [json.loads(line) for line in output["recipes-compact.jsonl"].splitlines()]
        self.assertEqual(json.loads(output["version.json"])["recipe_count"], 3)
        postings, catalog = (json.loads(output[name]) for name in ("ingredient-index.json", "foods.json"))
        for private in ("Private Example", "Private prep notes", "private synthetic directions", "example.org"):
            self.assertNotIn(private, "".join(output.values()))
        self.assertEqual([row for row in rows if not row.get("collection")], self.curated)
        self.assertEqual([hit["recipe"]["id"] for hit in
                          search(rows, postings, catalog, [], collection="family",
                                 method="Slow Cooker", min_protein=30)], [FIRST])
        self.assertEqual(search(rows, postings, catalog, [], freezer=True), [])
        self.assertEqual(len(search(rows, postings, catalog, [], freezer=True, include_estimates=True)), 1)
        pending_row = self.check(dessert())["row"]
        self.assertEqual(search(self.curated, {}, catalog, [SUGAR], collection="own"), [])
        self.assertEqual(len(search(self.curated, {}, catalog, [SUGAR], collection="own",
                                   own=[pending_row])), 1)
        self.assertEqual(len(search(rows, postings, catalog, [SUGAR], collection="own",
                                   own=[pending_row])), 1)

        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder, f"{FIRST}.json")
            path.write_text(json.dumps(doc))
            detail = load_detail(path, next(row for row in rows if row["id"] == FIRST), catalog)
            self.assertEqual(aggregate([(FIRST, detail, 2)])[0]["to_buy"], 300)
        modified = deepcopy(doc)
        modified["recipeInstructions"][0]["text"] += " changed"
        with self.assertRaisesRegex(ValueError, "exact submission revision"):
            build(self.export, {FIRST: modified, SECOND: sweet}, approvals)
        modified["rights"] = "private_only"
        with self.assertRaisesRegex(ValueError, "rights"):
            approval_rows({FIRST: modified}, {FIRST: digest(modified)},
                          self.catalog, self.broad, self.curated, self.records)

    def test_concurrent_contributors_and_drive_download(self):
        documents = (submission(), dessert())
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder)
            def save(doc):
                with (path / f"{doc['submission_id']}.json").open("x") as stream:
                    json.dump(doc, stream)
            with ThreadPoolExecutor() as pool:
                list(pool.map(save, documents))
            self.assertEqual(set(load_submissions(path)), {FIRST, SECOND})
            uploads = {"/first": documents[0], "/second": documents[1]}
            def fetch_drive(route, params, token):
                if route == "":
                    if params.get("pageToken"):
                        response = {"files": [{"id": "second", "name": f"{SECOND}.json"}]}
                    else:
                        response = {"nextPageToken": "next", "files": [{"id": "first", "name": f"{FIRST}.json"}]}
                else:
                    response = uploads[route]
                return json.dumps(response).encode()
            path = path / "download"
            with patch("family_drive.fetch", side_effect=fetch_drive):
                self.assertEqual(download("folder", path, "token"), 2)
                self.assertEqual(download("folder", path, "token"), 0)
                self.assertEqual(set(load_submissions(path)), {FIRST, SECOND})
                uploads["/first"]["name"] = "Different revision"
                with self.assertRaisesRegex(ValueError, "local copy differs"):
                    download("folder", path, "token")


if __name__ == "__main__":
    unittest.main()
