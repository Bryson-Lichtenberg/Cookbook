import { ClientError, UNEXPECTED_RESPONSE_TEXT } from '../../src/lib/api.ts';
import {
  addPlanRecipe,
  buildGroceryList,
  getMealPlan,
  groceryStatusFor,
  parseMealPlanResponse,
  removePlanRecipe,
  reorderPlan,
  resetPlan,
  updatePlanRecipe,
} from '../../src/plan/mealPlanApi.ts';
import type { MealPlan } from '../../shared/types.ts';

const PLAN_BODY = {
  plan: {
    id: 'plan-1',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
    entries: [{ recipeId: 'recipe a', scale: 1.5, addedAt: '2026-11-02T00:00:00.000Z' }],
    groceryList: {
      listId: 'list-1',
      listName: 'Meal Plan — 2026-11-08',
      createdAt: '2026-11-08T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
      entries: [{ recipeId: 'recipe a', scale: 1 }],
    },
  },
  groceryStatus: 'outdated',
  archivedPlans: 2,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('parseMealPlanResponse', () => {
  it('accepts a meal plan and ignores extra grocery-build fields', () => {
    expect(parseMealPlanResponse(PLAN_BODY)).toEqual(PLAN_BODY);
    expect(parseMealPlanResponse({ ...PLAN_BODY, list: { id: 'list-1', name: 'n' }, action: 'created' })?.plan.id).toBe(
      'plan-1',
    );
  });

  it('rejects a wrongly shaped body', () => {
    expect(parseMealPlanResponse(null)).toBeNull();
    expect(parseMealPlanResponse([])).toBeNull();
    expect(parseMealPlanResponse({ ...PLAN_BODY, groceryStatus: 'ready' })).toBeNull();
    expect(parseMealPlanResponse({ ...PLAN_BODY, archivedPlans: '2' })).toBeNull();
    const broken = {
      ...PLAN_BODY,
      plan: {
        ...PLAN_BODY.plan,
        entries: [{ recipeId: 'recipe a', scale: '1', addedAt: '2026-11-02T00:00:00.000Z' }],
      },
    };
    expect(parseMealPlanResponse(broken)).toBeNull();
    expect(parseMealPlanResponse({ ...PLAN_BODY, plan: { ...PLAN_BODY.plan, groceryList: { listId: 'x' } } })).toBeNull();
  });
});

describe('groceryStatusFor', () => {
  const plan = PLAN_BODY.plan as MealPlan;

  it('matches the server rule and ignores order', () => {
    expect(groceryStatusFor(plan)).toBe('outdated');
    const { groceryList } = plan;
    if (!groceryList) throw new Error('missing link');
    const current: MealPlan = {
      ...plan,
      entries: [{ recipeId: 'recipe a', scale: 1, addedAt: plan.entries[0].addedAt }],
    };
    expect(groceryStatusFor(current)).toBe('current');
    const reordered: MealPlan = {
      ...plan,
      entries: [
        { recipeId: 'b', scale: 2, addedAt: '2026-11-02T00:00:00.000Z' },
        { recipeId: 'a', scale: 1, addedAt: '2026-11-01T00:00:00.000Z' },
      ],
      groceryList: {
        ...groceryList,
        entries: [
          { recipeId: 'a', scale: 1 },
          { recipeId: 'b', scale: 2 },
        ],
      },
    };
    expect(groceryStatusFor(reordered)).toBe('current');
    expect(groceryStatusFor({ ...plan, groceryList: undefined })).toBe('none');
  });
});

describe('meal plan routes', () => {
  const calls: { url: string; method: string; body: string | null; contentType: string | null }[] = [];

  beforeEach(() => {
    calls.length = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          method: init?.method ?? 'GET',
          body: typeof init?.body === 'string' ? init.body : null,
          contentType: headers.get('Content-Type'),
        });
        if (url.endsWith('/grocery-list')) {
          return json({ ...PLAN_BODY, list: { id: 'list-9', name: 'Sunday shop' }, action: 'created' });
        }
        return json(PLAN_BODY);
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads and writes the meal-plan routes and encodes recipe ids', async () => {
    const loaded = await getMealPlan();
    expect(loaded.archivedPlans).toBe(2);
    expect(calls.at(-1)).toMatchObject({ url: '/api/meal-plan', method: 'GET', body: null });

    await addPlanRecipe('recipe a', 1.5);
    expect(calls.at(-1)).toMatchObject({
      url: '/api/meal-plan/recipes',
      method: 'POST',
      body: JSON.stringify({ recipeId: 'recipe a', scale: 1.5 }),
    });
    await addPlanRecipe('recipe a');
    expect(calls.at(-1)?.body).toBe(JSON.stringify({ recipeId: 'recipe a' }));

    await updatePlanRecipe('recipe a', 2);
    expect(calls.at(-1)).toMatchObject({
      url: '/api/meal-plan/recipes/recipe%20a',
      method: 'PATCH',
      body: JSON.stringify({ scale: 2 }),
    });
    await removePlanRecipe('a/b');
    expect(calls.at(-1)).toMatchObject({ url: '/api/meal-plan/recipes/a%2Fb', method: 'DELETE' });
    await reorderPlan(['b', 'a']);
    expect(calls.at(-1)).toMatchObject({
      url: '/api/meal-plan/order',
      method: 'PUT',
      body: JSON.stringify({ recipeIds: ['b', 'a'] }),
    });
    await resetPlan();
    expect(calls.at(-1)).toMatchObject({ url: '/api/meal-plan/reset', method: 'POST', body: null, contentType: null });
    await resetPlan({ deleteGroceryList: true });
    expect(calls.at(-1)).toMatchObject({
      url: '/api/meal-plan/reset',
      method: 'POST',
      body: JSON.stringify({ deleteGroceryList: true }),
      contentType: 'application/json',
    });

    const built = await buildGroceryList('create');
    expect(built.list).toEqual({ id: 'list-9', name: 'Sunday shop' });
    expect(built.action).toBe('created');
    expect(calls.at(-1)).toMatchObject({
      url: '/api/meal-plan/grocery-list',
      method: 'POST',
      body: JSON.stringify({ mode: 'create' }),
    });
  });

  it('throws a bad response for a 200 body with the wrong shape and passes grocery_list_gone through', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ ok: true })));
    await expect(getMealPlan()).rejects.toMatchObject({
      kind: 'bad_response',
      status: 200,
      message: UNEXPECTED_RESPONSE_TEXT,
    });
    await expect(getMealPlan()).rejects.toBeInstanceOf(ClientError);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ error: 'grocery_list_gone', message: 'The grocery list for this plan was deleted in Mealie.' }, 404)),
    );
    await expect(buildGroceryList('update')).rejects.toMatchObject({ kind: 'grocery_list_gone', status: 404 });

    vi.stubGlobal('fetch', vi.fn(async () => json(PLAN_BODY)));
    await expect(buildGroceryList('create')).rejects.toMatchObject({ kind: 'bad_response', status: 200 });
  });

  it('parses a deleted grocery list and rejects a malformed one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ ...PLAN_BODY, deletedList: { id: 'list-1', name: 'Sunday shop' } })),
    );
    await expect(resetPlan({ deleteGroceryList: true })).resolves.toMatchObject({
      deletedList: { id: 'list-1', name: 'Sunday shop' },
      plan: { id: 'plan-1' },
    });

    vi.stubGlobal('fetch', vi.fn(async () => json({ ...PLAN_BODY, deletedList: { id: 'list-1' } })));
    await expect(resetPlan({ deleteGroceryList: true })).rejects.toMatchObject({ kind: 'bad_response', status: 200 });
  });
});
