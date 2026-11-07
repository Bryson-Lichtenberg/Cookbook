#!/usr/bin/env python3
"""Check Mealie's native shopping-list consolidation for two overlapping recipes.

Replays what Mealie's meal planner does for "Add to shopping list": read the plan
entries for a day, sum recipeScale per recipe, and POST every recipe's ingredients
to /api/households/shopping/lists/{id}/recipe in one call. Mealie does the merging.

Only touches meal-plan entries on TEST_DATE and shopping lists named "TEST — …".
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request
from collections import defaultdict
from pathlib import Path

BASE = os.environ.get("MEALIE_URL", "http://127.0.0.1:9925")
TOKEN = os.environ.get("MEALIE_TOKEN") or (Path(__file__).resolve().parents[2] / ".mealie-token").read_text().strip()
TEST_DATE = "2026-12-31"
RECIPES = ["vanilla", "test-simple-vanilla-milk-drink"]
LIST_1X = "TEST — Consolidation 1x"
LIST_2X = "TEST — Consolidation (drink x2)"


def call(method: str, path: str, body: object | None = None) -> object:
    req = urllib.request.Request(
        BASE + path,
        method=method,
        data=None if body is None else json.dumps(body).encode(),
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": "application/json", "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=20) as res:
        raw = res.read()
        return json.loads(raw) if raw else None


def plan_entries() -> list[dict]:
    data = call("GET", f"/api/households/mealplans?start_date={TEST_DATE}&end_date={TEST_DATE}&perPage=100")
    return data["items"]


def ensure_plan(recipes: dict[str, dict]) -> dict[str, dict]:
    by_recipe = {e["recipeId"]: e for e in plan_entries() if e.get("recipeId")}
    for recipe in recipes.values():
        if recipe["id"] not in by_recipe:
            by_recipe[recipe["id"]] = call(
                "POST",
                "/api/households/mealplans",
                {"date": TEST_DATE, "entryType": "dinner", "recipeId": recipe["id"], "recipeScale": 1},
            )
    return by_recipe


def set_scale(entry: dict, scale: float) -> None:
    body = {k: entry[k] for k in ("id", "date", "entryType", "title", "text", "recipeId", "groupId", "userId")}
    body["recipeScale"] = scale
    call("PUT", f"/api/households/mealplans/{entry['id']}", body)


def fresh_list(name: str) -> str:
    assert name.startswith("TEST — ")
    lists = call("GET", "/api/households/shopping/lists?perPage=100")["items"]
    found = next((l for l in lists if l["name"] == name), None)
    if found is None:
        return call("POST", "/api/households/shopping/lists", {"name": name})["id"]
    items = list_items(found["id"])
    if items:
        ids = "&".join(f"ids={i['id']}" for i in items)
        call("DELETE", f"/api/households/shopping/items?{ids}")
    return found["id"]


def list_items(list_id: str) -> list[dict]:
    q = urllib.parse.quote(f'shoppingListId="{list_id}"')
    return call("GET", f"/api/households/shopping/items?perPage=200&queryFilter={q}")["items"]


def add_plan_to_list(list_id: str) -> None:
    # Same shape as Mealie's frontend: one entry per recipe, scales summed, all non-on-hand ingredients checked.
    scales: dict[str, float] = defaultdict(float)
    for entry in plan_entries():
        if entry.get("recipeId"):
            scales[entry["recipeId"]] += entry.get("recipeScale") or 1
    payload = []
    for recipe_id, scale in scales.items():
        recipe = call("GET", f"/api/recipes/{recipe_id}")
        payload.append({"recipeId": recipe_id, "recipeIncrementQuantity": scale, "recipeIngredients": recipe["recipeIngredient"]})
    call("POST", f"/api/households/shopping/lists/{list_id}/recipe", payload)


def snapshot(list_id: str) -> dict[str, tuple[float, str, int]]:
    out = {}
    for i in list_items(list_id):
        name = (i.get("food") or {}).get("name") or i.get("note") or i.get("display")
        key = name if name not in out else f"{name} (duplicate)"
        out[key] = (i["quantity"], (i.get("unit") or {}).get("name") or "", len(i.get("recipeReferences") or []))
    return out


def expected(recipes: dict[str, dict], scale: dict[str, float]) -> dict[str, tuple[float, str]]:
    totals: dict[tuple[str, str], float] = defaultdict(float)
    for slug, recipe in recipes.items():
        for ing in recipe["recipeIngredient"]:
            food = (ing.get("food") or {}).get("name")
            unit = (ing.get("unit") or {}).get("name") or ""
            totals[(food, unit)] += (ing.get("quantity") or 0) * scale[slug]
    return {food: (qty, unit) for (food, unit), qty in totals.items()}


def report(title: str, got: dict, want: dict) -> bool:
    print(f"\n{title}")
    ok = len(got) == len(want)
    for food, (qty, unit) in sorted(want.items()):
        actual = got.get(food)
        match = actual is not None and abs(actual[0] - qty) < 1e-6 and actual[1] == unit
        ok &= match
        refs = f"{actual[2]} recipe(s)" if actual else "-"
        shown = f"{actual[0]:g} {actual[1]}" if actual else "MISSING"
        print(f"  {'OK ' if match else 'BAD'} {food:<20} expected {qty:g} {unit:<9} got {shown:<14} from {refs}")
    for extra in set(got) - set(want):
        print(f"  BAD unexpected line: {extra} {got[extra]}")
    print(f"  {len(got)} list lines for {sum(1 for _ in want)} distinct food+unit pairs -> {'PASS' if ok else 'FAIL'}")
    return ok


def main() -> int:
    recipes = {slug: call("GET", f"/api/recipes/{slug}") for slug in RECIPES}
    entries = ensure_plan(recipes)
    test_entry = entries[recipes["test-simple-vanilla-milk-drink"]["id"]]
    raw_lines = sum(len(r["recipeIngredient"]) for r in recipes.values())
    print(f"Meal plan {TEST_DATE}: " + ", ".join(f"{r['name']} (servings {r['recipeServings']:g})" for r in recipes.values()))
    print(f"Recipe ingredient lines before consolidation: {raw_lines}")

    set_scale(test_entry, 1)
    list_1x = fresh_list(LIST_1X)
    add_plan_to_list(list_1x)
    ok = report(f"{LIST_1X}  (both recipes at scale 1)", snapshot(list_1x), expected(recipes, {s: 1 for s in RECIPES}))

    set_scale(test_entry, 2)
    list_2x = fresh_list(LIST_2X)
    add_plan_to_list(list_2x)
    ok &= report(f"{LIST_2X}  (drink scaled to 2 servings)", snapshot(list_2x), expected(recipes, {"vanilla": 1, "test-simple-vanilla-milk-drink": 2}))
    set_scale(test_entry, 1)

    print(f"\nLists: {LIST_1X} = {list_1x}, {LIST_2X} = {list_2x}")
    return 0 if ok else 1


if __name__ == "__main__":
    import urllib.parse

    sys.exit(main())
