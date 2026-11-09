import type { RecipeNutritionSummary, RecipeSummary, RecipeYield } from '../../shared/types.ts';
import { formatQuantity } from './ingredients.ts';

export function formatScale(scale: number): string {
  const rounded = Math.round(scale * 1000) / 1000;
  return String(rounded);
}

function trimNumber(value: number): string {
  const whole = Math.round(value);
  if (Math.abs(value - whole) < 0.05) return String(whole);
  return String(Math.round(value * 10) / 10);
}

export function formatPerServing(nutrition: RecipeNutritionSummary | undefined): string | null {
  if (!nutrition || nutrition.basis !== 'per serving') return null;
  const parts: string[] = [];
  if (typeof nutrition.calories === 'number') parts.push(`${trimNumber(nutrition.calories)} cal`);
  if (typeof nutrition.proteinGrams === 'number') parts.push(`${trimNumber(nutrition.proteinGrams)} g protein`);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatCardMeta(recipe: RecipeSummary): string | null {
  const parts: string[] = [];
  if (recipe.timeText) parts.push(recipe.timeText);
  else if (typeof recipe.totalMinutes === 'number') parts.push(`${recipe.totalMinutes} min`);
  const nutrition = formatPerServing(recipe.nutrition);
  if (nutrition) parts.push(nutrition);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatYield(info: RecipeYield, scale: number): string {
  const factor = scale > 0 ? scale : 1;
  const amount = formatQuantity(info.quantity * factor, true);
  const base = `${amount} ${info.unit}`;
  if (factor === 1) return base;
  return `${base} (${formatScale(factor)}×)`;
}

export function planScale(scale: number | null): number {
  if (scale == null || !Number.isFinite(scale) || scale <= 0) return 1;
  return scale;
}

export function sourceLine(recipe: { book?: string; section?: string }): string | null {
  const parts = [recipe.book, recipe.section].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(' · ') : null;
}
