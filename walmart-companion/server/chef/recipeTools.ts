import type { RecipeDetail, RecipeFacet, RecipeIndexResponse, RecipeSummary } from '../../shared/types.ts';
import type { RecipeIndex } from '../recipes.ts';
import { discussedHit, rememberRecipes, type ChefSession, type DiscussedRecipe } from './session.ts';
import { toolErr, toolOk, type ToolResult } from './types.ts';

const DEFAULT_LIMIT = 4;
const MAX_LIMIT = 8;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ResolvedRecipe =
  | { ok: true; recipe: RecipeSummary }
  | { ok: false; result: ToolResult };

type SearchArgs = {
  query: string;
  cookbook?: string;
  category?: string;
  method?: string;
  proteinMinGrams?: number;
  calorieMax?: number;
  mealPrep?: boolean;
  freezerFriendly?: boolean;
  excludeOffered?: boolean;
  limit: number;
};

export async function searchRecipes(index: RecipeIndex, session: ChefSession, args: unknown): Promise<ToolResult> {
  const parsed = readSearchArgs(args);
  if (!parsed.ok) return parsed.result;
  const loaded = await loadIndex(index);
  if (!loaded.ok) return loaded.result;
  const filters = parsed.args;
  if (!filters.query && !hasHardFilter(filters)) {
    return toolErr('invalid', 'Say what kind of recipe you want.');
  }

  let excludedWithoutPerServing = 0;
  const offered = filters.excludeOffered ? new Set(session.discussed.map((item) => item.recipeId)) : null;
  const matched: { recipe: RecipeSummary; score: number }[] = [];
  for (const recipe of loaded.index.recipes) {
    if (offered?.has(recipe.id)) continue;
    if (!passesFacets(recipe, filters)) continue;
    const score = scoreRecipe(recipe, filters.query);
    if (filters.query && score <= 0) continue;
    const nutrition = nutritionGate(recipe, filters);
    if (nutrition === 'exclude') continue;
    if (nutrition === 'missing-basis') {
      excludedWithoutPerServing += 1;
      continue;
    }
    matched.push({ recipe, score: filters.query ? score : 1 });
  }
  matched.sort((a, b) => b.score - a.score || a.recipe.name.localeCompare(b.recipe.name));
  if (matched.length === 0) {
    const basis =
      excludedWithoutPerServing > 0
        ? ` ${excludedWithoutPerServing} recipes were left out because their nutrition is not per serving.`
        : '';
    return toolErr('no_matches', `No recipes matched.${basis}`.trim());
  }

  const page = matched.slice(0, filters.limit);
  const hits = page.map((item, offset) => toHit(item.recipe, offset + 1));
  const discussed: DiscussedRecipe[] = page.map((item) => discussedHit(item.recipe));
  session.latest = discussed;
  rememberRecipes(session, discussed);
  return toolOk({
    stale: loaded.index.stale,
    matchCount: matched.length,
    more: matched.length > page.length,
    excludedWithoutPerServingNutrition: excludedWithoutPerServing,
    recipes: hits,
  });
}

export async function getRecipeDetails(index: RecipeIndex, session: ChefSession, args: unknown): Promise<ToolResult> {
  if (!isRecord(args)) return toolErr('invalid', 'Expected a recipe id, slug, or position.');
  const loaded = await loadIndex(index);
  if (!loaded.ok) return loaded.result;
  const resolved = resolveRecipeRef(session, loaded.index.recipes, args);
  if (!resolved.ok) return resolved.result;
  let detail: RecipeDetail;
  try {
    detail = await index.getDetail(resolved.recipe.slug);
  } catch (err) {
    return fromIndexError(err);
  }
  rememberRecipes(session, [discussedHit(detail)]);
  return toolOk({ stale: loaded.index.stale, recipe: toSpokenDetail(detail) });
}

export function resolveRecipeRef(
  session: ChefSession,
  recipes: readonly RecipeSummary[],
  args: Record<string, unknown>,
): ResolvedRecipe {
  const rawId = stringField(args, 'recipeId');
  const rawSlug = stringField(args, 'slug');
  const rawName = stringField(args, 'name');
  if (!rawId && !rawSlug && !rawName) {
    if (args.position === undefined) {
      return { ok: false, result: toolErr('invalid', 'Expected a recipe id, slug, name, or position.') };
    }
    if (typeof args.position !== 'number' || !Number.isInteger(args.position)) {
      return { ok: false, result: toolErr('invalid', 'Position must be a whole number.') };
    }
    const hit = session.latest[args.position - 1];
    if (!hit) return { ok: false, result: toolErr('invalid', 'That position is not in the latest search.') };
    const recipe = recipes.find((item) => item.id === hit.recipeId);
    if (!recipe) return { ok: false, result: toolErr('no_matches', 'That recipe is no longer in the cookbook.') };
    return { ok: true, recipe };
  }
  if (rawId && UUID_RE.test(rawId)) {
    const recipe = recipes.find((item) => item.id.toLowerCase() === rawId.toLowerCase());
    if (!recipe) return { ok: false, result: toolErr('no_matches', 'No recipe has that id.') };
    return { ok: true, recipe };
  }
  if (rawSlug) {
    const recipe = recipes.find((item) => item.slug === rawSlug);
    if (!recipe) return { ok: false, result: toolErr('no_matches', 'No recipe has that slug.') };
    return { ok: true, recipe };
  }
  const label = (rawName ?? rawId ?? '').trim();
  if (label.length < 2) return { ok: false, result: toolErr('invalid', 'That recipe name is too short.') };
  const cookbook = stringField(args, 'cookbook');
  if (!cookbook) return resolveByLabel(session, recipes, label);
  // Same-named recipes exist in several books, so a named book must not fall back to another one.
  const inBook = recipes.filter((item) => fold(item.book ?? '').includes(fold(cookbook)));
  if (inBook.length === 0) return { ok: false, result: toolErr('no_matches', `No cookbook matches "${cookbook}".`) };
  const resolved = resolveByLabel(session, inBook, label);
  if (!resolved.ok && !resolved.result.ok && resolved.result.error === 'no_matches') {
    return { ok: false, result: toolErr('no_matches', `${resolved.result.message} Only ${cookbook} was searched.`) };
  }
  return resolved;
}

export async function loadIndex(
  index: RecipeIndex,
): Promise<{ ok: true; index: RecipeIndexResponse } | { ok: false; result: ToolResult }> {
  try {
    return { ok: true, index: await index.getIndex() };
  } catch (err) {
    return { ok: false, result: fromIndexError(err) };
  }
}

export function fromIndexError(err: unknown): ToolResult {
  if (isMealieLike(err)) return toolErr('mealie_unavailable', 'The cookbook is temporarily unavailable.');
  if (isApiLike(err) && err.error === 'recipe_not_found') return toolErr('no_matches', 'No recipe has that id.');
  return toolErr('mealie_unavailable', 'The cookbook is temporarily unavailable.');
}

function resolveByLabel(session: ChefSession, recipes: readonly RecipeSummary[], label: string): ResolvedRecipe {
  const folded = fold(label);
  const fromLatest = matchDiscussed(session.latest, recipes, label, folded);
  if (fromLatest) return fromLatest;
  const fromDiscussed = matchDiscussed(session.discussed, recipes, label, folded);
  if (fromDiscussed) return fromDiscussed;

  const exact = recipes.filter((item) => fold(item.name) === folded || item.slug === label);
  if (exact.length === 1 && exact[0]) return { ok: true, recipe: exact[0] };
  if (exact.length > 1) return ambiguous(exact);
  const partial = recipes.filter((item) => fold(item.name).includes(folded) || item.slug.includes(folded));
  if (partial.length === 1 && partial[0]) return { ok: true, recipe: partial[0] };
  if (partial.length > 1) return ambiguous(partial);
  const closest = recipes
    .map((recipe) => ({ recipe, score: scoreRecipe(recipe, label) }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || a.recipe.name.localeCompare(b.recipe.name))
    .slice(0, 3)
    .map((item) => `${item.recipe.name} (recipeId ${item.recipe.id})`);
  const hint = closest.length > 0 ? ` Closest names: ${closest.join('; ')}. Use one recipeId if it is clearly what the user meant, otherwise ask.` : '';
  return { ok: false, result: toolErr('no_matches', `No recipe is named "${label}".${hint}`) };
}

function matchDiscussed(
  pool: readonly { recipeId: string; slug: string; name: string }[],
  recipes: readonly RecipeSummary[],
  label: string,
  folded: string,
): ResolvedRecipe | null {
  const exact = pool.filter((item) => fold(item.name) === folded || item.slug === label);
  if (exact.length > 1) return ambiguous(namesOf(exact, recipes));
  if (exact.length === 1) {
    const recipe = recipes.find((item) => item.id === exact[0]?.recipeId);
    if (recipe) return { ok: true, recipe };
  }
  const partial = pool.filter((item) => fold(item.name).includes(folded));
  if (partial.length > 1) return ambiguous(namesOf(partial, recipes));
  if (partial.length === 1) {
    const recipe = recipes.find((item) => item.id === partial[0]?.recipeId);
    if (recipe) return { ok: true, recipe };
  }
  return null;
}

function namesOf(
  pool: readonly { recipeId: string }[],
  recipes: readonly RecipeSummary[],
): RecipeSummary[] {
  return pool.flatMap((item) => {
    const recipe = recipes.find((candidate) => candidate.id === item.recipeId);
    return recipe ? [recipe] : [];
  });
}

function ambiguous(recipes: readonly RecipeSummary[]): ResolvedRecipe {
  return {
    ok: false,
    result: toolErr(
      'ambiguous',
      `Several recipes match. Ask which one: ${recipes
        .slice(0, 4)
        .map((recipe) => recipe.name)
        .join(', ')}.`,
    ),
  };
}

function toHit(recipe: RecipeSummary, position: number): Record<string, unknown> {
  return {
    position,
    recipeId: recipe.id,
    slug: recipe.slug,
    name: recipe.name,
    ...(recipe.book ? { book: recipe.book } : {}),
    ...(recipe.section ? { section: recipe.section } : {}),
    ...(recipe.timeText ? { timeText: recipe.timeText } : {}),
    ...(recipe.nutrition ? { nutrition: recipe.nutrition } : {}),
    methods: facets(recipe, 'method'),
    uses: facets(recipe, 'use'),
  };
}

function facets(recipe: RecipeSummary, group: RecipeFacet['group']): { value: string; inferred: boolean }[] {
  return recipe.facets.filter((facet) => facet.group === group).map((facet) => ({
    value: facet.value,
    inferred: facet.inferred,
  }));
}

function toSpokenDetail(recipe: RecipeDetail): Record<string, unknown> {
  const review = recipe.notes.filter(isReviewNote);
  const ingredients = recipe.ingredients.slice(0, 24).map((line) => line.display);
  const steps = recipe.steps.slice(0, 8).map((step) => clip(step.text, 280));
  return {
    recipeId: recipe.id,
    slug: recipe.slug,
    name: recipe.name,
    ...(recipe.book ? { book: recipe.book } : {}),
    ...(recipe.yield ? { yield: recipe.yield } : {}),
    ...(recipe.timeText ? { timeText: recipe.timeText } : {}),
    ...(recipe.nutrition ? { nutrition: recipe.nutrition } : {}),
    ...(recipe.nutritionDetail ? { nutritionDetail: recipe.nutritionDetail } : {}),
    ingredients,
    ingredientsOmitted: Math.max(0, recipe.ingredients.length - ingredients.length),
    steps,
    stepsOmitted: Math.max(0, recipe.steps.length - steps.length),
    reviewBeforeCooking: review.map((note) => ({ title: note.title, text: clip(note.text, 500) })),
  };
}

function isReviewNote(note: { title: string; text: string }): boolean {
  const hay = `${note.title}\n${note.text}`.toLowerCase();
  return hay.includes('review') || hay.includes('measurement');
}

function passesFacets(recipe: RecipeSummary, filters: SearchArgs): boolean {
  if (filters.cookbook && !fold(recipe.book ?? '').includes(fold(filters.cookbook))) return false;
  if (filters.category && !hasFacet(recipe, 'meal', filters.category)) return false;
  if (filters.method && !hasFacet(recipe, 'method', filters.method)) return false;
  if (filters.mealPrep && !hasFacet(recipe, 'use', 'meal prep')) return false;
  if (filters.freezerFriendly && !hasFacet(recipe, 'use', 'freezer-friendly')) return false;
  return true;
}

function hasFacet(recipe: RecipeSummary, group: RecipeFacet['group'], value: string): boolean {
  const wanted = fold(value);
  return recipe.facets.some((facet) => facet.group === group && fold(facet.value) === wanted);
}

function nutritionGate(recipe: RecipeSummary, filters: SearchArgs): 'ok' | 'exclude' | 'missing-basis' {
  const wantsNumber = filters.proteinMinGrams !== undefined || filters.calorieMax !== undefined;
  if (!wantsNumber) return 'ok';
  if (recipe.nutrition?.basis !== 'per serving') return 'missing-basis';
  if (filters.proteinMinGrams !== undefined) {
    if (recipe.nutrition.proteinGrams === undefined || recipe.nutrition.proteinGrams < filters.proteinMinGrams) {
      return 'exclude';
    }
  }
  if (filters.calorieMax !== undefined) {
    if (recipe.nutrition.calories === undefined || recipe.nutrition.calories > filters.calorieMax) return 'exclude';
  }
  return 'ok';
}

function scoreRecipe(recipe: RecipeSummary, query: string): number {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1);
  if (tokens.length === 0) return 0;
  const name = recipe.name.toLowerCase();
  const foods = recipe.foods.join(' ');
  const extra = [recipe.book, recipe.section, ...recipe.tags].filter(Boolean).join(' ').toLowerCase();
  let score = 0;
  if (name.includes(query.toLowerCase())) score += 8;
  for (const token of tokens) {
    if (name.includes(token)) score += 5;
    if (foods.includes(token)) score += 3;
    if (extra.includes(token)) score += 1;
  }
  return score;
}

function hasHardFilter(filters: SearchArgs): boolean {
  return (
    filters.cookbook !== undefined ||
    filters.category !== undefined ||
    filters.method !== undefined ||
    filters.proteinMinGrams !== undefined ||
    filters.calorieMax !== undefined ||
    filters.mealPrep !== undefined ||
    filters.freezerFriendly !== undefined
  );
}

function readSearchArgs(args: unknown): { ok: true; args: SearchArgs } | { ok: false; result: ToolResult } {
  if (!isRecord(args)) return { ok: false, result: toolErr('invalid', 'Expected a search object.') };
  const query = args.query === undefined ? '' : args.query;
  if (typeof query !== 'string' || query.length > 200) {
    return { ok: false, result: toolErr('invalid', 'Query must be a short string.') };
  }
  const cookbook = optionalString(args, 'cookbook');
  const category = optionalString(args, 'category');
  const method = optionalString(args, 'method');
  if (!cookbook.ok || !category.ok || !method.ok) {
    return { ok: false, result: toolErr('invalid', 'Filters must be short strings.') };
  }
  const protein = optionalNumber(args, 'proteinMinGrams', 0, 200);
  const calories = optionalNumber(args, 'calorieMax', 1, 4000);
  if (!protein.ok || !calories.ok) {
    return { ok: false, result: toolErr('invalid', 'Nutrition filters must be plain numbers.') };
  }
  const mealPrep = optionalBoolean(args, 'mealPrep');
  const freezerFriendly = optionalBoolean(args, 'freezerFriendly');
  const excludeOffered = optionalBoolean(args, 'excludeOffered');
  if (!mealPrep.ok || !freezerFriendly.ok || !excludeOffered.ok) {
    return { ok: false, result: toolErr('invalid', 'mealPrep, freezerFriendly and excludeOffered must be true or false.') };
  }
  const limit = args.limit === undefined ? DEFAULT_LIMIT : args.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
    return { ok: false, result: toolErr('invalid', `Limit must be a whole number from 1 to ${MAX_LIMIT}.`) };
  }
  return {
    ok: true,
    args: {
      query: query.trim(),
      ...(cookbook.value ? { cookbook: cookbook.value } : {}),
      ...(category.value ? { category: category.value } : {}),
      ...(method.value ? { method: method.value } : {}),
      ...(protein.value !== undefined ? { proteinMinGrams: protein.value } : {}),
      ...(calories.value !== undefined ? { calorieMax: calories.value } : {}),
      ...(mealPrep.value !== undefined ? { mealPrep: mealPrep.value } : {}),
      ...(freezerFriendly.value !== undefined ? { freezerFriendly: freezerFriendly.value } : {}),
      ...(excludeOffered.value ? { excludeOffered: true } : {}),
      limit,
    },
  };
}

function optionalString(
  args: Record<string, unknown>,
  key: string,
): { ok: true; value?: string } | { ok: false } {
  const value = args[key];
  if (value === undefined) return { ok: true };
  if (typeof value !== 'string' || value.trim() === '' || value.length > 80) return { ok: false };
  return { ok: true, value: value.trim() };
}

function optionalNumber(
  args: Record<string, unknown>,
  key: string,
  min: number,
  max: number,
): { ok: true; value?: number } | { ok: false } {
  const value = args[key];
  if (value === undefined) return { ok: true };
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return { ok: false };
  return { ok: true, value };
}

function optionalBoolean(
  args: Record<string, unknown>,
  key: string,
): { ok: true; value?: boolean } | { ok: false } {
  const value = args[key];
  if (value === undefined) return { ok: true };
  if (typeof value !== 'boolean') return { ok: false };
  return { ok: true, value };
}

function stringField(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function fold(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function clip(value: string, max: number): string {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMealieLike(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'mealieCode' in err &&
    typeof (err as { mealieCode?: unknown }).mealieCode === 'string'
  );
}

function isApiLike(err: unknown): err is { error: string } {
  return typeof err === 'object' && err !== null && 'error' in err && typeof (err as { error?: unknown }).error === 'string';
}
