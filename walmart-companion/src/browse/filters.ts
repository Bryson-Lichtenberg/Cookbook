import type { FacetGroup, RecipeSummary } from '../../shared/types.ts';

export type BrowseSort = 'relevance' | 'recent' | 'az' | 'time' | 'calories' | 'protein' | 'shuffle';

export type BrowseFilters = {
  query: string;
  meal: string[];
  method: string[];
  use: string[];
  books: string[];
  maxCalories?: number;
  minProtein?: number;
  photosOnly: boolean;
  sort: BrowseSort;
  seed: number;
  foodAny?: string[];
};

export type FacetChoice = {
  value: string;
  count: number;
  inferred: boolean;
};

export type BookChoice = {
  value: string;
  count: number;
};

export type FacetOptions = {
  meal: FacetChoice[];
  method: FacetChoice[];
  use: FacetChoice[];
  books: BookChoice[];
};

export type ShelfId =
  | 'recent'
  | 'slow-cooker'
  | 'meal-prep'
  | 'high-protein'
  | 'pasta-rice'
  | 'breakfast'
  | 'desserts'
  | 'discover';

export type ShelfSpec = {
  id: ShelfId;
  title: string;
  seeAll: BrowseFilters;
  shuffle?: boolean;
};

export type QuickFilter = {
  label: string;
  group: 'meal' | 'method' | 'use';
  value: string;
};

export const PASTA_RICE_FOODS = ['pasta', 'spaghetti', 'fettuccine', 'penne', 'macaroni', 'noodle', 'rice'] as const;

export const QUICK_FILTERS: readonly QuickFilter[] = [
  { label: 'Slow cooker', group: 'method', value: 'Slow Cooker' },
  { label: 'Meal prep', group: 'use', value: 'Meal prep' },
  { label: 'High protein', group: 'use', value: 'High protein' },
  { label: 'Quick', group: 'use', value: 'Quick' },
  { label: 'Air fryer', group: 'method', value: 'Air Fryer' },
  { label: 'Breakfast', group: 'meal', value: 'Breakfast' },
  { label: 'Main', group: 'meal', value: 'Main' },
  { label: 'Dessert', group: 'meal', value: 'Dessert' },
];

export const CALORIE_CAPS = [300, 400, 500, 600, 700] as const;
export const PROTEIN_FLOORS = [20, 30, 40, 50] as const;
export const SHELF_SIZE = 12;

const SORTS: readonly { value: BrowseSort; label: string }[] = [
  { value: 'relevance', label: 'Relevance' },
  { value: 'recent', label: 'Recently added' },
  { value: 'az', label: 'A–Z' },
  { value: 'time', label: 'Time' },
  { value: 'calories', label: 'Calories' },
  { value: 'protein', label: 'Protein' },
  { value: 'shuffle', label: 'Shuffle' },
];

export const SORT_OPTIONS = SORTS;

export function createEmptyFilters(): BrowseFilters {
  return {
    query: '',
    meal: [],
    method: [],
    use: [],
    books: [],
    photosOnly: false,
    sort: 'relevance',
    seed: 1,
  };
}

export const EMPTY_FILTERS: BrowseFilters = createEmptyFilters();

function shelfFilters(partial: Partial<BrowseFilters>): BrowseFilters {
  return { ...createEmptyFilters(), ...partial };
}

export const SHELVES: readonly ShelfSpec[] = [
  { id: 'recent', title: 'Recently added', seeAll: shelfFilters({ sort: 'recent' }) },
  { id: 'slow-cooker', title: 'Slow cooker', seeAll: shelfFilters({ method: ['Slow Cooker'] }) },
  { id: 'meal-prep', title: 'Meal prep', seeAll: shelfFilters({ use: ['Meal prep'] }) },
  { id: 'high-protein', title: 'High protein', seeAll: shelfFilters({ use: ['High protein'], sort: 'protein' }) },
  { id: 'pasta-rice', title: 'Pasta & rice', seeAll: shelfFilters({ foodAny: [...PASTA_RICE_FOODS] }) },
  { id: 'breakfast', title: 'Breakfast', seeAll: shelfFilters({ meal: ['Breakfast'] }) },
  { id: 'desserts', title: 'Desserts', seeAll: shelfFilters({ meal: ['Dessert'] }) },
  { id: 'discover', title: 'Discover', seeAll: shelfFilters({ sort: 'shuffle' }), shuffle: true },
];

export function activeFilterCount(filters: BrowseFilters): number {
  return (
    filters.meal.length +
    filters.method.length +
    filters.use.length +
    filters.books.length +
    (filters.maxCalories != null ? 1 : 0) +
    (filters.minProtein != null ? 1 : 0) +
    (filters.photosOnly ? 1 : 0) +
    (filters.foodAny && filters.foodAny.length > 0 ? 1 : 0) +
    (filters.sort !== 'relevance' ? 1 : 0)
  );
}

export function isFiltering(filters: BrowseFilters): boolean {
  return filters.query.trim().length > 0 || activeFilterCount(filters) > 0;
}

export function toggleValue(
  filters: BrowseFilters,
  key: 'meal' | 'method' | 'use' | 'books',
  value: string,
): BrowseFilters {
  const current = filters[key];
  const next = current.includes(value) ? current.filter((item) => item !== value) : [...current, value];
  return { ...filters, [key]: next };
}

function tokensOf(query: string): string[] {
  return query.toLowerCase().trim().split(/\s+/).filter(Boolean);
}

function matchesToken(recipe: RecipeSummary, token: string): boolean {
  if (recipe.name.toLowerCase().includes(token)) return true;
  if (recipe.book?.toLowerCase().includes(token)) return true;
  if (recipe.section?.toLowerCase().includes(token)) return true;
  if (recipe.tags.some((tag) => tag.toLowerCase().includes(token))) return true;
  if (recipe.foods.some((food) => food.toLowerCase().includes(token))) return true;
  return false;
}

function nameRank(recipe: RecipeSummary, tokens: readonly string[]): number {
  if (tokens.length === 0) return 0;
  const name = recipe.name.toLowerCase();
  return tokens.reduce((count, token) => count + (name.includes(token) ? 1 : 0), 0);
}

function hasFacet(recipe: RecipeSummary, group: FacetGroup, values: readonly string[]): boolean {
  if (values.length === 0) return true;
  return recipe.facets.some((facet) => facet.group === group && values.includes(facet.value));
}

function foodMatches(recipe: RecipeSummary, words: readonly string[]): boolean {
  return recipe.foods.some((food) => {
    const haystack = food.toLowerCase();
    return words.some((word) => haystack.includes(word.toLowerCase()));
  });
}

function perServingCalories(recipe: RecipeSummary): number | null {
  if (recipe.nutrition?.basis !== 'per serving' || recipe.nutrition.calories == null) return null;
  return recipe.nutrition.calories;
}

function perServingProtein(recipe: RecipeSummary): number | null {
  if (recipe.nutrition?.basis !== 'per serving' || recipe.nutrition.proteinGrams == null) return null;
  return recipe.nutrition.proteinGrams;
}

function mix(seed: number, id: string): number {
  let hash = (seed >>> 0) ^ 0x811c9dc5;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function compareNames(a: RecipeSummary, b: RecipeSummary): number {
  return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
}

function compareRecipes(a: RecipeSummary, b: RecipeSummary, sort: BrowseSort, tokens: readonly string[], seed: number): number {
  if (sort === 'recent') return b.createdAt.localeCompare(a.createdAt) || compareNames(a, b);
  if (sort === 'az') return compareNames(a, b);
  if (sort === 'time') {
    if (a.totalMinutes == null && b.totalMinutes == null) return compareNames(a, b);
    if (a.totalMinutes == null) return 1;
    if (b.totalMinutes == null) return -1;
    return a.totalMinutes - b.totalMinutes || compareNames(a, b);
  }
  if (sort === 'calories') {
    return (perServingCalories(a) ?? 0) - (perServingCalories(b) ?? 0) || compareNames(a, b);
  }
  if (sort === 'protein') {
    return (perServingProtein(b) ?? 0) - (perServingProtein(a) ?? 0) || compareNames(a, b);
  }
  if (sort === 'shuffle') return mix(seed, a.id) - mix(seed, b.id) || a.id.localeCompare(b.id);
  return nameRank(b, tokens) - nameRank(a, tokens) || compareNames(a, b);
}

export function applyFilters(recipes: readonly RecipeSummary[], filters: BrowseFilters): RecipeSummary[] {
  const tokens = tokensOf(filters.query);
  let matched = recipes.filter((recipe) => {
    if (tokens.length > 0 && !tokens.every((token) => matchesToken(recipe, token))) return false;
    if (!hasFacet(recipe, 'meal', filters.meal)) return false;
    if (!hasFacet(recipe, 'method', filters.method)) return false;
    if (!hasFacet(recipe, 'use', filters.use)) return false;
    if (filters.books.length > 0 && !filters.books.includes(recipe.book ?? '')) return false;
    if (filters.foodAny && filters.foodAny.length > 0 && !foodMatches(recipe, filters.foodAny)) return false;
    if (filters.photosOnly && !recipe.image) return false;
    if (filters.maxCalories != null) {
      const calories = perServingCalories(recipe);
      if (calories == null || calories > filters.maxCalories) return false;
    }
    if (filters.minProtein != null) {
      const protein = perServingProtein(recipe);
      if (protein == null || protein < filters.minProtein) return false;
    }
    return true;
  });
  if (filters.sort === 'calories') matched = matched.filter((recipe) => perServingCalories(recipe) != null);
  if (filters.sort === 'protein') matched = matched.filter((recipe) => perServingProtein(recipe) != null);
  matched.sort((a, b) => compareRecipes(a, b, filters.sort, tokens, filters.seed));
  return matched;
}

export function shelfRecipes(recipes: readonly RecipeSummary[], shelf: ShelfSpec, seed = shelf.seeAll.seed): RecipeSummary[] {
  const ranked = applyFilters(recipes, { ...shelf.seeAll, seed });
  if (shelf.id === 'recent') return ranked.slice(0, SHELF_SIZE);
  const withPhoto: RecipeSummary[] = [];
  const withoutPhoto: RecipeSummary[] = [];
  for (const recipe of ranked) {
    if (recipe.image) withPhoto.push(recipe);
    else withoutPhoto.push(recipe);
  }
  return [...withPhoto, ...withoutPhoto].slice(0, SHELF_SIZE);
}

function byCountThenName<T extends { count: number; value: string }>(a: T, b: T): number {
  return b.count - a.count || a.value.localeCompare(b.value);
}

export function facetOptions(recipes: readonly RecipeSummary[]): FacetOptions {
  const groups: Record<FacetGroup, Map<string, FacetChoice>> = {
    meal: new Map(),
    method: new Map(),
    use: new Map(),
  };
  const books = new Map<string, number>();
  for (const recipe of recipes) {
    const seen = new Set<string>();
    for (const facet of recipe.facets) {
      const key = `${facet.group}:${facet.value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const bucket = groups[facet.group];
      const current = bucket.get(facet.value) ?? { value: facet.value, count: 0, inferred: false };
      current.count += 1;
      if (facet.inferred) current.inferred = true;
      bucket.set(facet.value, current);
    }
    if (recipe.book) books.set(recipe.book, (books.get(recipe.book) ?? 0) + 1);
  }
  const choices = (map: Map<string, FacetChoice>) => [...map.values()].sort(byCountThenName);
  return {
    meal: choices(groups.meal),
    method: choices(groups.method),
    use: choices(groups.use),
    books: [...books.entries()]
      .map(([value, count]) => ({ value, count }))
      .sort(byCountThenName),
  };
}
