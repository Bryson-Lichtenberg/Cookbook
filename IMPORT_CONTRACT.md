# Mealie recipe import contract

This is the single-recipe contract for ChatGPT Work. It targets the local Mealie **v3.30.0** API at `http://127.0.0.1:9925`. It is not a bulk importer.

ChatGPT writes one JSON document per recipe that validates against `mealie_import.schema.json`. `import_recipe.py` checks that document, resolves food and unit ids, and writes the recipe. No second model call is involved.

The worked example is `example_mealie_recipe.json`, built from `data/mealie/recipes/example_creami_vanilla.canonical.json` (Vanilla, Creami Cravings page 6).

## What Mealie actually accepts

Inspected from this server's OpenAPI schema (`/openapi.json`, OpenAPI 3.1.0, Mealie v3.30.0).

| Write | Schema | Role |
|---|---|---|
| `POST /api/recipes` | `CreateRecipe` | `name` only. Response is the new slug string. |
| `PUT /api/recipes/{slug}` | `RecipeIn` | Full recipe, including ingredients, steps, nutrition, tags, tools, notes, extras, and settings. |
| `GET /api/recipes/{slug}` | `Recipe` | Read-back used to verify the import. Accepts a slug or an id. |
| `GET/POST /api/foods` | `CreateIngredientFood` | Food catalog. Create requires `name`. |
| `GET/POST /api/units` | `CreateIngredientUnit` | Unit catalog. This instance already has gram (`g`), teaspoon (`tsp`), and pinch. |

`RecipeIngredient` stores one `quantity` number, one `unit`, one `food`, a `note`, `originalText`, a section `title`, and `substitutions`. A substitution is a `substituteFoodId` and/or a `note`. `RecipeStep` requires `text` and may include `title`, `summary`, and `durationSeconds` (integer ≥ 1). `Nutrition` values are strings: `calories`, `carbohydrateContent`, `fatContent`, `proteinContent`, and the other standard keys. There is no nutrition basis field. `RecipeSettings.showNutrition` defaults to false.

On update, Mealie will also match or create a food or unit from a nested `{name}`. This importer resolves ids itself before the PUT, and it does not fuzzy-merge names. `fat-free milk` stays distinct from `milk`.

## File shape

Required: `name`, `recipeIngredient`, `recipeInstructions`, `extras.importRecordId`.

Use Mealie's camelCase names. Omit ids, slugs, `referenceId`, and `display`. Food and unit objects contain a name only (units may also include `abbreviation`).

```bash
# Token from Mealie → user menu → API tokens. Do not commit it.
export MEALIE_BASE_URL=http://127.0.0.1:9925
export MEALIE_TOKEN='paste-token-here'
python3 import_recipe.py example_mealie_recipe.json
```

A gitignored `.mealie-token` file in this directory is used when `MEALIE_TOKEN` is unset. Re-running the same file updates the recipe whose `extras.importRecordId` matches, among recipes found by a name search.

## Deterministic transforms

- Match a unit by normalized name, plural name, abbreviation, or alias. `gram` / `g` resolves to the existing gram unit. A unit that does not exist is created. The shared gram unit on this server does not display its abbreviation, so the recipe page shows `400 grams` rather than `400 g`. `originalText` still has the printed `400g`. The importer does not change that unit, because the setting applies to every recipe.
- Match a food by exact normalized name: lower case, accents removed, hyphens turned into spaces. Otherwise create it.
- A substitution food is linked with `substituteFoodId` only when that food already exists. An unknown substitute is stored as a note and is not added to the catalog.
- `optional: true` is prefixed onto the ingredient note. Mealie has no optional flag.
- Empty `display` is sent so Mealie builds the display line.
- Unknown servings and yield are sent as `0`, because Mealie turns null into 0.
- `settings` keys in the file override the recipe's current settings. Other settings are left as Mealie has them.

## Limitations

These cannot be represented as structured Mealie fields. The example shows the chosen fallback.

**Quantity ranges.** `quantity` is one number. `40-45g sweetener` is stored with `quantity: null`, unit gram, and the range in `note` and `originalText`. Do not invent a midpoint. The shopping list will not get a numeric amount for that line. Mealie also hides the unit on screen when quantity is empty, so the note is what the cook sees (`sweetener 40-45 g; type not specified`).

**Vague amounts.** A printed "pinch", "dash", or "splash" with no number is `quantity: 1` plus that unit. Mealie only prints the unit when quantity is set. `originalText` keeps the source wording (`A pinch of salt`).

**One unit per line.** `5g (1 tsp)` keeps grams as the unit. The other measure stays in the note. The same applies to `1g (¼ tsp)` of xanthan gum.

**Optional ingredients.** The boolean is only in this contract. Mealie stores the word `optional` in the note.

**Ingredient sections.** Mealie has a title on each ingredient line, not a nested group. Repeat `title` on every line in a section. Null means unlabeled. This recipe's source section was not printed as an ingredient heading, so every title is null. `Base Flavors` is a tag.

**Instruction sections.** Use `RecipeStep.title`. This recipe has none. `durationSeconds` cannot be 0 and is omitted unless the step states a duration in seconds.

**Clock times.** `prepTime`, `cookTime`, `performTime`, and `totalTime` are strings. There is no `cookTimeSeconds`. Freeze time is not a clock duration, so it is a note (`Timing`) and is also inside the first step. It is not copied into `totalTime`.

**Yield.** The page does not state a serving or pint count. The contract leaves those null, and Mealie stores 0. Do not guess from the appliance size.

**Nutrition.** Numbers are strings (`"135"`, `"10"`, `"0"`, `"22"`) because that is Mealie's type. The UI already labels calories, carbs, fat, and protein, so the strings do not repeat the unit. Fiber, sodium, and the other nutrients are null because the page does not give them. Basis is not a nutrition field. `extras.nutritionBasis` is `unknown`, the printed panel is in `extras.nutritionRawText` and in the `Import review` note, and `showNutrition` is true so the numbers are visible.

**Brands and qualifiers.** The food name is the ingredient (`fat-free milk`), not the brand. `Fairlife` is the note. Unspecified sweetener type stays in the note. No brand is invented.

**Catalog substitutions.** `vanilla extract` already exists, so the alternative is a real food link. A substitute that is not already in the catalog does not create a food.

**Source, pages, and review flags.** Per-line page numbers, confidence, and review codes are not Mealie fields. Book, file, page, and section are string extras. Review warnings are the `Import review` note.

**Identity on re-import.** Matching uses `extras.importRecordId` plus the recipe name search. Renaming the recipe in Mealie before a re-import can create a second copy.

**Out of scope.** Photos, comments, assets, household ratings, and bulk import of a whole PDF.

## Shopping-list consolidation

Verified on 2026-11-07 against Mealie v3.30.0 with `imports/tests/consolidation_check.py`. That script uses the Vanilla recipe, `imports/tests/test_simple_vanilla_milk_drink.json`, meal-plan date 2026-12-31, and lists named `TEST — …`. Re-run it after bulk imports: `python3 imports/tests/consolidation_check.py`.

How Mealie merges (`ShoppingListService.can_merge`): two lines become one when they have **the same food ID** and either **the same unit ID** or two units with convertible standard units. When a food is set, notes do not block a merge. Different notes are joined with ` | `. Merged lines keep a reference to every contributing recipe.

Rules for extraction, in order of impact:

1. **One food name per ingredient across all books.** Merging works on food ID only. The importer reuses a food when the normalized name matches exactly. `skim milk` and `fat-free milk` become two foods and never merge. Use the plain catalog name (`fat-free milk`, `vanilla bean paste`, `salt`) and put brands and qualifiers in `note`. After each batch, review any foods the importer created.
2. **Units must share a dimension to merge.** Mass units (gram, kilogram, ounce, pound, milligram) convert to each other. Volume units (milliliter, liter, cup, tablespoon, teaspoon, fluid ounce, pint, quart, gallon) convert to each other. Count units (pinch, dash, can, clove, bunch, sprig, head, pack, serving, splash) merge only with the identical unit. Mass and volume never merge: 400 g milk plus 1 cup milk stays as two lines. When a book prints both, use the gram measure as the unit and keep the other in `note`, as the contract already says.
3. **Never list the same food twice in one recipe with different units.** Across recipes, Mealie converts correctly (400 g + 8 oz → 22.11 oz; 400 g + 0.5 kg → 900 g). Within one recipe, it added raw numbers: 400 g + 8 oz + 0.5 kg → 408.5 g. If a recipe uses a food in two sections, give both lines the same unit.
4. **Set `recipeServings` whenever the source prints it.** Meal-plan entries scale by `recipeScale`, a multiplier, so scaling works either way. Mealie's servings-based scaling in the UI needs `recipeServings > 0`. Vanilla has 0 because its page states no yield.
5. **Ranges become 0 on the shopping list.** A `quantity: null` line (`40-45 g sweetener`) is added with quantity 0 and the range in the note. The Walmart companion hides the 0 and shows the note. The shopper decides the amount.

Measured results:

| Food | Vanilla | TEST drink | List, both at 1× | List, drink at 2× |
|---|---|---|---|---|
| fat-free milk | 400 g | 240 g | **640 g** (merged) | **880 g** (merged) |
| vanilla bean paste | 5 g | 2 g | **7 g** (merged) | **9 g** (merged) |
| salt | 1 pinch | 1 pinch | **2 pinches** (merged) | **3 pinches** (merged) |
| cinnamon | — | ½ tsp | ½ tsp | 1 tsp |
| xanthan gum | 1 g | — | 1 g | 1 g |
| sweetener | range in note | — | 0 g + note | 0 g + note |

Nine recipe lines became six list lines.

**Exact quantities.** Mealie's own add-to-list (web UI, meal planner, and the API) always sends the recipe's real quantities and units. The `1`-only quantities seen earlier on the Groceries list came from the third-party Mealie Recipes app. That app's exact-quantities option (`addExactQuantities` in its source) defaults to off, and while it is off the app adds each ingredient as quantity 1.
