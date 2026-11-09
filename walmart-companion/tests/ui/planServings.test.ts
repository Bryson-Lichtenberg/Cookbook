import type { MealPlanEntry, RecipeSummary } from '../../shared/types.ts';
import { defaultListName, planTotals, portionsFor, stepScale } from '../../src/plan/servings.ts';

function recipe(id: string, yieldQuantity?: number, unit = 'servings'): RecipeSummary {
  return {
    id,
    slug: id,
    name: id,
    tags: [],
    tools: [],
    facets: [],
    foods: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    ...(yieldQuantity === undefined ? {} : { yield: { quantity: yieldQuantity, unit } }),
  };
}

describe('portionsFor', () => {
  it('names a servings yield, a custom yield, and batches when a recipe has no yield', () => {
    expect(portionsFor({ quantity: 10, unit: 'servings' }, 1)).toEqual({ amount: 10, label: '10 servings' });
    expect(portionsFor({ quantity: 6, unit: 'donuts' }, 1.5)).toEqual({ amount: 9, label: '9 donuts' });
    expect(portionsFor({ quantity: 4, unit: 'servings' }, 0.25)).toEqual({ amount: 1, label: '1 serving' });
    expect(portionsFor(undefined, 1)).toEqual({ amount: null, label: '1 batch' });
    expect(portionsFor(undefined, 1.5)).toEqual({ amount: null, label: '1.5 batches' });
    expect(portionsFor(undefined, 2)).toEqual({ amount: null, label: '2 batches' });
  });
});

describe('stepScale', () => {
  it('steps one yield unit, stays inside 0.1–50, and will not go under one portion', () => {
    expect(stepScale({ quantity: 10, unit: 'servings' }, 1, 1)).toBe(1.1);
    expect(stepScale({ quantity: 10, unit: 'servings' }, 1, -1)).toBe(0.9);
    expect(stepScale({ quantity: 6, unit: 'donuts' }, 1.5, 1)).toBeCloseTo(1.667, 3);
    expect(stepScale({ quantity: 6, unit: 'donuts' }, 1.5, -1)).toBeCloseTo(1.333, 3);
    expect(stepScale({ quantity: 10, unit: 'servings' }, 0.1, -1)).toBe(0.1);
    expect(stepScale({ quantity: 1, unit: 'servings' }, 50, 1)).toBe(50);
    expect(stepScale({ quantity: 4, unit: 'servings' }, 0.25, -1)).toBe(0.25);
  });

  it('steps half a batch when the recipe has no yield, and stops at half a batch', () => {
    expect(stepScale(undefined, 1, 1)).toBe(1.5);
    expect(stepScale(undefined, 1, -1)).toBe(0.5);
    expect(stepScale(undefined, 0.5, -1)).toBe(0.5);
    expect(stepScale(undefined, 50, 1)).toBe(50);
    expect(stepScale(undefined, 0.5, 1)).toBe(1);
  });
});

describe('planTotals', () => {
  it('counts meals and sums only servings yields', () => {
    const entries: Pick<MealPlanEntry, 'recipeId' | 'scale'>[] = [
      { recipeId: 'chili', scale: 2 },
      { recipeId: 'tacos', scale: 1.5 },
      { recipeId: 'donuts', scale: 1 },
      { recipeId: 'missing', scale: 1 },
    ];
    const recipes = new Map<string, RecipeSummary>([
      ['chili', recipe('chili', 10)],
      ['tacos', recipe('tacos', 10)],
      ['donuts', recipe('donuts', 6, 'donuts')],
    ]);
    expect(planTotals(entries, recipes)).toEqual({ meals: 4, servings: 35, unknown: 2 });
    expect(planTotals([], recipes)).toEqual({ meals: 0, servings: 0, unknown: 0 });
  });
});

describe('defaultListName', () => {
  it('uses the local calendar date and an em dash', () => {
    expect(defaultListName(new Date(2026, 10, 8, 23, 30))).toBe('Meal Plan — 2026-11-08');
    expect(defaultListName(new Date(2026, 0, 5, 0, 30))).toBe('Meal Plan — 2026-01-05');
    expect(defaultListName(new Date(2026, 10, 8)).includes('\u2014')).toBe(true);
  });
});
