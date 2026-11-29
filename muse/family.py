"""Validate private family submissions and approve exact revisions for indexing."""
import argparse
from collections import Counter
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import parse_qsl, urlencode, urlsplit

from planning import normalize, read_index, resolve_food

SCHEMA = Path(__file__).with_name("family-submission.schema.json")
CONFIRMED = {"verified", "creator_reported"}
UNIT_ALIASES = {
    "g": "gram", "grams": "gram", "kg": "kilogram", "lb": "pound", "lbs": "pound",
    "oz": "ounce", "ml": "milliliter", "cups": "cup", "tbsp": "tablespoon",
    "tsp": "teaspoon", "fl oz": "fluid ounce",
}


def read_json(path):
    def invalid(value):
        raise ValueError(f"Non-finite number: {value}")
    return json.loads(Path(path).read_text(encoding="utf-8"), parse_constant=invalid)


def digest(document):
    return hashlib.sha256(json.dumps(document, sort_keys=True, separators=(",", ":"),
                                     allow_nan=False).encode()).hexdigest()


def schema_errors(document):
    from jsonschema import Draft202012Validator, FormatChecker

    validator = Draft202012Validator(read_json(SCHEMA), format_checker=FormatChecker())
    return sorted(f"{'/'.join(map(str, error.absolute_path)) or '/'}: {error.validator}"
                  for error in validator.iter_errors(document))


def source_key(url):
    if not url:
        return None
    parsed = urlsplit(url)
    if not parsed.hostname or parsed.username or parsed.password:
        raise ValueError("Source URL must name a host and omit credentials")
    keep = [(k, v) for k, v in parse_qsl(parsed.query)
            if not k.lower().startswith("utm_") and k.lower() not in {"fbclid", "igsh", "gclid"}]
    host = parsed.hostname.lower()
    if host.startswith("www."):
        host = host[4:]
    path = parsed.path.rstrip("/")
    if host == "instagram.com" and path.startswith(("/reel/", "/reels/")):
        path = "/p/" + path.split("/")[2]
    return host + path + "?" + urlencode(sorted(keep))


def title_key(title):
    return " ".join(re.findall(r"\w+", normalize(title)))


def similarity(left, right):
    return len(left & right) / len(left | right) if left or right else 0


def validate(document, catalog, broad, rows=(), source_records=None):
    """Return validation state, diagnostics, normalized private detail and safe row."""
    errors = schema_errors(document)
    if errors:
        return {"state": "submitted", "errors": errors, "warnings": [], "duplicates": []}
    warnings, food_review = [], []
    if re.search(r"https?://|[\w.+-]+@[\w.-]+\.\w+", document["name"], re.I):
        errors.append("title: use a recipe title without links or email addresses")
    try:
        key = source_key(document["source"]["url"])
    except ValueError as error:
        errors.append(str(error))
        key = None
    normalized = json.loads(json.dumps(document))
    for index, line in enumerate(normalized["recipeIngredient"], 1):
        food = line["food"]
        term = normalize(food["name"])
        matches = set(resolve_food(food["name"], catalog))
        supplied = food.get("id")
        candidates = matches | set(broad.get(term, ()))
        if supplied:
            if supplied not in candidates:
                errors.append(f"ingredient {index}: ID does not match the named food")
            else:
                line["food_id"] = supplied
        elif len(matches) == 1 and len(candidates) == 1:
            line["food_id"] = next(iter(matches))
        else:
            errors.append(f"ingredient {index}: {'ambiguous' if candidates else 'unknown'} food")
        if "food_id" not in line:
            food_review.append({"line": index, "name": food["name"], "candidates": sorted(candidates)})
        if line["quantity"] is None:
            warnings.append(f"ingredient {index}: unknown quantity")
        elif not math.isfinite(line["quantity"]):
            errors.append(f"ingredient {index}: non-finite quantity")
        if line["unit"]:
            name = normalize(line["unit"]["name"])
            line["unit"]["name"] = UNIT_ALIASES.get(name, name)

    nutrition = document["nutrition"]
    values = [nutrition[field] for field in ("calories", "protein_g")]
    if (nutrition["basis"] == "unknown") != all(value is None for value in values):
        errors.append("nutrition: provenance must agree with available values")
    for field in ("meal_prep", "freezer"):
        attribute = document[field]
        if (attribute["basis"] == "unknown") != (attribute["value"] is None):
            errors.append(f"{field}: provenance must agree with the value")

    recipe_id = document["submission_id"]
    ids = {line["food_id"] for line in normalized["recipeIngredient"] if "food_id" in line}
    title = title_key(document["name"])
    duplicates = set(document["duplicate_refs"])
    stable = document["source"]["stable_id"]
    for row in rows:
        if row["id"] == recipe_id:
            continue
        other = title_key(row["name"])
        other_stable, other_key = (source_records or {}).get(row["id"], (row.get("record"), None))
        food_score = similarity(ids, set(row["foods"]))
        title_score = similarity(set(title.split()), set(other.split()))
        if (stable and stable == other_stable) or (key and key == other_key) or (
            title == other or (food_score >= 0.8 and title_score >= 0.5)
        ):
            duplicates.add(row["id"])

    if duplicates:
        errors.append("Review possible duplicates before publication")
    row = {
        "id": recipe_id, "name": document["name"], "servings": document["recipeServings"],
        "foods": sorted(ids), "categories": [document["meal_type"]] if document["meal_type"] else [],
        "methods": sorted({item["name"] for item in document["methods"] if item["basis"] in CONFIRMED}),
        "calories": nutrition["calories"] if nutrition["basis"] in CONFIRMED else None,
        "protein_g": nutrition["protein_g"] if nutrition["basis"] in CONFIRMED else None,
        "collection": "family", "source": "Family contribution",
        "attributes": {field: document[field] for field in ("meal_prep", "freezer")},
        "nutrition_basis": nutrition["basis"],
        "possible_methods": sorted({item["name"] for item in document["methods"] if item["basis"] == "estimated"}),
    }
    return {"state": "submitted" if errors else "validated", "errors": errors,
            "warnings": warnings, "duplicates": sorted(duplicates), "detail": normalized, "row": row, "source_key": key, "food_review": food_review}


def load_submissions(directory, approved_ids=None):
    directory = Path(directory)
    if not directory.is_dir():
        raise ValueError("Submission directory does not exist")
    if approved_ids is None:
        paths = sorted(directory.glob("*.json"))
    else:
        from uuid import UUID

        paths = []
        for recipe_id in approved_ids:
            parsed = UUID(recipe_id)
            if parsed.version != 4 or str(parsed) != recipe_id:
                raise ValueError("Approval contains an invalid submission ID")
            paths.append(directory / f"{parsed}.json")
    documents = {}
    for path in paths:
        document = read_json(path)
        if not isinstance(document, dict) or path.stem != document.get("submission_id"):
            raise ValueError(f"{path.name}: filename must be the submission ID")
        documents[path.stem] = document
    return documents


def approval_rows(documents, approvals, catalog, broad, curated, source_records=None):
    """Revalidate only approved revisions. Pending files cannot change the release."""
    accepted, records = [], dict(source_records or {})
    for recipe_id, checksum in sorted(approvals.items()):
        document = documents.get(recipe_id)
        if not document or digest(document) != checksum:
            raise ValueError(f"{recipe_id}: approval missing its exact submission revision")
        result = validate(document, catalog, broad, [*curated, *accepted], records)
        if result["state"] != "validated" or document["rights"] != "metadata_allowed":
            raise ValueError(f"{recipe_id}: publication blocked: {result['errors'] or ['rights']}")
        if any(row["id"] == recipe_id for row in curated):
            raise ValueError(f"{recipe_id}: recipe ID collides with curated index")
        accepted.append(result["row"])
        records[recipe_id] = (document["source"]["stable_id"], source_key(document["source"]["url"]))
    return accepted, records


def write_private(path, value):
    path = Path(path)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as out:
        try:
            json.dump(value, out, indent=2, sort_keys=True)
            out.write("\n")
            out.close()
            os.replace(out.name, path)
        finally:
            Path(out.name).unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--index", type=Path, default=Path("indexes"))
    parser.add_argument("--submissions", type=Path, required=True)
    parser.add_argument("--approvals", type=Path, required=True)
    parser.add_argument("--private-export", type=Path, required=True)
    commands = parser.add_subparsers(dest="command", required=True)
    review = commands.add_parser("review")
    review.add_argument("report", type=Path)
    approve = commands.add_parser("approve")
    approve.add_argument("submission_id")
    approve.add_argument("revision_sha256")
    args = parser.parse_args()
    published = read_index(args.index)
    from build_index import family_context
    curated, catalog, broad, source_records = family_context(read_json(args.private_export), published)
    documents = load_submissions(args.submissions)
    lock_path = args.approvals.with_suffix(args.approvals.suffix + ".lock")
    with lock_path.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        approvals = read_json(args.approvals) if args.approvals.exists() else {}
        accepted, records = approval_rows(documents, approvals, catalog, broad, curated, source_records)
        if args.command == "approve":
            updated = {**approvals, args.submission_id: args.revision_sha256}
            approval_rows(documents, updated, catalog, broad, curated, source_records)
            write_private(args.approvals, updated)
            print(f"Approved metadata for {args.submission_id}; rebuild to publish.")
            return
    candidates = [*curated, *accepted]
    for recipe_id, document in sorted(documents.items()):
        if recipe_id not in approvals and not schema_errors(document):
            result = validate(document, catalog, broad)
            if result.get("row"):
                candidates.append(result["row"])
                records[recipe_id] = (document["source"]["stable_id"], result["source_key"])
    report = {}
    indexed = {row["id"] for row in published["recipes-compact.jsonl"]
               if row.get("collection") == "family"}
    for recipe_id, document in sorted(documents.items()):
        against = curated + accepted if recipe_id in approvals else candidates
        result = validate(document, catalog, broad, against, records)
        report[recipe_id] = {key: result[key] for key in ("state", "errors", "warnings", "duplicates")}
        report[recipe_id].update(food_review=result.get("food_review", []),
                                 sha256=digest(document), rights=document.get("rights"),
                                 publication=("published" if recipe_id in indexed and recipe_id in approvals
                                              else "approved" if recipe_id in approvals else "pending"))
    write_private(args.report, report)
    print(dict(Counter(row["state"] for row in report.values())))


if __name__ == "__main__":
    main()
