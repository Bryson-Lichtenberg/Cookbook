import type { NameSource, ShoppingItem } from '../shared/types.ts';

type Draft = {
  item: ShoppingItem;
  position: number;
};

export function mapShoppingItems(
  rawItems: readonly unknown[],
  listId: string,
  recipeNamesById: ReadonlyMap<string, string>,
  log?: (line: string) => void,
): ShoppingItem[] {
  const drafts: Draft[] = [];
  let skipped = 0;
  for (const raw of rawItems) {
    const mapped = mapOne(raw, listId, recipeNamesById);
    if (!mapped) {
      skipped += 1;
      continue;
    }
    drafts.push(mapped);
  }
  if (skipped > 0) {
    log?.(`skipped ${skipped} shopping item(s) missing id`);
  }
  drafts.sort(compareDrafts);
  return drafts.map((draft) => draft.item);
}

function mapOne(
  raw: unknown,
  listId: string,
  recipeNamesById: ReadonlyMap<string, string>,
): Draft | null {
  if (!isRecord(raw) || typeof raw.id !== 'string' || raw.id.trim() === '') return null;

  const food = textField(isRecord(raw.food) ? raw.food.name : undefined);
  const note = textField(raw.note);
  const displaySource = typeof raw.display === 'string' ? raw.display : '';
  const displayName = nameFromDisplay(displaySource, raw.unit);
  const rawDisplay = displaySource.trim();

  let name: string;
  let nameSource: NameSource;
  if (food) {
    name = food;
    nameSource = 'food';
  } else if (note) {
    name = note;
    nameSource = 'note';
  } else if (displayName) {
    name = displayName;
    nameSource = 'display';
  } else {
    name = 'Unnamed item';
    nameSource = 'fallback';
  }

  const item: ShoppingItem = {
    id: raw.id.trim(),
    listId,
    name,
    nameSource,
    quantityText: quantityText(raw.quantity, raw.unit),
    checkedInMealie: raw.checked === true,
    searchTerm: name,
  };
  const foodId = nameSource === 'food' && isRecord(raw.food) ? textField(raw.food.id) : '';
  if (foodId) item.foodId = foodId;
  if (note && nameSource !== 'note') item.note = note;
  const label = textField(isRecord(raw.label) ? raw.label.name : undefined);
  if (label) item.label = label;
  const recipeNames = resolveRecipeNames(raw.recipeReferences, recipeNamesById);
  if (recipeNames) item.recipeNames = recipeNames;
  if (rawDisplay) item.rawDisplay = rawDisplay;

  const position = typeof raw.position === 'number' && Number.isFinite(raw.position) ? raw.position : 0;
  return { item, position };
}

function quantityText(quantity: unknown, unit: unknown): string {
  const qty = typeof quantity === 'number' && Number.isFinite(quantity) ? quantity : null;
  const unitLabel = unitLabelFor(unit, qty);
  if (qty === null) return unitLabel;
  // Mealie stores a recipe ingredient's null quantity (e.g. a printed range kept in the note) as 0.
  if (qty <= 0) return '';
  const formatted = formatQuantity(qty);
  if (!formatted) return unitLabel;
  return unitLabel ? `${formatted} ${unitLabel}` : formatted;
}

function unitLabelFor(unit: unknown, qty: number | null): string {
  if (!isRecord(unit)) return '';
  const plural = qty !== null && qty !== 1;
  const abbreviation = textField(unit.abbreviation);
  const pluralAbbreviation = textField(unit.pluralAbbreviation);
  const name = textField(unit.name);
  const pluralName = textField(unit.pluralName);
  if (unit.useAbbreviation === true) {
    if (plural && pluralAbbreviation) return pluralAbbreviation;
    if (abbreviation) return abbreviation;
  }
  if (plural && pluralName) return pluralName;
  return name;
}

function formatQuantity(quantity: number): string {
  const rounded = Math.round(quantity * 1000) / 1000;
  if (Object.is(rounded, -0)) return '0';
  const text = String(rounded);
  if (!/[eE]/.test(text)) return text;
  return rounded.toFixed(3).replace(/\.?0+$/, '');
}

function nameFromDisplay(display: string, unit: unknown): string {
  const collapsed = collapse(display);
  if (!collapsed) return '';
  let rest = collapse(collapsed.replace(/^\d+(?:\.\d+)?(?=\s|$)\s*/, ''));
  if (rest === collapsed || !isRecord(unit)) return rest;
  const unitWords = [unit.name, unit.pluralName, unit.abbreviation, unit.pluralAbbreviation]
    .map(textField)
    .filter((word) => word !== '')
    .sort((a, b) => b.length - a.length);
  const lower = rest.toLowerCase();
  for (const word of unitWords) {
    const prefix = word.toLowerCase();
    if (lower.startsWith(prefix) && /^\s/.test(rest.slice(prefix.length))) {
      rest = collapse(rest.slice(prefix.length));
      break;
    }
  }
  return rest;
}

function resolveRecipeNames(refs: unknown, recipeNamesById: ReadonlyMap<string, string>): string[] | undefined {
  if (!Array.isArray(refs)) return undefined;
  const names: string[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    if (!isRecord(ref) || typeof ref.recipeId !== 'string') continue;
    const name = recipeNamesById.get(ref.recipeId);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names.length > 0 ? names : undefined;
}

function textField(value: unknown): string {
  return typeof value === 'string' ? collapse(value) : '';
}

function collapse(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function compareDrafts(a: Draft, b: Draft): number {
  const checkedDelta = Number(a.item.checkedInMealie === true) - Number(b.item.checkedInMealie === true);
  if (checkedDelta !== 0) return checkedDelta;
  if (a.position !== b.position) return a.position - b.position;
  const labelDelta = Number(!a.item.label) - Number(!b.item.label);
  if (labelDelta !== 0) return labelDelta;
  if (a.item.label && b.item.label) {
    const byLabel = a.item.label.localeCompare(b.item.label, 'en', { sensitivity: 'base' });
    if (byLabel !== 0) return byLabel;
  }
  const byName = a.item.name.localeCompare(b.item.name, 'en', { sensitivity: 'base' });
  if (byName !== 0) return byName;
  if (a.item.id < b.item.id) return -1;
  if (a.item.id > b.item.id) return 1;
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
