import { readFileSync } from 'node:fs';
import path from 'node:path';
import type {
  IngredientUnit,
  RecipeDetail,
  RecipeFacet,
  RecipeIndexResponse,
  RecipeIngredientLine,
  RecipeNote,
  RecipeNutritionDetail,
  RecipeNutritionSummary,
  RecipeStep,
  RecipeSummary,
  RecipeYield,
} from '../shared/types.ts';
import { ApiResponseError } from './errors.ts';
import { writeJsonAtomic } from './jsonFile.ts';
import type { MealieClient } from './mealie.ts';

const FULL_FETCH_CONCURRENCY = 4;
const CACHE_VERSION = 1;

const MEAL_RULES: { value: string; names: readonly string[]; prefixes?: readonly string[]; tagsOnly?: readonly string[] }[] = [
  { value: 'Breakfast', names: ['Breakfast'] },
  {
    value: 'Main',
    names: [
      'Meals',
      'Proteins',
      'Burgers',
      'Pasta & Rice Dishes',
      'Pizza & Flatbreads',
      'Pizzas & Breads',
      'Sandwiches',
      'Burritos',
      'Chicken',
      'Chicken Nuggets',
      'Dinner',
      'Lunch',
      'Sushi & Spring Rolls',
      'Crunch Wraps & Tacos',
      '500 Calorie Meal Prep',
      'Meal Prep Dishes',
    ],
    prefixes: ['Sandwiches', 'Burritos'],
  },
  {
    value: 'Dessert',
    names: ['Desserts', 'Sundae Fun Day', 'Splendid Soft Serve', 'Crunchy Cereal Creations', 'Base Flavors'],
    tagsOnly: ['Ninja Creami'],
  },
  { value: 'Snack', names: ['Quick Snacks'] },
  { value: 'Sauce & side', names: ['Sides', 'Low Cal Sauces', 'French Fries'] },
  { value: 'Drink', names: ['Coffee', 'Smoothies & Drinks'] },
];

const METHOD_TOOLS = ['Slow Cooker', 'Air Fryer', 'Ninja Creami', 'Blender', 'Waffle Maker', 'Donut Pan'] as const;
const HEAT_TOOLS = new Set(['slow cooker', 'air fryer', 'waffle maker']);
const MEAL_PREP_LABELS = ['500 Calorie Meal Prep', 'Meal Prep Dishes'];

const HEAT_RE =
  /\b(?:preheat\w*|bak(?:e|ed|es|ing)|broil\w*|ovens?|skillets?|saucepans?|stovetops?|pots?|simmer\w*|boil\w*|saut[eé]\w*|medium[\s-]+heat)\b/i;

const NUTRITION_FIELDS: { key: string; label: string; unit?: 'g' | 'mg' }[] = [
  { key: 'calories', label: 'Calories' },
  { key: 'proteinContent', label: 'Protein', unit: 'g' },
  { key: 'carbohydrateContent', label: 'Carbohydrates', unit: 'g' },
  { key: 'fatContent', label: 'Fat', unit: 'g' },
  { key: 'saturatedFatContent', label: 'Saturated fat', unit: 'g' },
  { key: 'transFatContent', label: 'Trans fat', unit: 'g' },
  { key: 'unsaturatedFatContent', label: 'Unsaturated fat', unit: 'g' },
  { key: 'fiberContent', label: 'Fiber', unit: 'g' },
  { key: 'sugarContent', label: 'Sugar', unit: 'g' },
  { key: 'sodiumContent', label: 'Sodium', unit: 'mg' },
  { key: 'cholesterolContent', label: 'Cholesterol', unit: 'mg' },
];

const DURATION_AND =
  /^(\d+(?:\.\d+)?)\s*hours?\s+and\s+(\d+(?:\.\d+)?)\s*minutes?\b/i;
const DURATION =
  /^(\d+(?:\.\d+)?)\s*(?:[-–—]\s*(\d+(?:\.\d+)?))?\s*(minutes?|mins?|hours?|hrs?|hr|min)\b/i;
const HEADER_TIME =
  /^header cook time\s+(\d+(?:\.\d+)?)(?:\s*[-–—]\s*(\d+(?:\.\d+)?))?\s*(minutes?|hours?)\b/i;

type ParsedDuration = { low: number; high: number; unit: 'min' | 'hr' };

type TrimmedIngredient = {
  quantity?: number;
  unit?: { name?: string; pluralName?: string; abbreviation?: string; useAbbreviation?: boolean; fraction?: boolean };
  food?: { name?: string; pluralName?: string };
  note?: string;
  display?: string;
  title?: string;
};

type TrimmedRecipe = {
  id: string;
  slug: string;
  name: string;
  image?: string;
  updatedAt: string;
  createdAt?: string;
  dateAdded?: string;
  description?: string;
  recipeServings?: number;
  recipeYield?: string;
  recipeYieldQuantity?: number;
  totalTime?: string;
  prepTime?: string;
  cookTime?: string;
  tags: { name: string }[];
  tools: { name: string }[];
  extras?: {
    sourceBookTitle?: string;
    sourceSection?: string;
    nutritionBasis?: string;
    nutritionRawText?: string;
    sourcePdfPages?: string;
  };
  nutrition?: Record<string, string>;
  recipeIngredient: TrimmedIngredient[];
  recipeInstructions: { title?: string; text?: string }[];
  notes: { title?: string; text?: string }[];
};

type CacheFile = {
  version: number;
  fetchedAt: string;
  groupSlug?: string;
  recipes: TrimmedRecipe[];
};

export type RecipeLinks = {
  mealiePublicUrl?: string;
  groupSlug?: string;
};

export type RecipeIndex = {
  warm: () => Promise<void>;
  getIndex: () => Promise<RecipeIndexResponse>;
  getDetail: (slug: string) => Promise<RecipeDetail>;
  knownRecipeId: (id: string) => boolean | null;
};

export function createRecipeIndex(options: {
  client: MealieClient;
  stateDir: string;
  ttlMs: number;
  now: () => number;
  log: (line: string) => void;
  mealiePublicUrl?: string;
}): RecipeIndex {
  const cachePath = path.join(options.stateDir, 'recipe-cache.json');
  let recipes: TrimmedRecipe[] = [];
  let groupSlug: string | undefined;
  let fetchedAtMs: number | null = null;
  let failedAt: number | null = null;
  let loaded = false;
  let lastSignature: string | null = null;
  let flight: Promise<void> | null = null;

  loadCache();

  function signatureOf(nextRecipes: TrimmedRecipe[], nextGroup: string | undefined): string {
    return JSON.stringify({ groupSlug: nextGroup ?? null, recipes: nextRecipes });
  }

  function loadCache(): void {
    let text: string;
    try {
      text = readFileSync(cachePath, 'utf8');
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
      if (code !== 'ENOENT') options.log('recipe cache unreadable; starting empty');
      return;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      const cache = readCache(parsed);
      if (!cache) {
        options.log('recipe cache unreadable; starting empty');
        return;
      }
      recipes = cache.recipes;
      groupSlug = cache.groupSlug;
      fetchedAtMs = Date.parse(cache.fetchedAt);
      if (!Number.isFinite(fetchedAtMs)) {
        recipes = [];
        groupSlug = undefined;
        fetchedAtMs = null;
        options.log('recipe cache unreadable; starting empty');
        return;
      }
      loaded = true;
      lastSignature = signatureOf(recipes, groupSlug);
    } catch {
      options.log('recipe cache unreadable; starting empty');
    }
  }

  function isFresh(): boolean {
    return fetchedAtMs !== null && options.now() - fetchedAtMs < options.ttlMs;
  }

  function links(): RecipeLinks {
    return { mealiePublicUrl: options.mealiePublicUrl, groupSlug };
  }

  async function refresh(): Promise<void> {
    const summaries = await options.client.fetchRecipeSummaries();
    let nextGroup = groupSlug;
    try {
      const slug = await options.client.fetchGroupSlug();
      if (slug) nextGroup = slug;
    } catch {
      nextGroup = groupSlug;
    }

    const previous = new Map(recipes.map((recipe) => [recipe.slug, recipe]));
    const rows: { slug: string; updatedAt: string; existing?: TrimmedRecipe }[] = [];
    const seen = new Set<string>();
    for (const summary of summaries) {
      const identity = readSummaryIdentity(summary);
      if (!identity || identity.test || seen.has(identity.slug)) continue;
      seen.add(identity.slug);
      const existing = previous.get(identity.slug);
      if (existing && existing.updatedAt === identity.updatedAt) {
        rows.push({ slug: identity.slug, updatedAt: identity.updatedAt, existing });
      } else {
        rows.push({ slug: identity.slug, updatedAt: identity.updatedAt });
      }
    }

    const pending = rows.filter((row) => !row.existing);
    const fetched = await mapPool(pending, FULL_FETCH_CONCURRENCY, async (row) => {
      const raw = await options.client.fetchRecipeBySlug(row.slug);
      const trimmed = trimRecipe(raw);
      if (!trimmed || isTestRecipe(trimmed)) return null;
      trimmed.updatedAt = row.updatedAt || trimmed.updatedAt;
      return trimmed;
    });

    const nextRecipes: TrimmedRecipe[] = [];
    let cursor = 0;
    for (const row of rows) {
      if (row.existing) {
        nextRecipes.push(row.existing);
        continue;
      }
      const trimmed = fetched[cursor];
      cursor += 1;
      if (trimmed) nextRecipes.push(trimmed);
    }

    const nextSignature = signatureOf(nextRecipes, nextGroup);
    const fetchedAt = new Date(options.now()).toISOString();
    if (nextSignature !== lastSignature) {
      const file: CacheFile = {
        version: CACHE_VERSION,
        fetchedAt,
        ...(nextGroup ? { groupSlug: nextGroup } : {}),
        recipes: nextRecipes,
      };
      await writeJsonAtomic(cachePath, file);
    }
    recipes = nextRecipes;
    groupSlug = nextGroup;
    fetchedAtMs = options.now();
    loaded = true;
    lastSignature = nextSignature;
    failedAt = null;
  }

  async function ensure(): Promise<{ stale: boolean }> {
    if (isFresh()) return { stale: false };
    if (loaded && failedAt !== null && options.now() - failedAt < options.ttlMs) return { stale: true };
    if (!flight) {
      flight = refresh()
        .catch((err: unknown) => {
          failedAt = options.now();
          throw err;
        })
        .finally(() => {
          flight = null;
        });
    }
    try {
      await flight;
      return { stale: false };
    } catch (err) {
      if (loaded) return { stale: true };
      throw err;
    }
  }

  function mapAll(stale: boolean): RecipeIndexResponse {
    const mapped: RecipeSummary[] = [];
    for (const recipe of recipes) {
      const detail = mapRecipe(recipe, links());
      if (!detail) continue;
      mapped.push(toSummary(detail));
    }
    return {
      recipes: mapped,
      fetchedAt: new Date(fetchedAtMs ?? options.now()).toISOString(),
      stale,
    };
  }

  async function getIndex(): Promise<RecipeIndexResponse> {
    const result = await ensure();
    return mapAll(result.stale);
  }

  async function getDetail(slug: string): Promise<RecipeDetail> {
    await ensure();
    for (const recipe of recipes) {
      if (recipe.slug !== slug) continue;
      const detail = mapRecipe(recipe, links());
      if (!detail) break;
      return detail;
    }
    throw new ApiResponseError('recipe_not_found', 404, 'Recipe not found');
  }

  function knownRecipeId(id: string): boolean | null {
    if (!loaded) return null;
    const needle = id.toLowerCase();
    return recipes.some((recipe) => recipe.id.toLowerCase() === needle);
  }

  async function warm(): Promise<void> {
    try {
      await getIndex();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'recipe index refresh failed';
      options.log(`recipe index refresh failed: ${message}`);
    }
  }

  return { warm, getIndex, getDetail, knownRecipeId };
}

export function mapRecipe(raw: unknown, links?: RecipeLinks): RecipeDetail | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.trim() === '') return null;
  if (typeof raw.slug !== 'string' || raw.slug.trim() === '') return null;
  if (typeof raw.name !== 'string' || raw.name.trim() === '') return null;
  if (isTestRecipe(raw)) return null;

  const tags = normalizeLabels(tagNames(raw.tags));
  const tools = normalizeTools(tagNames(raw.tools));
  const rawTags = tagNames(raw.tags);
  const sectionRaw = isRecord(raw.extras) && typeof raw.extras.sourceSection === 'string' ? raw.extras.sourceSection : '';
  const section = sectionRaw.trim() ? displayLabel(sectionRaw) : '';
  const bookTitle = isRecord(raw.extras) && typeof raw.extras.sourceBookTitle === 'string' ? raw.extras.sourceBookTitle : '';
  const book = bookTitle.trim() ? shortBook(bookTitle) : '';
  const time = recipeTime(raw);
  const nutrition = recipeNutrition(raw);
  const nutritionDetail = recipeNutritionDetail(raw, nutrition?.basis);
  const ingredients = recipeIngredients(raw.recipeIngredient);
  const foods = recipeFoods(ingredients);
  const steps = recipeSteps(raw.recipeInstructions);
  const notes = recipeNotes(raw.notes);
  const facets = recipeFacets({
    sectionRaw,
    rawTags,
    tools,
    bookTitle,
    instructions: instructionText(raw.recipeInstructions),
    noteText: noteText(raw.notes),
    totalMinutes: time.totalMinutes,
    nutrition,
  });

  const detail: RecipeDetail = {
    id: raw.id.trim(),
    slug: raw.slug.trim(),
    name: raw.name.trim().replace(/\s+/g, ' '),
    tags,
    tools,
    facets,
    foods,
    createdAt: createdAtOf(raw),
    ingredients,
    steps,
    notes,
  };
  const image = typeof raw.image === 'string' ? raw.image.trim() : '';
  if (image) detail.image = image;
  if (book) detail.book = book;
  if (section) detail.section = section;
  const yieldValue = recipeYield(raw);
  if (yieldValue) detail.yield = yieldValue;
  if (time.totalMinutes !== undefined) detail.totalMinutes = time.totalMinutes;
  if (time.timeText) detail.timeText = time.timeText;
  if (nutrition) detail.nutrition = nutrition;
  const description = typeof raw.description === 'string' ? raw.description.trim() : '';
  if (description) detail.description = description;
  if (nutritionDetail) detail.nutritionDetail = nutritionDetail;
  const pages = sourcePages(raw);
  if (pages) detail.sourcePages = pages;
  const mealieUrl = mealieLink(detail.slug, links);
  if (mealieUrl) detail.mealieUrl = mealieUrl;
  return detail;
}

function toSummary(detail: RecipeDetail): RecipeSummary {
  const summary: RecipeSummary = {
    id: detail.id,
    slug: detail.slug,
    name: detail.name,
    tags: detail.tags,
    tools: detail.tools,
    facets: detail.facets,
    foods: detail.foods,
    createdAt: detail.createdAt,
  };
  if (detail.image) summary.image = detail.image;
  if (detail.book) summary.book = detail.book;
  if (detail.section) summary.section = detail.section;
  if (detail.yield) summary.yield = detail.yield;
  if (detail.totalMinutes !== undefined) summary.totalMinutes = detail.totalMinutes;
  if (detail.timeText) summary.timeText = detail.timeText;
  if (detail.nutrition) summary.nutrition = detail.nutrition;
  return summary;
}

function recipeFacets(input: {
  sectionRaw: string;
  rawTags: string[];
  tools: string[];
  bookTitle: string;
  instructions: string;
  noteText: string;
  totalMinutes?: number;
  nutrition?: RecipeNutritionSummary;
}): RecipeFacet[] {
  const facets: RecipeFacet[] = [];
  const labels = [input.sectionRaw, ...input.rawTags].filter((label) => label.trim() !== '');
  for (const rule of MEAL_RULES) {
    const matched =
      rule.names.some((name) => hasLabel(labels, name)) ||
      (rule.prefixes ?? []).some((prefix) => hasPrefix(labels, prefix)) ||
      (rule.tagsOnly ?? []).some((name) => hasLabel(input.rawTags, name));
    if (matched) pushFacet(facets, { group: 'meal', value: rule.value, inferred: false });
  }

  const toolKeys = new Set(input.tools.map((tool) => tool.toLowerCase()));
  for (const tool of METHOD_TOOLS) {
    if (toolKeys.has(tool.toLowerCase())) pushFacet(facets, { group: 'method', value: tool, inferred: false });
  }
  const hasHeatTool = input.tools.some((tool) => HEAT_TOOLS.has(tool.toLowerCase()));
  const hasHeatWords = HEAT_RE.test(input.instructions);
  if (/\b(?:preheat\w*|bak(?:e|ed|es|ing)|broil\w*|ovens?)\b/i.test(input.instructions)) {
    pushFacet(facets, { group: 'method', value: 'Oven', inferred: true });
  }
  if (/\b(?:skillets?|saucepans?|stovetops?|pots?|simmer\w*|boil\w*|saut[eé]\w*|medium[\s-]+heat)\b/i.test(input.instructions)) {
    pushFacet(facets, { group: 'method', value: 'Stovetop', inferred: true });
  }
  if (input.instructions.trim() !== '' && !hasHeatWords && !hasHeatTool) {
    pushFacet(facets, { group: 'method', value: 'No-cook', inferred: true });
  }

  if (isMealPrepBook(input.bookTitle) || MEAL_PREP_LABELS.some((name) => hasLabel(labels, name))) {
    pushFacet(facets, { group: 'use', value: 'Meal prep', inferred: false });
  }
  if (input.totalMinutes !== undefined && input.totalMinutes <= 30) {
    pushFacet(facets, { group: 'use', value: 'Quick', inferred: false });
  }
  if (
    input.nutrition?.basis === 'per serving' &&
    input.nutrition.proteinGrams !== undefined &&
    input.nutrition.proteinGrams >= 35
  ) {
    pushFacet(facets, { group: 'use', value: 'High protein', inferred: false });
  }
  if (mentionsFreezerStorage(`${input.instructions}\n${input.noteText}`)) {
    pushFacet(facets, { group: 'use', value: 'Freezer-friendly', inferred: true });
  }
  return facets;
}

function mentionsFreezerStorage(text: string): boolean {
  const storage =
    /\b(?:store|stores|stored|storing|storage)\b[^.\n]{0,80}\bfreezer\b|\bfreezer\b[^.\n]{0,50}\b(?:store|stores|stored|storing|storage)\b|\b(?:leftovers?|meal prep)\b[^.\n]{0,80}\bfreezer\b|\bfreezer\b[^.\n]{0,80}\b(?:leftovers?|meal prep)\b|\btoss\b[^.\n]{0,40}\bfreezer\b/i;
  for (const line of text.split(/\n+/)) {
    for (const sentence of line.split(/(?<=[.!?])\s+/)) {
      if (!/freezer/i.test(sentence)) continue;
      if (/\bpints?\b/i.test(sentence)) continue;
      if (storage.test(sentence)) return true;
    }
  }
  return false;
}

function recipeYield(raw: Record<string, unknown>): RecipeYield | undefined {
  if (typeof raw.recipeServings === 'number' && Number.isFinite(raw.recipeServings) && raw.recipeServings > 0) {
    return { quantity: raw.recipeServings, unit: 'servings' };
  }
  if (
    typeof raw.recipeYieldQuantity === 'number' &&
    Number.isFinite(raw.recipeYieldQuantity) &&
    raw.recipeYieldQuantity > 0
  ) {
    const unit = typeof raw.recipeYield === 'string' ? raw.recipeYield.trim() : '';
    return { quantity: raw.recipeYieldQuantity, unit: unit || 'items' };
  }
  return undefined;
}

function recipeTime(raw: Record<string, unknown>): { totalMinutes?: number; timeText?: string } {
  const total = textValue(raw.totalTime);
  const prep = textValue(raw.prepTime);
  const cook = textValue(raw.cookTime);
  if (total) {
    const parsed = parseDuration(total);
    if (parsed && parsed.high > 0) return formatDuration(parsed);
  }
  if (prep || cook) {
    const parts = [prep, cook].flatMap((value) => {
      if (!value) return [];
      const parsed = parseDuration(value);
      return parsed ? [parsed] : [];
    });
    const combined = combineDurations(parts);
    if (combined) return formatDuration(combined);
  }
  const header = headerDuration(raw.notes);
  if (header && header.high > 0) return formatDuration(header);
  return {};
}

function parseDuration(raw: string): ParsedDuration | null {
  const text = raw.trim();
  const hourAnd = DURATION_AND.exec(text);
  if (hourAnd) {
    const minutes = Number(hourAnd[1]) * 60 + Number(hourAnd[2]);
    return { low: minutes, high: minutes, unit: 'min' };
  }
  const match = DURATION.exec(text);
  if (!match) return null;
  const first = Number(match[1]);
  const second = match[2] !== undefined ? Number(match[2]) : first;
  const hours = match[3]?.toLowerCase().startsWith('h') === true;
  const factor = hours ? 60 : 1;
  return {
    low: Math.min(first, second) * factor,
    high: Math.max(first, second) * factor,
    unit: hours ? 'hr' : 'min',
  };
}

function combineDurations(parts: ParsedDuration[]): ParsedDuration | null {
  if (parts.length === 0) return null;
  const low = parts.reduce((sum, part) => sum + part.low, 0);
  const high = parts.reduce((sum, part) => sum + part.high, 0);
  if (!(high > 0)) return null;
  const hours = parts.every((part) => part.unit === 'hr') && low % 60 === 0 && high % 60 === 0;
  return { low, high, unit: hours ? 'hr' : 'min' };
}

function formatDuration(parsed: ParsedDuration): { totalMinutes: number; timeText: string } {
  const totalMinutes = round3(parsed.high);
  if (parsed.unit === 'hr') {
    const low = parsed.low / 60;
    const high = parsed.high / 60;
    const timeText = low === high ? `${trimNum(low)} hr` : `${trimNum(low)}\u2013${trimNum(high)} hr`;
    return { totalMinutes, timeText };
  }
  const timeText =
    parsed.low === parsed.high
      ? `${trimNum(parsed.low)} min`
      : `${trimNum(parsed.low)}\u2013${trimNum(parsed.high)} min`;
  return { totalMinutes, timeText };
}

function headerDuration(raw: unknown): ParsedDuration | null {
  if (!Array.isArray(raw)) return null;
  for (const note of raw) {
    if (!isRecord(note) || typeof note.title !== 'string' || typeof note.text !== 'string') continue;
    if (note.title.trim().toLowerCase() !== 'timing') continue;
    const match = HEADER_TIME.exec(note.text.trim());
    if (!match) continue;
    const first = Number(match[1]);
    const second = match[2] !== undefined ? Number(match[2]) : first;
    const hours = match[3]?.toLowerCase().startsWith('h') === true;
    const factor = hours ? 60 : 1;
    return {
      low: Math.min(first, second) * factor,
      high: Math.max(first, second) * factor,
      unit: hours ? 'hr' : 'min',
    };
  }
  return null;
}

function recipeNutrition(raw: Record<string, unknown>): RecipeNutritionSummary | undefined {
  const extras = isRecord(raw.extras) ? raw.extras : undefined;
  const nutrition = isRecord(raw.nutrition) ? raw.nutrition : undefined;
  const calories = plainNumber(nutrition?.calories);
  const proteinGrams = plainNumber(nutrition?.proteinContent);
  const rawText = extras && typeof extras.nutritionRawText === 'string' ? extras.nutritionRawText.trim() : '';
  const basisField = basisOf(extras?.nutritionBasis);
  const hasValues = nutritionValues(nutrition).length > 0;
  if (!basisField && calories === undefined && proteinGrams === undefined && !rawText && !hasValues) return undefined;
  const summary: RecipeNutritionSummary = { basis: basisField ?? 'unknown' };
  if (calories !== undefined) summary.calories = calories;
  if (proteinGrams !== undefined) summary.proteinGrams = proteinGrams;
  return summary;
}

function recipeNutritionDetail(raw: Record<string, unknown>, basis: RecipeNutritionSummary['basis'] | undefined): RecipeNutritionDetail | undefined {
  const extras = isRecord(raw.extras) ? raw.extras : undefined;
  const nutrition = isRecord(raw.nutrition) ? raw.nutrition : undefined;
  const values = nutritionValues(nutrition);
  const rawText = extras && typeof extras.nutritionRawText === 'string' ? extras.nutritionRawText.trim() : '';
  if (values.length === 0 && !rawText) return undefined;
  const detail: RecipeNutritionDetail = { basis: basis ?? basisOf(extras?.nutritionBasis) ?? 'unknown', values };
  if (rawText) detail.rawText = rawText;
  return detail;
}

function nutritionValues(nutrition: Record<string, unknown> | undefined): { label: string; value: string }[] {
  if (!nutrition) return [];
  const values: { label: string; value: string }[] = [];
  for (const field of NUTRITION_FIELDS) {
    const printed = printedNutrition(nutrition[field.key], field.unit);
    if (printed) values.push({ label: field.label, value: printed });
  }
  return values;
}

function printedNutrition(value: unknown, unit: 'g' | 'mg' | undefined): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const printed = trimNum(value);
    return unit ? `${printed} ${unit}` : printed;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!unit) return trimmed;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) return `${trimmed} ${unit}`;
  return trimmed;
}

function basisOf(value: unknown): RecipeNutritionSummary['basis'] | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().toLowerCase();
  if (!text) return undefined;
  if (text === 'per serving') return 'per serving';
  if (text === 'per recipe') return 'per recipe';
  return 'unknown';
}

function plainNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  return Number(trimmed);
}

function recipeIngredients(raw: unknown): RecipeIngredientLine[] {
  if (!Array.isArray(raw)) return [];
  const lines: RecipeIngredientLine[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const line: RecipeIngredientLine = { display: typeof entry.display === 'string' ? entry.display.trim() : '' };
    if (typeof entry.title === 'string' && entry.title.trim()) line.section = entry.title.trim();
    if (typeof entry.quantity === 'number' && Number.isFinite(entry.quantity) && entry.quantity > 0) {
      line.quantity = entry.quantity;
    }
    const unit = readUnit(entry.unit);
    if (unit) line.unit = unit;
    if (isRecord(entry.food)) {
      if (typeof entry.food.name === 'string' && entry.food.name.trim()) line.food = entry.food.name.trim();
      if (typeof entry.food.pluralName === 'string' && entry.food.pluralName.trim()) {
        line.foodPlural = entry.food.pluralName.trim();
      }
    }
    if (typeof entry.note === 'string' && entry.note.trim()) line.note = entry.note.trim();
    lines.push(line);
  }
  return lines;
}

function readUnit(raw: unknown): IngredientUnit | undefined {
  if (!isRecord(raw) || typeof raw.name !== 'string' || raw.name.trim() === '') return undefined;
  const unit: IngredientUnit = {
    name: raw.name.trim(),
    useAbbreviation: raw.useAbbreviation === true,
    fraction: raw.fraction === true,
  };
  if (typeof raw.pluralName === 'string' && raw.pluralName.trim()) unit.pluralName = raw.pluralName.trim();
  if (typeof raw.abbreviation === 'string' && raw.abbreviation.trim()) unit.abbreviation = raw.abbreviation.trim();
  return unit;
}

function recipeFoods(lines: RecipeIngredientLine[]): string[] {
  const foods: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!line.food) continue;
    const key = line.food.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    foods.push(key);
  }
  return foods;
}

function recipeSteps(raw: unknown): RecipeStep[] {
  if (!Array.isArray(raw)) return [];
  const steps: RecipeStep[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.text !== 'string' || entry.text.trim() === '') continue;
    const step: RecipeStep = { text: entry.text.trim() };
    if (typeof entry.title === 'string' && entry.title.trim()) step.section = entry.title.trim();
    steps.push(step);
  }
  return steps;
}

function recipeNotes(raw: unknown): RecipeNote[] {
  if (!Array.isArray(raw)) return [];
  const notes: RecipeNote[] = [];
  for (const entry of raw) {
    if (!isRecord(entry) || typeof entry.title !== 'string' || typeof entry.text !== 'string') continue;
    const title = entry.title.trim();
    const text = entry.text.trim();
    if (!title || !text) continue;
    notes.push({ title, text });
  }
  return notes;
}

function instructionText(raw: unknown): string {
  if (!Array.isArray(raw)) return '';
  const parts: string[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (typeof entry.title === 'string') parts.push(entry.title);
    if (typeof entry.text === 'string') parts.push(entry.text);
  }
  return parts.join('\n');
}

function noteText(raw: unknown): string {
  if (!Array.isArray(raw)) return '';
  const parts: string[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    if (typeof entry.title === 'string') parts.push(entry.title);
    if (typeof entry.text === 'string') parts.push(entry.text);
  }
  return parts.join('\n');
}

function sourcePages(raw: Record<string, unknown>): string | undefined {
  if (!isRecord(raw.extras)) return undefined;
  const pages = raw.extras.sourcePdfPages;
  if (typeof pages === 'string' && pages.trim()) return pages.trim();
  if (typeof pages === 'number' && Number.isFinite(pages)) return String(pages);
  return undefined;
}

function createdAtOf(raw: Record<string, unknown>): string {
  if (typeof raw.createdAt === 'string' && raw.createdAt.trim()) return raw.createdAt.trim();
  if (typeof raw.dateAdded === 'string' && raw.dateAdded.trim()) return raw.dateAdded.trim();
  return '';
}

function mealieLink(slug: string, links: RecipeLinks | undefined): string | undefined {
  if (!links?.mealiePublicUrl || !links.groupSlug) return undefined;
  const base = links.mealiePublicUrl.replace(/\/+$/, '');
  return `${base}/g/${links.groupSlug}/r/${slug}`;
}

function shortBook(title: string): string {
  const cut = title.split(':')[0] ?? title;
  return cut.trim().replace(/ Cookbook$/, '');
}

function isMealPrepBook(title: string): boolean {
  if (!title.trim()) return false;
  const short = shortBook(title).toLowerCase();
  return short === 'stealth health meal prep' || short === 'meal prepped';
}

function isTestRecipe(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  return tagNames(raw.tags).some((name) => name.trim().toLowerCase() === 'test');
}

function tagNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const entry of raw) {
    if (typeof entry === 'string') names.push(entry);
    else if (isRecord(entry) && typeof entry.name === 'string') names.push(entry.name);
  }
  return names;
}

function normalizeLabels(values: string[]): string[] {
  const out: string[] = [];
  const indexByKey = new Map<string, number>();
  for (const value of values) {
    const trimmed = value.trim().replace(/\s+/g, ' ');
    if (!trimmed) continue;
    const key = foldKey(trimmed);
    const display = displayLabel(trimmed);
    const existing = indexByKey.get(key);
    if (existing === undefined) {
      indexByKey.set(key, out.length);
      out.push(display);
      continue;
    }
    const current = out[existing] ?? display;
    if (key === 'dessert') out[existing] = 'Desserts';
    else if (/s$/i.test(display) && !/s$/i.test(current)) out[existing] = display;
  }
  return out;
}

function normalizeTools(values: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const trimmed = value.trim().replace(/\s+/g, ' ');
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

function displayLabel(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (foldKey(trimmed) === 'dessert') return 'Desserts';
  return trimmed;
}

function foldKey(value: string): string {
  const lower = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return lower.endsWith('s') ? lower.slice(0, -1) : lower;
}

function hasLabel(labels: string[], expected: string): boolean {
  const key = foldKey(expected);
  return labels.some((label) => foldKey(label) === key);
}

function hasPrefix(labels: string[], prefix: string): boolean {
  const needle = prefix.trim().toLowerCase();
  return labels.some((label) => label.trim().toLowerCase().startsWith(needle));
}

function pushFacet(facets: RecipeFacet[], facet: RecipeFacet): void {
  if (facets.some((existing) => existing.group === facet.group && existing.value === facet.value)) return;
  facets.push(facet);
}

function trimRecipe(raw: unknown): TrimmedRecipe | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.slug !== 'string' || typeof raw.name !== 'string') {
    return null;
  }
  if (raw.id.trim() === '' || raw.slug.trim() === '' || raw.name.trim() === '') return null;
  const recipe: TrimmedRecipe = {
    id: raw.id,
    slug: raw.slug,
    name: raw.name,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    tags: tagNames(raw.tags).map((name) => ({ name })),
    tools: tagNames(raw.tools).map((name) => ({ name })),
    recipeIngredient: trimIngredients(raw.recipeIngredient),
    recipeInstructions: trimSteps(raw.recipeInstructions),
    notes: trimNotes(raw.notes),
  };
  if (typeof raw.image === 'string') recipe.image = raw.image;
  if (typeof raw.createdAt === 'string') recipe.createdAt = raw.createdAt;
  if (typeof raw.dateAdded === 'string') recipe.dateAdded = raw.dateAdded;
  if (typeof raw.description === 'string') recipe.description = raw.description;
  if (typeof raw.recipeServings === 'number') recipe.recipeServings = raw.recipeServings;
  if (typeof raw.recipeYield === 'string') recipe.recipeYield = raw.recipeYield;
  if (typeof raw.recipeYieldQuantity === 'number') recipe.recipeYieldQuantity = raw.recipeYieldQuantity;
  if (typeof raw.totalTime === 'string') recipe.totalTime = raw.totalTime;
  if (typeof raw.prepTime === 'string') recipe.prepTime = raw.prepTime;
  if (typeof raw.cookTime === 'string') recipe.cookTime = raw.cookTime;
  const extras = trimExtras(raw.extras);
  if (extras) recipe.extras = extras;
  const nutrition = trimNutrition(raw.nutrition);
  if (nutrition) recipe.nutrition = nutrition;
  return recipe;
}

function trimIngredients(raw: unknown): TrimmedIngredient[] {
  if (!Array.isArray(raw)) return [];
  const lines: TrimmedIngredient[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const line: TrimmedIngredient = {};
    if (typeof entry.quantity === 'number') line.quantity = entry.quantity;
    if (isRecord(entry.unit)) {
      const unit: NonNullable<TrimmedIngredient['unit']> = {};
      if (typeof entry.unit.name === 'string') unit.name = entry.unit.name;
      if (typeof entry.unit.pluralName === 'string') unit.pluralName = entry.unit.pluralName;
      if (typeof entry.unit.abbreviation === 'string') unit.abbreviation = entry.unit.abbreviation;
      if (typeof entry.unit.useAbbreviation === 'boolean') unit.useAbbreviation = entry.unit.useAbbreviation;
      if (typeof entry.unit.fraction === 'boolean') unit.fraction = entry.unit.fraction;
      line.unit = unit;
    }
    if (isRecord(entry.food)) {
      const food: NonNullable<TrimmedIngredient['food']> = {};
      if (typeof entry.food.name === 'string') food.name = entry.food.name;
      if (typeof entry.food.pluralName === 'string') food.pluralName = entry.food.pluralName;
      line.food = food;
    }
    if (typeof entry.note === 'string') line.note = entry.note;
    if (typeof entry.display === 'string') line.display = entry.display;
    if (typeof entry.title === 'string') line.title = entry.title;
    lines.push(line);
  }
  return lines;
}

function trimSteps(raw: unknown): { title?: string; text?: string }[] {
  if (!Array.isArray(raw)) return [];
  const steps: { title?: string; text?: string }[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const step: { title?: string; text?: string } = {};
    if (typeof entry.title === 'string') step.title = entry.title;
    if (typeof entry.text === 'string') step.text = entry.text;
    steps.push(step);
  }
  return steps;
}

function trimNotes(raw: unknown): { title?: string; text?: string }[] {
  if (!Array.isArray(raw)) return [];
  const notes: { title?: string; text?: string }[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const note: { title?: string; text?: string } = {};
    if (typeof entry.title === 'string') note.title = entry.title;
    if (typeof entry.text === 'string') note.text = entry.text;
    notes.push(note);
  }
  return notes;
}

function trimExtras(raw: unknown): TrimmedRecipe['extras'] | undefined {
  if (!isRecord(raw)) return undefined;
  const extras: NonNullable<TrimmedRecipe['extras']> = {};
  if (typeof raw.sourceBookTitle === 'string') extras.sourceBookTitle = raw.sourceBookTitle;
  if (typeof raw.sourceSection === 'string') extras.sourceSection = raw.sourceSection;
  if (typeof raw.nutritionBasis === 'string') extras.nutritionBasis = raw.nutritionBasis;
  if (typeof raw.nutritionRawText === 'string') extras.nutritionRawText = raw.nutritionRawText;
  if (typeof raw.sourcePdfPages === 'string') extras.sourcePdfPages = raw.sourcePdfPages;
  else if (typeof raw.sourcePdfPages === 'number' && Number.isFinite(raw.sourcePdfPages)) {
    extras.sourcePdfPages = String(raw.sourcePdfPages);
  }
  return Object.keys(extras).length > 0 ? extras : undefined;
}

function trimNutrition(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined;
  const nutrition: Record<string, string> = {};
  for (const field of NUTRITION_FIELDS) {
    const value = raw[field.key];
    if (typeof value === 'string') nutrition[field.key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) nutrition[field.key] = String(value);
  }
  return Object.keys(nutrition).length > 0 ? nutrition : undefined;
}

function readSummaryIdentity(raw: unknown): { slug: string; updatedAt: string; test: boolean } | null {
  if (!isRecord(raw) || typeof raw.slug !== 'string' || raw.slug.trim() === '') return null;
  if (typeof raw.id !== 'string' || typeof raw.name !== 'string') return null;
  return {
    slug: raw.slug,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
    test: tagNames(raw.tags).some((name) => name.trim().toLowerCase() === 'test'),
  };
}

function readCache(raw: unknown): { fetchedAt: string; groupSlug?: string; recipes: TrimmedRecipe[] } | null {
  if (!isRecord(raw) || raw.version !== CACHE_VERSION || typeof raw.fetchedAt !== 'string' || !Array.isArray(raw.recipes)) {
    return null;
  }
  const recipes: TrimmedRecipe[] = [];
  for (const entry of raw.recipes) {
    const trimmed = trimRecipe(entry);
    if (trimmed) recipes.push(trimmed);
  }
  const groupSlug = typeof raw.groupSlug === 'string' && raw.groupSlug.trim() ? raw.groupSlug.trim() : undefined;
  return { fetchedAt: raw.fetchedAt, groupSlug, recipes };
}

function textValue(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function trimNum(value: number): string {
  const rounded = round3(value);
  return String(rounded);
}

async function mapPool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Math.min(limit, items.length);
  async function run(): Promise<void> {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await fn(item);
    }
  }
  await Promise.all(Array.from({ length: workers }, () => run()));
  return results;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
