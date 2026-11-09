import type { IngredientUnit, RecipeIngredientLine } from '../../shared/types.ts';

const FRACTIONS: readonly { value: number; glyph: string }[] = [
  { value: 1 / 2, glyph: '½' },
  { value: 1 / 3, glyph: '⅓' },
  { value: 2 / 3, glyph: '⅔' },
  { value: 1 / 4, glyph: '¼' },
  { value: 3 / 4, glyph: '¾' },
  { value: 1 / 8, glyph: '⅛' },
  { value: 3 / 8, glyph: '⅜' },
  { value: 5 / 8, glyph: '⅝' },
  { value: 7 / 8, glyph: '⅞' },
];

export type IngredientAmount = {
  amount: string;
  text: string;
};

export type SectionGroup<T> = {
  section?: string;
  lines: T[];
};

export function formatQuantity(value: number, fraction: boolean): string {
  if (!Number.isFinite(value)) return '';
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(value);
  if (absolute >= 10) return sign + String(Math.round(absolute));
  if (fraction) {
    const whole = Math.floor(absolute + 1e-8);
    const part = absolute - whole;
    let best: { distance: number; glyph: string } | null = null;
    for (const entry of FRACTIONS) {
      const distance = Math.abs(part - entry.value);
      if (distance <= 0.02 && (best === null || distance < best.distance)) {
        best = { distance, glyph: entry.glyph };
      }
    }
    if (best) {
      const body = whole > 0 ? `${whole}${best.glyph}` : best.glyph;
      return sign + body;
    }
  }
  const rounded = Math.round((absolute + Number.EPSILON) * 100) / 100;
  return sign + String(rounded);
}

function unitText(unit: IngredientUnit | undefined, amount: number): string {
  if (!unit) return '';
  if (unit.useAbbreviation && unit.abbreviation) return unit.abbreviation;
  if (amount !== 1 && unit.pluralName) return unit.pluralName;
  return unit.name;
}

function foodText(line: RecipeIngredientLine, amount: number): string {
  if (!line.food) return '';
  if (amount !== 1 && line.foodPlural) return line.foodPlural;
  return line.food;
}

function joinAmount(quantity: number, unit: IngredientUnit | undefined): string {
  const shown = formatQuantity(quantity, unit?.fraction ?? false);
  const unitLabel = unitText(unit, quantity);
  return unitLabel ? `${shown} ${unitLabel}` : shown;
}

export function formatIngredient(line: RecipeIngredientLine, scale: number): IngredientAmount {
  const quantity = typeof line.quantity === 'number' && line.quantity > 0 ? line.quantity : undefined;
  if (!line.food && (scale === 1 || quantity == null)) {
    return { amount: '', text: line.display };
  }

  const scaled = quantity == null ? undefined : quantity * scale;
  const amount = scaled == null ? unitText(line.unit, 1) : joinAmount(scaled, line.unit);
  const food = foodText(line, scaled ?? 1);
  const note = line.note?.trim();
  let text = '';
  if (food && note) text = `${food}, ${note}`;
  else if (food) text = food;
  else if (note) text = note;
  else text = line.display;
  return { amount, text };
}

export function groupBySection<T extends { section?: string }>(lines: readonly T[]): SectionGroup<T>[] {
  const groups: SectionGroup<T>[] = [];
  for (const line of lines) {
    const section = line.section?.trim() ? line.section.trim() : undefined;
    const last = groups[groups.length - 1];
    if (last && last.section === section) last.lines.push(line);
    else groups.push({ section, lines: [line] });
  }
  return groups;
}
