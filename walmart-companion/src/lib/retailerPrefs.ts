import type { Retailer, ShoppingItem } from '../../shared/types.ts';
import { isRetailer, retailerOf, type BrowserSession } from './shoppingSession.ts';

/** Remembered stores, shared by every list and session. Never sent to the server. */
export const RETAILER_PREFS_KEY = 'walmart-companion:v1:retailers';

export type RetailerPref = {
  retailer: Retailer;
  /** Item name when saved, so the stored entry is readable. */
  name: string;
  updatedAt: string;
};

export type RetailerPrefs = Record<string, RetailerPref>;

export function normalizeName(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Lookup keys, most specific first: the Mealie food, then the item name. */
export function preferenceKeys(item: ShoppingItem): string[] {
  const keys: string[] = [];
  if (item.foodId) keys.push(`food:${item.foodId}`);
  const name = item.nameSource === 'fallback' ? '' : normalizeName(item.name);
  if (name) keys.push(`name:${name}`);
  return keys;
}

export function canRemember(item: ShoppingItem): boolean {
  return preferenceKeys(item).length > 0;
}

function matchedKey(prefs: RetailerPrefs, item: ShoppingItem): string | undefined {
  return preferenceKeys(item).find((key) => Object.hasOwn(prefs, key));
}

export function rememberedRetailer(prefs: RetailerPrefs, item: ShoppingItem): Retailer | undefined {
  const key = matchedKey(prefs, item);
  return key === undefined ? undefined : prefs[key]?.retailer;
}

export function effectiveRetailer(session: BrowserSession, prefs: RetailerPrefs, item: ShoppingItem): Retailer {
  return retailerOf(session, item.id, rememberedRetailer(prefs, item));
}

/** Saves under the most specific key, so a food-linked item does not overwrite a name entry. */
export function rememberRetailer(
  prefs: RetailerPrefs,
  item: ShoppingItem,
  retailer: Retailer,
  now: string,
): RetailerPrefs {
  const key = preferenceKeys(item)[0];
  if (key === undefined) return prefs;
  return { ...prefs, [key]: { retailer, name: item.name, updatedAt: now } };
}

/** Removes the entry that currently applies to the item. */
export function forgetRetailer(prefs: RetailerPrefs, item: ShoppingItem): RetailerPrefs {
  const key = matchedKey(prefs, item);
  if (key === undefined) return prefs;
  const next = { ...prefs };
  delete next[key];
  return next;
}

export function parseRetailerPrefs(value: unknown): RetailerPrefs {
  const prefs: RetailerPrefs = {};
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return prefs;
  const { version, byKey } = value as { version?: unknown; byKey?: unknown };
  if (version !== 1 || typeof byKey !== 'object' || byKey === null || Array.isArray(byKey)) return prefs;
  for (const [key, entry] of Object.entries(byKey)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { retailer, name, updatedAt } = entry as Record<string, unknown>;
    if (!isRetailer(retailer)) continue;
    prefs[key] = {
      retailer,
      name: typeof name === 'string' ? name : '',
      updatedAt: typeof updatedAt === 'string' ? updatedAt : '',
    };
  }
  return prefs;
}

export function loadRetailerPrefs(): RetailerPrefs {
  try {
    const raw = localStorage.getItem(RETAILER_PREFS_KEY);
    if (raw === null) return {};
    return parseRetailerPrefs(JSON.parse(raw) as unknown);
  } catch {
    return {};
  }
}

export function saveRetailerPrefs(prefs: RetailerPrefs): void {
  try {
    localStorage.setItem(RETAILER_PREFS_KEY, JSON.stringify({ version: 1, byKey: prefs }));
  } catch {
    // Private mode or a full quota. The in-memory preferences still apply.
  }
}
