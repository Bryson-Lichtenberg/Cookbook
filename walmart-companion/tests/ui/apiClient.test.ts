import type { ApiErrorCode } from '../../shared/types.ts';
import {
  apiErrorText,
  ClientError,
  getListItems,
  getShoppingLists,
  login,
  NETWORK_ERROR_TEXT,
} from '../../src/lib/api.ts';

const CODES: ApiErrorCode[] = [
  'unauthorized',
  'invalid_passcode',
  'rate_limited',
  'bad_request',
  'not_found',
  'list_not_found',
  'method_not_allowed',
  'forbidden_origin',
  'mealie_auth_failed',
  'mealie_unavailable',
  'mealie_bad_response',
  'internal_error',
];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('apiErrorText', () => {
  it('has a distinct message for every error code', () => {
    const messages = CODES.map((code) => apiErrorText(code));
    expect(new Set(messages).size).toBe(CODES.length);
    for (const message of messages) expect(message.length).toBeGreaterThan(8);
    expect(apiErrorText('rate_limited', 30)).toBe('Too many attempts. Try again in 30 seconds.');
    expect(apiErrorText('mealie_unavailable')).toMatch(/unavailable/i);
    expect(apiErrorText('invalid_passcode')).toMatch(/passcode/i);
  });
});

describe('api client', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('posts the passcode as JSON and does not store it', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.method).toBe('POST');
      expect(init?.credentials).toBe('same-origin');
      expect(init?.body).toBe(JSON.stringify({ passcode: 'pane-42-lantern' }));
      const headers = new Headers(init?.headers);
      expect(headers.get('Content-Type')).toBe('application/json');
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await login('pane-42-lantern');
    expect(localStorage.length).toBe(0);
    const stored = JSON.stringify(localStorage);
    expect(stored).not.toContain('pane-42-lantern');
    expect(stored).not.toContain('token');
    expect(stored).not.toContain('Bearer');
  });

  it('maps 401 invalid_passcode, 503 mealie_unavailable, and a network TypeError', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/missing/items')) {
        return jsonResponse({ error: 'list_not_found', message: 'gone' }, 404);
      }
      if (url.endsWith('/down/items')) {
        return jsonResponse({ error: 'mealie_unavailable', message: 'connection refused' }, 503);
      }
      if (url.endsWith('/offline/items')) throw new TypeError('Failed to fetch');
      return jsonResponse({ error: 'invalid_passcode', message: 'nope' }, 401);
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(login('nope')).rejects.toMatchObject({
      kind: 'invalid_passcode',
      status: 401,
    });
    await expect(getListItems('down')).rejects.toMatchObject({ kind: 'mealie_unavailable', status: 503 });
    await expect(getListItems('missing')).rejects.toMatchObject({ kind: 'list_not_found' });

    await expect(getListItems('offline')).rejects.toBeInstanceOf(ClientError);
    await expect(getListItems('offline')).rejects.toMatchObject({
      kind: 'network',
      message: NETWORK_ERROR_TEXT,
    });
  });

  it('parses lists and items, including an empty list', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/api/shopping-lists')) {
        return jsonResponse({ lists: [{ id: 'list-1', name: 'Groceries', itemCount: 1 }] });
      }
      if (url.endsWith('/empty/items')) {
        return jsonResponse({
          listId: 'empty',
          listName: 'Empty',
          items: [],
          fetchedAt: '2026-11-07T00:00:00.000Z',
        });
      }
      return jsonResponse({
        listId: 'list-1',
        listName: 'Groceries',
        fetchedAt: '2026-11-07T00:00:00.000Z',
        items: [{
          id: 'salt',
          listId: 'list-1',
          name: 'salt',
          nameSource: 'food',
          quantityText: '1',
          note: 'kosher',
          label: 'Spices',
          searchTerm: 'salt',
          recipeNames: ['Soup'],
          rawDisplay: '1 salt',
        }],
      });
    }));

    await expect(getShoppingLists()).resolves.toEqual({
      lists: [{ id: 'list-1', name: 'Groceries', itemCount: 1 }],
    });
    const items = await getListItems('list-1');
    expect(items.items[0]).toMatchObject({ name: 'salt', note: 'kosher', label: 'Spices' });
    await expect(getListItems('empty')).resolves.toMatchObject({ items: [] });
  });
});
