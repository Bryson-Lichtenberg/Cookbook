import type { ProductPick, Retailer, ShoppingItem } from '../../shared/types.ts';
import { CART_LINK_MAX_ITEMS, walmartAddToCartUrls, type CartEntry } from '../../shared/productLinks.ts';
import { preferenceKeys, effectiveRetailer, type RetailerPrefs } from './retailerPrefs.ts';
import { retailerName } from './retailers.ts';
import { statusOf, type BrowserSession } from './shoppingSession.ts';

export type PickIndex = ReadonlyMap<string, ProductPick>;

export type QuickAddCandidate = {
  item: ShoppingItem;
  pick: ProductPick;
};

export type QuickAddChunk = {
  url: string;
  itemIds: string[];
};

function indexKey(retailer: Retailer, key: string): string {
  return `${retailer}|${key}`;
}

export function indexPicks(picks: readonly ProductPick[]): PickIndex {
  const index = new Map<string, ProductPick>();
  for (const pick of picks) index.set(indexKey(pick.retailer, pick.key), pick);
  return index;
}

/** First remembered product for this item and store, food key before name key. */
export function pickFor(index: PickIndex, item: ShoppingItem, retailer: Retailer): ProductPick | undefined {
  for (const key of preferenceKeys(item)) {
    const pick = index.get(indexKey(retailer, key));
    if (pick) return pick;
  }
  return undefined;
}

/** Key a new pick is saved under: the most specific preference key. */
export function pickSaveKey(item: ShoppingItem): string | undefined {
  return preferenceKeys(item)[0];
}

export function pickLabel(pick: ProductPick): string {
  const name = pick.productName.trim();
  if (name !== '') return name;
  return `${retailerName(pick.retailer)} item ${pick.productId}`;
}

/** Pending Walmart items that already have a remembered Walmart product, in list order. */
export function quickAddCandidates(
  session: BrowserSession,
  prefs: RetailerPrefs,
  index: PickIndex,
): QuickAddCandidate[] {
  const candidates: QuickAddCandidate[] = [];
  for (const item of session.items) {
    if (statusOf(session, item.id) !== 'pending') continue;
    if (effectiveRetailer(session, prefs, item) !== 'walmart') continue;
    const pick = pickFor(index, item, 'walmart');
    if (!pick) continue;
    candidates.push({ item, pick });
  }
  return candidates;
}

/** One add-to-cart link per `CART_LINK_MAX_ITEMS` candidates. */
export function quickAddChunks(candidates: readonly QuickAddCandidate[]): QuickAddChunk[] {
  const chunks: QuickAddChunk[] = [];
  for (let start = 0; start < candidates.length; start += CART_LINK_MAX_ITEMS) {
    const group = candidates.slice(start, start + CART_LINK_MAX_ITEMS);
    const entries: CartEntry[] = group.map((candidate) => ({
      productId: candidate.pick.productId,
      quantity: candidate.pick.quantity,
    }));
    const url = walmartAddToCartUrls(entries)[0];
    if (url === undefined) continue;
    chunks.push({ url, itemIds: group.map((candidate) => candidate.item.id) });
  }
  return chunks;
}

export function quickAddLinkLabel(chunkIndex: number, count: number, chunkCount: number): string {
  if (chunkCount === 1) return `Add ${count} to Walmart cart`;
  const start = chunkIndex * CART_LINK_MAX_ITEMS + 1;
  const end = start + count - 1;
  return `Add items ${start}–${end} to Walmart cart`;
}

export function quickAddHeading(count: number): string {
  if (count === 1) return '1 item has a remembered Walmart product.';
  return `${count} items have a remembered Walmart product.`;
}
