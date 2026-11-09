import { ClientError } from '../../src/lib/api.ts';
import { getRecipe, getRecipeIndex, recipeImageUrl } from '../../src/browse/recipesApi.ts';

const summary = {
  id: '1',
  slug: 'chili',
  name: 'Chili',
  tags: [],
  tools: [],
  facets: [],
  foods: ['beef'],
  createdAt: '2026-01-01T00:00:00.000Z',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('recipes API', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('builds image urls and reads the index and a recipe', async () => {
    expect(recipeImageUrl({ id: 'abc', image: 'v 1' }, 'min')).toBe('/api/recipe-images/abc/min?v=v%201');
    expect(recipeImageUrl({ id: 'abc' }, 'tiny')).toBeNull();
    expect(recipeImageUrl({ id: 'abc', image: '' }, 'original')).toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          recipes: [summary],
          fetchedAt: '2026-11-08T12:00:00.000Z',
          stale: true,
        }),
      ),
    );
    const index = await getRecipeIndex();
    expect(index.stale).toBe(true);
    expect(index.fetchedAt).toBe('2026-11-08T12:00:00.000Z');
    expect(index.recipes[0]?.foods).toEqual(['beef']);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        expect(String(input)).toBe('/api/recipes/chicken-tacos');
        return json({
          recipe: {
            ...summary,
            slug: 'chicken-tacos',
            ingredients: [{ display: 'salt' }],
            steps: [{ text: 'Stir.' }],
            notes: [],
          },
        });
      }),
    );
    const recipe = await getRecipe('chicken-tacos');
    expect(recipe.ingredients[0]?.display).toBe('salt');
    expect(recipe.steps[0]?.text).toBe('Stir.');
  });

  it('rejects a wrongly shaped index', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ recipes: [] })));
    await expect(getRecipeIndex()).rejects.toBeInstanceOf(ClientError);
    await expect(getRecipeIndex()).rejects.toMatchObject({ kind: 'bad_response', status: 200 });
  });
});
