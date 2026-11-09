import type { RecipeFacet, RecipeSummary } from '../../shared/types.ts';
import {
  EMPTY_FILTERS,
  SHELVES,
  activeFilterCount,
  applyFilters,
  facetOptions,
  isFiltering,
  shelfRecipes,
  type BrowseFilters,
} from '../../src/browse/filters.ts';

function filters(partial: Partial<BrowseFilters> = {}): BrowseFilters {
  return { ...EMPTY_FILTERS, ...partial };
}

function recipe(partial: Partial<RecipeSummary> & Pick<RecipeSummary, 'id' | 'name'>): RecipeSummary {
  return {
    slug: partial.id,
    tags: [],
    tools: [],
    facets: [],
    foods: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

function facet(group: RecipeFacet['group'], value: string, inferred = false): RecipeFacet {
  return { group, value, inferred };
}

describe('browse filters', () => {
  it('matches every token across name, book, and foods, with name matches first', () => {
    const recipes = [
      recipe({ id: 'soup', name: 'Soup', foods: ['jasmine rice'] }),
      recipe({ id: 'bowl', name: 'Rice Bowl', foods: ['chicken'] }),
      recipe({ id: 'cake', name: 'Cake', book: 'Rice Cakes', foods: ['flour'] }),
      recipe({ id: 'salmon', name: 'Salmon Bowl', foods: ['brown rice'] }),
    ];

    expect(applyFilters(recipes, filters({ query: '  Rice  ' })).map((item) => item.id)).toEqual([
      'bowl',
      'cake',
      'salmon',
      'soup',
    ]);
    expect(applyFilters(recipes, filters({ query: 'salmon rice' })).map((item) => item.id)).toEqual(['salmon']);
    expect(applyFilters(recipes, filters({ query: 'rice missing' }))).toEqual([]);
  });

  it('ORs values inside a facet and ANDs across facets', () => {
    const recipes = [
      recipe({
        id: 'breakfast',
        name: 'Breakfast',
        facets: [facet('meal', 'Breakfast'), facet('method', 'Slow Cooker')],
      }),
      recipe({ id: 'dessert', name: 'Dessert', facets: [facet('meal', 'Dessert')] }),
      recipe({ id: 'main', name: 'Main', facets: [facet('meal', 'Main'), facet('method', 'Oven', true)] }),
    ];

    expect(
      applyFilters(recipes, filters({ meal: ['Breakfast', 'Dessert'] }))
        .map((item) => item.id)
        .sort(),
    ).toEqual(['breakfast', 'dessert']);
    expect(
      applyFilters(recipes, filters({ meal: ['Breakfast', 'Dessert'], method: ['Slow Cooker'] })).map((item) => item.id),
    ).toEqual(['breakfast']);
  });

  it('keeps calorie and protein thresholds to per-serving recipes', () => {
    const recipes = [
      recipe({ id: 'ok', name: 'Ok', nutrition: { basis: 'per serving', calories: 400, proteinGrams: 30 } }),
      recipe({ id: 'high', name: 'High', nutrition: { basis: 'per serving', calories: 800, proteinGrams: 50 } }),
      recipe({ id: 'whole', name: 'Whole', nutrition: { basis: 'per recipe', calories: 200, proteinGrams: 80 } }),
      recipe({ id: 'unknown', name: 'Unknown', nutrition: { basis: 'unknown', calories: 100, proteinGrams: 40 } }),
      recipe({ id: 'low-protein', name: 'Low', nutrition: { basis: 'per serving', calories: 350, proteinGrams: 10 } }),
    ];

    expect(applyFilters(recipes, filters({ maxCalories: 500 })).map((item) => item.id).sort()).toEqual([
      'low-protein',
      'ok',
    ]);
    expect(applyFilters(recipes, filters({ minProtein: 30 })).map((item) => item.id).sort()).toEqual(['high', 'ok']);
  });

  it('sorts by time, calories, protein, name, and a seeded shuffle', () => {
    const recipes = [
      recipe({
        id: 'b',
        name: 'B',
        totalMinutes: 40,
        createdAt: '2026-03-01T00:00:00.000Z',
        nutrition: { basis: 'per serving', calories: 500, proteinGrams: 20 },
      }),
      recipe({
        id: 'a',
        name: 'A',
        totalMinutes: 10,
        createdAt: '2026-01-01T00:00:00.000Z',
        nutrition: { basis: 'per serving', calories: 300, proteinGrams: 40 },
      }),
      recipe({
        id: 'c',
        name: 'C',
        createdAt: '2026-02-01T00:00:00.000Z',
        nutrition: { basis: 'per recipe', calories: 100, proteinGrams: 90 },
      }),
    ];

    expect(applyFilters(recipes, filters({ sort: 'time' })).map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(applyFilters(recipes, filters({ sort: 'recent' })).map((item) => item.id)).toEqual(['b', 'c', 'a']);
    expect(applyFilters(recipes, filters({ sort: 'az' })).map((item) => item.id)).toEqual(['a', 'b', 'c']);
    expect(applyFilters(recipes, filters({ sort: 'calories' })).map((item) => item.id)).toEqual(['a', 'b']);
    expect(applyFilters(recipes, filters({ sort: 'protein' })).map((item) => item.id)).toEqual(['a', 'b']);

    const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => recipe({ id, name: id.toUpperCase() }));
    const once = applyFilters(many, filters({ sort: 'shuffle', seed: 4 })).map((item) => item.id);
    const twice = applyFilters(many, filters({ sort: 'shuffle', seed: 4 })).map((item) => item.id);
    expect(twice).toEqual(once);
    expect(new Set(once).size).toBe(6);
    expect(applyFilters(many, filters({ sort: 'shuffle', seed: 9 })).map((item) => item.id)).not.toEqual(once);
  });

  it('keeps Recently added newest-first and other shelves photo-first', () => {
    const recent = SHELVES.find((shelf) => shelf.id === 'recent');
    const highProtein = SHELVES.find((shelf) => shelf.id === 'high-protein');
    const pasta = SHELVES.find((shelf) => shelf.id === 'pasta-rice');
    if (!recent || !highProtein || !pasta) throw new Error('missing shelf');

    expect(SHELVES.map((shelf) => shelf.title)).toEqual([
      'Recently added',
      'Slow cooker',
      'Meal prep',
      'High protein',
      'Pasta & rice',
      'Breakfast',
      'Desserts',
      'Discover',
    ]);

    expect(
      shelfRecipes(
        [
          recipe({ id: 'new-text', name: 'New', createdAt: '2026-06-01T00:00:00.000Z' }),
          recipe({ id: 'old-photo', name: 'Old', image: 'pic', createdAt: '2020-01-01T00:00:00.000Z' }),
        ],
        recent,
      ).map((item) => item.id),
    ).toEqual(['new-text', 'old-photo']);

    const photos = Array.from({ length: 13 }, (_, index) =>
      recipe({
        id: `p${index}`,
        name: `P ${index}`,
        image: 'img',
        createdAt: `2026-01-${String(index + 1).padStart(2, '0')}T00:00:00.000Z`,
      }),
    );
    const capped = shelfRecipes(photos, recent);
    expect(capped).toHaveLength(12);
    expect(capped.map((item) => item.id)).not.toContain('p0');
    expect(capped[0]?.id).toBe('p12');

    expect(
      shelfRecipes(
        [
          recipe({
            id: 'plain',
            name: 'Plain',
            facets: [facet('use', 'High protein')],
            nutrition: { basis: 'per serving', proteinGrams: 80 },
          }),
          recipe({
            id: 'photo-low',
            name: 'Photo Low',
            image: 'a',
            facets: [facet('use', 'High protein')],
            nutrition: { basis: 'per serving', proteinGrams: 40 },
          }),
          recipe({
            id: 'photo-high',
            name: 'Photo High',
            image: 'b',
            facets: [facet('use', 'High protein')],
            nutrition: { basis: 'per serving', proteinGrams: 60 },
          }),
        ],
        highProtein,
      ).map((item) => item.id),
    ).toEqual(['photo-high', 'photo-low', 'plain']);

    const pastaRecipes = [
      recipe({ id: 'rice', name: 'Side', foods: ['brown rice'] }),
      recipe({ id: 'penne', name: 'Bake', foods: ['penne'] }),
      recipe({ id: 'chicken', name: 'Chicken', foods: ['chicken breast'] }),
    ];
    expect(shelfRecipes(pastaRecipes, pasta).map((item) => item.id).sort()).toEqual(['penne', 'rice']);
    expect(applyFilters(pastaRecipes, pasta.seeAll).map((item) => item.id).sort()).toEqual(['penne', 'rice']);

    const discover = SHELVES.find((shelf) => shelf.id === 'discover');
    if (!discover) throw new Error('missing discover');
    expect(
      shelfRecipes(
        [recipe({ id: 'text', name: 'Text' }), recipe({ id: 'photo', name: 'Photo', image: 'img' })],
        discover,
        2,
      )[0]?.id,
    ).toBe('photo');

    const options = facetOptions([
      recipe({
        id: '1',
        name: 'A',
        book: 'Stealth Health',
        facets: [facet('method', 'Oven', true), facet('method', 'Slow Cooker')],
      }),
      recipe({ id: '2', name: 'B', book: 'Stealth Health', facets: [facet('method', 'Oven', true)] }),
      recipe({ id: '3', name: 'C', book: 'Creami Cravings', facets: [facet('meal', 'Dessert')] }),
    ]);
    expect(options.method).toEqual([
      { value: 'Oven', count: 2, inferred: true },
      { value: 'Slow Cooker', count: 1, inferred: false },
    ]);
    expect(options.meal).toEqual([{ value: 'Dessert', count: 1, inferred: false }]);
    expect(options.books).toEqual([
      { value: 'Stealth Health', count: 2 },
      { value: 'Creami Cravings', count: 1 },
    ]);
  });

  it('counts active filters and ignores a blank query', () => {
    expect(isFiltering(EMPTY_FILTERS)).toBe(false);
    expect(isFiltering(filters({ query: '   ' }))).toBe(false);
    expect(isFiltering(filters({ query: 'a' }))).toBe(true);
    expect(isFiltering(filters({ photosOnly: true }))).toBe(true);
    expect(isFiltering(filters({ sort: 'recent' }))).toBe(true);
    expect(activeFilterCount(filters({ meal: ['Breakfast', 'Main'], photosOnly: true }))).toBe(3);
    expect(applyFilters([
      recipe({ id: 'photo', name: 'Photo', image: 'x' }),
      recipe({ id: 'text', name: 'Text' }),
    ], filters({ photosOnly: true })).map((item) => item.id)).toEqual(['photo']);
  });
});
