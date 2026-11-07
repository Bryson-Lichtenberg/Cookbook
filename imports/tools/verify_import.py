#!/usr/bin/env python3
"""Compare recipe files with what Mealie returns for them. Read-only.

Checks name, servings, yield, times, source URL, tags, tools, every ingredient
(order, quantity, unit, food, note, original text, section, substitutions), every
step, nutrition, notes, extras, and settings. Exit status 1 if anything differs.

Usage: python3 imports/tools/verify_import.py imports/cookbooks/<batch>/*.json
"""

from __future__ import annotations

import json
import sys
import urllib.parse
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

import import_recipe as ir  # noqa: E402


def same_number(expected, actual) -> bool:
    if expected is None:
        return actual in (None, 0)
    # Mealie stores ingredient quantities rounded to 3 decimal places (1/3 reads back as 0.333).
    return actual is not None and round(float(expected), 3) == round(float(actual), 3)


def check(document: dict, recipe: dict, client: ir.MealieClient) -> list[str]:
    problems: list[str] = []

    def expect(label: str, ok: bool, expected, actual) -> None:
        if not ok:
            problems.append(f"{label}: expected {expected!r}, got {actual!r}")

    expect("name", recipe.get("name") == document["name"].strip(), document["name"], recipe.get("name"))
    for key in ("recipeServings", "recipeYieldQuantity"):
        expect(key, same_number(document.get(key), recipe.get(key)), document.get(key), recipe.get(key))
    for key in ("recipeYield", "prepTime", "cookTime", "performTime", "totalTime", "orgURL"):
        expect(key, (recipe.get(key) or None) == (document.get(key) or None), document.get(key), recipe.get(key))
    for key in ("tags", "tools", "recipeCategory"):
        want = sorted(item["name"].strip() for item in document.get(key) or [])
        got = sorted(item.get("name") for item in recipe.get(key) or [])
        expect(key, want == got, want, got)

    ingredients = recipe.get("recipeIngredient") or []
    expect("ingredient count", len(ingredients) == len(document["recipeIngredient"]), len(document["recipeIngredient"]), len(ingredients))
    for index, (want, got) in enumerate(zip(document["recipeIngredient"], ingredients)):
        label = f"ingredient[{index}] {(want.get('food') or {}).get('name')}"
        expect(f"{label} quantity", same_number(want.get("quantity"), got.get("quantity")), want.get("quantity"), got.get("quantity"))
        want_food = client.resolve_food(want.get("food"), create=False) if want.get("food") else None
        got_food = got.get("food") or None
        expect(f"{label} food", (want_food or {}).get("id") == (got_food or {}).get("id"), (want_food or {}).get("name"), (got_food or {}).get("name"))
        if want.get("unit"):
            unit_key = ir.normalize(want["unit"]["name"])
            got_unit = got.get("unit") or {}
            names = {ir.normalize(str(got_unit.get(k) or "")) for k in ("name", "pluralName", "abbreviation")}
            expect(f"{label} unit", unit_key in names, want["unit"]["name"], got_unit.get("name"))
        else:
            expect(f"{label} unit", not got.get("unit"), None, (got.get("unit") or {}).get("name"))
        expect(f"{label} note", (got.get("note") or "") == (ir.ingredient_note(want) or ""), ir.ingredient_note(want), got.get("note"))
        expect(f"{label} originalText", (got.get("originalText") or None) == ir.blank(want.get("originalText")), want.get("originalText"), got.get("originalText"))
        expect(f"{label} title", (got.get("title") or None) == ir.blank(want.get("title")), want.get("title"), got.get("title"))
        want_subs = len(want.get("substitutions") or [])
        expect(f"{label} substitutions", len(got.get("substitutions") or []) == want_subs, want_subs, len(got.get("substitutions") or []))

    steps = recipe.get("recipeInstructions") or []
    expect("step count", len(steps) == len(document["recipeInstructions"]), len(document["recipeInstructions"]), len(steps))
    for index, (want, got) in enumerate(zip(document["recipeInstructions"], steps)):
        expect(f"step[{index}] text", got.get("text") == want["text"].strip(), want["text"], got.get("text"))
        expect(f"step[{index}] title", (got.get("title") or None) == ir.blank(want.get("title")), want.get("title"), got.get("title"))
        expect(f"step[{index}] duration", (got.get("durationSeconds") or None) == (want.get("durationSeconds") or None), want.get("durationSeconds"), got.get("durationSeconds"))

    nutrition = recipe.get("nutrition") or {}
    for key in ir.NUTRITION_KEYS:
        want = (document.get("nutrition") or {}).get(key)
        expect(f"nutrition.{key}", (nutrition.get(key) or None) == want, want, nutrition.get(key))

    want_notes = [(n["title"].strip(), n["text"].strip()) for n in document.get("notes") or []]
    got_notes = [(n.get("title"), n.get("text")) for n in recipe.get("notes") or []]
    expect("notes", want_notes == got_notes, len(want_notes), len(got_notes))
    expect("extras", recipe.get("extras") == document["extras"], document["extras"], recipe.get("extras"))
    for key, value in (document.get("settings") or {}).items():
        expect(f"settings.{key}", (recipe.get("settings") or {}).get(key) == value, value, (recipe.get("settings") or {}).get(key))
    expect("settings.public", (recipe.get("settings") or {}).get("public") is False, False, (recipe.get("settings") or {}).get("public"))
    return problems


def main() -> int:
    paths = [Path(arg) for arg in sys.argv[1:]]
    client = ir.MealieClient("http://127.0.0.1:9925", ir.load_token(None))
    failed = 0
    for path in paths:
        try:
            document = ir.validate(json.loads(path.read_text()))
        except ir.ImportError as exc:
            print(f"INVALID  {path.name}: {exc}")
            failed += 1
            continue
        slug = client.find_existing_slug(document["name"], document["extras"]["importRecordId"])
        if not slug:
            print(f"MISSING  {path.name}")
            failed += 1
            continue
        recipe = client.call("GET", f"/api/recipes/{urllib.parse.quote(slug)}")
        problems = check(document, recipe, client)
        print(f"{'PASS' if not problems else 'FAIL'}     {slug:<34} id={recipe['id']}  ingredients={len(recipe['recipeIngredient'])} steps={len(recipe['recipeInstructions'])}")
        for problem in problems:
            print(f"         - {problem}")
        failed += bool(problems)
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
