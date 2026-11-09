import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { GroceryListLink, GroceryListResponse, MealPlan, MealPlanEntry, RecipeSummary, ResetPlanResponse } from '../../shared/types.ts';
import { ClientError } from '../../src/lib/api.ts';
import { MealPlanPage } from '../../src/plan/MealPlanPage.tsx';
import type { MealPlanState } from '../../src/plan/useMealPlan.ts';
import { defaultListName } from '../../src/plan/servings.ts';

function recipe(partial: Pick<RecipeSummary, 'id' | 'name'> & Partial<RecipeSummary>): RecipeSummary {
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

function entry(recipeId: string, scale = 1): MealPlanEntry {
  return { recipeId, scale, addedAt: '2026-11-01T12:00:00.000Z' };
}

function mealPlan(entries: MealPlanEntry[], groceryList?: GroceryListLink): MealPlan {
  return {
    id: 'plan-1',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-08T00:00:00.000Z',
    entries,
    ...(groceryList ? { groceryList } : {}),
  };
}

function groceryResult(plan: MealPlan, name = 'Sunday shop'): GroceryListResponse {
  return {
    plan,
    groceryStatus: 'current',
    archivedPlans: 0,
    list: { id: 'list-1', name },
    action: 'unchanged',
  };
}

function resetResult(deletedList?: { id: string; name: string }): ResetPlanResponse {
  return {
    plan: mealPlan([]),
    groceryStatus: 'none',
    archivedPlans: 1,
    ...(deletedList ? { deletedList } : {}),
  };
}

function renderPlan(options: {
  plan?: MealPlan | null;
  recipes?: RecipeSummary[];
  recipesLoading?: boolean;
  groceryStatus?: MealPlanState['groceryStatus'];
  error?: string | null;
  status?: MealPlanState['status'];
  build?: MealPlanState['build'];
  reset?: MealPlanState['reset'];
} = {}) {
  const plan = options.plan === undefined ? mealPlan([]) : options.plan;
  const setScale = vi.fn();
  const remove = vi.fn();
  const move = vi.fn();
  const add = vi.fn();
  const dismissError = vi.fn();
  const onOpenRecipe = vi.fn();
  const onBrowse = vi.fn();
  const onShopList = vi.fn();
  const onListDeleted = vi.fn();
  const state: MealPlanState = {
    status: options.status ?? (plan ? 'ready' : 'loading'),
    plan,
    groceryStatus: options.groceryStatus ?? 'none',
    archivedPlans: 0,
    error: options.error ?? null,
    unauthorized: false,
    selectedIds: new Set(plan?.entries.map((item) => item.recipeId) ?? []),
    count: plan?.entries.length ?? 0,
    scaleOf: (recipeId) => plan?.entries.find((item) => item.recipeId === recipeId)?.scale ?? null,
    toggle: vi.fn(),
    add,
    remove,
    setScale,
    move,
    reset: options.reset ?? vi.fn(async () => resetResult()),
    build: options.build ?? vi.fn(),
    refresh: vi.fn(async () => undefined),
    dismissError,
  };
  render(
    <MealPlanPage
      mealPlan={state}
      recipesById={new Map((options.recipes ?? []).map((item) => [item.id, item]))}
      recipesLoading={options.recipesLoading ?? false}
      onOpenRecipe={onOpenRecipe}
      onBrowse={onBrowse}
      onShopList={onShopList}
      onListDeleted={onListDeleted}
    />,
  );
  return {
    setScale,
    remove,
    move,
    add,
    dismissError,
    onOpenRecipe,
    onBrowse,
    onShopList,
    onListDeleted,
    build: state.build,
    reset: state.reset,
  };
}

const CHILI = recipe({ id: 'chili', name: 'Chili', book: 'Weeknight', image: 'photo 1', yield: { quantity: 10, unit: 'servings' } });
const TACOS = recipe({ id: 'tacos', name: 'Tacos', yield: { quantity: 10, unit: 'servings' } });
const SOUP = recipe({ id: 'soup', name: 'Soup' });

describe('MealPlanPage', () => {
  it('renders meals, servings, photos, and wires the stepper, remove, and reorder controls', async () => {
    const user = userEvent.setup({ delay: null });
    const plan = mealPlan([entry('chili', 1), entry('tacos', 1.5), entry('soup', 1)]);
    const { setScale, remove, move, onOpenRecipe } = renderPlan({
      plan,
      recipes: [CHILI, TACOS, SOUP],
    });

    expect(screen.getByRole('heading', { name: 'Meal Plan' })).toBeInTheDocument();
    expect(screen.getByText('3 meals · about 25 servings · 1 without a serving count')).toBeInTheDocument();
    expect(screen.getByText('Your next grocery batch — not tied to any dates.')).toBeInTheDocument();
    expect(screen.getByText('Weeknight')).toBeInTheDocument();
    expect(screen.getByText('10 servings')).toBeInTheDocument();
    expect(screen.getByText('15 servings')).toBeInTheDocument();
    expect(screen.getByText('1.5×')).toBeInTheDocument();
    expect(screen.queryByText('1×')).not.toBeInTheDocument();
    expect(screen.getByText('1 batch')).toBeInTheDocument();
    expect(screen.getByText('T')).toBeInTheDocument();
    expect(document.querySelector('img')).toHaveAttribute(
      'src',
      '/api/recipe-images/chili/min?v=photo%201',
    );

    await user.click(screen.getByRole('button', { name: 'Chili' }));
    expect(onOpenRecipe).toHaveBeenCalledWith(CHILI);

    await user.click(screen.getByRole('button', { name: 'More servings of Chili' }));
    expect(setScale).toHaveBeenCalledWith('chili', 1.1);
    await user.click(screen.getByRole('button', { name: 'Fewer servings of Chili' }));
    expect(setScale).toHaveBeenCalledWith('chili', 0.9);
    await user.click(screen.getByRole('button', { name: 'More servings of Soup' }));
    expect(setScale).toHaveBeenCalledWith('soup', 1.5);

    await user.click(screen.getByRole('button', { name: 'Remove Chili' }));
    expect(remove).toHaveBeenCalledWith('chili');

    expect(screen.getByRole('button', { name: 'Move Chili up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move Soup down' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Move Chili down' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Move Tacos up' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Move Chili down' }));
    expect(move).toHaveBeenCalledWith('chili', 1);
    await user.click(screen.getByRole('button', { name: 'Move Tacos up' }));
    expect(move).toHaveBeenCalledWith('tacos', -1);
  });

  it('shows an empty plan with a way back to Browse', async () => {
    const user = userEvent.setup({ delay: null });
    const { onBrowse } = renderPlan({ plan: mealPlan([]) });
    expect(screen.getByText('No meals in your plan yet')).toBeInTheDocument();
    expect(screen.getByText('Your next grocery batch — not tied to any dates.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear Meal Plan' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Build Grocery List' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Browse recipes' }));
    expect(onBrowse).toHaveBeenCalled();
  });

  it('shows a skeleton while a planned recipe is still loading', () => {
    renderPlan({
      plan: mealPlan([entry('gone')]),
      recipesLoading: true,
    });
    expect(screen.getByLabelText('Loading recipe')).toBeInTheDocument();
    expect(screen.queryByText('This recipe is no longer in Mealie')).not.toBeInTheDocument();
  });

  it('offers remove when a planned recipe is gone from Mealie', async () => {
    const user = userEvent.setup({ delay: null });
    const { remove } = renderPlan({ plan: mealPlan([entry('gone')]) });
    expect(screen.getByText('This recipe is no longer in Mealie')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(remove).toHaveBeenCalledWith('gone');
  });

  it('confirms a new grocery list inline, then shops it', async () => {
    const user = userEvent.setup({ delay: null });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const plan = mealPlan([entry('chili'), entry('tacos')]);
    let release: (value: GroceryListResponse) => void = () => undefined;
    const build = vi.fn(() => new Promise<GroceryListResponse>((resolve) => {
      release = resolve;
    }));
    const { onShopList } = renderPlan({ plan, recipes: [CHILI, TACOS], build });
    const prompt = `Create “${defaultListName()}” in Mealie from these 2 meals? Mealie combines matching ingredients.`;

    await user.click(screen.getByRole('button', { name: 'Build Grocery List' }));
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText(prompt)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(prompt)).not.toBeInTheDocument();
    expect(build).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Build Grocery List' }));
    await user.click(screen.getByRole('button', { name: 'Create list' }));
    expect(screen.getByText('Building your grocery list…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create list' })).toBeDisabled();
    expect(build).toHaveBeenCalledTimes(1);
    expect(build).toHaveBeenCalledWith('create');

    await act(async () => {
      release(groceryResult(plan));
    });
    await waitFor(() => expect(onShopList).toHaveBeenCalledWith({ id: 'list-1', name: 'Sunday shop' }));
    expect(screen.getByText('✓ Grocery list ready')).toBeInTheDocument();
    expect(screen.getByText('Sunday shop')).toBeInTheDocument();
  });

  it('shops the linked list when the grocery list is current', async () => {
    const user = userEvent.setup({ delay: null });
    const link: GroceryListLink = {
      listId: 'list-9',
      listName: 'Meal Plan — 2026-11-08',
      createdAt: '2026-11-08T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
      entries: [{ recipeId: 'chili', scale: 1 }],
    };
    const { onShopList } = renderPlan({
      plan: mealPlan([entry('chili')], link),
      recipes: [CHILI],
      groceryStatus: 'current',
    });
    expect(screen.getByText('✓ Grocery list ready')).toBeInTheDocument();
    expect(screen.getByText('Meal Plan — 2026-11-08')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Shop this list' }));
    expect(onShopList).toHaveBeenCalledWith({ id: 'list-9', name: 'Meal Plan — 2026-11-08' });
  });

  it('updates or replaces an outdated list, and drops update when that list is gone', async () => {
    const user = userEvent.setup({ delay: null });
    const link: GroceryListLink = {
      listId: 'list-9',
      listName: 'Sunday shop',
      createdAt: '2026-11-08T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
      entries: [{ recipeId: 'chili', scale: 1 }],
    };
    const plan = mealPlan([entry('chili', 2)], link);
    const build = vi.fn(async () => groceryResult(plan));
    const first = renderPlan({ plan, recipes: [CHILI], groceryStatus: 'outdated', build });
    expect(screen.getByText('Your plan changed after you built “Sunday shop”.')).toBeInTheDocument();
    expect(screen.getByText(/leaves anything else on it alone/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Update that list' }));
    await user.click(screen.getByRole('button', { name: 'Create a new list' }));
    expect(build).toHaveBeenNthCalledWith(1, 'update');
    expect(build).toHaveBeenNthCalledWith(2, 'create');
    expect(first.onShopList).toHaveBeenCalled();

    const gone = vi.fn(async (mode: 'create' | 'update') => {
      if (mode === 'update') {
        throw new ClientError('grocery_list_gone', 'The grocery list for this plan was deleted in Mealie.', 404);
      }
      return groceryResult(plan);
    });
    renderPlan({ plan, recipes: [CHILI], groceryStatus: 'outdated', build: gone });
    await user.click(screen.getAllByRole('button', { name: 'Update that list' })[1]);
    expect(await screen.findByRole('alert')).toHaveTextContent('The grocery list for this plan was deleted in Mealie.');
    expect(screen.getAllByRole('button', { name: 'Update that list' })).toHaveLength(1);
    await user.click(screen.getAllByRole('button', { name: 'Create a new list' })[1]);
    expect(gone).toHaveBeenLastCalledWith('create');
  });

  it('confirms before clearing a plan with no list and shows a reset failure', async () => {
    const user = userEvent.setup({ delay: null });
    const plan = mealPlan([entry('chili'), entry('tacos')]);
    const reset = vi.fn(async () => resetResult());
    const first = renderPlan({ plan, recipes: [CHILI, TACOS], reset });
    await user.click(screen.getByRole('button', { name: 'Clear Meal Plan' }));
    expect(screen.getByText('This empties your Meal Plan.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(reset).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Clear Meal Plan' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear Meal Plan' }));
    await user.click(screen.getByRole('button', { name: 'Clear Meal Plan' }));
    expect(reset).toHaveBeenCalledTimes(1);
    expect(reset).toHaveBeenCalledWith();
    expect(first.onListDeleted).not.toHaveBeenCalled();

    cleanup();
    const failing = vi.fn(async () => {
      throw new ClientError('mealie_unavailable', 'Mealie is unavailable right now.', 503);
    });
    renderPlan({ plan, recipes: [CHILI, TACOS], reset: failing });
    await user.click(screen.getByRole('button', { name: 'Clear Meal Plan' }));
    await user.click(screen.getAllByRole('button', { name: 'Clear Meal Plan' })[0]);
    expect(await screen.findByRole('alert')).toHaveTextContent('Mealie is unavailable right now.');
    expect(screen.getByRole('button', { name: 'Chili' })).toBeInTheDocument();
    expect(screen.getByText('This empties your Meal Plan.')).toBeInTheDocument();
  });

  it('deletes the linked list or keeps it, and reports the deleted id', async () => {
    const user = userEvent.setup({ delay: null });
    const link: GroceryListLink = {
      listId: 'list-9',
      listName: 'Sunday shop',
      createdAt: '2026-11-08T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
      entries: [{ recipeId: 'chili', scale: 1 }],
    };
    const plan = mealPlan([entry('chili'), entry('tacos')], link);
    let release: (value: ResetPlanResponse) => void = () => undefined;
    const reset = vi.fn(
      () => new Promise<ResetPlanResponse>((resolve) => {
        release = resolve;
      }),
    );
    const view = renderPlan({ plan, recipes: [CHILI, TACOS], groceryStatus: 'current', reset });
    await user.click(screen.getByRole('button', { name: 'Clear Meal Plan' }));
    expect(screen.getByText('This empties your Meal Plan and deletes “Sunday shop” from Mealie, including anything you added to that list by hand.')).toBeInTheDocument();
    const clearBoth = screen.getByRole('button', { name: 'Clear plan and list' });
    expect(clearBoth).toHaveClass('mp-danger');
    await user.click(clearBoth);
    expect(reset).toHaveBeenCalledWith({ deleteGroceryList: true });
    expect(clearBoth).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Keep the list' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    await act(async () => {
      release(resetResult({ id: 'list-9', name: 'Sunday shop' }));
    });
    expect(view.onListDeleted).toHaveBeenCalledWith('list-9');
    expect(screen.queryByText(/deletes “Sunday shop”/)).not.toBeInTheDocument();

    cleanup();
    const keep = vi.fn(async () => resetResult());
    const kept = renderPlan({ plan, recipes: [CHILI, TACOS], groceryStatus: 'outdated', reset: keep });
    await user.click(screen.getByRole('button', { name: 'Clear Meal Plan' }));
    await user.click(screen.getByRole('button', { name: 'Keep the list' }));
    expect(keep).toHaveBeenCalledWith();
    expect(kept.onListDeleted).not.toHaveBeenCalled();

    cleanup();
    const failing = vi.fn(async () => {
      throw new ClientError('mealie_unavailable', 'Mealie is unavailable right now.', 503);
    });
    const failed = renderPlan({ plan, recipes: [CHILI, TACOS], groceryStatus: 'current', reset: failing });
    await user.click(screen.getByRole('button', { name: 'Clear Meal Plan' }));
    await user.click(screen.getByRole('button', { name: 'Clear plan and list' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Mealie is unavailable right now.');
    expect(screen.getByRole('button', { name: 'Chili' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear plan and list' })).toBeEnabled();
    expect(failed.onListDeleted).not.toHaveBeenCalled();
  });

  it('shows a dismissible mutation error and a loading line', async () => {
    const user = userEvent.setup({ delay: null });
    const { dismissError } = renderPlan({
      plan: mealPlan([entry('chili')]),
      recipes: [CHILI],
      error: 'The companion server hit an unexpected error.',
    });
    expect(screen.getByRole('alert')).toHaveTextContent('unexpected error');
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(dismissError).toHaveBeenCalled();

    renderPlan({ plan: null, status: 'loading' });
    expect(screen.getByText('Loading your meal plan…')).toBeInTheDocument();
  });

  it('undoes a removal by re-adding the meal at its previous scale', async () => {
    const user = userEvent.setup({ delay: null });
    const { remove, add } = renderPlan({
      plan: mealPlan([entry('chili', 1), entry('tacos', 1.5)]),
      recipes: [CHILI, TACOS],
    });
    await user.click(screen.getByRole('button', { name: 'Remove Tacos' }));
    expect(remove).toHaveBeenCalledWith('tacos');
    const status = screen.getByRole('status', { name: /Removed Tacos/ });
    expect(status).toHaveTextContent('Removed Tacos.');
    await user.click(screen.getByRole('button', { name: 'Undo' }));
    expect(add).toHaveBeenCalledWith('tacos', 1.5, 1);
    expect(screen.queryByRole('status', { name: /Removed Tacos/ })).not.toBeInTheDocument();
  });

  it('hides the removal undo after six seconds', () => {
    vi.useFakeTimers();
    try {
      renderPlan({ plan: mealPlan([entry('chili', 1.2)]), recipes: [CHILI] });
      fireEvent.click(screen.getByRole('button', { name: 'Remove Chili' }));
      expect(screen.getByRole('status', { name: /Removed Chili/ })).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(5999);
      });
      expect(screen.getByRole('status', { name: /Removed Chili/ })).toBeInTheDocument();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(screen.queryByRole('status', { name: /Removed Chili/ })).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders each grocery status in the sticky bar', async () => {
    const user = userEvent.setup({ delay: null });
    const link: GroceryListLink = {
      listId: 'list-9',
      listName: 'Meal Plan — 2026-11-08',
      createdAt: '2026-11-08T00:00:00.000Z',
      updatedAt: '2026-11-08T00:00:00.000Z',
      entries: [{ recipeId: 'chili', scale: 1 }],
    };

    renderPlan({ plan: mealPlan([entry('chili'), entry('tacos')]), recipes: [CHILI, TACOS] });
    let bar = screen.getByRole('region', { name: 'Grocery list' });
    expect(bar).toHaveClass('mp-grocery');
    expect(bar).toHaveTextContent('Build Grocery List');
    expect(bar).not.toHaveTextContent('Clear Meal Plan');
    expect(screen.getByRole('button', { name: 'Clear Meal Plan' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Build Grocery List' }));
    bar = screen.getByRole('region', { name: 'Grocery list' });
    expect(bar).toHaveTextContent(`Create “${defaultListName()}”`);
    expect(bar).toHaveTextContent('Create list');
    cleanup();

    renderPlan({
      plan: mealPlan([entry('chili')], link),
      recipes: [CHILI],
      groceryStatus: 'current',
    });
    bar = screen.getByRole('region', { name: 'Grocery list' });
    expect(bar).toHaveTextContent('✓ Grocery list ready');
    expect(bar).toHaveTextContent(link.listName);
    expect(bar).toHaveTextContent('Shop this list');
    cleanup();

    renderPlan({
      plan: mealPlan([entry('chili', 2)], link),
      recipes: [CHILI],
      groceryStatus: 'outdated',
    });
    bar = screen.getByRole('region', { name: 'Grocery list' });
    expect(bar).toHaveTextContent('Your plan changed after you built “Meal Plan — 2026-11-08”.');
    expect(bar).toHaveTextContent('leaves anything else on it alone');
    expect(bar).toHaveTextContent('Update that list');
    expect(bar).toHaveTextContent('Create a new list');
  });
});
