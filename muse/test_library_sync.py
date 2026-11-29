import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from library_sync import MANIFEST, encoded, prepare, reconcile, sha
from family import digest
from planning import load_detail

ID = "afbdf1ac-b91b-453c-bee4-466c46334bf0"


class MemoryDrive:
    def __init__(self):
        self.items = []
        self.data = {}
        self.writes = 0

    def files(self):
        return list(self.items)

    def read(self, key):
        return self.data[key]

    def put(self, name, data, current=None):
        key = current["id"] if current else str(len(self.items) + 1)
        item = current or {"id": key, "name": name}
        if current is None:
            self.items.append(item)
        self.data[key] = data
        item["sha256Checksum"] = sha(data)
        self.writes += 1
        return key


class LibrarySyncTest(unittest.TestCase):
    def setUp(self):
        self.row = {"id": ID, "record": "fixture", "revision": "2026-11-17"}
        self.detail = {
            "id": ID, "userId": "private-user", "image": "existing-image-ref",
            "recipeIngredient": [{"quantity": 1814, "food": {"id": "canonical-fixture"}}],
            "recipeInstructions": [{"text": "Test fixture"}],
            "extras": {"importRecordId": "fixture", "personalVariationDate": "2026-11-17"},
        }
        self.index = {"recipes-compact.jsonl": [self.row]}

    def test_round_trip_and_idempotence(self):
        data = prepare(self.index, {"recipes": [self.detail]})
        self.assertNotIn(b"private-user", data[ID])
        drive = MemoryDrive()
        report, manifest = reconcile(drive, data, "v1", apply=True)
        self.assertEqual(report["verified"], 1)
        self.assertEqual(report["created"], 1)
        self.assertEqual(manifest["recipes"][ID]["image"], "existing-image-ref")
        first_id = manifest["recipes"][ID]["file_id"]
        report, same = reconcile(drive, data, "v1", apply=True)
        self.assertEqual(drive.writes, 2)
        self.assertEqual(manifest, same)
        self.detail["recipeIngredient"][0]["quantity"] = 1900
        self.detail["extras"]["personalVariationDate"] = "2026-11-18"
        changed = prepare(self.index, {"recipes": [self.detail]})
        report, no_manifest = reconcile(drive, changed, "v1")
        self.assertEqual(report["stale"], [ID])
        self.assertIsNone(no_manifest)
        report, new = reconcile(drive, changed, "v1", apply=True, verify_downloads=True)
        self.assertEqual(report["updated"], 1)
        self.assertEqual(new["recipes"][ID]["file_id"], first_id)
        self.assertEqual(new["recipes"][ID]["revision"], "2026-11-18")
        self.assertEqual(len([item for item in drive.items if item["name"] == MANIFEST]), 1)

    def test_missing_and_duplicate_block_manifest(self):
        drive = MemoryDrive()
        report, manifest = reconcile(drive, {ID: encoded(self.detail)}, "v1")
        self.assertEqual(report["missing"], [ID])
        self.assertIsNone(manifest)
        for _ in range(2):
            drive.put(ID + ".json", encoded(self.detail))
        report, manifest = reconcile(drive, {ID: encoded(self.detail)}, "v1")
        self.assertEqual(report["duplicates"], [ID + ".json"])
        self.assertIsNone(manifest)

    def test_current_detail_normalizes_mealie_unknown_servings(self):
        self.detail.update(recipeServings=0)
        self.row.update(servings=None)
        self.detail["recipeIngredient"][0]["food"].update(name="fixture food")
        payload = encoded(self.detail)
        with TemporaryDirectory() as directory:
            path = Path(directory, ID + ".json")
            path.write_bytes(payload)
            catalog = {"canonical-fixture": {"name": "fixture food", "aliases": []}}
            location = {"sha256": sha(payload), "revision": "2026-11-17"}
            loaded = load_detail(path, self.row, catalog, drive_location=location)
            self.assertIsNone(loaded["recipeServings"])
            self.assertEqual(loaded["recipeIngredient"][0]["food_id"], "canonical-fixture")
            with self.assertRaisesRegex(ValueError, "checksum"):
                load_detail(path, self.row, catalog, drive_location={**location, "sha256": "wrong"})

    def test_connector_json_verifies_canonical_content_only(self):
        self.row.update(servings=None)
        self.detail["recipeInstructions"][0]["text"] = "Add café seasoning."
        payload = encoded(self.detail)
        location = {"sha256": sha(payload), "revision": "2026-11-17"}
        with TemporaryDirectory() as directory:
            path = Path(directory, ID + ".json")
            path.write_text(json.dumps({**self.detail, "retrieved_at": "timestamp"}, indent=2))
            with self.assertRaisesRegex(ValueError, "checksum"):
                load_detail(path, self.row, {}, drive_location=location)
            loaded = load_detail(path, self.row, {}, drive_location=location, connector_json=True)
            self.assertNotIn("retrieved_at", loaded)
            self.assertEqual(loaded["recipeInstructions"], self.detail["recipeInstructions"])

    def test_family_exact_revision(self):
        document = {"submission_id": ID, "recipeIngredient": [{"quantity": 2}],
                    "recipeInstructions": [{"text": "A fixture"}]}
        self.row["collection"] = "family"
        family = {"recipes": [{"recipe": {"id": ID}, "sha256": digest(document),
                               "access": "https://drive.google.com/open?id=authorized"}]}
        detail = prepare(self.index, {"recipes": []}, family, lambda _: encoded(document))
        self.assertEqual(json.loads(detail[ID]), document)
        document["recipeIngredient"][0]["quantity"] = 3
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            prepare(self.index, {"recipes": []}, family, lambda _: encoded(document))


if __name__ == "__main__":
    unittest.main()
