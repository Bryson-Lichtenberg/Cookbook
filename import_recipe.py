#!/usr/bin/env python3
"""Import one mealie_import.schema.json recipe into a local Mealie server.

Authentication is a bearer token from the environment variable MEALIE_TOKEN,
or from a .mealie-token file in the current directory. The token is not printed.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

SCHEMA_PATH = Path(__file__).with_name("mealie_import.schema.json")
NUTRITION_KEYS = (
    "calories",
    "carbohydrateContent",
    "cholesterolContent",
    "fatContent",
    "fiberContent",
    "proteinContent",
    "saturatedFatContent",
    "sodiumContent",
    "sugarContent",
    "transFatContent",
    "unsaturatedFatContent",
)
SETTING_KEYS = (
    "public",
    "showNutrition",
    "showAssets",
    "landscapeView",
    "disableComments",
    "locked",
)


class ImportError(Exception):
    pass


def normalize(value: str) -> str:
    text = unicodedata.normalize("NFKD", value)
    text = "".join(char for char in text if not unicodedata.combining(char))
    text = text.lower().replace("-", " ")
    text = re.sub(r"[^\w\s]", "", text, flags=re.UNICODE)
    return re.sub(r"\s+", " ", text).strip()


def mealie_slug(name: str) -> str:
    """The slug Mealie derives from a recipe name (python-slugify defaults)."""
    text = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode()
    text = re.sub(r"'+", "", text.lower())
    return re.sub(r"[^a-z0-9]+", "-", text).strip("-")


def load_token(explicit: str | None) -> str:
    if explicit:
        return explicit.strip()
    env = os.environ.get("MEALIE_TOKEN", "").strip()
    if env:
        return env
    path = Path(".mealie-token")
    if path.is_file():
        return path.read_text().strip()
    raise ImportError("Set MEALIE_TOKEN or create .mealie-token. Do not commit the token.")


def request_json(method: str, url: str, token: str, payload: object | None = None) -> object:
    data = None
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    if payload is not None:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            raw = response.read().decode()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode(errors="replace")[:2000]
        raise ImportError(f"{method} {urllib.parse.urlparse(url).path} -> HTTP {exc.code}: {detail}") from exc


def items_of(page: object) -> list[dict]:
    if isinstance(page, dict) and isinstance(page.get("items"), list):
        return page["items"]
    raise ImportError("Mealie list response did not include items.")


def validate(document: object) -> dict:
    if not isinstance(document, dict):
        raise ImportError("Recipe document must be a JSON object.")
    allowed = set(json.loads(SCHEMA_PATH.read_text())["properties"])
    unexpected = sorted(set(document) - allowed)
    if unexpected:
        raise ImportError(f"Unexpected recipe fields: {', '.join(unexpected)}")
    for key in ("name", "recipeIngredient", "recipeInstructions", "extras"):
        if key not in document:
            raise ImportError(f"Missing required field: {key}")
    if not isinstance(document["name"], str) or not document["name"].strip():
        raise ImportError("name must be a non-empty string.")
    _list(document, "recipeIngredient", required=True)
    instructions = _list(document, "recipeInstructions", required=True)
    if not instructions:
        raise ImportError("recipeInstructions must contain at least one step.")
    extras = document["extras"]
    if not isinstance(extras, dict) or not isinstance(extras.get("importRecordId"), str) or not extras["importRecordId"].strip():
        raise ImportError("extras.importRecordId must be a non-empty string.")
    for key, value in extras.items():
        if not isinstance(key, str) or not isinstance(value, str):
            raise ImportError("Every extras key and value must be a string.")
    for field in (
        "description",
        "recipeYield",
        "prepTime",
        "cookTime",
        "performTime",
        "totalTime",
        "orgURL",
    ):
        _optional_string(document, field)
    for field in ("recipeServings", "recipeYieldQuantity"):
        _optional_number(document, field)
    for field in ("recipeCategory", "tags", "tools"):
        for index, item in enumerate(_list(document, field)):
            _organizer(item, f"{field}[{index}]")
    for index, item in enumerate(document["recipeIngredient"]):
        _ingredient(item, index)
    for index, item in enumerate(instructions):
        _instruction(item, index)
    if "nutrition" in document and document["nutrition"] is not None:
        _nutrition(document["nutrition"])
    for index, item in enumerate(_list(document, "notes")):
        _note(item, index)
    if "settings" in document:
        _settings(document["settings"])
    return document


def _list(document: dict, key: str, required: bool = False) -> list:
    if key not in document:
        if required:
            raise ImportError(f"Missing required field: {key}")
        return []
    value = document[key]
    if not isinstance(value, list):
        raise ImportError(f"{key} must be an array.")
    return value


def _optional_string(document: dict, key: str) -> None:
    if key in document and document[key] is not None and not isinstance(document[key], str):
        raise ImportError(f"{key} must be a string or null.")


def _optional_number(document: dict, key: str) -> None:
    value = document.get(key)
    if value is None:
        return
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ImportError(f"{key} must be a number or null.")
    if value < 0:
        raise ImportError(f"{key} must be >= 0.")


def _organizer(item: object, label: str) -> None:
    if not isinstance(item, dict) or set(item) - {"name"}:
        raise ImportError(f"{label} must be an object with only name.")
    if not isinstance(item.get("name"), str) or not item["name"].strip():
        raise ImportError(f"{label}.name must be a non-empty string.")


def _name_ref(item: object, label: str, extra_keys: set[str]) -> None:
    if not isinstance(item, dict):
        raise ImportError(f"{label} must be an object.")
    if set(item) - ({"name"} | extra_keys):
        raise ImportError(f"{label} has a field Mealie import does not accept.")
    if not isinstance(item.get("name"), str) or not item["name"].strip():
        raise ImportError(f"{label}.name must be a non-empty string.")


def _ingredient(item: object, index: int) -> None:
    label = f"recipeIngredient[{index}]"
    allowed = {"title", "quantity", "unit", "food", "note", "originalText", "optional", "substitutions"}
    if not isinstance(item, dict) or set(item) - allowed:
        raise ImportError(f"{label} has an unexpected field. Quantity ranges belong in note and originalText.")
    for key in ("title", "note", "originalText"):
        if key in item and item[key] is not None and not isinstance(item[key], str):
            raise ImportError(f"{label}.{key} must be a string or null.")
    if "quantity" in item and item["quantity"] is not None:
        quantity = item["quantity"]
        if isinstance(quantity, bool) or not isinstance(quantity, (int, float)):
            raise ImportError(f"{label}.quantity must be one number or null, not a range.")
    elif item.get("unit") is not None:
        raise ImportError(
            f"{label}.unit must be null when quantity is null, or the line merges into another recipe's measured "
            "total on the shopping list and adds nothing. Keep a printed range in note and originalText; "
            "use quantity 1 for a pinch, dash, or splash."
        )
    if item.get("unit") is not None:
        _name_ref(item["unit"], f"{label}.unit", {"abbreviation"})
        abbreviation = item["unit"].get("abbreviation")
        if abbreviation is not None and not isinstance(abbreviation, str):
            raise ImportError(f"{label}.unit.abbreviation must be a string or null.")
    if item.get("food") is not None:
        _name_ref(item["food"], f"{label}.food", set())
    if "optional" in item and not isinstance(item["optional"], bool):
        raise ImportError(f"{label}.optional must be a boolean.")
    for sub_index, sub in enumerate(item.get("substitutions") or []):
        _substitution(sub, f"{label}.substitutions[{sub_index}]")


def _substitution(item: object, label: str) -> None:
    if not isinstance(item, dict) or set(item) - {"food", "note"}:
        raise ImportError(f"{label} must contain only food and note.")
    food = item.get("food")
    note = item.get("note")
    if food is not None:
        _name_ref(food, f"{label}.food", set())
    if note is not None and not isinstance(note, str):
        raise ImportError(f"{label}.note must be a string or null.")
    if food is None and not (isinstance(note, str) and note.strip()):
        raise ImportError(f"{label} needs a food name or a note.")


def _instruction(item: object, index: int) -> None:
    label = f"recipeInstructions[{index}]"
    allowed = {"title", "summary", "text", "durationSeconds"}
    if not isinstance(item, dict) or set(item) - allowed:
        raise ImportError(f"{label} has an unexpected field.")
    if not isinstance(item.get("text"), str) or not item["text"].strip():
        raise ImportError(f"{label}.text must be a non-empty string.")
    for key in ("title", "summary"):
        if key in item and item[key] is not None and not isinstance(item[key], str):
            raise ImportError(f"{label}.{key} must be a string or null.")
    duration = item.get("durationSeconds")
    if duration is not None:
        if isinstance(duration, bool) or not isinstance(duration, int) or duration < 1:
            raise ImportError(f"{label}.durationSeconds must be an integer >= 1, or null.")


def _nutrition(item: object) -> None:
    if not isinstance(item, dict) or set(item) - set(NUTRITION_KEYS):
        raise ImportError("nutrition has a field Mealie does not store. Basis is not one of them.")
    for key, value in item.items():
        if value is not None and not isinstance(value, str):
            raise ImportError(f"nutrition.{key} must be a string or null.")


def _note(item: object, index: int) -> None:
    if not isinstance(item, dict) or set(item) - {"title", "text"}:
        raise ImportError(f"notes[{index}] must contain only title and text.")
    if not isinstance(item.get("title"), str) or not item["title"].strip():
        raise ImportError(f"notes[{index}].title must be a non-empty string.")
    if not isinstance(item.get("text"), str) or not item["text"].strip():
        raise ImportError(f"notes[{index}].text must be a non-empty string.")


def _settings(item: object) -> None:
    if not isinstance(item, dict) or set(item) - set(SETTING_KEYS):
        raise ImportError("settings has a field Mealie RecipeSettings does not include.")
    for key, value in item.items():
        if not isinstance(value, bool):
            raise ImportError(f"settings.{key} must be a boolean.")


class MealieClient:
    def __init__(self, base_url: str, token: str):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.units: list[dict] | None = None
        self.foods: dict[str, dict] | None = None
        self.created: list[str] = []

    def call(self, method: str, path: str, payload: object | None = None, query: dict | None = None) -> object:
        url = self.base_url + path
        if query:
            url += "?" + urllib.parse.urlencode(query, quote_via=urllib.parse.quote)
        return request_json(method, url, self.token, payload)

    def load_units(self) -> list[dict]:
        if self.units is None:
            page = self.call("GET", "/api/units", query={"page": 1, "perPage": 200})
            self.units = items_of(page)
        return self.units

    def resolve_unit(self, unit: dict | None) -> dict | None:
        if unit is None:
            return None
        catalog = self.load_units()
        wanted = [normalize(unit["name"])]
        abbreviation = unit.get("abbreviation")
        if isinstance(abbreviation, str) and abbreviation.strip():
            wanted.append(normalize(abbreviation))
        wanted = [item for item in wanted if item]
        for candidate in catalog:
            keys = [
                candidate.get("name"),
                candidate.get("pluralName"),
                candidate.get("abbreviation"),
                candidate.get("pluralAbbreviation"),
            ]
            for alias in candidate.get("aliases") or []:
                if isinstance(alias, dict):
                    keys.append(alias.get("name"))
            normalized = {normalize(value) for value in keys if isinstance(value, str) and value.strip()}
            if normalized.intersection(wanted):
                return {"id": candidate["id"], "name": candidate["name"]}
        created = self.call(
            "POST",
            "/api/units",
            {
                "name": unit["name"].strip(),
                "abbreviation": abbreviation.strip() if isinstance(abbreviation, str) else "",
                "description": "",
                "useAbbreviation": bool(isinstance(abbreviation, str) and abbreviation.strip()),
            },
        )
        if not isinstance(created, dict) or "id" not in created:
            raise ImportError(f"Creating unit {unit['name']!r} did not return an id.")
        self.units = None
        self.created.append(f"unit {unit['name'].strip()!r}")
        return {"id": created["id"], "name": created.get("name") or unit["name"].strip()}

    def load_foods(self) -> dict[str, dict]:
        """Index the whole food catalog by normalized name, then plural name and aliases.

        A name match wins over a plural or alias match, so "eggs" finds the food "egg"
        unless a food is literally named "eggs".
        """
        if self.foods is None:
            items: list[dict] = []
            page_number = 1
            while True:
                page = self.call("GET", "/api/foods", query={"page": page_number, "perPage": 500})
                items.extend(items_of(page))
                if page_number >= int(page.get("total_pages") or 1):
                    break
                page_number += 1
            index: dict[str, dict] = {}
            for item in items:
                key = normalize(str(item.get("name") or ""))
                if key:
                    index.setdefault(key, {"id": item["id"], "name": item["name"]})
            for item in items:
                others = [item.get("pluralName")]
                others += [alias.get("name") for alias in item.get("aliases") or [] if isinstance(alias, dict)]
                for value in others:
                    key = normalize(value) if isinstance(value, str) else ""
                    if key:
                        index.setdefault(key, {"id": item["id"], "name": item["name"]})
            self.foods = index
        return self.foods

    def resolve_food(self, food: dict | None, create: bool) -> dict | None:
        if food is None:
            return None
        name = food["name"].strip()
        key = normalize(name)
        foods = self.load_foods()
        if key in foods:
            return foods[key]
        if not create:
            return None
        created = self.call("POST", "/api/foods", {"name": name, "description": ""})
        if not isinstance(created, dict) or "id" not in created:
            raise ImportError(f"Creating food {name!r} did not return an id.")
        resolved = {"id": created["id"], "name": created.get("name") or name}
        foods[key] = resolved
        foods.setdefault(normalize(resolved["name"]), resolved)
        self.created.append(f"food {name!r}")
        return resolved

    def find_existing_slug(self, name: str, record_id: str) -> str | None:
        page = self.call("GET", "/api/recipes", query={"search": name, "page": 1, "perPage": 50})
        for summary in items_of(page):
            slug = summary.get("slug")
            if not isinstance(slug, str):
                continue
            recipe = self.call("GET", f"/api/recipes/{urllib.parse.quote(slug)}")
            extras = recipe.get("extras") if isinstance(recipe, dict) else None
            if isinstance(extras, dict) and extras.get("importRecordId") == record_id:
                return slug
        return None


def blank(value: str | None) -> str | None:
    if value is None:
        return None
    stripped = value.strip()
    return stripped or None


def ingredient_note(item: dict) -> str | None:
    note = blank(item.get("note"))
    if item.get("optional"):
        note = "optional" if not note else f"optional; {note}"
    return note


def build_ingredients(client: MealieClient, document: dict) -> list[dict]:
    built = []
    for item in document["recipeIngredient"]:
        food = client.resolve_food(item.get("food"), create=True)
        unit = client.resolve_unit(item.get("unit"))
        substitutions = []
        for sub in item.get("substitutions") or []:
            resolved_food = client.resolve_food(sub.get("food"), create=False)
            note = blank(sub.get("note"))
            if resolved_food:
                entry = {"substituteFoodId": resolved_food["id"]}
                if note:
                    entry["note"] = note
                substitutions.append(entry)
            else:
                fallback = note
                if sub.get("food"):
                    food_name = sub["food"]["name"].strip()
                    fallback = food_name if not fallback else f"{food_name}; {fallback}"
                if fallback:
                    substitutions.append({"note": fallback})
        built.append(
            {
                "quantity": item.get("quantity"),
                "unit": unit,
                "food": food,
                "note": ingredient_note(item) or "",
                "display": "",
                "title": blank(item.get("title")),
                "originalText": blank(item.get("originalText")),
                "substitutions": substitutions,
            }
        )
    return built


def build_instructions(document: dict) -> list[dict]:
    steps = []
    for item in document["recipeInstructions"]:
        step = {"text": item["text"].strip(), "title": blank(item.get("title")), "summary": blank(item.get("summary"))}
        if item.get("durationSeconds"):
            step["durationSeconds"] = item["durationSeconds"]
        steps.append(step)
    return steps


def build_nutrition(document: dict) -> dict | None:
    raw = document.get("nutrition")
    if not isinstance(raw, dict):
        return None
    return {key: raw.get(key) for key in NUTRITION_KEYS}


def organizers(items: list[dict] | None) -> list[dict]:
    return [{"name": item["name"].strip()} for item in items or []]


def upsert(client: MealieClient, document: dict, existing_slug: str | None = None) -> dict:
    """Create or update the recipe. existing_slug, when given, is updated instead of searching by name."""
    ingredients = build_ingredients(client, document)
    instructions = build_instructions(document)
    record_id = document["extras"]["importRecordId"]
    slug = existing_slug or client.find_existing_slug(document["name"], record_id)
    if slug is None:
        created = client.call("POST", "/api/recipes", {"name": document["name"].strip()})
        if not isinstance(created, str) or not created:
            raise ImportError("Creating the recipe did not return a slug.")
        slug = created
    current = client.call("GET", f"/api/recipes/{urllib.parse.quote(slug)}")
    if not isinstance(current, dict):
        raise ImportError("GET after create did not return a recipe.")
    settings = dict(current.get("settings") or {})
    for key, value in (document.get("settings") or {}).items():
        settings[key] = value
    current.update(
        {
            "name": document["name"].strip(),
            "description": document.get("description") or "",
            "recipeServings": document.get("recipeServings") or 0,
            "recipeYieldQuantity": document.get("recipeYieldQuantity") or 0,
            "recipeYield": document.get("recipeYield"),
            "prepTime": document.get("prepTime"),
            "cookTime": document.get("cookTime"),
            "performTime": document.get("performTime"),
            "totalTime": document.get("totalTime"),
            "orgURL": document.get("orgURL"),
            "recipeCategory": organizers(document.get("recipeCategory")),
            "tags": organizers(document.get("tags")),
            "tools": organizers(document.get("tools")),
            "recipeIngredient": ingredients,
            "recipeInstructions": instructions,
            "nutrition": build_nutrition(document),
            "notes": [{"title": note["title"].strip(), "text": note["text"].strip()} for note in document.get("notes") or []],
            "extras": document["extras"],
            "settings": settings,
        }
    )
    updated = client.call("PUT", f"/api/recipes/{urllib.parse.quote(slug)}", current)
    if isinstance(updated, dict) and isinstance(updated.get("slug"), str) and updated["slug"]:
        slug = updated["slug"]  # Mealie re-derives the slug from the name on update
    verified = client.call("GET", f"/api/recipes/{urllib.parse.quote(slug)}")
    if not isinstance(verified, dict):
        raise ImportError("Verification GET did not return a recipe.")
    return verified


def verify_example(recipe: dict) -> None:
    """Checks for the Vanilla Creami example. Other recipes are only checked for a successful GET."""
    if recipe.get("name") != "Vanilla":
        return
    if recipe.get("extras", {}).get("importRecordId") != "creami-cravings-2025-p006-vanilla":
        return
    problems = []
    ingredients = recipe.get("recipeIngredient") or []
    if len(ingredients) != 5:
        problems.append(f"expected 5 ingredients, got {len(ingredients)}")
    if len(recipe.get("recipeInstructions") or []) != 5:
        problems.append("expected 5 instructions")
    nutrition = recipe.get("nutrition") or {}
    for key, expected in (
        ("calories", "135"),
        ("carbohydrateContent", "10"),
        ("fatContent", "0"),
        ("proteinContent", "22"),
    ):
        if str(nutrition.get(key)) != expected:
            problems.append(f"nutrition.{key} is {nutrition.get(key)!r}")
    if not recipe.get("settings", {}).get("showNutrition"):
        problems.append("showNutrition is not true")
    foods = [((item.get("food") or {}).get("name") or "").lower() for item in ingredients]
    for expected in ("fat-free milk", "sweetener", "vanilla bean paste", "salt", "xanthan gum"):
        if expected not in foods:
            problems.append(f"missing food {expected}")
    gram_ids = []
    for item in ingredients:
        unit = item.get("unit") or {}
        food_name = ((item.get("food") or {}).get("name") or "").lower()
        if food_name in {"fat-free milk", "vanilla bean paste", "xanthan gum"}:
            if (unit.get("name") or "").lower() != "gram" or not unit.get("id"):
                problems.append(f"{food_name} did not resolve to the gram unit")
            gram_ids.append(unit.get("id"))
        if food_name == "salt" and (unit.get("name") or "").lower() != "pinch":
            problems.append("salt did not resolve to pinch")
        if food_name == "sweetener":
            quantity = item.get("quantity")
            if quantity not in (None, 0):
                problems.append(f"sweetener quantity was invented as {quantity}")
            if "40-45" not in (item.get("note") or ""):
                problems.append("sweetener range was not kept in the note")
        if food_name == "vanilla bean paste":
            subs = item.get("substitutions") or []
            names = [((sub.get("substituteFood") or {}).get("name") or "").lower() for sub in subs]
            if "vanilla extract" not in names:
                problems.append("vanilla extract substitution was not linked to the existing food")
    if gram_ids and len(set(gram_ids)) != 1:
        problems.append("gram ingredients resolved to more than one unit id")
    if problems:
        raise ImportError("Verification GET failed: " + "; ".join(problems))


def summarize(base_url: str, recipe: dict) -> None:
    slug = recipe.get("slug")
    print(f"GET {base_url}/api/recipes/{slug}")
    print(f"name: {recipe.get('name')}")
    print(f"id: {recipe.get('id')}")
    print(f"slug: {slug}")
    nutrition = recipe.get("nutrition") or {}
    print(
        "nutrition: "
        f"calories={nutrition.get('calories')} "
        f"carbohydrate={nutrition.get('carbohydrateContent')} "
        f"fat={nutrition.get('fatContent')} "
        f"protein={nutrition.get('proteinContent')}"
    )
    for item in recipe.get("recipeIngredient") or []:
        food = item.get("food") or {}
        unit = item.get("unit") or {}
        subs = []
        for sub in item.get("substitutions") or []:
            subs.append((sub.get("substituteFood") or {}).get("name") or sub.get("note"))
        print(
            "ingredient: "
            f"qty={item.get('quantity')!r} "
            f"unit={unit.get('name')} id={unit.get('id')} "
            f"food={food.get('name')} id={food.get('id')} "
            f"note={item.get('note')!r} "
            f"subs={subs}"
        )
    for step in recipe.get("recipeInstructions") or []:
        print(f"step: {step.get('text')}")


def main() -> int:
    parser = argparse.ArgumentParser(description="Import recipe JSON files into local Mealie, one recipe per file.")
    parser.add_argument("recipe_json", type=Path, nargs="+")
    parser.add_argument("--base-url", default=os.environ.get("MEALIE_BASE_URL", "http://127.0.0.1:9925"))
    parser.add_argument("--token", default=None, help="API token. Prefer MEALIE_TOKEN or .mealie-token.")
    parser.add_argument("--validate-only", action="store_true", help="Check every file and exit without contacting Mealie.")
    args = parser.parse_args()
    documents = []
    failed = False
    for path in args.recipe_json:
        try:
            documents.append((path, validate(json.loads(path.read_text()))))
        except (OSError, json.JSONDecodeError, ImportError) as exc:
            print(f"error: {path}: {exc}", file=sys.stderr)
            failed = True
    if failed:
        return 1
    if args.validate_only:
        for path, _ in documents:
            print(f"valid: {path}")
        return 0
    try:
        client = MealieClient(args.base_url, load_token(args.token))
    except ImportError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1
    status = 0
    try:
        for path, document in documents:
            print(f"== {path}")
            recipe = upsert(client, document)
            verify_example(recipe)
            summarize(args.base_url.rstrip("/"), recipe)
    except (OSError, ImportError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        status = 1
    for entry in client.created:
        print(f"created {entry}; check Mealie → Data Management that it does not duplicate an existing entry")
    return status


if __name__ == "__main__":
    raise SystemExit(main())
