"""Pre-import checks: JSON Schema, the importer's structural rules, and a read-only catalog plan.

A recipe goes to Review needed instead of being imported when the plan finds:
- a unit that is not in Mealie (new units never convert) and is not approved in catalog_decisions.json;
- a new food whose name looks like an existing food (likely duplicate that needs an alias or a
  "distinct" decision), unless catalog_decisions.json already records it as distinct;
- no structured ingredients, or one food in two convertible units in the same recipe
  (Mealie adds the raw numbers on the shopping list).
More specific names such as "dark soy sauce" next to "soy sauce" are created as new foods.
A new name that differs from exactly one existing food only by plurals, spacing, hyphens or
"and" ("breadcrumbs" / "bread crumb") is added to that food as an alias instead.
"""

from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from dataclasses import dataclass, field
from difflib import SequenceMatcher
from pathlib import Path

import jsonschema

import import_recipe as ir
from plan_import import DIMENSION, unit_index

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = json.loads((ROOT / "mealie_import.schema.json").read_text())
VALIDATOR = jsonschema.Draft202012Validator(SCHEMA)

# Words that usually describe preparation or form rather than a different product. A new food
# that is an existing food plus only these words is held for a decision.
NEUTRAL_WORDS = frozenset(
    """ground dried dry fresh frozen whole chopped minced diced sliced shredded grated crushed large small
    medium jumbo extra organic plain pure raw powdered nonstick boneless skinless peeled cubed softened
    melted unsalted salted fine coarse granulated""".split()
)
# Words whose singular and plural can name different products (black pepper / bell peppers).
PLURAL_SENSITIVE = frozenset("pepper chili chile chilli green mint date".split())


class CatalogError(Exception):
    pass


@dataclass
class Finding:
    kind: str  # "catalog": resolvable by a catalog decision; "qa": the JSON needs a fix
    message: str


@dataclass
class Plan:
    review: list = field(default_factory=list)
    new_foods: list = field(default_factory=list)
    new_units: list = field(default_factory=list)
    aliases: dict = field(default_factory=dict)  # new food name -> existing food it is a spelling variant of

    @property
    def review_kind(self) -> str | None:
        if not self.review:
            return None
        return "catalog" if all(f.kind == "catalog" for f in self.review) else "qa"


def validate_bytes(raw: bytes) -> tuple[dict | None, list[str]]:
    try:
        document = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        return None, [f"not valid JSON: {exc}"]
    errors = []
    for error in sorted(VALIDATOR.iter_errors(document), key=lambda e: [str(p) for p in e.absolute_path])[:5]:
        where = "/".join(str(p) for p in error.absolute_path) or "(root)"
        errors.append(f"{where}: {error.message[:200]}")
    if not errors:
        try:
            ir.validate(document)
        except ir.ImportError as exc:
            errors.append(str(exc))
    return (None if errors else document), errors


class Decisions:
    def __init__(self, path: Path):
        self.path = path
        self.raw = path.read_text() if path.is_file() else '{"version": 1}'
        data = json.loads(self.raw)
        self.distinct_foods = {ir.normalize(k): v for k, v in (data.get("distinct_foods") or {}).items()}
        self.approved_units = {ir.normalize(k): v for k, v in (data.get("approved_units") or {}).items()}

    def save(self, distinct_foods: dict | None = None, approved_units: dict | None = None, aliases_added: dict | None = None) -> None:
        data = json.loads(self.path.read_text() if self.path.is_file() else self.raw)
        data.setdefault("distinct_foods", {}).update(distinct_foods or {})
        data.setdefault("approved_units", {}).update(approved_units or {})
        if aliases_added:
            data.setdefault("aliases_added", {}).update(aliases_added)
        self.path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")
        self.__init__(self.path)


def add_alias(client: ir.MealieClient, decisions: Decisions, name: str, target_name: str) -> str:
    """Make `name` resolve to the existing food `target_name` in Mealie; returns that food's name."""
    foods = client.load_foods()
    target = foods.get(ir.normalize(target_name))
    if not target:
        raise CatalogError(f"no existing food named '{target_name}'")
    current = foods.get(ir.normalize(name))
    if current:
        if current["id"] == target["id"]:
            return target["name"]
        raise CatalogError(f"'{name}' already matches existing '{current['name']}'")
    food = client.call("GET", f"/api/foods/{target['id']}")
    food["aliases"] = (food.get("aliases") or []) + [{"name": name.strip()}]
    client.call("PUT", f"/api/foods/{target['id']}", food)
    client.foods = None
    decisions.save(aliases_added={name.strip(): target["name"]})
    return target["name"]


def _singular(word: str) -> str:
    if len(word) > 4 and word.endswith("ies"):
        return word[:-3] + "y"
    if len(word) > 4 and word.endswith(("oes", "ches", "shes", "xes")):
        return word[:-2]
    if len(word) > 3 and word.endswith("s") and not word.endswith(("ss", "us", "is")):
        return word[:-1]
    return word


def variant_key(name: str) -> tuple[str, int, bool]:
    """(key, word count, plural-sensitive) where the key ignores plurals, spacing, hyphens and
    'and': "breadcrumbs" and "bread crumb" share a key."""
    words = [_singular(w) for w in ir.normalize(name).split() if w != "and"]
    return "".join(words), len(words), any(w in PLURAL_SENSITIVE for w in words)


def variant_twin(name: str, foods: dict) -> dict | None:
    """The one existing food that `name` is only a spelling variant of, if there is exactly one.
    Single-word names and plural-sensitive words are left for a decision."""
    key, count, sensitive = variant_key(name)
    if sensitive or not key:
        return None
    matches = {}
    for other_key, food in foods.items():
        other, other_count, _ = variant_key(other_key)
        if other == key and max(count, other_count) > 1:
            matches[food["id"]] = food
    return next(iter(matches.values())) if len(matches) == 1 else None


def _tokens(key: str) -> frozenset:
    words = []
    for word in key.split():
        if len(word) > 3 and word.endswith("s") and not word.endswith("ss"):
            word = word[:-1]
        words.append(word)
    return frozenset(words)


def lookalikes(new_name: str, catalog: dict) -> list[str]:
    """Reasons a new food name may duplicate an existing food. catalog maps normalized
    name, plural or alias to the food's display name."""
    key = ir.normalize(new_name)
    new = _tokens(key)
    reasons: dict[str, str] = {}
    for other_key, name in catalog.items():
        if name in reasons or other_key == key:
            continue
        other = _tokens(other_key)
        if new == other:
            reasons[name] = f"has the same words as existing '{name}'"
        elif new < other:
            reasons[name] = f"is a less specific name for existing '{name}'"
        elif other < new and new - other <= NEUTRAL_WORDS:
            reasons[name] = f"is existing '{name}' plus '{' '.join(sorted(new - other))}'"
        elif abs(len(other_key) - len(key)) <= 3 and SequenceMatcher(None, key, other_key).ratio() >= 0.9:
            reasons[name] = f"is spelled like existing '{name}'"
    return list(reasons.values())


def catalog_fingerprint(client: ir.MealieClient, decisions: Decisions) -> str:
    foods = sorted((k, v["name"]) for k, v in client.load_foods().items())
    units = sorted(unit_index(client).items())
    blob = json.dumps([foods, units, decisions.raw], ensure_ascii=False)
    return hashlib.sha256(blob.encode()).hexdigest()[:16]


def plan(client: ir.MealieClient, document: dict, decisions: Decisions) -> Plan:
    result = Plan()
    units = unit_index(client)
    foods = client.load_foods()
    catalog = {key: value["name"] for key, value in foods.items()}
    seen_units: dict[str, set] = defaultdict(set)
    structured = 0
    for item in document["recipeIngredient"]:
        unit = item.get("unit")
        unit_name = None
        if unit:
            unit_name = units.get(ir.normalize(unit["name"]))
            if not unit_name and unit.get("abbreviation"):
                unit_name = units.get(ir.normalize(unit["abbreviation"]))
            if not unit_name:
                wanted = unit["name"].strip()
                if ir.normalize(wanted) in decisions.approved_units:
                    result.new_units.append(wanted)
                else:
                    result.review.append(
                        Finding("catalog", f"new unit '{wanted}' (Mealie cannot convert it; map it to an existing unit or approve it)")
                    )
                unit_name = wanted
        food = item.get("food")
        if not food:
            continue
        structured += 1
        food_name = food["name"].strip()
        key = ir.normalize(food_name)
        resolved = foods.get(key)
        if resolved is None and key not in decisions.distinct_foods:
            resolved = variant_twin(food_name, foods)
            if resolved:
                result.aliases.setdefault(food_name, resolved["name"])
        if resolved is None:
            reasons = [] if key in decisions.distinct_foods else lookalikes(food_name, catalog)
            if reasons:
                result.review.append(Finding("catalog", f"new food '{food_name}' {'; '.join(reasons[:2])}"))
            elif food_name not in result.new_foods:
                result.new_foods.append(food_name)
        seen_units[resolved["name"] if resolved else food_name].add(unit_name or "")
    if structured == 0:
        result.review.append(Finding("qa", "no structured ingredients (every line lacks a food)"))
    for food_name, names in seen_units.items():
        for dimension in ("mass", "volume"):
            convertible = sorted(n for n in names if DIMENSION.get(n) == dimension)
            if len(convertible) > 1:
                result.review.append(
                    Finding("qa", f"'{food_name}' appears in {', '.join(convertible)} in one recipe; Mealie adds the raw numbers")
                )
    return result
