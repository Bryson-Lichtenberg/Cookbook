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
DISCOVERY = {
    "chicken thigh": {"boneless skinless chicken thigh"},
    "chicken thighs": {"boneless skinless chicken thigh"},
    "cheddar": {"2% cheddar", "reduced-fat cheddar", "fat-free cheddar"},
    "cottage cheese": {"2% cottage cheese", "fat-free cottage cheese"},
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


def build(export):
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
    args = parser.parse_args()
    if args.private_review and args.output.resolve() in args.private_review.resolve().parents:
        parser.error("Keep the private review outside the index directory")
    files, review = build(json.loads(args.private_export.read_text()))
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
