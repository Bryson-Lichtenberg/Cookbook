import type { MealPlanEntry, RecipeSummary, RecipeYield } from '../../shared/types.ts';

const MIN_SCALE = 0.1;
const MAX_SCALE = 50;
const MIN_BATCH = 0.5;

function roundScale(scale: number): number {
  const rounded = Math.round(scale * 1000) / 1000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function clamp(value: number, min: number, max: number): number {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function singularUnit(unit: string): string {
  if (unit.length > 1 && unit.endsWith('s') && !unit.endsWith('ss')) return unit.slice(0, -1);
  return unit;
}

function scaledAmount(quantity: number, scale: number): number {
  return Math.round(scale * quantity);
}

export function portionsFor(
  recipeYield: RecipeYield | undefined,
  scale: number,
): { amount: number | null; label: string } {
  if (!recipeYield || !Number.isFinite(recipeYield.quantity) || recipeYield.quantity <= 0) {
    const amountText = roundScale(scale);
    const text = Number.isInteger(amountText) ? String(amountText) : String(amountText);
    return { amount: null, label: amountText === 1 ? '1 batch' : `${text} batches` };
  }
  const amount = scaledAmount(recipeYield.quantity, scale);
  const unit = amount === 1 ? singularUnit(recipeYield.unit) : recipeYield.unit;
  return { amount, label: `${amount} ${unit}` };
}

export function stepScale(recipeYield: RecipeYield | undefined, scale: number, dir: -1 | 1): number {
  const current = Number.isFinite(scale) ? scale : 1;
  if (!recipeYield || !Number.isFinite(recipeYield.quantity) || recipeYield.quantity <= 0) {
    return clamp(roundScale(current + dir * 0.5), MIN_BATCH, MAX_SCALE);
  }
  const portions = scaledAmount(recipeYield.quantity, current);
  const nextPortions = Math.max(1, portions + dir);
  return clamp(roundScale(nextPortions / recipeYield.quantity), MIN_SCALE, MAX_SCALE);
}

export function planTotals(
  entries: readonly Pick<MealPlanEntry, 'recipeId' | 'scale'>[],
  recipesById: ReadonlyMap<string, RecipeSummary>,
): { meals: number; servings: number; unknown: number } {
  let servings = 0;
  let unknown = 0;
  for (const entry of entries) {
    const recipeYield = recipesById.get(entry.recipeId)?.yield;
    if (recipeYield && recipeYield.unit === 'servings' && recipeYield.quantity > 0) {
      servings += scaledAmount(recipeYield.quantity, entry.scale);
    } else {
      unknown += 1;
    }
  }
  return { meals: entries.length, servings, unknown };
}

export function defaultListName(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `Meal Plan — ${year}-${month}-${day}`;
}
