import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { RecipeDetail as RecipeDetailData } from '../../shared/types.ts';
import { RecipeDetail } from '../../src/browse/RecipeDetail.tsx';

const detail: RecipeDetailData = {
  id: 'id-1',
  slug: 'chicken-tacos',
  name: 'Chicken Tacos',
  image: 'img-1',
  book: 'Stealth Health',
  section: 'Meals',
  tags: [],
  tools: ['Slow Cooker'],
  yield: { quantity: 10, unit: 'servings' },
  totalMinutes: 45,
  timeText: '45 min',
  nutrition: { basis: 'unknown', calories: 515, proteinGrams: 47 },
  facets: [],
  foods: ['chicken'],
  createdAt: '2026-01-01T00:00:00.000Z',
  ingredients: [
    {
      section: 'Sauce',
      quantity: 1,
      unit: { name: 'cup', pluralName: 'cups', useAbbreviation: false, fraction: true },
      food: 'onion',
      foodPlural: 'onions',
      note: 'diced',
      display: '1 cup onion, diced',
    },
  ],
  steps: [{ section: 'Cook', text: 'Simmer the chicken.' }],
  notes: [
    { title: 'Timing', text: 'Header cook time 45 minutes' },
    { title: 'Source notes', text: 'Page 12' },
    { title: 'Import review', text: 'Check the salt.' },
    { title: 'Tip', text: 'Serve warm.' },
  ],
  nutritionDetail: {
    basis: 'unknown',
    rawText: '515 calories',
    values: [
      { label: 'Calories', value: '515' },
      { label: 'Protein', value: '47 g' },
    ],
  },
  mealieUrl: 'https://mealie.example/g/home/r/chicken-tacos',
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('RecipeDetail', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ recipe: detail })));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('switches tabs, scales plan quantities, and adds or removes the recipe', async () => {
    const user = userEvent.setup({ delay: null });
    const onToggle = vi.fn();
    const view = render(
      <RecipeDetail slug="chicken-tacos" inPlan scale={1.5} onToggle={onToggle} onClose={vi.fn()} />,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Chicken Tacos' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByText('Stealth Health · Meals')).toBeInTheDocument();
    expect(screen.getByText('15 servings (1.5×)')).toBeInTheDocument();
    expect(screen.getByText('Quantities for your plan: 1.5× the recipe')).toBeInTheDocument();
    expect(screen.getByText('1½ cups')).toBeInTheDocument();
    expect(screen.getByText('onions, diced')).toBeInTheDocument();
    expect(screen.getByText('Review before cooking')).toBeInTheDocument();
    expect(screen.getByText('Sauce')).toBeInTheDocument();
    expect(screen.queryByText(/cal/)).not.toBeInTheDocument();

    const image = dialog.querySelector('img');
    expect(image).toHaveAttribute('src', '/api/recipe-images/id-1/original?v=img-1');
    expect(image).toHaveAttribute('alt', '');
    expect(image).toHaveAttribute('loading', 'lazy');
    expect(image).toHaveAttribute('decoding', 'async');

    await user.click(screen.getByRole('tab', { name: 'Instructions' }));
    expect(screen.getByText('Simmer the chicken.')).toBeInTheDocument();
    expect(screen.getByText('Header cook time 45 minutes')).toBeInTheDocument();
    expect(screen.getByText('Page 12')).toBeInTheDocument();
    expect(screen.getByText('Serve warm.')).toBeInTheDocument();
    expect(screen.queryByText('Review before cooking')).not.toBeInTheDocument();

    const toolsTab = screen.getByRole('tab', { name: 'Tools' });
    expect(toolsTab).toHaveTextContent('Tools');
    await user.click(toolsTab);
    expect(screen.getByRole('tabpanel', { name: 'Tools' })).toHaveTextContent('Slow Cooker');

    await user.click(screen.getByRole('tab', { name: 'Nutrition' }));
    expect(
      screen.getByText(
        "The cookbook doesn't say whether these are per serving or per recipe, so this recipe is left out of calorie and protein filters.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('rowheader', { name: 'Protein' })).toBeInTheDocument();
    expect(screen.getByText('As printed: 515 calories')).toBeInTheDocument();

    const inPlanButton = screen.getByRole('button', { name: 'Remove from Meal Plan' });
    expect(inPlanButton).toHaveTextContent('✓ In Meal Plan');
    expect(inPlanButton).toHaveClass('rb-plan-btn-in');
    await user.click(inPlanButton);
    expect(onToggle).toHaveBeenCalledWith(expect.objectContaining({ id: 'id-1', slug: 'chicken-tacos' }));

    view.rerender(
      <RecipeDetail slug="chicken-tacos" inPlan={false} scale={1} onToggle={onToggle} onClose={vi.fn()} />,
    );
    expect(screen.queryByText('✓ In Meal Plan')).not.toBeInTheDocument();
    expect(screen.queryByText(/Quantities for your plan/)).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Ingredients' }));
    expect(screen.getByText('1 cup')).toBeInTheDocument();
    expect(screen.getByText('onion, diced')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Add to Meal Plan' }));
    expect(onToggle).toHaveBeenCalledTimes(2);

    const link = screen.getByRole('link', { name: 'Open in Mealie' });
    expect(link).toHaveTextContent('Mealie ↗');
    expect(link).toHaveAttribute('href', 'https://mealie.example/g/home/r/chicken-tacos');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('omits the Mealie link when the recipe has no mealie url', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({ recipe: { ...detail, mealieUrl: undefined } })));
    render(<RecipeDetail slug="chicken-tacos" inPlan={false} scale={null} onToggle={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByRole('tab', { name: 'Ingredients' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open in Mealie' })).not.toBeInTheDocument();
  });

  it('closes from Back and Escape, and retries a failed recipe', async () => {
    const user = userEvent.setup({ delay: null });
    const onClose = vi.fn();
    const view = render(
      <RecipeDetail slug="chicken-tacos" inPlan={false} scale={null} onToggle={vi.fn()} onClose={onClose} />,
    );
    await screen.findByRole('heading', { level: 2, name: 'Chicken Tacos' });
    await user.click(screen.getByRole('button', { name: 'Back' }));
    expect(onClose).toHaveBeenCalledOnce();

    view.rerender(
      <RecipeDetail slug="chicken-tacos" inPlan={false} scale={null} onToggle={vi.fn()} onClose={onClose} />,
    );
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalledTimes(2);

    let calls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          return json({ error: 'recipe_not_found', message: 'That recipe is no longer in Mealie.' }, 404);
        }
        return json({ recipe: detail });
      }),
    );
    view.rerender(
      <RecipeDetail slug="missing-tacos" inPlan={false} scale={null} onToggle={vi.fn()} onClose={onClose} />,
    );
    expect(await screen.findByText('That recipe is no longer in Mealie.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('tab', { name: 'Ingredients' })).toBeInTheDocument();
  });
});
