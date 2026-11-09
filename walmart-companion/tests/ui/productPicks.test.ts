import type { ProductPick, ShoppingItem } from '../../shared/types.ts';
import { CART_LINK_MAX_ITEMS, walmartAddToCartUrls } from '../../shared/productLinks.ts';
import {
  indexPicks,
  pickFor,
  pickLabel,
  pickSaveKey,
  quickAddCandidates,
  quickAddChunks,
  quickAddLinkLabel,
} from '../../src/lib/productPicks.ts';
import type { RetailerPrefs } from '../../src/lib/retailerPrefs.ts';
import {
  applyMerge,
  applyStatus,
  createSession,
  markAddedToCart,
  markSearched,
  parseBrowserSession,
  setRetailer,
} from '../../src/lib/shoppingSession.ts';
import { loadSession, saveSession } from '../../src/lib/storage.ts';

const NOW = '2026-11-08T22:00:00.000Z';

function item(id: string, name: string, extra: Partial<ShoppingItem> = {}): ShoppingItem {
  return {
    id,
    listId: 'list-1',
    name,
    nameSource: 'food',
    quantityText: '1',
    searchTerm: name,
    ...extra,
  };
}

function pick(extra: Partial<ProductPick> & Pick<ProductPick, 'key' | 'retailer' | 'productId'>): ProductPick {
  return {
    productName: extra.productName ?? 'Saved product',
    productUrl: extra.productUrl ?? `https://www.${extra.retailer === 'samsclub' ? 'samsclub' : 'walmart'}.com/ip/${extra.productId}`,
    quantity: extra.quantity ?? 1,
    itemName: extra.itemName ?? 'item',
    updatedAt: extra.updatedAt ?? NOW,
    ...extra,
  };
}

function sessionWith(items: ShoppingItem[]) {
  return createSession({
    listId: 'list-1',
    listName: 'Groceries',
    source: 'mealie',
    items,
    fetchedAt: NOW,
    now: NOW,
  });
}

describe('product pick lookup', () => {
  const milk = item('milk', 'whole milk', { foodId: 'food-milk' });
  const loose = item('loose', 'whole milk');
  const foodPick = pick({ key: 'food:food-milk', retailer: 'walmart', productId: '10450114', productName: 'Great Value' });
  const namePick = pick({ key: 'name:whole milk', retailer: 'walmart', productId: '222222', productName: 'Store brand' });
  const samsPick = pick({ key: 'food:food-milk', retailer: 'samsclub', productId: '980123', productName: '' });
  const index = indexPicks([namePick, samsPick, foodPick]);

  it('prefers the food key, keeps stores separate, and names a pick without a slug', () => {
    expect(pickFor(index, milk, 'walmart')).toBe(foodPick);
    expect(pickFor(index, milk, 'samsclub')).toBe(samsPick);
    expect(pickFor(index, loose, 'walmart')).toBe(namePick);
    expect(pickFor(index, loose, 'samsclub')).toBeUndefined();
    expect(pickSaveKey(milk)).toBe('food:food-milk');
    expect(pickSaveKey(loose)).toBe('name:whole milk');
    expect(pickSaveKey(item('x', 'something', { nameSource: 'fallback' }))).toBeUndefined();
    expect(pickLabel(foodPick)).toBe('Great Value');
    expect(pickLabel(samsPick)).toBe("Sam's Club item 980123");
    expect(pickLabel({ ...foodPick, productName: '  ' })).toBe('Walmart item 10450114');
  });
});

describe('quick-add candidates', () => {
  const milk = item('milk', 'whole milk', { foodId: 'food-milk' });
  const eggs = item('eggs', 'eggs', { foodId: 'food-eggs' });
  const bread = item('bread', 'bread', { foodId: 'food-bread' });
  const yogurt = item('yogurt', 'yogurt', { foodId: 'food-yogurt' });
  const cheese = item('cheese', 'cheese', { foodId: 'food-cheese' });
  const butter = item('butter', 'butter', { foodId: 'food-butter' });

  const picks = indexPicks([
    pick({ key: 'food:food-milk', retailer: 'walmart', productId: '10450114', quantity: 2 }),
    pick({ key: 'food:food-eggs', retailer: 'walmart', productId: '555555' }),
    pick({ key: 'food:food-bread', retailer: 'walmart', productId: '333333' }),
    pick({ key: 'food:food-yogurt', retailer: 'walmart', productId: '444444' }),
    pick({ key: 'food:food-yogurt', retailer: 'samsclub', productId: '980123' }),
    pick({ key: 'food:food-butter', retailer: 'walmart', productId: '666666' }),
  ]);

  it('keeps pending Walmart items in list order and follows the effective store', () => {
    let session = sessionWith([butter, milk, eggs, bread, yogurt, cheese]);
    session = applyStatus(session, 'eggs', 'got-it', NOW);
    session = applyStatus(session, 'bread', 'skipped', NOW);
    session = setRetailer(session, 'yogurt', 'samsclub', NOW);
    const prefs: RetailerPrefs = {
      'food:food-milk': { retailer: 'samsclub', name: 'whole milk', updatedAt: NOW },
    };
    session = setRetailer(session, 'milk', 'walmart', NOW);

    const candidates = quickAddCandidates(session, prefs, picks);
    expect(candidates.map((candidate) => candidate.item.id)).toEqual(['butter', 'milk']);
    expect(quickAddCandidates(session, {
      'food:food-butter': { retailer: 'samsclub', name: 'butter', updatedAt: NOW },
    }, picks).map((candidate) => candidate.item.id)).toEqual(['milk']);
  });

  it('splits add-to-cart links at 25 items', () => {
    const items = Array.from({ length: CART_LINK_MAX_ITEMS + 1 }, (_, index) => (
      item(`id-${index}`, `item ${index}`, { foodId: `food-${index}` })
    ));
    const stored = items.map((entry, index) => pick({
      key: `food:${entry.foodId}`,
      retailer: 'walmart' as const,
      productId: String(100000 + index),
      quantity: 1,
    }));
    const candidates = quickAddCandidates(sessionWith(items), {}, indexPicks(stored));
    const chunks = quickAddChunks(candidates);
    expect(chunks).toHaveLength(2);
    expect(chunks[0]?.itemIds).toHaveLength(CART_LINK_MAX_ITEMS);
    expect(chunks[1]?.itemIds).toEqual(['id-25']);
    expect(chunks[0]?.url).toBe(walmartAddToCartUrls(
      candidates.slice(0, CART_LINK_MAX_ITEMS).map((candidate) => ({
        productId: candidate.pick.productId,
        quantity: candidate.pick.quantity,
      })),
    )[0]);
    expect(chunks[1]?.url).toBe('https://affil.walmart.com/cart/addToCart?items=100025|1');
    expect(quickAddLinkLabel(0, 25, 2)).toBe('Add items 1–25 to Walmart cart');
    expect(quickAddLinkLabel(1, 1, 2)).toBe('Add items 26–26 to Walmart cart');
    expect(quickAddLinkLabel(0, 2, 1)).toBe('Add 2 to Walmart cart');
    expect(quickAddChunks([])).toEqual([]);
  });
});

describe('markAddedToCart', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('marks Got it with a timestamp, advances, and opens the summary for the last pending item', () => {
    const apples = item('a', 'apples');
    const bread = item('b', 'bread');
    const carrots = item('c', 'carrots');
    let session = sessionWith([apples, bread, carrots]);
    session = setRetailer(session, 'a', 'samsclub', NOW);
    session = markSearched(session, 'a', NOW);

    session = markAddedToCart(session, ['a'], '2026-11-08T22:01:00.000Z');
    expect(session.view).toBe('shop');
    expect(session.activeItemId).toBe('b');
    expect(session.statuses.a).toMatchObject({
      status: 'got-it',
      retailer: 'samsclub',
      lastSearchedAt: NOW,
      addedToCartAt: '2026-11-08T22:01:00.000Z',
    });
    expect(session.statuses.b?.status).toBe('pending');

    session = applyStatus(session, 'b', 'skipped', '2026-11-08T22:02:00.000Z');
    session = markAddedToCart(session, ['c'], '2026-11-08T22:03:00.000Z');
    expect(session.view).toBe('summary');
    expect(session.statuses.b?.status).toBe('skipped');
    expect(session.statuses.c).toMatchObject({ status: 'got-it', addedToCartAt: '2026-11-08T22:03:00.000Z' });
    expect(session.statuses.a?.addedToCartAt).toBe('2026-11-08T22:01:00.000Z');
  });

  it('keeps addedToCartAt through storage and a merge', () => {
    let session = sessionWith([item('a', 'apples', { quantityText: '1 lb' }), item('b', 'bread')]);
    session = markAddedToCart(session, ['a', 'b'], NOW);
    expect(session.view).toBe('summary');
    saveSession(session);
    const loaded = loadSession('list-1');
    expect(loaded?.statuses.a?.addedToCartAt).toBe(NOW);
    expect(loaded?.statuses.b).toMatchObject({ status: 'got-it', addedToCartAt: NOW });
    expect(parseBrowserSession(JSON.parse(JSON.stringify(session)))).toEqual(session);

    const merged = applyMerge(session, {
      listId: 'list-1',
      listName: 'Groceries',
      fetchedAt: '2026-11-09T00:00:00.000Z',
      items: [item('a', 'apples', { quantityText: '2 lb' }), item('b', 'bread')],
    }, '2026-11-09T00:00:00.000Z');
    expect(merged.statuses.a).toMatchObject({ status: 'pending', addedToCartAt: NOW });
    expect(merged.statuses.b).toMatchObject({ status: 'got-it', addedToCartAt: NOW });
  });
});
