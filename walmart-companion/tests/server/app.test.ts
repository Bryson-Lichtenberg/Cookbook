import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import * as net from 'node:net';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ApiError, ShoppingItemsResponse, ShoppingListsResponse } from '../../shared/types.ts';
import { createApp } from '../../server/app.ts';
import { UI_NOT_BUILT_MESSAGE } from '../../server/static.ts';

const TOKEN = 'mealie-token-SHOULD_NOT_leak_zz';
const PASS = 'correct-horse-battery';
const SECRET = '0123456789abcdef0123456789abcdef';
const GROCERIES = 'c9ef1722-de84-47d5-8778-603febff5d1d';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const RECIPE = 'e2badd41-1111-4111-8111-111111111111';
const SALT = '11111111-1111-4111-8111-111111111111';
const OIL = '22222222-2222-4222-8222-222222222222';
const GUM = '33333333-3333-4333-8333-333333333333';
const MILK = '44444444-4444-4444-8444-444444444444';
const NONE = '55555555-5555-4555-8555-555555555555';
const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

type Hit = {
  method: string;
  path: string;
  search: string;
  authorization?: string;
  accept?: string;
};

type Harness = {
  url: string;
  logs: string[];
  hits: Hit[];
};

const pound = {
  name: 'pound',
  pluralName: 'pounds',
  abbreviation: 'lb',
  pluralAbbreviation: 'lbs',
  useAbbreviation: true,
};
const tablespoon = {
  name: 'tablespoon',
  pluralName: 'tablespoons',
  abbreviation: 'tbsp',
  pluralAbbreviation: 'tbsp',
  useAbbreviation: false,
};
const can = {
  name: 'can',
  pluralName: 'cans',
  abbreviation: 'c',
  pluralAbbreviation: 'cs',
  useAbbreviation: false,
};

const pageItems = [
  [
    {
      id: SALT,
      food: { name: 'salt' },
      note: '',
      display: '1 salt',
      quantity: 1,
      unit: null,
      checked: false,
      position: 0,
      label: { name: 'Spices' },
      recipeReferences: [{ recipeId: RECIPE }],
    },
    {
      id: OIL,
      food: null,
      note: 'olive oil',
      display: 'olive oil',
      quantity: 2,
      unit: tablespoon,
      checked: false,
      position: 1,
      label: null,
      recipeReferences: [],
    },
  ],
  [
    {
      id: GUM,
      food: null,
      note: '',
      display: '1 xanthan gum',
      quantity: 1.5,
      unit: pound,
      checked: false,
      position: 2,
      label: { name: 'Baking' },
    },
    {
      id: MILK,
      food: { name: 'milk' },
      note: 'skim',
      display: '0 milk',
      quantity: 0,
      unit: null,
      checked: true,
      position: 0,
      label: { name: 'Dairy' },
    },
  ],
  [
    {
      id: NONE,
      food: null,
      note: '   ',
      display: '   ',
      quantity: 2,
      unit: can,
      checked: false,
      position: 3,
      label: null,
    },
    { food: { name: 'ghost' } },
  ],
];

async function withApp(
  options: {
    handler?: (req: http.IncomingMessage, res: ServerResponse, url: URL) => void;
    mealieUrl?: string;
    now?: () => number;
    mealieTimeoutMs?: number;
    staticDir?: string;
    passcode?: string;
  },
  run: (harness: Harness) => Promise<void>,
): Promise<void> {
  const logs: string[] = [];
  const hits: Hit[] = [];
  let fake: http.Server | undefined;
  let mealieUrl = options.mealieUrl;
  if (options.handler) {
    const handler = options.handler;
    fake = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      hits.push({
        method: req.method ?? '',
        path: url.pathname,
        search: url.search,
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        accept: typeof req.headers.accept === 'string' ? req.headers.accept : undefined,
      });
      handler(req, res, url);
    });
    mealieUrl = await listen(fake);
  }
  if (!mealieUrl) throw new Error('mealie url required');

  const ownsStatic = options.staticDir === undefined;
  const staticDir = options.staticDir ?? (await mkdtemp(path.join(os.tmpdir(), 'wc-empty-')));
  const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-state-'));
  const passcode = options.passcode ?? PASS;
  const app = createApp({
    mealieUrl,
    mealieToken: TOKEN,
    passcode,
    sessionSecret: SECRET,
    staticDir,
    stateDir,
    now: options.now,
    mealieTimeoutMs: options.mealieTimeoutMs,
    log: (line) => logs.push(line),
  });
  try {
    const url = await listen(app);
    await run({ url, logs, hits });
    expect(hits.every((hit) => hit.method === 'GET')).toBe(true);
    for (const hit of hits) {
      expect(hit.authorization).toBe(`Bearer ${TOKEN}`);
      expect(hit.accept).toBe('application/json');
    }
    const blob = logs.join('\n');
    expect(blob).not.toContain(TOKEN);
    expect(blob).not.toContain(SECRET);
    if (passcode.length >= 8) expect(blob).not.toContain(passcode);
  } finally {
    await stop(app);
    if (fake) await stop(fake);
    if (ownsStatic) await rm(staticDir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
}

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => reject(err);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError);
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('expected a tcp port'));
        return;
      }
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function stop(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function envelope(items: unknown[], page: number, totalPages: number, total: number, perPage: number): unknown {
  return { page, per_page: perPage, total, total_pages: totalPages, items };
}

function assertSecure(headers: { get(name: string): string | null }): void {
  expect(headers.get('content-security-policy')).toBe(CSP);
  expect(headers.get('x-content-type-options')).toBe('nosniff');
  expect(headers.get('x-frame-options')).toBe('DENY');
  expect(headers.get('referrer-policy')).toBe('no-referrer');
}

function assertNoCors(res: Response): void {
  for (const key of res.headers.keys()) expect(key.toLowerCase().startsWith('access-control-')).toBe(false);
}

async function readBody(res: Response): Promise<string> {
  const text = await res.text();
  const headerText = [...res.headers.entries()].map(([key, value]) => `${key}: ${value}`).join('\n');
  expect(text).not.toContain(TOKEN);
  expect(headerText).not.toContain(TOKEN);
  assertNoCors(res);
  assertSecure(res.headers);
  return text;
}

async function readJson(res: Response): Promise<unknown> {
  const text = await readBody(res);
  return text === '' ? null : (JSON.parse(text) as unknown);
}

async function login(url: string, passcode = PASS, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ passcode }),
  });
}

async function sessionCookie(url: string): Promise<string> {
  const res = await login(url);
  expect(res.status).toBe(204);
  const header = res.headers.getSetCookie()[0];
  expect(header).toBeTruthy();
  await readBody(res);
  return header?.split(';')[0] ?? '';
}

function itemPages(hits: Hit[], perPage: string): number[] {
  return hits
    .filter((hit) => hit.path === '/api/households/shopping/items' && new URLSearchParams(hit.search).get('perPage') === perPage)
    .map((hit) => Number(new URLSearchParams(hit.search).get('page')));
}

describe('companion API', () => {
  it('logs a hint when a client speaks TLS to the plain HTTP port', async () => {
    await withApp({ mealieUrl: 'http://127.0.0.1:9' }, async ({ url, logs }) => {
      const { hostname, port } = new URL(url);
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(Number(port), hostname, () => {
          socket.write(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03]));
        });
        let data = '';
        socket.on('data', (chunk) => (data += chunk.toString('latin1')));
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
      });
      expect(reply.startsWith('HTTP/1.1 400')).toBe(true);
      expect(logs.some((line) => line.includes('rejected non-HTTP request') && line.includes('https://'))).toBe(true);
    });
  });

  it('serves health and session without auth, and logs the path without the query', async () => {
    await withApp({ mealieUrl: 'http://127.0.0.1:9' }, async ({ url, logs }) => {
      const health = await fetch(`${url}/api/health?token=${TOKEN}`);
      expect(health.status).toBe(200);
      expect(health.headers.get('content-type')).toBe('application/json; charset=utf-8');
      expect(health.headers.get('cache-control')).toBe('no-store');
      expect(await readJson(health)).toEqual({ ok: true });
      const session = await fetch(`${url}/api/session`);
      expect(session.status).toBe(200);
      expect(await readJson(session)).toEqual({ authenticated: false });
      expect(logs.some((line) => /^GET \/api\/health 200 \d+ms$/.test(line))).toBe(true);
      expect(logs.join('\n')).not.toContain('?');
    });
  });

  it('discovers paginated lists with item counts and maps three pages of items', async () => {
    const now = 1_700_000_000_000;
    await withApp(
      {
        now: () => now,
        handler(_req, res, url) {
          if (url.pathname === '/api/households/shopping/lists') {
            const page = Number(url.searchParams.get('page'));
            if (page === 1) json(res, 200, envelope([{ id: GROCERIES, name: 'Groceries' }], 1, 2, 2, 100));
            else json(res, 200, envelope([{ id: OTHER, name: 'Household' }], 2, 2, 2, 100));
            return;
          }
          if (url.pathname === `/api/households/shopping/lists/${GROCERIES}`) {
            json(res, 200, {
              id: GROCERIES,
              name: 'Groceries',
              recipeReferences: [{ recipeId: RECIPE, recipe: { name: 'Vanilla Creami' } }],
            });
            return;
          }
          if (url.pathname === '/api/households/shopping/items') {
            const filter = url.searchParams.get('queryFilter') ?? '';
            const page = Number(url.searchParams.get('page') ?? '1');
            const perPage = url.searchParams.get('perPage');
            if (filter.includes(OTHER)) {
              res.writeHead(500);
              res.end('count failed');
              return;
            }
            if (perPage === '1') {
              json(res, 200, envelope([], 1, 6, 6, 1));
              return;
            }
            json(res, 200, envelope(pageItems[page - 1] ?? [], page, 3, 6, 100));
            return;
          }
          res.writeHead(500);
          res.end('unexpected');
        },
      },
      async ({ url, hits, logs }) => {
        const cookie = await sessionCookie(url);
        const listsRes = await fetch(`${url}/api/shopping-lists`, { headers: { cookie } });
        expect(listsRes.status).toBe(200);
        const lists = (await readJson(listsRes)) as ShoppingListsResponse;
        expect(lists.lists).toEqual([
          { id: GROCERIES, name: 'Groceries', itemCount: 6 },
          { id: OTHER, name: 'Household' },
        ]);
        expect(lists.lists[1]?.itemCount).toBeUndefined();
        const listPages = hits
          .filter((hit) => hit.path === '/api/households/shopping/lists')
          .map((hit) => Number(new URLSearchParams(hit.search).get('page')));
        expect(listPages).toEqual([1, 2]);
        expect(itemPages(hits, '1')).toEqual([1, 1]);
        expect(itemPages(hits, '100')).toEqual([]);
        for (const hit of hits.filter((hit) => hit.path === '/api/households/shopping/items')) {
          expect(new URLSearchParams(hit.search).get('queryFilter')).toMatch(/^shoppingListId="[0-9a-f-]+"$/);
        }

        const itemsRes = await fetch(`${url}/api/shopping-lists/${GROCERIES}/items`, { headers: { cookie } });
        expect(itemsRes.status).toBe(200);
        const body = (await readJson(itemsRes)) as ShoppingItemsResponse;
        expect(body.listId).toBe(GROCERIES);
        expect(body.listName).toBe('Groceries');
        expect(body.fetchedAt).toBe(new Date(now).toISOString());
        expect(body.items.map((item) => item.id)).toEqual([SALT, OIL, GUM, NONE, MILK]);
        expect(body.items[0]).toEqual({
          id: SALT,
          listId: GROCERIES,
          name: 'salt',
          nameSource: 'food',
          quantityText: '1',
          label: 'Spices',
          checkedInMealie: false,
          searchTerm: 'salt',
          recipeNames: ['Vanilla Creami'],
          rawDisplay: '1 salt',
        });
        expect(body.items[1]).toMatchObject({ name: 'olive oil', nameSource: 'note', quantityText: '2 tablespoons' });
        expect(body.items[1]?.note).toBeUndefined();
        expect(body.items[2]).toMatchObject({
          name: 'xanthan gum',
          nameSource: 'display',
          quantityText: '1.5 lbs',
          label: 'Baking',
          rawDisplay: '1 xanthan gum',
        });
        expect(body.items[3]).toEqual({
          id: NONE,
          listId: GROCERIES,
          name: 'Unnamed item',
          nameSource: 'fallback',
          quantityText: '2 cans',
          checkedInMealie: false,
          searchTerm: 'Unnamed item',
        });
        expect(body.items[4]).toMatchObject({
          name: 'milk',
          quantityText: '',
          note: 'skim',
          checkedInMealie: true,
          label: 'Dairy',
        });
        expect(itemPages(hits, '100')).toEqual([1, 2, 3]);
        expect(logs.some((line) => line === 'skipped 1 shopping item(s) missing id')).toBe(true);
      },
    );
  });

  it('returns an empty list', async () => {
    const empty = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    await withApp(
      {
        handler(_req, res, url) {
          if (url.pathname === '/api/households/shopping/lists') {
            json(res, 200, envelope([{ id: empty, name: 'Empty' }], 1, 1, 1, 100));
            return;
          }
          if (url.pathname === `/api/households/shopping/lists/${empty}`) {
            json(res, 200, { id: empty, name: 'Empty', recipeReferences: [] });
            return;
          }
          json(res, 200, envelope([], 1, 0, 0, Number(url.searchParams.get('perPage') ?? '100')));
        },
      },
      async ({ url }) => {
        const cookie = await sessionCookie(url);
        const lists = (await readJson(await fetch(`${url}/api/shopping-lists`, { headers: { cookie } }))) as ShoppingListsResponse;
        expect(lists.lists).toEqual([{ id: empty, name: 'Empty', itemCount: 0 }]);
        const items = (await readJson(
          await fetch(`${url}/api/shopping-lists/${empty}/items`, { headers: { cookie } }),
        )) as ShoppingItemsResponse;
        expect(items.items).toEqual([]);
        expect(items.listName).toBe('Empty');
      },
    );
  });

  it('rejects a non-UUID list id', async () => {
    await withApp({ mealieUrl: 'http://127.0.0.1:9' }, async ({ url }) => {
      const res = await fetch(`${url}/api/shopping-lists/not-a-uuid/items`);
      expect(res.status).toBe(400);
      expect(await readJson(res)).toMatchObject({ error: 'bad_request' });
      const missing = await fetch(`${url}/api/shopping-lists/${GROCERIES}/items`);
      expect(missing.status).toBe(401);
      expect(await readJson(missing)).toMatchObject({ error: 'unauthorized' });
    });
  });

  it('maps Mealie 404, 401, 500, malformed JSON, and a bad shape', async () => {
    const cases: { status: number; body: string; error: string; http: number }[] = [
      { status: 404, body: '{"detail":"not found"}', error: 'list_not_found', http: 404 },
      { status: 401, body: '{"detail":"unauthorized"}', error: 'mealie_auth_failed', http: 502 },
      { status: 500, body: 'boom', error: 'mealie_unavailable', http: 503 },
      { status: 200, body: '{', error: 'mealie_bad_response', http: 502 },
      { status: 200, body: '{"ok":true}', error: 'mealie_bad_response', http: 502 },
    ];
    for (const spec of cases) {
      await withApp(
        {
          handler(_req, res) {
            res.writeHead(spec.status, { 'content-type': 'application/json' });
            res.end(spec.body);
          },
        },
        async ({ url }) => {
          const cookie = await sessionCookie(url);
          const path = spec.error === 'list_not_found' ? `/api/shopping-lists/${GROCERIES}/items` : '/api/shopping-lists';
          const res = await fetch(`${url}${path}`, { headers: { cookie } });
          expect(res.status).toBe(spec.http);
          const body = (await readJson(res)) as ApiError;
          expect(body.error).toBe(spec.error);
          expect(body.message).not.toContain(TOKEN);
        },
      );
    }
  });

  it('returns 503 when Mealie is down', async () => {
    const probe = http.createServer();
    const closed = await listen(probe);
    await stop(probe);
    await withApp({ mealieUrl: closed }, async ({ url }) => {
      const cookie = await sessionCookie(url);
      const res = await fetch(`${url}/api/shopping-lists`, { headers: { cookie } });
      expect(res.status).toBe(503);
      expect(await readJson(res)).toMatchObject({ error: 'mealie_unavailable' });
    });
  });

  it('returns 503 when Mealie does not answer before the timeout', async () => {
    await withApp(
      {
        mealieTimeoutMs: 200,
        handler() {
          /* never respond */
        },
      },
      async ({ url }) => {
        const cookie = await sessionCookie(url);
        const started = Date.now();
        const res = await fetch(`${url}/api/shopping-lists`, { headers: { cookie } });
        expect(Date.now() - started).toBeLessThan(3000);
        expect(res.status).toBe(503);
        expect(await readJson(res)).toMatchObject({ error: 'mealie_unavailable' });
      },
    );
  }, 5000);

  it('stops following item pages at 50', async () => {
    await withApp(
      {
        handler(_req, res, url) {
          if (url.pathname === `/api/households/shopping/lists/${GROCERIES}`) {
            json(res, 200, { id: GROCERIES, name: 'Cap', recipeReferences: [] });
            return;
          }
          const page = Number(url.searchParams.get('page'));
          json(res, 200, envelope([{ id: `item-${page}`, food: { name: `item ${page}` }, quantity: 1, position: page }], page, 80, 80, 100));
        },
      },
      async ({ url, hits }) => {
        const cookie = await sessionCookie(url);
        const res = await fetch(`${url}/api/shopping-lists/${GROCERIES}/items`, { headers: { cookie } });
        expect(res.status).toBe(200);
        const body = (await readJson(res)) as ShoppingItemsResponse;
        expect(body.items).toHaveLength(50);
        expect(itemPages(hits, '100')).toEqual(Array.from({ length: 50 }, (_unused, index) => index + 1));
      },
    );
  });

  it('gates lists behind a passcode cookie and rate limit', async () => {
    let clock = 1_700_000_000_000;
    await withApp(
      {
        now: () => clock,
        handler(_req, res) {
          json(res, 200, envelope([], 1, 1, 0, 100));
        },
      },
      async ({ url }) => {
        const open = await fetch(`${url}/api/shopping-lists`);
        expect(open.status).toBe(401);
        expect(await readJson(open)).toMatchObject({ error: 'unauthorized' });

        const wrong = await login(url, 'wrong-passcode');
        expect(wrong.status).toBe(401);
        expect(wrong.headers.getSetCookie()).toEqual([]);
        expect(await readJson(wrong)).toMatchObject({ error: 'invalid_passcode' });

        const loggedIn = await login(url, PASS, { origin: url });
        expect(loggedIn.status).toBe(204);
        const setCookie = loggedIn.headers.getSetCookie()[0] ?? '';
        expect(setCookie.startsWith('wc_session=')).toBe(true);
        expect(setCookie).toContain('HttpOnly');
        expect(setCookie).toContain('SameSite=Strict');
        expect(setCookie).toContain('Path=/');
        expect(setCookie).toContain('Max-Age=2592000');
        expect(setCookie.split(';').slice(1).join(';').toLowerCase()).not.toContain('secure');
        await readBody(loggedIn);
        const cookie = setCookie.split(';')[0] ?? '';

        const lists = await fetch(`${url}/api/shopping-lists`, { headers: { cookie } });
        expect(lists.status).toBe(200);
        expect(await readJson(lists)).toEqual({ lists: [] });
        const session = await fetch(`${url}/api/session`, { headers: { cookie } });
        expect(await readJson(session)).toEqual({ authenticated: true });

        const tampered = `${cookie.slice(0, -1)}${cookie.endsWith('a') ? 'b' : 'a'}`;
        const tamperRes = await fetch(`${url}/api/shopping-lists`, { headers: { cookie: tampered } });
        expect(tamperRes.status).toBe(401);
        await readBody(tamperRes);

        const [expiry, signature] = (cookie.split('=')[1] ?? '').split('.');
        const shifted = `wc_session=${Number(expiry) + 1}.${signature}`;
        const shiftedRes = await fetch(`${url}/api/shopping-lists`, { headers: { cookie: shifted } });
        expect(shiftedRes.status).toBe(401);
        await readBody(shiftedRes);

        clock += 2_592_000 * 1000;
        const expired = await fetch(`${url}/api/shopping-lists`, { headers: { cookie } });
        expect(expired.status).toBe(401);
        expect(await readJson(expired)).toMatchObject({ error: 'unauthorized' });
        clock -= 2_592_000 * 1000;

        const logout = await fetch(`${url}/api/logout`, { method: 'POST' });
        expect(logout.status).toBe(204);
        const cleared = logout.headers.getSetCookie()[0] ?? '';
        expect(cleared).toContain('Max-Age=0');
        expect(cleared).toContain('HttpOnly');
        expect(cleared).toContain('SameSite=Strict');
        await readBody(logout);
        const after = await fetch(`${url}/api/session`);
        expect(await readJson(after)).toEqual({ authenticated: false });
      },
    );
  });

  it('locks an address after 5 failures and resets the counter on success', async () => {
    const now = 1_800_000_000_000;
    await withApp({ mealieUrl: 'http://127.0.0.1:9', now: () => now }, async ({ url }) => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const res = await login(url, 'wrong-passcode', { 'x-forwarded-for': `10.0.0.${attempt}` });
        expect(res.status).toBe(401);
        await readBody(res);
      }
      const blocked = await login(url, 'wrong-passcode', { 'x-forwarded-for': '10.9.9.9' });
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get('retry-after')).toBe('300');
      expect(await readJson(blocked)).toEqual({
        error: 'rate_limited',
        message: 'Too many login attempts. Try again later.',
        retryAfterSeconds: 300,
      });
      const correctWhileLocked = await login(url, PASS);
      expect(correctWhileLocked.status).toBe(429);
      expect(correctWhileLocked.headers.get('set-cookie')).toBeNull();
      await readBody(correctWhileLocked);
    });

    await withApp({ mealieUrl: 'http://127.0.0.1:9', now: () => now }, async ({ url }) => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        expect((await login(url, 'wrong-passcode')).status).toBe(401);
      }
      expect((await login(url, PASS)).status).toBe(204);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const res = await login(url, 'wrong-passcode');
        expect(res.status).toBe(401);
        await res.text();
      }
    });
  });

  it('rejects a foreign origin, unknown routes, and the wrong method', async () => {
    await withApp({ mealieUrl: 'http://127.0.0.1:9' }, async ({ url }) => {
      const foreign = await login(url, PASS, { origin: 'http://evil.example' });
      expect(foreign.status).toBe(403);
      expect(await readJson(foreign)).toMatchObject({ error: 'forbidden_origin' });

      const logout = await fetch(`${url}/api/logout`, { method: 'POST', headers: { origin: 'http://evil.example' } });
      expect(logout.status).toBe(403);
      await readBody(logout);

      const reset = await fetch(`${url}/api/meal-plan/reset`, {
        method: 'POST',
        headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
        body: JSON.stringify({ deleteGroceryList: true }),
      });
      expect(reset.status).toBe(403);
      expect(await readJson(reset)).toMatchObject({ error: 'forbidden_origin' });

      const wrong = await fetch(`${url}/api/health`, { method: 'POST' });
      expect(wrong.status).toBe(405);
      expect(wrong.headers.get('allow')).toBe('GET');
      expect(await readJson(wrong)).toMatchObject({ error: 'method_not_allowed' });

      const loginGet = await fetch(`${url}/api/login`);
      expect(loginGet.status).toBe(405);
      expect(loginGet.headers.get('allow')).toBe('POST');
      await readBody(loginGet);

      const missing = await fetch(`${url}/api/does-not-exist`);
      expect(missing.status).toBe(404);
      expect(await readJson(missing)).toMatchObject({ error: 'not_found' });

      const badJson = await fetch(`${url}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{',
      });
      expect(badJson.status).toBe(400);
      expect(await readJson(badJson)).toMatchObject({ error: 'bad_request' });

      const badType = await fetch(`${url}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passcode: 4 }),
      });
      expect(badType.status).toBe(400);
      await readBody(badType);

      const huge = await fetch(`${url}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ passcode: 'p'.repeat(5000) }),
      });
      expect(huge.status).toBe(400);
      await readBody(huge);
    });
  });
});

describe('static files', () => {
  it('serves the UI, falls back to index.html, and blocks traversal', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'wc-static-'));
    const staticDir = path.join(root, 'public');
    const sentinel = 'SENTINEL_OUTSIDE_STATIC_9f3c2a';
    try {
      await mkdir(path.join(staticDir, 'assets'), { recursive: true });
      await writeFile(path.join(staticDir, 'index.html'), '<!doctype html><title>companion</title>');
      await writeFile(path.join(staticDir, 'assets', 'app.js'), 'console.log("ok")');
      await writeFile(path.join(staticDir, 'hello.txt'), 'hello-inside');
      await writeFile(path.join(root, 'sentinel.txt'), sentinel);

      await withApp({ mealieUrl: 'http://127.0.0.1:9', staticDir }, async ({ url }) => {
        const home = await fetch(`${url}/`);
        expect(home.status).toBe(200);
        expect(home.headers.get('content-type')).toBe('text/html; charset=utf-8');
        expect(home.headers.get('cache-control')).toBe('no-cache');
        expect(await readBody(home)).toContain('<title>companion</title>');

        const head = await fetch(`${url}/`, { method: 'HEAD' });
        expect(head.status).toBe(200);
        expect(await readBody(head)).toBe('');
        expect(Number(head.headers.get('content-length'))).toBe((await stat(path.join(staticDir, 'index.html'))).size);

        const asset = await fetch(`${url}/assets/app.js`);
        expect(asset.headers.get('content-type')).toBe('text/javascript; charset=utf-8');
        expect(asset.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
        expect(await readBody(asset)).toBe('console.log("ok")');

        const spa = await fetch(`${url}/shop/today`);
        expect(spa.status).toBe(200);
        expect(spa.headers.get('cache-control')).toBe('no-cache');
        expect(await readBody(spa)).toContain('<title>companion</title>');

        const text = await fetch(`${url}/hello.txt`);
        expect(text.headers.get('content-type')).toBe('text/plain; charset=utf-8');
        expect(await readBody(text)).toBe('hello-inside');

        const denied = await fetch(`${url}/hello.txt`, { method: 'PUT' });
        expect(denied.status).toBe(405);
        expect(denied.headers.get('allow')).toBe('GET, HEAD');
        await readBody(denied);

        const attacks = [
          '/../sentinel.txt',
          '/%2e%2e/sentinel.txt',
          '/%2E%2E/sentinel.txt',
          '/assets/%2e%2e/%2e%2e/sentinel.txt',
          '/.%2e/sentinel.txt',
          '/%2e./sentinel.txt',
          '/foo/..%2f..%2fsentinel.txt',
          '/%2e%2e/.env',
          '/%2e%2e%2fsentinel.txt',
          '/%00',
          '/hello%00.txt',
          '/..%5csentinel.txt',
          '/%5c..%5csentinel.txt',
        ];
        for (const attack of attacks) {
          const result = await rawRequest(url, 'GET', attack);
          expect(result.status).toBe(400);
          expect(result.body).not.toContain(sentinel);
          expect(JSON.stringify(result.headers)).not.toContain(sentinel);
          expect(JSON.stringify(result.headers)).not.toContain(TOKEN);
          expect(Object.keys(result.headers).some((key) => key.startsWith('access-control-'))).toBe(false);
          expect(result.headers['content-security-policy']).toBe(CSP);
        }
        const doubleEncoded = await rawRequest(url, 'GET', '/%252e%252e/sentinel.txt');
        expect(doubleEncoded.body).not.toContain(sentinel);
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reports a missing UI build', async () => {
    const staticDir = await mkdtemp(path.join(os.tmpdir(), 'wc-noui-'));
    try {
      await withApp({ mealieUrl: 'http://127.0.0.1:9', staticDir }, async ({ url }) => {
        const res = await fetch(`${url}/`);
        expect(res.status).toBe(503);
        expect(res.headers.get('content-type')).toContain('text/plain');
        expect(await readBody(res)).toBe(UI_NOT_BUILT_MESSAGE);
        expect(UI_NOT_BUILT_MESSAGE).toBe('UI not built \u2014 run npm run build');
      });
    } finally {
      await rm(staticDir, { recursive: true, force: true });
    }
  });
});

function rawRequest(
  url: string,
  method: string,
  requestPath: string,
): Promise<{ status: number; headers: IncomingHttpHeaders; body: string }> {
  const parsed = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: parsed.hostname, port: parsed.port, method, path: requestPath },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}
