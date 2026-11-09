import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { MealPlan, RecipeDetail, RecipeSummary, ShoppingItem } from '../../shared/types.ts';
import { App } from '../../src/App.tsx';
import { TAB_STORAGE_KEY } from '../../src/lib/routes.ts';

const PASSCODE = 'shelf-9-cedar';
const BUILT_LIST_ID = 'list-built';
const BUILT_LIST_NAME = 'Meal Plan — 2026-11-08';

type ApiCall = {
  method: string;
  path: string;
  body: unknown;
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function summary(partial: Pick<RecipeSummary, 'id' | 'slug' | 'name'> & Partial<RecipeSummary>): RecipeSummary {
  return {
    tags: [],
    tools: [],
    facets: [],
    foods: [],
    createdAt: '2026-10-01T00:00:00.000Z',
    ...partial,
  };
}

const chili = summary({
  id: 'chili',
  slug: 'weeknight-chili',
  name: 'Weeknight Chili',
  image: 'chili-img',
  book: 'Stealth Health',
  foods: ['chicken', 'beans'],
  createdAt: '2026-11-02T00:00:00.000Z',
  yield: { quantity: 6, unit: 'servings' },
});

const salmon = summary({
  id: 'salmon',
  slug: 'salmon-bowl',
  name: 'Salmon Bowl',
  image: 'salmon-img',
  book: 'Fit Foodie',
  foods: ['salmon'],
  createdAt: '2026-11-01T00:00:00.000Z',
});

const pudding = summary({
  id: 'pudding',
  slug: 'vanilla-pudding',
  name: 'Vanilla Pudding',
  book: 'Creami',
  foods: ['milk'],
  createdAt: '2026-10-15T00:00:00.000Z',
});

const recipes = [chili, salmon, pudding];

function detailFor(recipe: RecipeSummary, step: string): RecipeDetail {
  return {
    ...recipe,
    ingredients: [{ quantity: 1, food: recipe.foods[0] ?? 'ingredient', display: `1 ${recipe.foods[0] ?? 'ingredient'}` }],
    steps: [{ text: step }],
    notes: [],
  };
}

const details: Record<string, RecipeDetail> = {
  [chili.slug]: detailFor(chili, 'Simmer until thick.'),
  [salmon.slug]: detailFor(salmon, 'Bake the salmon.'),
  [pudding.slug]: detailFor(pudding, 'Freeze the pudding.'),
};

function shoppingItem(listId: string, id: string, name: string): ShoppingItem {
  return {
    id,
    listId,
    name,
    nameSource: 'food',
    quantityText: '1',
    searchTerm: name,
  };
}

function emptyPlan(): MealPlan {
  return {
    id: 'plan-1',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    entries: [],
  };
}

function planResponse(plan: MealPlan) {
  return {
    plan,
    groceryStatus: plan.groceryList ? 'current' as const : 'none' as const,
    archivedPlans: 0,
  };
}

function requestPath(input: RequestInfo | URL): string {
  const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return new URL(raw, 'http://localhost').pathname;
}

function requestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) return init.method.toUpperCase();
  if (typeof input !== 'string' && !(input instanceof URL)) return input.method.toUpperCase();
  return 'GET';
}

function readBody(init?: RequestInit): Record<string, unknown> | null {
  if (typeof init?.body !== 'string' || init.body.length === 0) return null;
  const parsed: unknown = JSON.parse(init.body);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
}

function installServer(startAuthenticated = true): { calls: ApiCall[] } {
  const calls: ApiCall[] = [];
  let authenticated = startAuthenticated;
  const plan = emptyPlan();
  const builtItems = [
    shoppingItem(BUILT_LIST_ID, 'built-1', 'chicken thighs'),
    shoppingItem(BUILT_LIST_ID, 'built-2', 'black beans'),
  ];

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = requestPath(input);
    const method = requestMethod(input, init);
    const body = readBody(init);
    calls.push({ method, path, body });

    if (path === '/api/login' && method === 'POST') {
      authenticated = true;
      return new Response(null, { status: 204 });
    }
    if (path === '/api/session') return json({ authenticated });
    if (path === '/api/shopping-lists' && method === 'GET') {
      if (!authenticated) return json({ error: 'unauthorized', message: 'Sign in' }, 401);
      const lists = [{ id: 'list-groceries', name: 'Groceries', itemCount: 3 }];
      if (plan.groceryList) lists.push({ id: BUILT_LIST_ID, name: BUILT_LIST_NAME, itemCount: builtItems.length });
      return json({ lists });
    }
    const itemsMatch = /^\/api\/shopping-lists\/([^/]+)\/items$/.exec(path);
    if (itemsMatch && method === 'GET') {
      const id = decodeURIComponent(itemsMatch[1] ?? '');
      if (id === BUILT_LIST_ID) {
        return json({
          listId: BUILT_LIST_ID,
          listName: BUILT_LIST_NAME,
          items: builtItems,
          fetchedAt: '2026-11-08T18:00:00.000Z',
        });
      }
      if (id === 'list-groceries') {
        return json({
          listId: id,
          listName: 'Groceries',
          items: [shoppingItem(id, 'g-1', 'oat milk')],
          fetchedAt: '2026-11-08T18:00:00.000Z',
        });
      }
      return json({ error: 'list_not_found', message: 'Shopping list not found' }, 404);
    }
    if (path === '/api/recipes' && method === 'GET') {
      if (!authenticated) return json({ error: 'unauthorized', message: 'Sign in' }, 401);
      return json({ recipes, fetchedAt: '2026-11-08T18:00:00.000Z', stale: false });
    }
    const recipeMatch = /^\/api\/recipes\/([^/]+)$/.exec(path);
    if (recipeMatch && method === 'GET') {
      const slug = decodeURIComponent(recipeMatch[1] ?? '');
      const recipe = details[slug];
      if (!recipe) return json({ error: 'recipe_not_found', message: 'missing' }, 404);
      return json({ recipe });
    }
    if (path === '/api/meal-plan' && method === 'GET') {
      if (!authenticated) return json({ error: 'unauthorized', message: 'Sign in' }, 401);
      return json(planResponse(plan));
    }
    if (path === '/api/meal-plan/recipes' && method === 'POST') {
      const recipeId = typeof body?.recipeId === 'string' ? body.recipeId : '';
      const scale = typeof body?.scale === 'number' ? body.scale : 1;
      if (recipeId && !plan.entries.some((entry) => entry.recipeId === recipeId)) {
        plan.entries.push({ recipeId, scale, addedAt: '2026-11-08T18:00:00.000Z' });
      }
      plan.updatedAt = '2026-11-08T18:05:00.000Z';
      return json(planResponse(plan));
    }
    const planRecipe = /^\/api\/meal-plan\/recipes\/([^/]+)$/.exec(path);
    if (planRecipe && method === 'PATCH') {
      const recipeId = decodeURIComponent(planRecipe[1] ?? '');
      const entry = plan.entries.find((item) => item.recipeId === recipeId);
      if (!entry || typeof body?.scale !== 'number') {
        return json({ error: 'recipe_not_found', message: 'missing' }, 404);
      }
      entry.scale = body.scale;
      plan.updatedAt = '2026-11-08T18:06:00.000Z';
      return json(planResponse(plan));
    }
    if (planRecipe && method === 'DELETE') {
      const recipeId = decodeURIComponent(planRecipe[1] ?? '');
      plan.entries = plan.entries.filter((entry) => entry.recipeId !== recipeId);
      plan.updatedAt = '2026-11-08T18:07:00.000Z';
      return json(planResponse(plan));
    }
    if (path === '/api/meal-plan/grocery-list' && method === 'POST') {
      const entries = plan.entries.map((entry) => ({ recipeId: entry.recipeId, scale: entry.scale }));
      plan.groceryList = {
        listId: BUILT_LIST_ID,
        listName: BUILT_LIST_NAME,
        createdAt: '2026-11-08T18:10:00.000Z',
        updatedAt: '2026-11-08T18:10:00.000Z',
        entries,
      };
      plan.updatedAt = '2026-11-08T18:10:00.000Z';
      return json({
        ...planResponse(plan),
        list: { id: BUILT_LIST_ID, name: BUILT_LIST_NAME },
        action: 'created',
      });
    }
    return json({ error: 'not_found', message: 'missing' }, 404);
  }));

  return { calls };
}

function resetShell() {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  document.documentElement.classList.remove('overlay-open');
}

/** jsdom applies history.back() on a later task and then fires popstate. */
async function browserBack() {
  await act(async () => {
    window.history.back();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
}

async function settleHistory() {
  await act(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
  });
}

describe('App shell', () => {
  beforeEach(() => {
    resetShell();
  });

  afterEach(async () => {
    await settleHistory();
    resetShell();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens the Shop list picker when there is no hash and no saved tab', async () => {
    installServer();
    render(<App />);

    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getByRole('button', { name: 'Browse' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'Meal Plan' })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: 'Shop' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('button', { name: 'Browse' })).not.toHaveAttribute('aria-current');
    expect(within(nav).getByRole('button', { name: 'Meal Plan' })).not.toHaveAttribute('aria-current');

    expect(await screen.findByRole('button', { name: /^Groceries/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Demo: 5 ingredients' })).toBeInTheDocument();
    await waitFor(() => expect(window.location.hash).toBe('#/shop'));
  });

  it('shows recipe cards on Browse and remembers that tab across a remount', async () => {
    installServer();
    const user = userEvent.setup({ delay: null });
    const { unmount } = render(<App />);

    await user.click(screen.getByRole('button', { name: 'Browse' }));
    expect(await screen.findAllByRole('button', { name: 'Weeknight Chili' })).not.toHaveLength(0);
    expect(screen.getAllByRole('button', { name: 'Salmon Bowl' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('button', { name: 'Vanilla Pudding' }).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Browse' })).toHaveAttribute('aria-current', 'page');
    expect(localStorage.getItem(TAB_STORAGE_KEY)).toBe('browse');

    unmount();
    window.history.replaceState(null, '', '/');
    render(<App />);

    expect(await screen.findAllByRole('button', { name: 'Weeknight Chili' })).not.toHaveLength(0);
    expect(screen.getByRole('button', { name: 'Browse' })).toHaveAttribute('aria-current', 'page');
    expect(localStorage.getItem(TAB_STORAGE_KEY)).toBe('browse');
    await waitFor(() => expect(window.location.hash).toBe('#/browse'));
  });

  it('updates the Meal Plan badge and opens the plan from the selection pill', async () => {
    installServer();
    const user = userEvent.setup({ delay: null });
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'Browse' }));
    const [addChili] = await screen.findAllByRole('button', { name: 'Add Weeknight Chili to meal plan' });
    if (!addChili) throw new Error('missing add control');
    await user.click(addChili);

    expect(await screen.findByRole('button', { name: 'Meal Plan, 1 meal' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: '1 meal selected · View plan' }));

    expect(screen.getByRole('button', { name: 'Meal Plan, 1 meal' })).toHaveAttribute('aria-current', 'page');
    expect(window.location.hash).toBe('#/plan');
    expect(await screen.findByRole('heading', { name: 'Meal Plan' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Weeknight Chili' })).toBeInTheDocument();
  });

  it('opens a recipe preview, keeps the search, and closes on Back and browser back', async () => {
    installServer();
    const user = userEvent.setup({ delay: null });
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'Browse' }));
    const search = await screen.findByRole('searchbox', { name: 'Search recipes or ingredients' });
    await user.type(search, 'salmon');
    expect(screen.getByRole('heading', { name: '1 recipe' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Salmon Bowl' }));
    const dialog = await screen.findByRole('dialog', { name: 'Salmon Bowl' });
    expect(window.location.hash).toBe('#/browse/r/salmon-bowl');
    expect(await within(dialog).findByText('salmon')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Back' }));
    await settleHistory();

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#/browse');
    expect(screen.getByRole('searchbox', { name: 'Search recipes or ingredients' })).toHaveValue('salmon');
    expect(screen.getByRole('heading', { name: '1 recipe' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Salmon Bowl' }));
    expect(await screen.findByRole('dialog', { name: 'Salmon Bowl' })).toBeInTheDocument();
    expect(window.location.hash).toBe('#/browse/r/salmon-bowl');

    await browserBack();

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#/browse');
    expect(screen.getByRole('searchbox', { name: 'Search recipes or ingredients' })).toHaveValue('salmon');
  });

  it('opens a deep-linked recipe over Meal Plan and closes it with replace', async () => {
    installServer();
    const user = userEvent.setup({ delay: null });
    window.history.replaceState(null, '', '#/plan/r/weeknight-chili');
    render(<App />);

    const dialog = await screen.findByRole('dialog', { name: 'Weeknight Chili' });
    expect(window.location.hash).toBe('#/plan/r/weeknight-chili');
    expect(await within(dialog).findByText('chicken')).toBeInTheDocument();

    const back = vi.spyOn(window.history, 'back');
    await user.click(within(dialog).getByRole('button', { name: 'Back' }));

    expect(back).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(window.location.hash).toBe('#/plan');
    expect(screen.getByRole('heading', { name: 'Meal Plan' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Meal Plan' })).toHaveAttribute('aria-current', 'page');
  });

  it('signs in from Browse and then shows lists on Shop', async () => {
    const { calls } = installServer(false);
    const user = userEvent.setup({ delay: null });
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'Browse' }));
    expect(await screen.findByRole('heading', { name: 'Sign in to see your recipes' })).toBeInTheDocument();
    const browse = within(screen.getByRole('region', { name: 'Browse' }));
    await user.type(browse.getByLabelText('Passcode'), PASSCODE);
    await user.click(browse.getByRole('button', { name: 'Sign in' }));

    expect(await screen.findAllByRole('button', { name: 'Weeknight Chili' })).not.toHaveLength(0);
    expect(screen.queryByRole('heading', { name: 'Sign in to see your recipes' })).not.toBeInTheDocument();
    expect(calls.some((call) => call.method === 'POST' && call.path === '/api/login' && (call.body as { passcode?: string }).passcode === PASSCODE)).toBe(true);

    await user.click(screen.getByRole('button', { name: 'Shop' }));
    expect(await screen.findByRole('button', { name: /^Groceries/ })).toBeInTheDocument();
    expect(screen.getByText('Connected')).toBeInTheDocument();
  });

  it('builds a grocery list and opens it on the Shop tab', async () => {
    const { calls } = installServer();
    const user = userEvent.setup({ delay: null });
    render(<App />);

    await user.click(screen.getByRole('button', { name: 'Browse' }));
    const [addChili] = await screen.findAllByRole('button', { name: 'Add Weeknight Chili to meal plan' });
    if (!addChili) throw new Error('missing add control');
    await user.click(addChili);
    await screen.findByRole('button', { name: 'Meal Plan, 1 meal' });
    await waitFor(() => {
      expect(calls.some((call) => call.method === 'POST' && call.path === '/api/meal-plan/recipes')).toBe(true);
    });

    await user.click(screen.getByRole('button', { name: 'Meal Plan, 1 meal' }));
    await user.click(await screen.findByRole('button', { name: 'Build Grocery List' }));
    await user.click(screen.getByRole('button', { name: 'Create list' }));

    expect(await screen.findByRole('heading', { level: 2, name: 'chicken thighs' })).toBeInTheDocument();
    expect(screen.getByText('Item 1 of 2')).toBeInTheDocument();
    expect(window.location.hash).toBe('#/shop');
    expect(screen.getByRole('button', { name: 'Shop' })).toHaveAttribute('aria-current', 'page');
    expect(calls.some((call) => call.method === 'POST' && call.path === '/api/meal-plan/grocery-list' && (call.body as { mode?: string }).mode === 'create')).toBe(true);
  });

  it('keeps shop progress when switching to Browse and back', async () => {
    installServer();
    const user = userEvent.setup({ delay: null });
    render(<App />);

    await user.click(await screen.findByRole('button', { name: 'Demo: 5 ingredients' }));
    expect(screen.getByText('Item 1 of 5')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Got it' }));
    expect(screen.getByText('Item 2 of 5')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Browse' }));
    expect(await screen.findAllByRole('button', { name: 'Weeknight Chili' })).not.toHaveLength(0);

    await user.click(screen.getByRole('button', { name: 'Shop' }));
    expect(screen.getByText('Item 2 of 5')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: '2% milk' })).toBeInTheDocument();
  });
});
