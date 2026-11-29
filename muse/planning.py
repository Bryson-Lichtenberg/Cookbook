"""Deterministic search and grocery math for the Cookbook Muse index."""
from collections import defaultdict
from decimal import Decimal, InvalidOperation
from pathlib import Path
import hashlib
import json
import re
import unicodedata


def normalize(name):
    return " ".join(unicodedata.normalize("NFKC", name).casefold().split())


def read_index(directory):
    """Load data from one build, verifying manifest digests before parsing."""
    directory = Path(directory)
    manifest = json.loads((directory / "version.json").read_text())
    if manifest["schema"] != 1:
        raise ValueError("Unsupported index schema")
    result = {}
    for filename, digest in manifest["files"].items():
        if Path(filename).name != filename:
            raise ValueError("Invalid index filename")
        data = (directory / filename).read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"Index checksum mismatch: {filename}")
        result[filename] = (
            [json.loads(line) for line in data.splitlines()]
            if filename.endswith(".jsonl") else json.loads(data)
        )
    return result


def resolve_food(term, catalog):
    """Return all exact identity candidates. Ask the user if more than one matches."""
    query = normalize(term)
    return sorted(food_id for food_id, food in catalog.items()
                  if query in {normalize(name) for name in [food["name"], *food["aliases"]]})


def search(recipes, inverted, catalog, pantry, *, possible=(), method=None,
           category=None, min_protein=None, max_calories=None, require_all=False, limit=10,
           collection="all", own=(), meal_prep=None, freezer=None, include_estimates=False):
    """Search canonical IDs. Possible matches aid discovery but remain unconfirmed."""
    if collection not in {"all", "curated", "family", "own"}:
        raise ValueError("Unknown recipe collection")
    if collection in {"all", "own"}:
        # Private rows stay in memory and only enter through an authorized caller.
        public_ids = {row["id"] for row in recipes} if collection == "all" else set()
        own = [{**row, "collection": "own"} for row in own if row["id"] not in public_ids]
    else:
        own = []
    confirmed = set(pantry)
    groups = (possible.values() if isinstance(possible, dict)
              else ([food] for food in possible))
    groups = {frozenset(group) - confirmed for group in groups} - {frozenset()}
    requested = confirmed.union(*groups)
    posting = {food: set(inverted.get(food, ())) for food in requested}
    candidates = set().union(*posting.values())
    wanted_method = normalize(method) if method else None
    wanted_category = normalize(category) if category else None
    results = []
    for row in [*recipes, *own]:
        kind = row.get("collection", "curated")
        if collection != "all" and collection != kind:
            continue
        if requested and row["id"] not in candidates and (
            kind != "own" or not requested.intersection(row["foods"])
        ):
            continue
        ids = set(row["foods"])
        exact = ids & confirmed
        possible_matches = [sorted(ids & group) for group in groups if ids & group]
        uncertain = sorted({food for match in possible_matches for food in match})
        if require_all and (exact != confirmed or len(possible_matches) != len(groups)):
            continue
        methods = row["methods"] + (row.get("possible_methods", []) if include_estimates else [])
        if wanted_method and wanted_method not in map(normalize, methods):
            continue
        attributes = row.get("attributes", {})
        if any(
            desired is not None and (
                attributes.get(field, {}).get("value") is not desired
                or (attributes[field]["basis"] == "estimated" and not include_estimates)
            )
            for field, desired in (("meal_prep", meal_prep), ("freezer", freezer))
        ):
            continue
        if wanted_category and wanted_category not in map(normalize, row["categories"]):
            continue
        if min_protein is not None and (row["protein_g"] is None or row["protein_g"] < min_protein):
            continue
        if max_calories is not None and (row["calories"] is None or row["calories"] > max_calories):
            continue
        missing = sorted(food for food in ids - confirmed
                         if not catalog.get(food, {}).get("staple", False))
        results.append({"recipe": row, "matched": sorted(exact),
                        "possible": uncertain, "possible_term_count": len(possible_matches),
                        "missing_nonstaples": missing})
    results.sort(key=lambda hit: (-(len(hit["matched"]) + hit["possible_term_count"]),
                                  -len(hit["matched"]),
                                  len(hit["missing_nonstaples"]),
                                  normalize(hit["recipe"]["name"]), hit["recipe"]["id"]))
    return results[:limit]


def load_detail(path, recipe, catalog, *, broad=None, drive_location=None, connector_json=False):
    """Read a selected, user-authorized Mealie or import JSON file."""
    data = Path(path).read_bytes()
    detail = json.loads(data)
    if connector_json:
        detail.pop("retrieved_at", None)
        data = (json.dumps(detail, sort_keys=True, separators=(",", ":"),
                           ensure_ascii=False) + "\n").encode("utf-8")
    if drive_location and hashlib.sha256(data).hexdigest() != drive_location["sha256"]:
        raise ValueError("Verified Drive recipe checksum does not match")
    if recipe.get("collection") in {"family", "own"}:
        from family import validate

        if detail.get("submission_id") != recipe["id"]:
            raise ValueError("Family submission identity does not match")
        result = validate(detail, catalog, broad or {})
        if "detail" not in result or (recipe["collection"] == "family" and (
            result["state"] != "validated" or result["row"] != recipe
        )):
            raise ValueError(f"Invalid family submission or public metadata mismatch: {result['errors']}")
        return result["detail"]
    extras = detail.get("extras") or {}
    if (detail.get("id") and detail["id"] != recipe["id"]) or (
        recipe.get("record") and extras.get("importRecordId") != recipe["record"]
    ) or extras.get("personalVariation") != recipe.get("variation"):
        raise ValueError("Recipe identity or revision does not match the index")
    if drive_location:
        if detail.get("id") != recipe["id"] or extras.get("personalVariationDate") != drive_location["revision"]:
            raise ValueError("Recipe identity or revision does not match the Drive manifest")
    elif recipe.get("revision") and extras.get("personalVariationDate") != recipe["revision"]:
        raise ValueError("Personal revision date does not match the index")
    if detail.get("recipeServings") == 0:
        detail["recipeServings"] = None
    if not drive_location and detail.get("recipeServings") != recipe["servings"]:
        raise ValueError("Recipe serving count does not match the index")
    if not detail.get("recipeIngredient") or not detail.get("recipeInstructions"):
        raise ValueError("Recipe file is incomplete")
    for item in detail["recipeIngredient"]:
        food = item.get("food") or {}
        food_id = food.get("id")
        if food_id not in catalog and food.get("name"):
            matches = resolve_food(food["name"], catalog)
            food_id = matches[0] if len(matches) == 1 else None
        item["food_id"] = food_id if food_id in catalog else None
    return detail


# Compatible culinary mass and US customary volume units. A pack/can/slice
# has no conversion across forms. Only an absent unit on a numeric line is count.
UNITS = {
    "gram": ("gram", "1"), "kilogram": ("gram", "1000"),
    "milligram": ("gram", "0.001"), "ounce": ("gram", "28.349523125"),
    "pound": ("gram", "453.59237"), "milliliter": ("milliliter", "1"),
    "liter": ("milliliter", "1000"), "centiliter": ("milliliter", "10"),
    "teaspoon": ("milliliter", "4.92892159375"),
    "tablespoon": ("milliliter", "14.78676478125"),
    "fluid ounce": ("milliliter", "29.5735295625"),
    "cup": ("milliliter", "236.5882365"), "pint": ("milliliter", "473.176473"),
    "quart": ("milliliter", "946.352946"), "gallon": ("milliliter", "3785.411784"),
    "each": ("each", "1"),
}


def number(value):
    try:
        amount = Decimal(str(value))
    except (InvalidOperation, ValueError):
        return None
    return amount if amount.is_finite() else None


def quantity_in_base(amount, unit):
    name = normalize(unit) if unit else "each"
    if name not in UNITS:
        return None, amount
    base, factor = UNITS[name]
    return base, amount * Decimal(factor)


def aggregate(selections, pantry=()):
    """Aggregate (recipe_id, detail, desired_servings_or_None) tuples.

    Pantry rows are (food_id, quantity, unit). Supply confirmed quantities only.
    Amounts are Decimal or None. Optional demand remains separate.
    """
    totals = defaultdict(Decimal)
    stock = defaultdict(Decimal)
    sources = defaultdict(list)
    unresolved = []
    for food, qty, unit in pantry:
        amount = number(qty)
        if not food or amount is None or amount < 0:
            raise ValueError("Pantry amounts must be known, nonnegative and canonical")
        base, amount = quantity_in_base(amount, unit)
        if base is None:
            raise ValueError(f"Unsupported pantry unit: {unit}")
        stock[food, base] += amount
    for recipe_id, detail, servings in selections:
        factor = Decimal(1)
        if servings is not None:
            original = number(detail.get("recipeServings"))
            desired = number(servings)
            if original is None or original <= 0 or desired is None or desired <= 0:
                raise ValueError("Scaling requires known positive original and desired servings")
            factor = desired / original
        for position, line in enumerate(detail["recipeIngredient"]):
            food = line.get("food_id")
            amount = number(line.get("quantity"))
            unit = (line.get("unit") or {}).get("name")
            note = line.get("note") or ""
            optional = bool(line.get("optional") or re.match(r"\s*optional\b", note, re.I))
            source = {"recipe_id": recipe_id, "position": position,
                      "note": note, "original_text": line.get("originalText"),
                      "scale": factor}
            if not food or amount is None or amount <= 0:
                unresolved.append({"food_id": food, "unit": unit, "needed":
                                   amount * factor if amount is not None and amount > 0 else None,
                                   "optional": optional, "sources": [source],
                                   "uncertainty": "unknown_food" if not food else "unknown_amount"})
                continue
            base, scaled = quantity_in_base(amount * factor, unit)
            if base is None:
                unresolved.append({"food_id": food, "unit": unit, "needed": scaled,
                                   "optional": optional, "sources": [source],
                                   "uncertainty": "unsupported_unit"})
                continue
            key = food, base, optional
            totals[key] += scaled
            sources[key].append(source)

    dimensions = defaultdict(set)
    for food, base, _ in totals:
        dimensions[food].add(base)
    output = []
    for (food, base, optional), needed in sorted(totals.items()):
        key = food, base
        applied = min(stock[key], needed)
        stock[key] -= applied
        output.append({"food_id": food, "unit": base, "needed": needed,
                       "pantry_used": applied, "to_buy": needed - applied,
                       "optional": optional, "sources": sources[food, base, optional],
                       "uncertainty": "incompatible_units" if len(dimensions[food]) > 1 else None})
    return output + unresolved
