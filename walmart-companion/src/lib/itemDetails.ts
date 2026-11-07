import type { ShoppingItem } from '../../shared/types.ts';

function collapse(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** True when Mealie's raw display adds something beyond the name or "quantity name". */
export function showsRawDisplay(item: Pick<ShoppingItem, 'name' | 'quantityText' | 'rawDisplay'>): boolean {
  const raw = collapse(item.rawDisplay ?? '');
  if (raw === '') return false;
  const name = collapse(item.name);
  if (raw === name) return false;
  const quantity = collapse(item.quantityText);
  if (quantity !== '' && raw === collapse(`${quantity} ${item.name}`)) return false;
  return true;
}
