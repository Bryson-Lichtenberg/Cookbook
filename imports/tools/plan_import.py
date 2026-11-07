#!/usr/bin/env python3
"""Read-only import plan: how each recipe file would resolve against the live Mealie catalog.

Nothing is written to Mealie. For every ingredient it reports whether the food and unit
match an existing catalog record (and how) or would be created, whether substitutions
would link, and shopping-list risks: same food in convertible units, quantity-less lines,
and new foods whose names overlap existing ones.

Usage: python3 imports/tools/plan_import.py imports/cookbooks/<batch>/*.json
"""

from __future__ import annotations

import json
import sys
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import import_recipe as ir  # noqa: E402

DIMENSION = {
    "gram": "mass", "kilogram": "mass", "milligram": "mass", "ounce": "mass", "pound": "mass",
    "milliliter": "volume", "centiliter": "volume", "liter": "volume", "cup": "volume",
    "tablespoon": "volume", "teaspoon": "volume", "fluid ounce": "volume", "pint": "volume",
    "quart": "volume", "gallon": "volume",
}


def unit_index(client: ir.MealieClient) -> dict[str, str]:
    index: dict[str, str] = {}
    for unit in client.load_units():
        keys = [unit.get("name"), unit.get("pluralName"), unit.get("abbreviation"), unit.get("pluralAbbreviation")]
        keys += [alias.get("name") for alias in unit.get("aliases") or [] if isinstance(alias, dict)]
        for key in keys:
            if isinstance(key, str) and ir.normalize(key):
                index.setdefault(ir.normalize(key), unit["name"])
    return index


def food_match(client: ir.MealieClient, name: str) -> tuple[str | None, str]:
    key = ir.normalize(name)
    found = client.load_foods().get(key)
    if not found:
        return None, "NEW"
    return found["name"], "exact" if ir.normalize(found["name"]) == key else "plural/alias"


def main() -> int:
    paths = [Path(arg) for arg in sys.argv[1:]]
    if not paths:
        print(__doc__)
        return 2
    client = ir.MealieClient("http://127.0.0.1:9925", ir.load_token(None))
    units = unit_index(client)
    catalog_names = sorted({food["name"] for food in client.load_foods().values()})
    new_foods: dict[str, list[str]] = defaultdict(list)
    new_units: dict[str, list[str]] = defaultdict(list)
    batch_units: dict[str, set[str]] = defaultdict(set)
    for path in paths:
        document = ir.validate(json.loads(path.read_text()))
        label = document["extras"]["importRecordId"]
        print(f"\n== {label}  ({document['name']})")
        print(
            f"   servings={document.get('recipeServings')} yield={document.get('recipeYieldQuantity')} {document.get('recipeYield')}"
            f" nutritionBasis={document['extras'].get('nutritionBasis')} public={(document.get('settings') or {}).get('public')}"
        )
        recipe_units: dict[str, set[str]] = defaultdict(set)
        for item in document["recipeIngredient"]:
            food = (item.get("food") or {}).get("name")
            unit = (item.get("unit") or {}).get("name")
            matched_food, how = food_match(client, food) if food else (None, "-")
            matched_unit = units.get(ir.normalize(unit)) if unit else None
            if unit and not matched_unit and item.get("unit", {}).get("abbreviation"):
                matched_unit = units.get(ir.normalize(item["unit"]["abbreviation"]))
            if food and how == "NEW":
                new_foods[food].append(label)
            if unit and not matched_unit:
                new_units[unit].append(label)
            key = matched_food or food or "?"
            recipe_units[key].add(matched_unit or unit or "(none)")
            batch_units[key].add(matched_unit or unit or "(none)")
            flags = []
            if item.get("quantity") is None:
                flags.append("no quantity → list shows no amount")
            subs = []
            for sub in item.get("substitutions") or []:
                sub_name = (sub.get("food") or {}).get("name")
                if sub_name:
                    linked, _ = food_match(client, sub_name)
                    subs.append(f"{sub_name}→{'link ' + linked if linked else 'note only'}")
            food_text = f"{food} [{how}{': ' + matched_food if how == 'plural/alias' else ''}]" if food else "(no food)"
            unit_text = f"{unit}" + ("" if not unit or matched_unit else " [NEW UNIT]")
            print(f"   {str(item.get('quantity')):>7} {unit_text or '-':<12} {food_text}" + (f"  subs: {', '.join(subs)}" if subs else "") + (f"  ⚠ {'; '.join(flags)}" if flags else ""))
        for food, seen in recipe_units.items():
            for dimension in ("mass", "volume"):
                convertible = sorted(unit for unit in seen if DIMENSION.get(unit) == dimension)
                if len(convertible) > 1:
                    print(f"   ⚠ same food in convertible units in one recipe (Mealie adds the raw numbers): {food} {convertible}")
    print("\n== New foods the importer would create")
    for food, labels in sorted(new_foods.items()):
        words = set(ir.normalize(food).split())
        related = [name for name in catalog_names if set(ir.normalize(name).split()) and set(ir.normalize(name).split()) <= words and ir.normalize(name) != ir.normalize(food)]
        print(f"   {food!r:34} used by {len(set(labels))}  overlaps existing: {related[:6] or '-'}")
    print("\n== New units the importer would create")
    for unit, labels in sorted(new_units.items()):
        print(f"   {unit!r} used by {sorted(set(labels))}")
    if not new_units:
        print("   none")
    print("\n== Foods used with units that cannot merge across this batch")
    for food, seen in sorted(batch_units.items()):
        dims = {DIMENSION.get(unit, unit) for unit in seen}
        if len(dims) > 1:
            print(f"   {food}: {sorted(seen)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
