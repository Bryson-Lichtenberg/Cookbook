import type { ShoppingItem } from '../../shared/types.ts';
import { applyMerge, applyStatus, createSession, markSearched, setSearchOverride } from '../../src/lib/shoppingSession.ts';
import { deleteSession, LAST_LIST_KEY, loadSession, saveSession, sessionStorageKey } from '../../src/lib/storage.ts';

const item = (id: string, name: string): ShoppingItem => ({
  id,
  listId: 'list-9',
  name,
  nameSource: 'food',
  quantityText: '1',
  searchTerm: name,
  note: 'fuji',
  label: 'Fruit',
  recipeNames: ['Pie'],
  rawDisplay: `3 ${name}`,
});

describe('session storage', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('uses the versioned keys', () => {
    expect(LAST_LIST_KEY).toBe('walmart-companion:v1:last');
    expect(sessionStorageKey('demo')).toBe('walmart-companion:v1:session:demo');
  });

  it('round-trips a session', () => {
    let session = createSession({
      listId: 'list-9',
      listName: 'Pantry',
      source: 'mealie',
      items: [item('a', 'apples'), item('b', 'bread')],
      fetchedAt: '2026-11-01T00:00:00.000Z',
      now: '2026-11-01T00:00:00.000Z',
    });
    session = setSearchOverride(session, 'a', 'fuji apples', '2026-11-01T00:01:00.000Z');
    session = markSearched(session, 'a', '2026-11-01T00:02:00.000Z');
    session = applyStatus(session, 'a', 'got-it', '2026-11-01T00:03:00.000Z');
    session = applyMerge(session, {
      listId: 'list-9',
      listName: 'Pantry',
      fetchedAt: '2026-11-02T00:00:00.000Z',
      items: [item('b', 'bread'), { ...item('a', 'apples'), quantityText: '4' }],
    }, '2026-11-02T00:00:00.000Z');

    saveSession(session);
    expect(loadSession('list-9')).toEqual(session);
    expect(localStorage.getItem(LAST_LIST_KEY)).toBe('list-9');

    const other = { ...session, listId: 'list-2', listName: 'Other' };
    saveSession(other);
    deleteSession('list-9');
    expect(loadSession('list-9')).toBeNull();
    expect(localStorage.getItem(LAST_LIST_KEY)).toBe('list-2');
    expect(loadSession('list-2')).toEqual(other);

    deleteSession('list-2');
    expect(loadSession('list-2')).toBeNull();
    expect(localStorage.getItem(LAST_LIST_KEY)).toBeNull();
  });

  it('ignores corrupt JSON and an unknown version without deleting other keys', () => {
    localStorage.setItem('keep-me', 'safe');
    localStorage.setItem(sessionStorageKey('other'), '{"version":1,"untouched":true}');
    localStorage.setItem(sessionStorageKey('bad'), '{');
    localStorage.setItem(sessionStorageKey('future'), JSON.stringify({ version: 2, listId: 'future' }));

    expect(loadSession('bad')).toBeNull();
    expect(loadSession('future')).toBeNull();
    expect(loadSession('missing')).toBeNull();
    expect(localStorage.getItem('keep-me')).toBe('safe');
    expect(localStorage.getItem(sessionStorageKey('other'))).toBe('{"version":1,"untouched":true}');
    expect(localStorage.getItem(sessionStorageKey('bad'))).toBe('{');
    expect(localStorage.getItem(sessionStorageKey('future'))).toContain('"version":2');
  });
});
