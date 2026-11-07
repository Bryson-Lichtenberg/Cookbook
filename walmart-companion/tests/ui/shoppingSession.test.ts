import type { ShoppingItem, ShoppingItemsResponse } from '../../shared/types.ts';
import {
  applyMerge,
  applyStatus,
  clearSearchOverride,
  createSession,
  enterReview,
  finishPending,
  goBack,
  jumpTo,
  markSearched,
  searchPhrase,
  setSearchOverride,
} from '../../src/lib/shoppingSession.ts';

const NOW = '2026-11-07T08:00:00.000Z';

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

describe('shopping session transitions', () => {
  const apples = item('a', 'apples');
  const bread = item('b', 'bread');
  const carrots = item('c', 'carrots');

  it('advances to the next pending item, wraps, and opens the summary when none remain', () => {
    let session = sessionWith([apples, bread, carrots]);
    session = jumpTo(session, 'b', '2026-11-07T08:01:00.000Z');
    session = applyStatus(session, 'b', 'got-it', '2026-11-07T08:02:00.000Z');
    expect(session.activeItemId).toBe('c');
    expect(session.statuses.b?.status).toBe('got-it');
    expect(session.view).toBe('shop');

    session = applyStatus(session, 'c', 'got-it', '2026-11-07T08:03:00.000Z');
    expect(session.activeItemId).toBe('a');
    expect(session.statuses.c?.status).toBe('got-it');

    session = applyStatus(session, 'a', 'skipped', '2026-11-07T08:04:00.000Z');
    expect(session.view).toBe('summary');
    expect(session.statuses.a?.status).toBe('skipped');
    expect(session.statuses.b?.status).toBe('got-it');
    expect(session.statuses.c?.status).toBe('got-it');
  });

  it('moves back in list order and wraps to the last item', () => {
    let session = sessionWith([apples, bread, carrots]);
    session = goBack(session, '2026-11-07T08:01:00.000Z');
    expect(session.activeItemId).toBe('c');
    session = goBack(session, '2026-11-07T08:02:00.000Z');
    expect(session.activeItemId).toBe('b');
  });

  it('jumps without changing statuses', () => {
    let session = sessionWith([apples, bread, carrots]);
    session = applyStatus(session, 'a', 'got-it', '2026-11-07T08:01:00.000Z');
    session = jumpTo(session, 'a', '2026-11-07T08:02:00.000Z');
    expect(session.activeItemId).toBe('a');
    expect(session.statuses.a?.status).toBe('got-it');
    expect(session.statuses.b?.status).toBe('pending');
    expect(session.view).toBe('shop');
  });

  it('keeps got-it statuses while reviewing skipped items', () => {
    let session = sessionWith([apples, bread, carrots]);
    session = applyStatus(session, 'a', 'got-it', '2026-11-07T08:01:00.000Z');
    session = applyStatus(session, 'b', 'skipped', '2026-11-07T08:02:00.000Z');
    session = applyStatus(session, 'c', 'skipped', '2026-11-07T08:03:00.000Z');
    expect(session.view).toBe('summary');

    const review = enterReview(session, '2026-11-07T08:04:00.000Z');
    expect(review).not.toBeNull();
    session = review ?? session;
    expect(session.view).toBe('review');
    expect(session.activeItemId).toBe('b');

    session = applyStatus(session, 'b', 'skipped', '2026-11-07T08:05:00.000Z');
    expect(session.activeItemId).toBe('c');
    expect(session.statuses.b?.status).toBe('skipped');
    expect(session.statuses.a?.status).toBe('got-it');

    session = applyStatus(session, 'c', 'got-it', '2026-11-07T08:06:00.000Z');
    expect(session.view).toBe('review');
    expect(session.activeItemId).toBe('b');
    expect(session.statuses.a?.status).toBe('got-it');
    expect(session.statuses.c?.status).toBe('got-it');

    session = applyStatus(session, 'b', 'got-it', '2026-11-07T08:07:00.000Z');
    expect(session.view).toBe('summary');
    expect(session.statuses.a?.status).toBe('got-it');
    expect(session.statuses.b?.status).toBe('got-it');
  });

  it('sends finish pending to the first pending item', () => {
    let session = sessionWith([apples, bread, carrots]);
    session = applyStatus(session, 'a', 'got-it', '2026-11-07T08:01:00.000Z');
    session = { ...session, view: 'summary' };
    session = finishPending(session, '2026-11-07T08:02:00.000Z');
    expect(session.view).toBe('shop');
    expect(session.activeItemId).toBe('b');
    expect(session.statuses.a?.status).toBe('got-it');
  });

  it('stores a search override and a search tap without touching the snapshot or status', () => {
    const session = sessionWith([apples]);
    const edited = setSearchOverride(session, 'a', 'green apples', '2026-11-07T08:01:00.000Z');
    expect(edited.items).toBe(session.items);
    expect(edited.items[0]).toEqual(session.items[0]);
    expect(edited.statuses.a?.searchOverride).toBe('green apples');
    expect(edited.statuses.a?.status).toBe('pending');

    const searched = markSearched(edited, 'a', '2026-11-07T08:02:00.000Z');
    expect(searched.statuses.a?.status).toBe('pending');
    expect(searched.statuses.a?.lastSearchedAt).toBe('2026-11-07T08:02:00.000Z');
    expect(searched.items).toBe(session.items);

    const reset = clearSearchOverride(searched, 'a', '2026-11-07T08:03:00.000Z');
    expect(reset.statuses.a?.searchOverride).toBeUndefined();
    expect(reset.statuses.a?.status).toBe('pending');
    expect(reset.statuses.a?.lastSearchedAt).toBe('2026-11-07T08:02:00.000Z');
  });
});

describe('default search phrase', () => {
  it('uses food names as-is and strips a quantity prefix only from free-text names', () => {
    const food = item('a', '2% milk');
    const freeText = item('b', '2 lbs ground beef', { nameSource: 'note' });
    const session = sessionWith([food, freeText]);
    expect(searchPhrase(session, food)).toBe('2% milk');
    expect(searchPhrase(session, freeText)).toBe('ground beef');
    const edited = setSearchOverride(session, 'b', '93% lean ground beef', NOW);
    expect(searchPhrase(edited, freeText)).toBe('93% lean ground beef');
  });
});

describe('merge by stable id', () => {
  it('keeps statuses across a reorder, flags changes, and moves removed items', () => {
    const apples = item('a', 'apples');
    const bread = item('b', 'bread');
    const carrots = item('c', 'carrots', { quantityText: '2 lb', note: 'organic' });
    let session = sessionWith([apples, bread, carrots]);
    session = applyStatus(session, 'a', 'got-it', '2026-11-07T08:01:00.000Z');
    session = applyStatus(session, 'b', 'skipped', '2026-11-07T08:02:00.000Z');
    session = setSearchOverride(session, 'a', 'honeycrisp', '2026-11-07T08:03:00.000Z');
    expect(session.activeItemId).toBe('c');

    const fresh: ShoppingItemsResponse = {
      listId: 'list-1',
      listName: 'Groceries',
      fetchedAt: '2026-11-08T00:00:00.000Z',
      items: [
        item('c', 'carrots', { quantityText: '2 lb', note: 'organic' }),
        item('a', 'apples', { quantityText: '3 lb' }),
        item('d', 'dill'),
      ],
    };
    const merged = applyMerge(session, fresh, '2026-11-08T00:00:00.000Z');

    expect(merged.items.map((entry) => entry.id)).toEqual(['c', 'a', 'd']);
    expect(merged.statuses.c?.status).toBe('pending');
    expect(merged.statuses.a?.status).toBe('got-it');
    expect(merged.statuses.a?.searchOverride).toBe('honeycrisp');
    expect(merged.statuses.d?.status).toBe('pending');
    expect(merged.statuses.b).toBeUndefined();
    expect(merged.removedItems.map((entry) => entry.id)).toEqual(['b']);
    expect(merged.removedItems[0]?.name).toBe('bread');
    expect(merged.changedItemIds).toEqual(['a']);
    expect(merged.activeItemId).toBe('c');
    expect(merged.fetchedAt).toBe('2026-11-08T00:00:00.000Z');
  });
});
