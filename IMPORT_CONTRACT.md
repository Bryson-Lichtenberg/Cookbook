# Mealie recipe import contract (v1.1)

v1.1 (2026-11-07, after Pilot 01): a null quantity requires a null unit; a pinch is `1 pinch`, never teaspoon; the same-recipe unit rule applies only to convertible units. `import_recipe.py` reads `mealie_import.schema.json` from its own folder, so keep the four files together under these exact names.

ChatGPT reads a cookbook page and writes **one JSON document per recipe** that validates against `mealie_import.schema.json`. Cursor runs `import_recipe.py` on those files. The importer validates each document, resolves food and unit ids against the Mealie catalog, writes the recipe, and reads it back. No model touches the data after ChatGPT writes it.

Tested against the local Mealie **v3.30.0** API (`http://127.0.0.1:9925`) with the Vanilla recipe (Creami Cravings, PDF page 6) and an overlapping-ingredient shopping-list test on 2026-11-07.

| File | Purpose |
|---|---|
| `mealie_import.schema.json` | JSON Schema (draft 2020-12) every recipe file must satisfy. Field descriptions are part of the contract. |
| `example_mealie_recipe.json` | The Vanilla recipe in contract form. Imported and verified. |
| `import_recipe.py` | Deterministic importer. Python 3.10+, standard library only. Keep it next to the schema; it reads the schema file. |
| `IMPORT_CONTRACT.md` | This file: the rules the schema cannot express, and the tested limitations. |

## Workflow

**ChatGPT** writes one file per recipe, named `<importRecordId>.json`. The file holds only the JSON object: no commentary and no Markdown fence. Every rule below applies. When the page is unclear, record that in the `Import review` note rather than guessing.

**Cursor** imports a batch:

```bash
# Token: Mealie → user menu → API tokens. Never commit it or put it in a recipe file.
export MEALIE_BASE_URL=http://127.0.0.1:9925
export MEALIE_TOKEN='paste-token-here'        # or save it in a gitignored .mealie-token file
python3 import_recipe.py --validate-only batch/*.json   # offline check of every file
python3 import_recipe.py batch/*.json                   # import; stops at the first failure
```

Re-running a file updates the recipe with the same `extras.importRecordId`, so imports are safe to repeat. The importer prints `created food …` / `created unit …` for every catalog entry it adds. Check those after each batch; a near-duplicate food will split the shopping list.

## Rules for ChatGPT

### Source references and identity

- `extras.importRecordId`: `<sourceBookId>-p<first PDF page, 3 digits>-<recipe slug>`, for example `creami-cravings-2025-p006-vanilla`. It must be unique and must not change once imported.
- `extras.sourceBookId` (`creami-cravings-2025`), `sourceBookTitle`, `sourceFileName`, `sourcePdfPages` (1-based page in the PDF viewer: `6`, `6-7`, `6,9`), `sourcePrintedPages` when the book prints page numbers, and `sourceSection`. All extras values are strings. Omit a key instead of sending `""`.
- `orgURL`: the Google Drive link of the source PDF.
- `name`: the recipe title as printed. Do not add the book name.

### Ingredient identity (food)

Shopping-list lines merge only when the **food is the same Mealie record**. Food names are the main data-quality lever.

- Lower case and singular: `egg`, `graham cracker`, `garlic`. The importer also matches the catalog's plural names, so `eggs` finds `egg`. Singular is still the rule.
- The food is what you buy. Preparation goes in `note` (`chopped`, `melted`, `room temperature`). So do brands (`Fairlife`) and unstated types (`type not specified`).
- Keep qualifiers that change the product: `fat-free milk`, `brown sugar`, `greek yogurt`, `heavy cream`.
- Use the same name in every book. The importer matches exactly after normalization (case, accents, punctuation, and hyphens are ignored, so `fat free milk` = `fat-free milk`). It never fuzzy-matches. `skim milk` and `nonfat milk` would each become a new food that never merges with `fat-free milk`.
- Names already in this Mealie catalog include `fat-free milk`, `milk`, `sweetener`, `vanilla bean paste`, `vanilla extract`, `salt`, `xanthan gum`, `cinnamon`, `cocoa`, `sugar`, `brown sugar`, `confectioners sugar`, `egg`, `butter`, `heavy cream`, `cream cheese`, `greek yogurt`, `peanut butter`, `flour`, `almond flour`. Prefer these spellings.
- A line with no purchasable food (`Topping:` on its own line) is not an ingredient. Use it as the `title` of the lines that follow.
- `substitutions`: `{ "food": { "name": … } }` for a printed alternative (`or extract` → `vanilla extract`). It links only when that food already exists. Otherwise it is kept as note text.

### Units

Use these singular unit names. They are this server's catalog, and the importer matches them by name, plural, or abbreviation:

| Dimension | Units | Merge behavior |
|---|---|---|
| Mass | gram (g), kilogram (kg), milligram (mg), ounce (oz), pound (lb) | Convert and merge with each other |
| Volume | milliliter (ml), centiliter (cl), liter (l), cup (c), tablespoon (tbsp), teaspoon (tsp), fluid ounce (fl oz), pint (pt), quart (qt), gallon (gal) | Convert and merge with each other |
| Count | pinch, dash, splash, can, clove, bunch, sprig, head, pack, serving | Merge only with the same unit |

- A printed `oz` is `ounce` (mass) unless the book prints `fl oz`.
- When a book prints two measures (`5g (1 tsp)`), the unit is the **mass** measure. The other goes in `note` (`also shown as 1 tsp`).
- A countable item with no unit (`2 eggs`) has `unit: null`, `quantity: 2`.
- Any other unit name (`scoop`, `packet`) creates a new unit with no conversion. Use `pack` for packet or package. Use a new unit only when nothing in the table fits.
- **Never list the same food twice in one recipe with two different mass units or two different volume units** (`20 g` and `1 oz`, `1 tsp` and `1 tbsp`). Mealie adds those numbers without converting. If a food appears in two sections, give both lines the same unit. A count unit next to a measured one (`1/4 tsp salt` and `1 pinch salt`) is fine: Mealie keeps them as separate lines.

### Quantities

- `quantity` is one number. Write fractions as decimals: `0.25`, `1.5`, `0.333`.
- **Ranges** (`40-45g`): `quantity: null`, `unit: null`, and the range in `note` (`40-45 g`) and `originalText`. Never pick a midpoint.
- **Rule: a null quantity always has a null unit.** The importer rejects anything else. A unit with no quantity merges into another recipe's measured line on the shopping list and adds nothing to it.
- **Vague amounts** with a unit word (`a pinch of salt`): `quantity: 1`, unit `pinch`. Do not use teaspoon for a pinch.
- **To taste / as needed** with no amount: `quantity: null`, `unit: null`, and the wording in `note`.
- `originalText` is the ingredient line exactly as printed, on every line.
- `optional: true` for printed optional ingredients. The importer writes `optional` into the note.

### Sections, instructions, and times

- Ingredient sections: repeat the printed heading as `title` on every line in that section. Use `null` when there is no heading. Book chapter names are `extras.sourceSection` and a tag, not ingredient titles.
- One `recipeInstructions` entry per printed step, in order, with the text as printed. Put an instruction section heading in that step's `title`.
- `durationSeconds` only when the step states an active duration. It must be an integer of at least 1. Otherwise use `null`.
- `prepTime`, `cookTime`, `performTime`, `totalTime`: only clock times the page prints (`10 minutes`, `PT1H`). Freeze, chill, and rest times go in a `Timing` note and stay in the step text. They are not added to `totalTime`.

### Yield and servings

- `recipeServings`: the printed serving count. Mealie's servings-based scaling needs it. `null` when the page does not say. Do not infer one from the pan or pint size.
- `recipeYieldQuantity` and `recipeYield`: a printed yield such as `1` / `pint`. Otherwise `null`.

### Nutrition

- Values are numeric **strings** without units: `"135"`, `"22"`, `"0"`. The keys are listed in the schema. Use `null` for anything the page does not print.
- `extras.nutritionBasis`: `per serving`, `per pint`, `per recipe`, `per 100 g`, or `unknown`. `extras.nutritionRawText`: the panel as printed.
- `settings.showNutrition: true` when nutrition is present, or Mealie hides it.

### Notes, organizers, and settings

- `notes`: `Timing` for non-clock timing. Use `Import review` for anything uncertain: unstated yield, unstated nutrition basis, unreadable text, an assumed unit.
- `tags`, `tools`, `recipeCategory`: names only. Use `Ninja Creami` for Creami recipes, and the book section as a tag.
- `settings.public: false`.

### Never

Do not output ids, slugs, `referenceId`, `display`, Mealie timestamps, or credentials. Do not add fields the schema does not define, invent amounts, brands, servings, or nutrition, or merge two recipes into one file.

## What the importer does

These steps are fixed. They depend only on the file and the current Mealie catalog.

1. Validates the document: unknown fields, types, a quantity that is a range, a unit without a quantity, nutrition values that are not strings, and missing required fields are all rejected.
2. **Units**: matched by normalized name, plural, abbreviation, or alias. A miss creates the unit.
3. **Foods**: loads the whole catalog once and matches by normalized name first, then plural name or alias. A miss creates the food. Substitution foods are linked only if they exist and never created.
4. Finds an existing recipe by name search plus `extras.importRecordId`. Otherwise it creates one (`POST /api/recipes`).
5. Writes the full recipe with `PUT /api/recipes/{slug}`:
   - Null servings and yield are sent as `0`, Mealie's stored value for unknown.
   - `display` is left empty so Mealie renders it.
   - `optional` becomes a note prefix.
   - Settings keys in the file override the current settings; other settings are kept.
6. Reads the recipe back and prints every ingredient with its resolved food and unit ids. The Vanilla example also gets field-by-field assertions.

Mealie API surface used (from this server's `/openapi.json`):

- `POST /api/recipes` (name only)
- `PUT` and `GET /api/recipes/{slug}`
- `GET` and `POST /api/foods`
- `GET` and `POST /api/units`

## Shopping-list consolidation (tested)

Mealie merges two shopping-list lines when they are unchecked, have the **same food id**, and have either the same unit id or units that convert. Notes do not block a merge. Different notes are joined with ` | `, and the merged line lists every recipe it came from.

Test: Vanilla plus `TEST — Simple Vanilla Milk Drink`, both on one meal plan, added to a dedicated list through the same API call the meal planner uses:

| Food | Vanilla | TEST drink | List, both 1× | List, drink 2× |
|---|---|---|---|---|
| fat-free milk | 400 g | 240 g | **640 g** merged | **880 g** merged |
| vanilla bean paste | 5 g | 2 g | **7 g** merged | **9 g** merged |
| salt | 1 pinch | 1 pinch | **2 pinches** merged | **3 pinches** merged |
| cinnamon | — | ½ tsp | ½ tsp | 1 tsp |
| xanthan gum | 1 g | — | 1 g | 1 g |
| sweetener | 40-45 g (note) | — | no amount, note kept | no amount, note kept |

Nine recipe lines became six list lines. Meal-plan scaling multiplies correctly. Unit conversion across recipes was also checked:

- 400 g + 8 oz → 22.11 oz
- 400 g + 0.5 kg → 900 g
- 400 g + 1 cup → two separate lines

The Walmart Shopping Companion shows the merged lines with the summed amounts and the contributing recipe names.

Limitations found:

- **Different food names never merge.** This is why the food naming rules above matter most.
- **Mass and volume never merge.** Hence the rule to prefer the mass unit.
- **Same food twice in one recipe with convertible units is summed without conversion:** 400 g + 8 oz + 0.5 kg gave 408.5 g. Units that do not convert (pinch, dash, can, no unit) stay on separate lines.
- **Ranges reach the list with no amount** (Mealie stores 0). The range is in the note, and the shopper decides.
- **A unit with no quantity hides the line** (Pilot 01). Cinnamon's `40-45 g` sweetener with unit gram merged into Chocolate's 20 g, and the list showed 20 grams instead of 60-65 g. With a null unit it stays its own line. This is why null quantity requires null unit.
- **Alternate-measure notes go stale after a merge.** "also shown as ½ cup" stays on a merged 240 g line. Mealie joins notes as text and cannot recompute them.
- **Count units do not convert** (pinch vs dash stay separate).
- **Servings-based scaling in the Mealie UI needs `recipeServings` above 0.** Vanilla has 0 because its page states no yield. Meal-plan scaling works regardless.
- **Exact quantities.** Mealie's own web UI, meal planner, and API always add exact quantities. The third-party Mealie Recipes Android app adds every ingredient as quantity 1 unless its exact-quantities option is turned on.

## Other limitations

- Nutrition basis has no Mealie field. It lives in `extras.nutritionBasis` and the `Import review` note.
- Per-line page numbers, confidence scores, and review codes have no Mealie field. Put them in the `Import review` note.
- Renaming a recipe in Mealie before re-importing it can create a second copy, because lookup starts with a name search.
- The shared gram unit displays as `grams`, not `g`. `originalText` keeps the printed form.
- Out of scope: photos, assets, comments, ratings, and parsing a whole PDF in one step.
