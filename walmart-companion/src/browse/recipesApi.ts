import type {
  IngredientUnit,
  NutritionBasis,
  RecipeDetail,
  RecipeFacet,
  RecipeImageSize,
  RecipeIndexResponse,
  RecipeIngredientLine,
  RecipeNote,
  RecipeNutritionDetail,
  RecipeNutritionSummary,
  RecipeStep,
  RecipeSummary,
  RecipeYield,
} from '../../shared/types.ts';
import { ClientError, UNEXPECTED_RESPONSE_TEXT, isRecord, request } from '../lib/api.ts';

const BASES: readonly NutritionBasis[] = ['per serving', 'per recipe', 'unknown'];

function badResponse(): never {
  throw new ClientError('bad_response', UNEXPECTED_RESPONSE_TEXT, 200);
}

function isBasis(value: unknown): value is NutritionBasis {
  return typeof value === 'string' && (BASES as readonly string[]).includes(value);
}

function optionalString(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string') badResponse();
  return value;
}

function optionalNumber(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) badResponse();
  return value;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) badResponse();
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') badResponse();
    items.push(entry);
  }
  return items;
}

function parseFacet(value: unknown): RecipeFacet {
  if (!isRecord(value) || typeof value.value !== 'string' || typeof value.inferred !== 'boolean') badResponse();
  if (value.group !== 'meal' && value.group !== 'method' && value.group !== 'use') badResponse();
  return { group: value.group, value: value.value, inferred: value.inferred };
}

function parseYield(value: unknown): RecipeYield | undefined {
  if (value == null) return undefined;
  if (!isRecord(value) || typeof value.quantity !== 'number' || typeof value.unit !== 'string') badResponse();
  return { quantity: value.quantity, unit: value.unit };
}

function parseNutrition(value: unknown): RecipeNutritionSummary | undefined {
  if (value == null) return undefined;
  if (!isRecord(value) || !isBasis(value.basis)) badResponse();
  const nutrition: RecipeNutritionSummary = { basis: value.basis };
  const calories = optionalNumber(value.calories);
  const proteinGrams = optionalNumber(value.proteinGrams);
  if (calories != null) nutrition.calories = calories;
  if (proteinGrams != null) nutrition.proteinGrams = proteinGrams;
  return nutrition;
}

function parseRecipeSummary(value: unknown): RecipeSummary {
  if (!isRecord(value)) badResponse();
  if (typeof value.id !== 'string' || typeof value.slug !== 'string' || typeof value.name !== 'string') badResponse();
  if (typeof value.createdAt !== 'string') badResponse();
  const summary: RecipeSummary = {
    id: value.id,
    slug: value.slug,
    name: value.name,
    tags: stringList(value.tags),
    tools: stringList(value.tools),
    facets: Array.isArray(value.facets) ? value.facets.map(parseFacet) : badResponse(),
    foods: stringList(value.foods),
    createdAt: value.createdAt,
  };
  const image = optionalString(value.image);
  if (image) summary.image = image;
  const book = optionalString(value.book);
  if (book) summary.book = book;
  const section = optionalString(value.section);
  if (section) summary.section = section;
  const timeText = optionalString(value.timeText);
  if (timeText) summary.timeText = timeText;
  const totalMinutes = optionalNumber(value.totalMinutes);
  if (totalMinutes != null) summary.totalMinutes = totalMinutes;
  const yieldInfo = parseYield(value.yield);
  if (yieldInfo) summary.yield = yieldInfo;
  const nutrition = parseNutrition(value.nutrition);
  if (nutrition) summary.nutrition = nutrition;
  return summary;
}

function parseUnit(value: unknown): IngredientUnit | undefined {
  if (value == null) return undefined;
  if (!isRecord(value) || typeof value.name !== 'string') badResponse();
  if (typeof value.useAbbreviation !== 'boolean' || typeof value.fraction !== 'boolean') badResponse();
  const unit: IngredientUnit = {
    name: value.name,
    useAbbreviation: value.useAbbreviation,
    fraction: value.fraction,
  };
  const pluralName = optionalString(value.pluralName);
  if (pluralName) unit.pluralName = pluralName;
  const abbreviation = optionalString(value.abbreviation);
  if (abbreviation) unit.abbreviation = abbreviation;
  return unit;
}

function parseIngredient(value: unknown): RecipeIngredientLine {
  if (!isRecord(value) || typeof value.display !== 'string') badResponse();
  const line: RecipeIngredientLine = { display: value.display };
  const section = optionalString(value.section);
  if (section) line.section = section;
  const quantity = optionalNumber(value.quantity);
  if (quantity != null) line.quantity = quantity;
  const unit = parseUnit(value.unit);
  if (unit) line.unit = unit;
  const food = optionalString(value.food);
  if (food) line.food = food;
  const foodPlural = optionalString(value.foodPlural);
  if (foodPlural) line.foodPlural = foodPlural;
  const note = optionalString(value.note);
  if (note) line.note = note;
  return line;
}

function parseStep(value: unknown): RecipeStep {
  if (!isRecord(value) || typeof value.text !== 'string') badResponse();
  const step: RecipeStep = { text: value.text };
  const section = optionalString(value.section);
  if (section) step.section = section;
  return step;
}

function parseNote(value: unknown): RecipeNote {
  if (!isRecord(value) || typeof value.title !== 'string' || typeof value.text !== 'string') badResponse();
  return { title: value.title, text: value.text };
}

function parseNutritionDetail(value: unknown): RecipeNutritionDetail | undefined {
  if (value == null) return undefined;
  if (!isRecord(value) || !isBasis(value.basis) || !Array.isArray(value.values)) badResponse();
  const values: { label: string; value: string }[] = [];
  for (const entry of value.values) {
    if (!isRecord(entry) || typeof entry.label !== 'string' || typeof entry.value !== 'string') badResponse();
    values.push({ label: entry.label, value: entry.value });
  }
  const detail: RecipeNutritionDetail = { basis: value.basis, values };
  const rawText = optionalString(value.rawText);
  if (rawText) detail.rawText = rawText;
  return detail;
}

function parseRecipeDetail(value: unknown): RecipeDetail {
  if (!isRecord(value) || !Array.isArray(value.ingredients) || !Array.isArray(value.steps) || !Array.isArray(value.notes)) {
    badResponse();
  }
  const detail: RecipeDetail = {
    ...parseRecipeSummary(value),
    ingredients: value.ingredients.map(parseIngredient),
    steps: value.steps.map(parseStep),
    notes: value.notes.map(parseNote),
  };
  const description = optionalString(value.description);
  if (description) detail.description = description;
  const mealieUrl = optionalString(value.mealieUrl);
  if (mealieUrl) detail.mealieUrl = mealieUrl;
  const sourcePages = optionalString(value.sourcePages);
  if (sourcePages) detail.sourcePages = sourcePages;
  const nutritionDetail = parseNutritionDetail(value.nutritionDetail);
  if (nutritionDetail) detail.nutritionDetail = nutritionDetail;
  return detail;
}

export async function getRecipeIndex(): Promise<RecipeIndexResponse> {
  const body = await request('/api/recipes');
  if (!isRecord(body) || !Array.isArray(body.recipes) || typeof body.fetchedAt !== 'string' || typeof body.stale !== 'boolean') {
    badResponse();
  }
  return {
    recipes: body.recipes.map(parseRecipeSummary),
    fetchedAt: body.fetchedAt,
    stale: body.stale,
  };
}

export async function getRecipe(slug: string): Promise<RecipeDetail> {
  const body = await request(`/api/recipes/${encodeURIComponent(slug)}`);
  if (!isRecord(body)) badResponse();
  return parseRecipeDetail(body.recipe);
}

export function recipeImageUrl(recipe: { id: string; image?: string }, size: RecipeImageSize): string | null {
  if (!recipe.image) return null;
  return `/api/recipe-images/${recipe.id}/${size}?v=${encodeURIComponent(recipe.image)}`;
}
