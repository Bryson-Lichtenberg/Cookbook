import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RecipeFacet, RecipeSummary } from '../../shared/types.ts';
import { BrowsePage } from '../../src/browse/BrowsePage.tsx';
import { PlanCta } from '../../src/browse/PlanCta.tsx';
import type { RecipeIndexState } from '../../src/browse/useRecipeIndex.ts';

function facet(group: RecipeFacet['group'], value: string, inferred = false): RecipeFacet {
  return { group, value, inferred };
}

function recipe(partial: Partial<RecipeSummary> & Pick<RecipeSummary, 'id' | 'name'>): RecipeSummary {
  return {
    slug: partial.slug ?? partial.id,
    tags: [],
    tools: [],
    facets: [],
    foods: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...partial,
  };
}

function indexFor(recipes: RecipeSummary[], extra: Partial<RecipeIndexState> = {}): RecipeIndexState {
  return {
    status: 'ready',
    recipes,
    byId: new Map(recipes.map((item) => [item.id, item])),
    bySlug: new Map(recipes.map((item) => [item.slug, item])),
    error: null,
    unauthorized: false,
    stale: false,
    fetchedAt: '2026-11-08T00:00:00.000Z',
    refresh: vi.fn(async () => {}),
    ...extra,
  };
}

const chili = recipe({
  id: 'chili',
  name: 'Chili',
  image: 'chili-photo',
  book: 'Stealth Health',
  timeText: '30 min',
  createdAt: '2026-11-01T00:00:00.000Z',
  foods: ['chicken'],
  nutrition: { basis: 'per serving', calories: 515, proteinGrams: 47 },
  facets: [facet('meal', 'Main'), facet('method', 'Slow Cooker'), facet('method', 'Oven', true)],
});

const salmon = recipe({
  id: 'salmon',
  name: 'Salmon Bowl',
  image: 'salmon-photo',
  book: 'Fit Foodie',
  createdAt: '2026-10-01T00:00:00.000Z',
  foods: ['salmon'],
  facets: [facet('meal', 'Breakfast')],
});

const vanilla = recipe({
  id: 'vanilla',
  name: 'Vanilla Soft Serve',
  book: 'Creami Cravings',
  createdAt: '2026-09-01T00:00:00.000Z',
  facets: [facet('meal', 'Dessert')],
});

const lasagna = recipe({
  id: 'lasagna',
  name: 'Whole Lasagna',
  book: 'MEAL PREPPED',
  createdAt: '2026-08-01T00:00:00.000Z',
  nutrition: { basis: 'per recipe', calories: 2400, proteinGrams: 120 },
});

const catalog = [chili, salmon, vanilla, lasagna];

function renderPage(recipes = catalog, extra: Partial<RecipeIndexState> = {}) {
  const onToggle = vi.fn();
  const onOpenRecipe = vi.fn();
  const view = render(
    <BrowsePage
      index={indexFor(recipes, extra)}
      selectedIds={new Set()}
      onToggle={onToggle}
      onOpenRecipe={onOpenRecipe}
    />,
  );
  return { ...view, onToggle, onOpenRecipe };
}

describe('BrowsePage', () => {
  it('renders shelves, the catalog grid, nutrition, and a photo placeholder', () => {
    renderPage();
    expect(screen.getByRole('heading', { name: 'Recently added' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Discover' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'All recipes (4)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Slow cooker' })).toHaveAttribute('aria-pressed', 'false');

    const chiliCard = screen.getAllByRole('button', { name: 'Chili' })[0]?.closest('article');
    expect(chiliCard).toHaveTextContent('30 min · 515 cal · 47 g protein');
    expect(chiliCard).toHaveTextContent('Stealth Health');
    expect(chiliCard?.querySelector('img')).toHaveAttribute('src', '/api/recipe-images/chili/min?v=chili-photo');
    expect(chiliCard?.querySelector('img')).toHaveAttribute('alt', '');
    expect(chiliCard?.querySelector('img')).toHaveAttribute('loading', 'lazy');

    const vanillaCard = screen.getAllByRole('button', { name: 'Vanilla Soft Serve' })[0]?.closest('article');
    expect(vanillaCard?.querySelector('img')).toBeNull();
    expect(vanillaCard).toHaveTextContent('Creami Cravings');

    const lasagnaCard = screen.getAllByRole('button', { name: 'Whole Lasagna' })[0]?.closest('article');
    expect(lasagnaCard).not.toHaveTextContent('cal');
  });

  it('narrows on search, toggles a quick chip, and clears an empty result', async () => {
    const user = userEvent.setup({ delay: null });
    renderPage();

    await user.type(screen.getByRole('searchbox', { name: 'Search recipes or ingredients' }), 'salmon');
    expect(screen.getByRole('heading', { name: '1 recipe' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Sort' })).toBeInTheDocument();
    expect(screen.queryByText('Sort results')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Salmon Bowl' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Recently added' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Chili' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByRole('heading', { name: 'Recently added' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Slow cooker' }));
    expect(screen.getByRole('button', { name: 'Slow cooker' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Chili' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Salmon Bowl' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Slow cooker' }));
    await user.type(screen.getByRole('searchbox', { name: 'Search recipes or ingredients' }), 'zzzz-nope');
    expect(screen.getByText('No recipes match.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('heading', { name: 'All recipes (4)' })).toBeInTheDocument();
  });

  it('opens the inline filter panel and reflects meal-plan selection', async () => {
    const user = userEvent.setup({ delay: null });
    const { onToggle, onOpenRecipe, rerender } = renderPage();

    await user.click(screen.getByRole('button', { name: 'Filters' }));
    expect(screen.getByRole('button', { name: 'Filters' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('group', { name: 'Meal type' })).toBeInTheDocument();
    expect(screen.getByText('≈ inferred from the instructions')).toBeInTheDocument();
    expect(screen.getByText('Only recipes with per-serving nutrition')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('≈ inferred from the instructions')).not.toBeInTheDocument();

    const add = screen.getAllByRole('button', { name: 'Add Chili to meal plan' })[0];
    expect(add).toHaveAttribute('aria-pressed', 'false');
    await user.click(add!);
    expect(onToggle).toHaveBeenCalledWith(expect.objectContaining({ id: 'chili', name: 'Chili' }));
    expect(onOpenRecipe).not.toHaveBeenCalled();

    rerender(
      <BrowsePage
        index={indexFor(catalog)}
        selectedIds={new Set(['chili'])}
        onToggle={onToggle}
        onOpenRecipe={onOpenRecipe}
      />,
    );
    const remove = screen.getAllByRole('button', { name: 'Remove Chili from meal plan' })[0];
    expect(remove).toHaveAttribute('aria-pressed', 'true');
    expect(remove?.closest('article')).toHaveClass('rb-card-selected');

    await user.click(screen.getAllByRole('button', { name: 'Chili' })[0]!);
    expect(onOpenRecipe).toHaveBeenCalledWith(expect.objectContaining({ id: 'chili' }));
  });

  it('shows more catalog cards when IntersectionObserver is unavailable', async () => {
    const user = userEvent.setup({ delay: null });
    const recipes = Array.from({ length: 30 }, (_, index) =>
      recipe({
        id: `bowl-${index + 1}`,
        name: `Bowl ${String(index + 1).padStart(2, '0')}`,
        image: 'pic',
      }),
    );
    renderPage(recipes);
    await user.type(screen.getByRole('searchbox', { name: 'Search recipes or ingredients' }), 'bowl');
    expect(screen.getByRole('heading', { name: '30 recipes' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Bowl 25' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show more' }));
    expect(screen.getByRole('button', { name: 'Bowl 25' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bowl 30' })).toBeInTheDocument();
  });

  it('shows a stale notice, a loading skeleton, and retries a failed load', async () => {
    const user = userEvent.setup({ delay: null });
    const { rerender } = renderPage(catalog, { stale: true });
    expect(screen.getByText('Mealie is offline — showing saved recipes')).toBeInTheDocument();

    rerender(
      <BrowsePage
        index={indexFor([], { status: 'loading' })}
        selectedIds={new Set()}
        onToggle={vi.fn()}
        onOpenRecipe={vi.fn()}
      />,
    );
    expect(screen.getByText('Loading recipes')).toBeInTheDocument();

    const refresh = vi.fn(async () => {});
    rerender(
      <BrowsePage
        index={indexFor([], { status: 'error', error: 'Mealie is unavailable right now.', refresh })}
        selectedIds={new Set()}
        onToggle={vi.fn()}
        onOpenRecipe={vi.fn()}
      />,
    );
    expect(screen.getByText('Mealie is unavailable right now.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe('PlanCta', () => {
  it('hides at zero and opens the plan from the pill', async () => {
    const user = userEvent.setup({ delay: null });
    const onOpen = vi.fn();
    const { rerender } = render(<PlanCta count={0} onOpen={onOpen} />);
    expect(screen.queryByRole('button', { name: /View plan/ })).not.toBeInTheDocument();

    rerender(<PlanCta count={1} onOpen={onOpen} />);
    expect(screen.getByRole('button', { name: '1 meal selected · View plan' })).toHaveClass('rb-plan-cta');

    rerender(<PlanCta count={2} onOpen={onOpen} />);
    await user.click(screen.getByRole('button', { name: '2 meals selected · View plan' }));
    expect(onOpen).toHaveBeenCalledOnce();
  });
});
