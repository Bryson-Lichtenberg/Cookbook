#!/usr/bin/env python3
"""Add imported recipes to a dedicated TEST shopping list and check Mealie's consolidation.

Uses the same endpoint and payload as Mealie's "Add to shopping list" dialog
(POST /api/households/shopping/lists/{id}/recipe). The list name must start with
"TEST — " and is cleared first, so normal lists are never touched.

Expected lines are computed independently from Mealie's merge rule: unchecked items
merge when the food is the same and the unit is the same, or both units convert
(mass with mass, volume with volume). Amounts are compared in base units.

Usage: python3 imports/tools/shopping_test.py "TEST — Pilot 01" slug [slug ...]
"""

from __future__ import annotations

import sys
import urllib.parse
from collections import defaultdict
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import import_recipe as ir  # noqa: E402

TO_BASE = {
    "gram": ("mass", 1.0), "kilogram": ("mass", 1000.0), "milligram": ("mass", 0.001),
    "ounce": ("mass", 28.349523125), "pound": ("mass", 453.59237),
    "milliliter": ("volume", 1.0), "centiliter": ("volume", 10.0), "liter": ("volume", 1000.0),
    "teaspoon": ("volume", 4.92892159375), "tablespoon": ("volume", 14.78676478125),
    "fluid ounce": ("volume", 29.5735295625), "cup": ("volume", 236.5882365),
    "pint": ("volume", 473.176473), "quart": ("volume", 946.352946), "gallon": ("volume", 3785.411784),
}


def group_key(food_id: str | None, unit: dict | None) -> tuple:
    name = (unit or {}).get("name")
    if name in TO_BASE:
        return (food_id, TO_BASE[name][0])
    return (food_id, (unit or {}).get("id"))


def base_amount(quantity: float | None, unit: dict | None) -> float:
    name = (unit or {}).get("name")
    factor = TO_BASE[name][1] if name in TO_BASE else 1.0
    return (quantity or 0.0) * factor


def describe(key: tuple, amount: float, unit_name: str | None) -> str:
    dimension = key[1]
    if dimension == "mass":
        return f"{amount:.4g} g"
    if dimension == "volume":
        return f"{amount / TO_BASE['teaspoon'][1]:.4g} tsp"
    return f"{amount:.4g} {unit_name or ''}".strip()


def main() -> int:
    if len(sys.argv) < 3 or not sys.argv[1].startswith("TEST — "):
        print(__doc__)
        return 2
    list_name, slugs = sys.argv[1], sys.argv[2:]
    client = ir.MealieClient("http://127.0.0.1:9925", ir.load_token(None))
    lists = ir.items_of(client.call("GET", "/api/households/shopping/lists", query={"page": 1, "perPage": 200}))
    target = next((item for item in lists if item["name"] == list_name), None)
    if target is None:
        target = client.call("POST", "/api/households/shopping/lists", {"name": list_name})
    list_id = target["id"]
    existing = ir.items_of(client.call("GET", "/api/households/shopping/items", query={"page": 1, "perPage": 500, "queryFilter": f'shoppingListId="{list_id}"'}))
    if existing:
        client.call("DELETE", "/api/households/shopping/items?" + urllib.parse.urlencode([("ids", item["id"]) for item in existing]))

    recipes = [client.call("GET", f"/api/recipes/{slug}") for slug in slugs]
    expected: dict[tuple, dict] = defaultdict(lambda: {"amount": 0.0, "recipes": set(), "food": None, "unit": None})
    for recipe in recipes:
        for line in recipe["recipeIngredient"]:
            food = line.get("food") or {}
            key = group_key(food.get("id"), line.get("unit"))
            entry = expected[key]
            entry["amount"] += base_amount(line.get("quantity"), line.get("unit"))
            entry["recipes"].add(recipe["name"])
            entry["food"] = food.get("name") or line.get("note")
            entry["unit"] = (line.get("unit") or {}).get("name")
    payload = [{"recipeId": r["id"], "recipeIncrementQuantity": 1, "recipeIngredients": r["recipeIngredient"]} for r in recipes]
    client.call("POST", f"/api/households/shopping/lists/{list_id}/recipe", payload)

    items = ir.items_of(client.call("GET", "/api/households/shopping/items", query={"page": 1, "perPage": 500, "queryFilter": f'shoppingListId="{list_id}"'}))
    actual: dict[tuple, list[dict]] = defaultdict(list)
    for item in items:
        actual[group_key(item.get("foodId") or (item.get("food") or {}).get("id"), item.get("unit"))].append(item)

    source_lines = sum(len(r["recipeIngredient"]) for r in recipes)
    print(f"{list_name}  id={list_id}")
    print(f"{len(recipes)} recipes, {source_lines} recipe lines -> {len(items)} list lines (expected {len(expected)})\n")
    failures = 0
    for key, want in sorted(expected.items(), key=lambda kv: (str(kv[1]["food"]), str(kv[0][1]))):
        got = actual.get(key, [])
        got_amount = sum(base_amount(item.get("quantity"), item.get("unit")) for item in got)
        ok = len(got) == 1 and abs(got_amount - want["amount"]) < 1e-6 * max(1.0, want["amount"])
        failures += not ok
        shown = ", ".join(f"{item.get('quantity'):g} {(item.get('unit') or {}).get('name') or ''}".strip() for item in got) or "MISSING"
        merged = f"merged from {len(want['recipes'])} recipes" if len(want["recipes"]) > 1 else ""
        print(f"{'PASS' if ok else 'FAIL'}  {str(want['food']):<32} Mealie: {shown:<22} expected {describe(key, want['amount'], want['unit']):<12} {merged}")
    for key in set(actual) - set(expected):
        failures += 1
        print(f"FAIL  unexpected list line {[item.get('display') for item in actual[key]]}")
    print(f"\n{'ALL PASS' if not failures else f'{failures} FAILURES'}")
    return 1 if failures else 0


if __name__ == "__main__":
    raise SystemExit(main())
