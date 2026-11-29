"""Generate public discovery data and a separate private review report."""
import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path
import re

from planning import normalize, number


# Source collections reviewed for factual discovery metadata. Unknown collections
# go to the private review report until their publication scope is checked.
SOURCES = {
    "creami-cravings-2025", "tasty-shreds-jan-feb-march", "stealth-health-original",
    "stealth-health-meal-prep-2024", "stealth-health-slow-cooker-2026",
    "fit-foodie-v2", "tasty-shreds-meal-prepped", "animal-based-carnivore-recipes",
    "tasty-shreds-frozen-food-aisle-favorites", "tasty-shreds-set-it-shred-vol-1",
    "tasty-shreds-shred-donuts",
}
STAPLES = {"salt", "black pepper", "water", "olive oil", "garlic powder", "onion powder"}

# Search suggestions only. Keep canonical variants distinct in exact matching,
# grocery math and pantry deductions.
THIGH_VARIANTS = {"chicken thigh", "boneless skinless chicken thigh", "skinless chicken thigh"}
CHEDDAR_VARIANTS = {
    "cheddar", "cheddar cheese", "2% cheddar", "reduced-fat cheddar", "low-fat cheddar",
    "fat-free cheddar", "sharp cheddar", "extra sharp cheddar cheese", "white cheddar",
}
DISCOVERY = {
    "chicken thigh": THIGH_VARIANTS,
    "chicken thighs": THIGH_VARIANTS,
    "cheddar": CHEDDAR_VARIANTS,
    "cheddar cheese": CHEDDAR_VARIANTS,
    "shredded cheddar": CHEDDAR_VARIANTS,
    "shredded cheddar cheese": CHEDDAR_VARIANTS,
    "cottage cheese": {"cottage cheese", "2% cottage cheese", "low-fat cottage cheese",
                       "fat-free cottage cheese"},
    # There is no frozen-specific ID in the current public catalog. These are
    # possible substitutions for discovery, never exact pantry deductions.
    "frozen broccoli": {"broccoli", "broccoli florets", "frozen broccoli", "frozen broccoli florets"},
    "frozen broccoli florets": {"broccoli", "broccoli florets", "frozen broccoli", "frozen broccoli florets"},
}
REVIEW_ALIASES = {
    "ancho chile", "cayenne", "fresh fruit", "green chile", "minced garlic",
    "pepperoncini", "reduced-fat cream cheese", "velveeta cheese",
}


def packed(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def positive(value):
    amount = number(value)
    if amount is None or amount <= 0:
        return None
    return int(amount) if amount == int(amount) else float(amount)


def family_context(export, index):
    from family import source_key

    curated = [row for row in index["recipes-compact.jsonl"] if not row.get("collection")]
    allowed = {row["id"] for row in curated}
    catalog = dict(index["foods.json"])
    for food in export["foods"]:
        catalog.setdefault(food["id"], {
            "name": food["name"],
            "aliases": sorted({alias["name"] for alias in food.get("aliases", [])
                               if alias.get("name") and normalize(alias["name"]) not in REVIEW_ALIASES}),
            "staple": normalize(food["name"]) in STAPLES,
        })
    records = {}
    for row in export["recipes"]:
        if row["id"] in allowed:
            try:
                key = source_key(row.get("orgURL"))
            except ValueError:
                key = None
            records[row["id"]] = ((row.get("extras") or {}).get("importRecordId"), key)
    # A collection PDF or publisher landing page can be shared by many distinct
    # recipes. A non-unique locator is insufficient evidence of a duplicate.
    frequencies = Counter(key for _, key in records.values())
    records = {recipe_id: (stable, key if frequencies[key] == 1 else None)
               for recipe_id, (stable, key) in records.items()}
    return curated, catalog, index["discovery-terms.json"], records


def build(export, submissions=None, approvals=None):
    recipes, food_index, categories = [], defaultdict(list), defaultdict(list)
    locations, review = {}, defaultdict(list)
    ids = set()
    all_foods = {food["id"]: food for food in export["foods"]}
    for raw in sorted(export["recipes"], key=lambda item: item["id"]):
        recipe_id = raw["id"]
        extras = raw.get("extras") or {}
        if extras.get("sourceBookId") not in SOURCES or raw["slug"].startswith("test-"):
            review["excluded"].append(raw["slug"])
            continue
        if recipe_id in ids:
            raise ValueError(f"Duplicate recipe ID: {recipe_id}")
        ids.add(recipe_id)

        food_ids = set()
        for position, line in enumerate(raw["recipeIngredient"]):
            food_id = (line.get("food") or {}).get("id")
            if food_id in all_foods:
                food_ids.add(food_id)
            elif line.get("originalText") or line.get("note") or line.get("food"):
                review["unresolved_food"].append([raw["slug"], position])
        servings = positive(raw.get("recipeServings"))
        if servings is None:
            review["fixed_batches"].append(raw["slug"])
        nutrition = raw.get("nutrition") or {}
        basis = (extras.get("nutritionBasis") == "per serving"
                 and (raw.get("settings") or {}).get("showNutrition") is not False
                 and not extras.get("personalVariation"))
        source_categories = {item["name"] for item in raw.get("recipeCategory", [])}
        if extras.get("sourceSection"):
            source_categories.add(extras["sourceSection"])
        page = str(extras.get("sourcePrintedPages") or "")
        row = {
            "id": recipe_id, "name": raw["name"], "servings": servings,
            "foods": sorted(food_ids), "categories": sorted(source_categories),
            "methods": sorted({item["name"] for item in raw.get("tools", [])}),
            "calories": positive(nutrition.get("calories")) if basis else None,
            "protein_g": positive(nutrition.get("proteinContent")) if basis else None,
            "source": extras.get("sourceBookTitle"),
            "page": page if re.fullmatch(r"\d+(?:\s*[-–,]\s*\d+)*", page) else None,
            "record": extras.get("importRecordId"),
            "variation": extras.get("personalVariation"),
            "revision": extras.get("personalVariationDate"),
        }
        recipes.append(row)
        for food_id in row["foods"]:
            food_index[food_id].append(recipe_id)
        for category in row["categories"]:
            categories[category].append(recipe_id)
        locations[recipe_id] = {"access": "authorized_copy"}
    catalog, names = {}, defaultdict(set)
    for food_id in sorted(food_index):
        food = all_foods[food_id]
        aliases = {alias["name"] for alias in food.get("aliases", []) if alias.get("name")}
        held = {alias for alias in aliases if normalize(alias) in REVIEW_ALIASES}
        for alias in sorted(held):
            review["held_aliases"].append([food["name"], alias])
        aliases -= held
        catalog[food_id] = {"name": food["name"], "aliases": sorted(aliases),
                            "staple": normalize(food["name"]) in STAPLES}
        for name in {food["name"], *aliases}:
            names[normalize(name)].add(food_id)
    review["ambiguous_names"] = {name: sorted(ids) for name, ids in names.items() if len(ids) > 1}
    discovery = {term: sorted({food_id for name in variants for food_id in names[name]})
                 for term, variants in DISCOVERY.items()}
    if approvals:
        from family import approval_rows

        curated, full_catalog, broad, source_records = family_context(export, {
            "recipes-compact.jsonl": recipes, "foods.json": catalog,
            "discovery-terms.json": discovery,
        })
        accepted, _ = approval_rows(submissions or {}, approvals, full_catalog, broad,
                                    curated, source_records)
        for row in accepted:
            recipe_id = row["id"]
            recipes.append(row)
            for food_id in row["foods"]:
                food_index[food_id].append(recipe_id)
                if food_id not in catalog:
                    # New public food labels go through canonical names and the
                    # metadata review, without publishing formerly private aliases.
                    catalog[food_id] = {**full_catalog[food_id], "aliases": []}
            for category in row["categories"]:
                categories[category].append(recipe_id)
            locations[recipe_id] = {"access": "authorized_copy"}
        recipes.sort(key=lambda row: row["id"])
        for postings in (*food_index.values(), *categories.values()):
            postings.sort()
    files = {
        "recipes-compact.jsonl": "".join(packed(row) + "\n" for row in recipes),
        "ingredient-index.json": packed(food_index) + "\n",
        "foods.json": packed(catalog) + "\n",
        "categories.json": packed(categories) + "\n",
        "discovery-terms.json": packed(discovery) + "\n",
        "recipe-locations.json": packed(locations) + "\n",
    }
    digests = {name: hashlib.sha256(body.encode()).hexdigest() for name, body in files.items()}
    manifest = {
        "schema": 1, "version": hashlib.sha256(packed(digests).encode()).hexdigest()[:16],
        "recipe_count": len(recipes), "files": digests,
    }
    files["version.json"] = packed(manifest) + "\n"
    return files, review


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("private_export", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--private-review", type=Path)
    parser.add_argument("--family-submissions", type=Path)
    parser.add_argument("--family-approvals", type=Path)
    args = parser.parse_args()
    if bool(args.family_submissions) != bool(args.family_approvals):
        parser.error("Supply both the private family submission directory and approval manifest")
    submissions, approvals = None, None
    previous = args.output / "recipes-compact.jsonl"
    if not args.family_submissions and previous.exists() and any(
        json.loads(line).get("collection") == "family"
        for line in previous.read_text(encoding="utf-8").splitlines()
    ):
        parser.error("Existing output includes family recipes; supply the private approval manifest")
    if args.family_submissions:
        from family import load_submissions, read_json

        approvals = read_json(args.family_approvals)
        submissions = load_submissions(args.family_submissions, approvals)
    if args.private_review and args.output.resolve() in args.private_review.resolve().parents:
        parser.error("Keep the private review outside the index directory")
    files, review = build(json.loads(args.private_export.read_text()), submissions, approvals)
    args.output.mkdir(parents=True, exist_ok=True)
    # Write the manifest last. Readers verify the hashes and retry on mismatch.
    for name, body in files.items():
        (args.output / name).write_text(body, encoding="utf-8")
    if args.private_review:
        args.private_review.write_text(packed(review) + "\n", encoding="utf-8")
    print(files["version.json"], end="")
    print("Review counts:", dict(Counter({name: len(rows) for name, rows in review.items()})))


if __name__ == "__main__":
    main()
