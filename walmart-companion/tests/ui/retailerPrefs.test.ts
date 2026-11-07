import type { ShoppingItem } from '../../shared/types.ts';
import {
  canRemember,
  effectiveRetailer,
  forgetRetailer,
  loadRetailerPrefs,
  normalizeName,
  preferenceKeys,
  RETAILER_PREFS_KEY,
  rememberedRetailer,
  rememberRetailer,
  saveRetailerPrefs,
} from '../../src/lib/retailerPrefs.ts';
import { createSession, setRetailer } from '../../src/lib/shoppingSession.ts';

const NOW = '2026-11-07T08:00:00.000Z';

function item(id: string, name: string, extra: Partial<ShoppingItem> = {}): ShoppingItem {
  return { id, listId: 'list-1', name, nameSource: 'food', quantityText: '1', searchTerm: name, ...extra };
}

describe('retailer preference keys', () => {
  it('prefers the Mealie food id and falls back to a normalized name', () => {
    expect(preferenceKeys(item('a', 'Ground  Beef ', { foodId: 'f-1' }))).toEqual(['food:f-1', 'name:ground beef']);
    expect(preferenceKeys(item('b', 'Paper Towels', { nameSource: 'note' }))).toEqual(['name:paper towels']);
    expect(normalizeName('  JALAPEÑO\tPeppers ')).toBe('jalapeño peppers');
    const unnamed = item('c', 'Unnamed item', { nameSource: 'fallback' });
    expect(preferenceKeys(unnamed)).toEqual([]);
    expect(canRemember(unnamed)).toBe(false);
  });

  it('applies a food preference to the same food on any item, and names to unlinked items', () => {
    let prefs = rememberRetailer({}, item('a', 'ground beef', { foodId: 'f-1' }), 'samsclub', NOW);
    expect(Object.keys(prefs)).toEqual(['food:f-1']);
    expect(rememberedRetailer(prefs, item('other-list-item', 'ground beef', { foodId: 'f-1' }))).toBe('samsclub');
    expect(rememberedRetailer(prefs, item('x', 'lean ground beef', { foodId: 'f-1' }))).toBe('samsclub');
    expect(rememberedRetailer(prefs, item('y', 'ground beef', { nameSource: 'note' }))).toBeUndefined();

    prefs = rememberRetailer(prefs, item('z', 'Rice', { nameSource: 'note' }), 'samsclub', NOW);
    expect(prefs['name:rice']?.retailer).toBe('samsclub');
    expect(rememberedRetailer(prefs, item('r', 'rice', { foodId: 'f-rice' }))).toBe('samsclub');

    const tomatoes = item('t', 'tomatoes', { foodId: 'f-t' });
    expect(rememberedRetailer(prefs, tomatoes)).toBeUndefined();
    expect(effectiveRetailer(createSession({
      listId: 'list-1', listName: 'G', source: 'mealie', items: [tomatoes], fetchedAt: NOW, now: NOW,
    }), prefs, tomatoes)).toBe('walmart');
  });

  it('forgets only the entry that applies', () => {
    const beef = item('a', 'ground beef', { foodId: 'f-1' });
    let prefs = rememberRetailer({}, beef, 'samsclub', NOW);
    prefs = rememberRetailer(prefs, item('n', 'ground beef', { nameSource: 'note' }), 'walmart', NOW);
    expect(rememberedRetailer(prefs, beef)).toBe('samsclub');
    prefs = forgetRetailer(prefs, beef);
    expect(prefs['food:f-1']).toBeUndefined();
    expect(rememberedRetailer(prefs, beef)).toBe('walmart');
    expect(forgetRetailer({}, beef)).toEqual({});
  });

  it('keeps a session store choice ahead of the remembered one', () => {
    const beef = item('a', 'ground beef', { foodId: 'f-1' });
    const prefs = rememberRetailer({}, beef, 'samsclub', NOW);
    let session = createSession({ listId: 'list-1', listName: 'G', source: 'mealie', items: [beef], fetchedAt: NOW, now: NOW });
    expect(effectiveRetailer(session, prefs, beef)).toBe('samsclub');
    session = setRetailer(session, 'a', 'walmart', NOW);
    expect(effectiveRetailer(session, prefs, beef)).toBe('walmart');
    expect(rememberedRetailer(prefs, beef)).toBe('samsclub');
  });
});

describe('retailer preference storage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('round-trips under its own key, separate from sessions', () => {
    const prefs = rememberRetailer({}, item('a', 'ground beef', { foodId: 'f-1' }), 'samsclub', NOW);
    saveRetailerPrefs(prefs);
    expect(Object.keys(localStorage)).toEqual([RETAILER_PREFS_KEY]);
    expect(RETAILER_PREFS_KEY).toBe('walmart-companion:v1:retailers');
    expect(loadRetailerPrefs()).toEqual(prefs);
  });

  it('ignores corrupt data, unknown versions, and unknown stores', () => {
    expect(loadRetailerPrefs()).toEqual({});
    localStorage.setItem(RETAILER_PREFS_KEY, '{');
    expect(loadRetailerPrefs()).toEqual({});
    localStorage.setItem(RETAILER_PREFS_KEY, JSON.stringify({ version: 2, byKey: { 'food:a': { retailer: 'samsclub' } } }));
    expect(loadRetailerPrefs()).toEqual({});
    localStorage.setItem(RETAILER_PREFS_KEY, JSON.stringify({
      version: 1,
      byKey: { 'food:a': { retailer: 'costco' }, 'food:b': { retailer: 'samsclub', name: 'rice', updatedAt: NOW } },
    }));
    expect(loadRetailerPrefs()).toEqual({ 'food:b': { retailer: 'samsclub', name: 'rice', updatedAt: NOW } });
  });
});
