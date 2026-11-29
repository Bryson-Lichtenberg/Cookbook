from copy import deepcopy
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch
from urllib.error import HTTPError

from family import digest
from family_weekly import make_decision, review
from planning import read_index
from run_weekly import run
from weekly_io import request
from test_family import FIRST, SECOND, dessert, submission

ROOT = Path(__file__).resolve().parents[1]


class DriveStub:
    def __init__(self, *documents):
        self.files = {name: {} for name in ("ledger", "private_index", "decisions")}
        self.documents = {doc["submission_id"]: {
            "file_id": "handle" + doc["submission_id"], "document": doc, "checksum": digest(doc),
        } for doc in documents}

    def load(self, name):
        return deepcopy(self.files[name])

    def save(self, name, content):
        self.files[name] = deepcopy(content)

    def submissions(self):
        return self.documents


class WeeklyTest(unittest.TestCase):
    def setUp(self):
        self.index = read_index(ROOT / "indexes")
        self.good = submission(title="Synthetic Lemon Chicken Weekly Validation")

    def test_dry_run_and_failure_recovery(self):
        drive = DriveStub(self.good)
        send = Mock()
        push = Mock(side_effect=RuntimeError("temporary GitHub failure"))
        files, text = run(drive, self.index, push, send, public_enabled=True, dry=True)
        self.assertTrue(files)
        self.assertIn("New submissions: 1", text)
        self.assertFalse(drive.files["ledger"])
        push.assert_not_called()
        send.assert_not_called()
        with self.assertRaisesRegex(RuntimeError, "GitHub failure"):
            run(drive, self.index, push, send, public_enabled=True)
        send.assert_not_called()
        self.assertIn(FIRST, drive.files["ledger"]["unreported"])
        push.side_effect = None
        files, text = run(drive, self.index, push, send, public_enabled=True)
        send.assert_called_once_with(text)
        with TemporaryDirectory() as folder:
            for name, data in files.items():
                Path(folder, name).write_text(data, encoding="utf-8")
            result = read_index(folder)
        self.assertEqual(len(result["recipes-compact.jsonl"]), len(self.index["recipes-compact.jsonl"]) + 1)
        self.assertEqual(self.index["recipes-compact.jsonl"],
                         [row for row in result["recipes-compact.jsonl"] if row["id"] != FIRST])
        self.assertNotIn("Private Example", "".join(files.values()))
        self.assertNotIn("handle", "".join(files.values()))
        push.reset_mock()
        send.reset_mock()
        run(drive, result, push, send, public_enabled=True)
        push.assert_not_called()
        send.assert_not_called()

    def test_private_approval_and_partial_review(self):
        sweet = dessert()
        sweet["name"] = "Synthetic Weekly Citrus Dessert"
        sweet["rights"] = "private_only"
        self.good["recipeIngredient"][0]["quantity"] = None
        drive = DriveStub(self.good, sweet)
        push, send = Mock(), Mock()
        _, text = run(drive, self.index, push, send, public_enabled=True)
        push.assert_not_called()
        self.assertIn("Needs review: 1", text)
        self.assertIn("unknown quantity", text)
        self.assertIn("https://drive.google.com/open?id=handle" + FIRST, text)
        self.assertIn("Approved for authorized family search: 1", text)
        self.assertIsNone(drive.files["private_index"]["recipes"][0]["recipe"]["protein_g"])
        drive.files["decisions"][FIRST] = make_decision(self.good, "approve", "Quantity intentionally to taste")
        run(drive, self.index, push, send, public_enabled=True)
        push.assert_called_once()

    def test_duplicate_waits_until_owner_resolves(self):
        other = deepcopy(self.good)
        other["submission_id"] = SECOND
        drive = DriveStub(self.good, other)
        initial = review(self.index, {}, drive.documents, {}, public_enabled=True)
        repeated = review(self.index, initial, drive.documents, {}, public_enabled=True)
        self.assertEqual({row["status"] for row in repeated["records"].values()}, {"held"})
        decisions = {SECOND: make_decision(other, "duplicate", "Same source and recipe", FIRST)}
        result = review(self.index, repeated, drive.documents, decisions, public_enabled=True)
        self.assertEqual(result["records"][FIRST]["status"], "approved_public")
        self.assertEqual(result["records"][SECOND]["status"], "duplicate")

    def test_email_failure_keeps_activity(self):
        self.good["rights"] = "private_only"
        drive = DriveStub(self.good)
        push = Mock()
        send = Mock(side_effect=OSError("SMTP failure"))
        with self.assertRaises(OSError):
            run(drive, self.index, push, send)
        self.assertIn(FIRST, drive.files["ledger"]["unreported"])
        send.reset_mock(side_effect=True)
        run(drive, self.index, push, send)
        send.assert_called_once()
        self.assertEqual(drive.files["ledger"]["unreported"], {})
        push.assert_not_called()

    def test_transient_drive_response_retries(self):
        response = Mock()
        response.__enter__ = Mock(return_value=response)
        response.__exit__ = Mock()
        response.read.return_value = b"{}"
        failure = HTTPError("https://example.org", 503, "unavailable", None, None)
        with patch("weekly_io.urlopen", side_effect=[failure, response]) as open_url:
            with patch("weekly_io.time.sleep") as sleep:
                self.assertEqual(request("https://example.org"), b"{}")
                self.assertEqual(open_url.call_count, 2)
                sleep.assert_called_once_with(1)

    def test_audited_variation_and_changed_revision(self):
        base = next(row for row in self.index["recipes-compact.jsonl"] if row["record"])
        self.good["source"]["stable_id"] = base["record"]
        drive = DriveStub(self.good)
        decision = make_decision(self.good, "variation", "Different preparation", base["id"])
        result = review(self.index, {}, drive.documents, {FIRST: decision}, public_enabled=True)
        self.assertEqual(result["records"][FIRST]["row"]["variant_of"], base["id"])
        self.good["name"] += " changed"
        drive.documents[FIRST]["checksum"] = digest(self.good)
        updated = review(self.index, result, drive.documents, {FIRST: decision}, public_enabled=True)
        self.assertEqual(updated["records"][FIRST]["status"], "held")
        self.assertEqual(updated["records"][FIRST]["row"], result["records"][FIRST]["row"])


if __name__ == "__main__":
    unittest.main()
