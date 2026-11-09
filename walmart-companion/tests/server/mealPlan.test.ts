import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { GroceryListResponse, MealPlanResponse, ResetPlanResponse } from '../../shared/types.ts';
import { createApp } from '../../server/app.ts';

const TOKEN = 'mealie-token-SHOULD_NOT_leak_zz';
const PASS = 'correct-horse-battery';
const SECRET = '0123456789abcdef0123456789abcdef';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const D = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const F = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const LIST = 'c9ef1722-de84-47d5-8778-603febff5d1d';
const LIST_2 = 'abababab-abab-4aba-8aba-abababababab';
const KNOWN = '12121212-1212-4121-8121-121212121212';

type Ref = { recipeId: string; recipeQuantity: number };
type StoredList = { id: string; name: string; refs: Ref[] };
type Hit = { method: string; path: string; body?: unknown };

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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

function envelope(items: unknown[]): unknown {
  return { page: 1, per_page: 100, total: items.length, total_pages: 1, items };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  return JSON.parse(text) as unknown;
}

function localDate(ms: number): string {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

function planName(ms: number, suffix?: number): string {
  const base = `Meal Plan \u2014 ${localDate(ms)}`;
  return suffix === undefined ? base : `${base} (${suffix})`;
}

async function cookieFor(url: string): Promise<string> {
  const res = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ passcode: PASS }),
  });
  expect(res.status).toBe(204);
  return res.headers.getSetCookie()[0]?.split(';')[0] ?? '';
}

function recipeRecord(id: string, slug: string): Record<string, unknown> {
  return {
    id,
    slug,
    name: slug,
    updatedAt: 't1',
    createdAt: '2026-01-01T00:00:00.000Z',
    image: null,
    tags: id === KNOWN ? [{ name: 'Breakfast' }] : [],
    tools: [],
    recipeIngredient: [],
    recipeInstructions: [],
    notes: [],
    recipeServings: 1,
  };
}

describe('meal plan API', () => {
  it('rejects the wrong method, a foreign origin, a bad body, and an oversized body', async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-plan-route-'));
    const app = createApp({
      mealieUrl: 'http://127.0.0.1:9',
      mealieToken: TOKEN,
      passcode: PASS,
      sessionSecret: SECRET,
      staticDir: stateDir,
      stateDir,
    });
    const url = await listen(app);
    try {
      const wrong = await fetch(`${url}/api/meal-plan/recipes`);
      expect(wrong.status).toBe(405);
      expect(wrong.headers.get('allow')).toBe('POST');
      const patchWrong = await fetch(`${url}/api/meal-plan/recipes/${A}`);
      expect(patchWrong.status).toBe(405);
      expect(patchWrong.headers.get('allow')).toBe('PATCH, DELETE');
      const badId = await fetch(`${url}/api/meal-plan/recipes/nope`, { method: 'DELETE' });
      expect(badId.status).toBe(400);
      expect(await badId.json()).toMatchObject({ error: 'bad_request' });

      for (const request of [
        fetch(`${url}/api/meal-plan/order`, { method: 'PUT', headers: { origin: 'http://evil.example' }, body: '{}' }),
        fetch(`${url}/api/meal-plan/recipes/${A}`, { method: 'DELETE', headers: { origin: 'http://evil.example' } }),
        fetch(`${url}/api/meal-plan/recipes/${A}`, {
          method: 'PATCH',
          headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
          body: '{"scale":1}',
        }),
        fetch(`${url}/api/meal-plan/reset`, {
          method: 'POST',
          headers: { origin: 'http://evil.example', 'content-type': 'application/json' },
          body: JSON.stringify({ deleteGroceryList: true }),
        }),
      ]) {
        const res = await request;
        expect(res.status).toBe(403);
        expect(await res.json()).toMatchObject({ error: 'forbidden_origin' });
      }

      const cookie = await cookieFor(url);
      const open = await fetch(`${url}/api/meal-plan`);
      expect(open.status).toBe(401);
      const badJson = await fetch(`${url}/api/meal-plan/recipes`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: '{',
      });
      expect(badJson.status).toBe(400);
      const huge = await fetch(`${url}/api/meal-plan/recipes`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ recipeId: A, note: 'n'.repeat(20_000) }),
      });
      expect(huge.status).toBe(400);
      expect(await huge.json()).toMatchObject({ error: 'bad_request' });
      const badReset = await fetch(`${url}/api/meal-plan/reset`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: '{',
      });
      expect(badReset.status).toBe(400);
      expect(await badReset.json()).toMatchObject({ error: 'bad_request' });
      const badFlag = await fetch(`${url}/api/meal-plan/reset`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ deleteGroceryList: 'yes' }),
      });
      expect(badFlag.status).toBe(400);
      expect(await badFlag.json()).toMatchObject({ error: 'bad_request' });
      const badShape = await fetch(`${url}/api/meal-plan/reset`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: '[]',
      });
      expect(badShape.status).toBe(400);
      expect(await badShape.json()).toMatchObject({ error: 'bad_request' });
      const hugeReset = await fetch(`${url}/api/meal-plan/reset`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ deleteGroceryList: true, pad: 'n'.repeat(20_000) }),
      });
      expect(hugeReset.status).toBe(400);
      expect(await hugeReset.json()).toMatchObject({ error: 'bad_request' });
      const badScale = await fetch(`${url}/api/meal-plan/recipes`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ recipeId: A, scale: 0.0996 }),
      });
      expect(badScale.status).toBe(400);
      const high = await fetch(`${url}/api/meal-plan/recipes`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ recipeId: A, scale: 50.0001 }),
      });
      expect(high.status).toBe(400);
    } finally {
      await stop(app);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('stores plan edits, survives a restart, and recovers a corrupt file', async () => {
    let clock = 1_700_000_000_000;
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-plan-crud-'));
    const logs: string[] = [];
    function start(): http.Server {
      return createApp({
        mealieUrl: 'http://127.0.0.1:9',
        mealieToken: TOKEN,
        passcode: PASS,
        sessionSecret: SECRET,
        staticDir: stateDir,
        stateDir,
        now: () => clock,
        log: (line) => logs.push(line),
      });
    }
    const first = start();
    const url = await listen(first);
    try {
      const cookie = await cookieFor(url);
      const added = (await (
        await fetch(`${url}/api/meal-plan/recipes`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ recipeId: A, scale: 1.2345 }),
        })
      ).json()) as MealPlanResponse;
      expect(added.plan.entries).toEqual([{ recipeId: A, scale: 1.235, addedAt: new Date(clock).toISOString() }]);
      expect(added.groceryStatus).toBe('none');
      expect(added.archivedPlans).toBe(0);
      const stamp = added.plan.updatedAt;

      clock += 1000;
      const again = (await (
        await fetch(`${url}/api/meal-plan/recipes`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ recipeId: A.toUpperCase(), scale: 2 }),
        })
      ).json()) as MealPlanResponse;
      expect(again.plan.updatedAt).toBe(stamp);
      expect(again.plan.entries).toHaveLength(1);

      const missingDelete = (await (
        await fetch(`${url}/api/meal-plan/recipes/${B}`, { method: 'DELETE', headers: { cookie } })
      ).json()) as MealPlanResponse;
      expect(missingDelete.plan.updatedAt).toBe(stamp);
      const sameScale = (await (
        await fetch(`${url}/api/meal-plan/recipes/${A}`, {
          method: 'PATCH',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ scale: 1.2346 }),
        })
      ).json()) as MealPlanResponse;
      expect(sameScale.plan.updatedAt).toBe(stamp);
      expect(sameScale.plan.entries[0]?.scale).toBe(1.235);
      const sameOrder = (await (
        await fetch(`${url}/api/meal-plan/order`, {
          method: 'PUT',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ recipeIds: [A] }),
        })
      ).json()) as MealPlanResponse;
      expect(sameOrder.plan.updatedAt).toBe(stamp);

      const unknown = await fetch(`${url}/api/meal-plan/recipes/${B}`, {
        method: 'PATCH',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ scale: 2 }),
      });
      expect(unknown.status).toBe(404);
      expect(await unknown.json()).toMatchObject({ error: 'recipe_not_found' });
      const badOrder = await fetch(`${url}/api/meal-plan/order`, {
        method: 'PUT',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ recipeIds: [A, B] }),
      });
      expect(badOrder.status).toBe(400);

      clock += 1000;
      await fetch(`${url}/api/meal-plan/recipes`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ recipeId: B, scale: 0.1 }),
      });
      const reordered = (await (
        await fetch(`${url}/api/meal-plan/order`, {
          method: 'PUT',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ recipeIds: [B, A] }),
        })
      ).json()) as MealPlanResponse;
      expect(reordered.plan.entries.map((entry) => entry.recipeId)).toEqual([B, A]);
      expect(reordered.plan.updatedAt).toBe(new Date(clock).toISOString());
      const edges = (await (
        await fetch(`${url}/api/meal-plan/recipes`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ recipeId: C, scale: 50 }),
        })
      ).json()) as MealPlanResponse;
      expect(edges.plan.entries.at(-1)?.scale).toBe(50);
    } finally {
      await stop(first);
    }

    const second = start();
    const secondUrl = await listen(second);
    try {
      const cookie = await cookieFor(secondUrl);
      const loaded = (await (await fetch(`${secondUrl}/api/meal-plan`, { headers: { cookie } })).json()) as MealPlanResponse;
      expect(loaded.plan.entries.map((entry) => entry.recipeId)).toEqual([B, A, C]);
      expect(loaded.plan.entries[0]?.scale).toBe(0.1);
      const planId = loaded.plan.id;
      clock += 1000;
      const reset = (await (
        await fetch(`${secondUrl}/api/meal-plan/reset`, { method: 'POST', headers: { cookie } })
      ).json()) as MealPlanResponse;
      expect(reset.archivedPlans).toBe(1);
      expect(reset.plan.entries).toEqual([]);
      expect(reset.plan.id).not.toBe(planId);
      expect(reset.groceryStatus).toBe('none');

      for (let n = 0; n < 21; n += 1) {
        clock += 1000;
        await fetch(`${secondUrl}/api/meal-plan/recipes`, {
          method: 'POST',
          headers: { cookie, 'content-type': 'application/json' },
          body: JSON.stringify({ recipeId: A }),
        });
        clock += 1000;
        const archived = (await (
          await fetch(`${secondUrl}/api/meal-plan/reset`, { method: 'POST', headers: { cookie } })
        ).json()) as MealPlanResponse;
        expect(archived.archivedPlans).toBe(Math.min(n + 2, 20));
      }
      const file = JSON.parse(await readFile(path.join(stateDir, 'meal-plan.json'), 'utf8')) as {
        version: number;
        archive: { id: string; entries: { recipeId: string }[] }[];
      };
      expect(file.version).toBe(1);
      expect(file.archive).toHaveLength(20);
      expect(file.archive[0]?.entries[0]?.recipeId).toBe(A);
    } finally {
      await stop(second);
    }

    await writeFile(path.join(stateDir, 'meal-plan.json'), '{');
    const third = start();
    const thirdUrl = await listen(third);
    try {
      const cookie = await cookieFor(thirdUrl);
      const fresh = (await (await fetch(`${thirdUrl}/api/meal-plan`, { headers: { cookie } })).json()) as MealPlanResponse;
      expect(fresh.plan.entries).toEqual([]);
      expect(fresh.archivedPlans).toBe(0);
      const names = await readdir(stateDir);
      expect(names.some((name) => name.startsWith('meal-plan.json.corrupt-'))).toBe(true);
      expect(names.includes('meal-plan.json')).toBe(false);
      expect(logs.some((line) => line.includes('meal plan file unreadable'))).toBe(true);
    } finally {
      await stop(third);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('builds, updates, and converges a grocery list', async () => {
    const clock = Date.parse('2026-11-08T20:00:00Z');
    const lists: StoredList[] = [
      { id: '11111111-1111-4111-8111-111111111111', name: planName(clock), refs: [] },
      { id: '22222222-2222-4222-8222-222222222222', name: planName(clock, 2), refs: [] },
    ];
    const gone = new Set<string>();
    let failBulk = false;
    let seq = 0;
    const hits: Hit[] = [];
    const fake = http.createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const method = req.method ?? 'GET';
        const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
        hits.push({ method, path: url.pathname, body });
        if (url.pathname === '/api/households/shopping/items') {
          sendJson(res, 200, envelope([]));
          return;
        }
        if (url.pathname === '/api/recipes') {
          sendJson(res, 200, envelope([recipeRecord(KNOWN, 'known-recipe')]));
          return;
        }
        if (url.pathname === '/api/groups/self') {
          sendJson(res, 200, { id: 'g', name: 'Home', slug: 'home' });
          return;
        }
        if (url.pathname.startsWith('/api/recipes/')) {
          sendJson(res, 200, recipeRecord(KNOWN, 'known-recipe'));
          return;
        }
        if (url.pathname === '/api/households/shopping/lists' && method === 'GET') {
          sendJson(res, 200, envelope(lists.map((list) => ({ id: list.id, name: list.name }))));
          return;
        }
        if (url.pathname === '/api/households/shopping/lists' && method === 'POST') {
          seq += 1;
          const id = seq === 1 ? LIST : LIST_2;
          const name = isRecord(body) && typeof body.name === 'string' ? body.name : '';
          lists.push({ id, name, refs: [] });
          sendJson(res, 201, { id, name });
          return;
        }
        const bulk = /^\/api\/households\/shopping\/lists\/([^/]+)\/recipe$/.exec(url.pathname);
        if (bulk && method === 'POST') {
          if (failBulk) {
            res.writeHead(500);
            res.end('bulk failed');
            return;
          }
          const list = lists.find((item) => item.id === bulk[1]);
          if (!list || !Array.isArray(body)) {
            sendJson(res, 400, {});
            return;
          }
          for (const entry of body) {
            if (!isRecord(entry) || typeof entry.recipeId !== 'string') continue;
            const quantity = typeof entry.recipeIncrementQuantity === 'number' ? entry.recipeIncrementQuantity : 0;
            const existing = list.refs.find((ref) => ref.recipeId === entry.recipeId);
            if (existing) existing.recipeQuantity += quantity;
            else list.refs.push({ recipeId: entry.recipeId, recipeQuantity: quantity });
          }
          sendJson(res, 200, { id: list.id, name: list.name });
          return;
        }
        const removed = /^\/api\/households\/shopping\/lists\/([^/]+)\/recipe\/([^/]+)\/delete$/.exec(url.pathname);
        if (removed && method === 'POST') {
          const list = lists.find((item) => item.id === removed[1]);
          const amount = isRecord(body) && typeof body.recipeDecrementQuantity === 'number' ? body.recipeDecrementQuantity : 0;
          const ref = list?.refs.find((item) => item.recipeId === removed[2]);
          if (ref) ref.recipeQuantity -= amount;
          sendJson(res, 200, { id: removed[1] });
          return;
        }
        const added = /^\/api\/households\/shopping\/lists\/([^/]+)\/recipe\/([^/]+)$/.exec(url.pathname);
        if (added && method === 'POST') {
          const list = lists.find((item) => item.id === added[1]);
          const amount = isRecord(body) && typeof body.recipeIncrementQuantity === 'number' ? body.recipeIncrementQuantity : 0;
          const ref = list?.refs.find((item) => item.recipeId === added[2]);
          if (ref) ref.recipeQuantity += amount;
          else list?.refs.push({ recipeId: added[2], recipeQuantity: amount });
          sendJson(res, 200, { id: added[1] });
          return;
        }
        const detail = /^\/api\/households\/shopping\/lists\/([^/]+)$/.exec(url.pathname);
        if (detail && method === 'GET') {
          const list = lists.find((item) => item.id === detail[1]);
          if (!list || gone.has(detail[1])) {
            sendJson(res, 404, { detail: 'missing' });
            return;
          }
          sendJson(res, 200, {
            id: list.id,
            name: list.name,
            recipeReferences: list.refs.map((ref) => ({ recipeId: ref.recipeId, recipeQuantity: ref.recipeQuantity })),
          });
          return;
        }
        res.writeHead(500);
        res.end('unexpected');
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    const mealieUrl = await listen(fake);
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-plan-grocery-'));
    const app = createApp({
      mealieUrl,
      mealieToken: TOKEN,
      passcode: PASS,
      sessionSecret: SECRET,
      staticDir: stateDir,
      stateDir,
      now: () => clock,
      log: () => undefined,
    });
    const url = await listen(app);
    try {
      const cookie = await cookieFor(url);
      const headers = { cookie, 'content-type': 'application/json' };
      const empty = await fetch(`${url}/api/meal-plan/grocery-list`, { method: 'POST', headers, body: JSON.stringify({ mode: 'create' }) });
      expect(empty.status).toBe(400);
      expect(await empty.json()).toMatchObject({ error: 'plan_empty' });
      expect(hits.filter((hit) => hit.path.startsWith('/api/households/'))).toHaveLength(0);

      async function add(id: string, scale?: number): Promise<MealPlanResponse> {
        const res = await fetch(`${url}/api/meal-plan/recipes`, {
          method: 'POST',
          headers,
          body: JSON.stringify(scale === undefined ? { recipeId: id } : { recipeId: id, scale }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as MealPlanResponse;
      }
      await add(A, 1);
      await add(B, 2);
      await add(C, 1);
      const parallel = await Promise.all([
        fetch(`${url}/api/meal-plan/grocery-list`, { method: 'POST', headers, body: JSON.stringify({ mode: 'create' }) }),
        fetch(`${url}/api/meal-plan/grocery-list`, { method: 'POST', headers, body: JSON.stringify({ mode: 'create' }) }),
      ]);
      const parallelBodies = (await Promise.all(parallel.map(async (res) => {
        expect(res.status).toBe(200);
        return (await res.json()) as GroceryListResponse;
      })));
      expect(parallelBodies.map((body) => body.action).sort()).toEqual(['created', 'unchanged']);
      expect(parallelBodies.every((body) => body.list.name === planName(clock, 3) && body.groceryStatus === 'current')).toBe(true);
      const creates = hits.filter((hit) => hit.method === 'POST' && hit.path === '/api/households/shopping/lists');
      const bulks = hits.filter((hit) => hit.method === 'POST' && hit.path === `/api/households/shopping/lists/${LIST}/recipe`);
      expect(creates).toHaveLength(1);
      expect(creates[0]?.body).toEqual({ name: planName(clock, 3) });
      expect(bulks).toHaveLength(1);
      expect(bulks[0]?.body).toEqual([
        { recipeId: A, recipeIncrementQuantity: 1 },
        { recipeId: B, recipeIncrementQuantity: 2 },
        { recipeId: C, recipeIncrementQuantity: 1 },
      ]);
      const writes = () => hits.filter((hit) => hit.method === 'POST' && hit.path.includes('/shopping/lists')).length;
      const afterCreate = writes();
      const third = (await (
        await fetch(`${url}/api/meal-plan/grocery-list`, { method: 'POST', headers, body: JSON.stringify({ mode: 'update' }) })
      ).json()) as GroceryListResponse;
      expect(third.action).toBe('unchanged');
      expect(writes()).toBe(afterCreate);

      await fetch(`${url}/api/meal-plan/recipes/${A}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ scale: 2 }),
      });
      await fetch(`${url}/api/meal-plan/recipes/${B}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ scale: 1 }),
      });
      await fetch(`${url}/api/meal-plan/recipes/${C}`, { method: 'DELETE', headers: { cookie } });
      await add(D, 1.5);
      const list = lists.find((item) => item.id === LIST);
      list?.refs.push({ recipeId: F, recipeQuantity: 4 });
      const beforeDiff = hits.length;
      const updated = (await (
        await fetch(`${url}/api/meal-plan/grocery-list`, { method: 'POST', headers, body: JSON.stringify({ mode: 'update' }) })
      ).json()) as GroceryListResponse;
      expect(updated.action).toBe('updated');
      expect(updated.groceryStatus).toBe('current');
      const diffHits = hits.slice(beforeDiff).filter((hit) => hit.method === 'POST');
      expect(diffHits.map((hit) => ({ path: hit.path, body: hit.body }))).toEqual([
        { path: `/api/households/shopping/lists/${LIST}/recipe/${A}`, body: { recipeIncrementQuantity: 1 } },
        { path: `/api/households/shopping/lists/${LIST}/recipe/${B}/delete`, body: { recipeDecrementQuantity: 1 } },
        { path: `/api/households/shopping/lists/${LIST}/recipe/${D}`, body: { recipeIncrementQuantity: 1.5 } },
        { path: `/api/households/shopping/lists/${LIST}/recipe/${C}/delete`, body: { recipeDecrementQuantity: 1 } },
      ]);
      expect(diffHits.some((hit) => hit.path.includes(F))).toBe(false);

      gone.add(LIST);
      await fetch(`${url}/api/meal-plan/recipes/${A}`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ scale: 3 }),
      });
      const missing = await fetch(`${url}/api/meal-plan/grocery-list`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode: 'update' }),
      });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: 'grocery_list_gone' });
      const kept = (await (await fetch(`${url}/api/meal-plan`, { headers: { cookie } })).json()) as MealPlanResponse;
      expect(kept.groceryStatus).toBe('outdated');
      expect(kept.plan.groceryList?.listId).toBe(LIST);

      failBulk = true;
      const failed = await fetch(`${url}/api/meal-plan/grocery-list`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ mode: 'create' }),
      });
      expect(failed.status).toBe(503);
      expect(await failed.json()).toMatchObject({ error: 'mealie_unavailable' });
      const parked = (await (await fetch(`${url}/api/meal-plan`, { headers: { cookie } })).json()) as MealPlanResponse;
      expect(parked.groceryStatus).toBe('outdated');
      expect(parked.plan.groceryList?.listId).toBe(LIST_2);
      expect(parked.plan.groceryList?.entries).toEqual([]);
      failBulk = false;
      const converged = (await (
        await fetch(`${url}/api/meal-plan/grocery-list`, { method: 'POST', headers, body: JSON.stringify({ mode: 'update' }) })
      ).json()) as GroceryListResponse;
      expect(converged.action).toBe('updated');
      expect(converged.groceryStatus).toBe('current');
      expect(converged.list.id).toBe(LIST_2);
    } finally {
      await stop(app);
      await stop(fake);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('deletes the linked grocery list only when reset asks', async () => {
    const clock = Date.parse('2026-11-08T20:00:00Z');
    const decoy = '11111111-1111-4111-8111-111111111111';
    const list3 = 'cdcdcdcd-cdcd-4cdc-8cdc-cdcdcdcdcdcd';
    const list4 = 'dededede-dede-4ded-8ded-dededededede';
    const createdIds = [LIST, LIST_2, list3, list4];
    const lists: StoredList[] = [{ id: decoy, name: 'Other', refs: [] }];
    let seq = 0;
    let deleteMode: 'ok' | 'missing' | 'error' = 'ok';
    const hits: Hit[] = [];
    const fake = http.createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const method = req.method ?? 'GET';
        const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
        hits.push({ method, path: url.pathname, body });
        if (url.pathname === '/api/households/shopping/items') {
          sendJson(res, 200, envelope([]));
          return;
        }
        if (url.pathname === '/api/households/shopping/lists' && method === 'GET') {
          sendJson(res, 200, envelope(lists.map((list) => ({ id: list.id, name: list.name }))));
          return;
        }
        if (url.pathname === '/api/households/shopping/lists' && method === 'POST') {
          const id = createdIds[seq];
          seq += 1;
          const name = isRecord(body) && typeof body.name === 'string' ? body.name : '';
          if (!id) {
            res.writeHead(500);
            res.end('too many lists');
            return;
          }
          lists.push({ id, name, refs: [] });
          sendJson(res, 201, { id, name });
          return;
        }
        const detail = /^\/api\/households\/shopping\/lists\/([^/]+)$/.exec(url.pathname);
        if (detail && method === 'DELETE') {
          if (deleteMode === 'error') {
            res.writeHead(500);
            res.end('delete failed');
            return;
          }
          if (deleteMode === 'missing' || !lists.some((list) => list.id === detail[1])) {
            sendJson(res, 404, { detail: 'missing' });
            return;
          }
          const index = lists.findIndex((list) => list.id === detail[1]);
          const list = lists[index];
          if (list) lists.splice(index, 1);
          sendJson(res, 200, { id: detail[1], name: list?.name ?? '' });
          return;
        }
        const bulk = /^\/api\/households\/shopping\/lists\/([^/]+)\/recipe$/.exec(url.pathname);
        if (bulk && method === 'POST') {
          sendJson(res, 200, { id: bulk[1] });
          return;
        }
        res.writeHead(500);
        res.end('unexpected');
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
    const mealieUrl = await listen(fake);
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-plan-reset-'));
    const filePath = path.join(stateDir, 'meal-plan.json');
    let app = createApp({
      mealieUrl,
      mealieToken: TOKEN,
      passcode: PASS,
      sessionSecret: SECRET,
      staticDir: stateDir,
      stateDir,
      now: () => clock,
      log: () => undefined,
    });
    let url = await listen(app);
    let reloaded: http.Server | undefined;
    try {
      const cookie = await cookieFor(url);
      const headers = { cookie, 'content-type': 'application/json' };
      const deleteHits = () => hits.filter((hit) => hit.method === 'DELETE');

      async function add(id: string, scale = 1): Promise<void> {
        const res = await fetch(`${url}/api/meal-plan/recipes`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ recipeId: id, scale }),
        });
        expect(res.status).toBe(200);
      }
      async function build(): Promise<GroceryListResponse> {
        const res = await fetch(`${url}/api/meal-plan/grocery-list`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ mode: 'create' }),
        });
        expect(res.status).toBe(200);
        return (await res.json()) as GroceryListResponse;
      }
      async function reset(body?: unknown): Promise<{ status: number; json: ResetPlanResponse & { error?: string } }> {
        const res = await fetch(`${url}/api/meal-plan/reset`, {
          method: 'POST',
          headers: body === undefined ? { cookie } : headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        return { status: res.status, json: (await res.json()) as ResetPlanResponse & { error?: string } };
      }

      await add(A);
      const unlinked = await reset({ deleteGroceryList: true, listId: decoy });
      expect(unlinked.status).toBe(200);
      expect(unlinked.json.plan.entries).toEqual([]);
      expect(unlinked.json.deletedList).toBeUndefined();
      expect(deleteHits()).toHaveLength(0);

      await add(A, 1);
      await add(B, 2);
      const keptList = await build();
      const keptId = keptList.list.id;
      const beforeKeep = deleteHits().length;
      const kept = await reset();
      expect(kept.status).toBe(200);
      expect(kept.json.plan.entries).toEqual([]);
      expect(kept.json.plan.groceryList).toBeUndefined();
      expect(kept.json.deletedList).toBeUndefined();
      expect(deleteHits()).toHaveLength(beforeKeep);
      expect(lists.some((list) => list.id === keptId)).toBe(true);
      expect(lists.some((list) => list.id === decoy)).toBe(true);

      await add(A, 1);
      const linked = await build();
      const beforeDelete = deleteHits().length;
      const removed = await reset({ deleteGroceryList: true, listId: decoy });
      expect(removed.status).toBe(200);
      expect(removed.json.plan.entries).toEqual([]);
      expect(removed.json.groceryStatus).toBe('none');
      expect(removed.json.deletedList).toEqual({ id: linked.list.id, name: linked.list.name });
      expect(removed.json.plan.id).not.toBe(linked.plan.id);
      const deleted = deleteHits().slice(beforeDelete);
      expect(deleted.map((hit) => hit.path)).toEqual([`/api/households/shopping/lists/${linked.list.id}`]);
      expect(lists.some((list) => list.id === linked.list.id)).toBe(false);
      expect(lists.some((list) => list.id === decoy)).toBe(true);
      expect(lists.some((list) => list.id === keptId)).toBe(true);

      await add(B, 2);
      const missingList = await build();
      deleteMode = 'missing';
      const missing = await reset({ deleteGroceryList: true, listId: decoy });
      expect(missing.status).toBe(200);
      expect(missing.json.plan.entries).toEqual([]);
      expect(missing.json.deletedList).toEqual({ id: missingList.list.id, name: missingList.list.name });
      expect(deleteHits().at(-1)?.path).toBe(`/api/households/shopping/lists/${missingList.list.id}`);
      expect(lists.some((list) => list.id === missingList.list.id)).toBe(true);

      await add(A, 1);
      await add(B, 2);
      const stuck = await build();
      deleteMode = 'error';
      const beforeFail = await readFile(filePath, 'utf8');
      const failed = await reset({ deleteGroceryList: true, listId: decoy });
      expect(failed.status).toBe(503);
      expect(failed.json.error).toBe('mealie_unavailable');
      expect(lists.some((list) => list.id === stuck.list.id)).toBe(true);
      expect(deleteHits().at(-1)?.path).toBe(`/api/households/shopping/lists/${stuck.list.id}`);

      await stop(fake);
      const offline = await reset({ deleteGroceryList: true });
      expect(offline.status).toBe(503);
      expect(offline.json.error).toBe('mealie_unavailable');
      expect(await readFile(filePath, 'utf8')).toBe(beforeFail);

      const still = (await (await fetch(`${url}/api/meal-plan`, { headers: { cookie } })).json()) as MealPlanResponse;
      expect(still.plan.entries.map((entry) => entry.recipeId)).toEqual([A, B]);
      expect(still.plan.groceryList?.listId).toBe(stuck.list.id);
      expect(still.plan.groceryList?.listName).toBe(stuck.list.name);

      reloaded = createApp({
        mealieUrl,
        mealieToken: TOKEN,
        passcode: PASS,
        sessionSecret: SECRET,
        staticDir: stateDir,
        stateDir,
        now: () => clock,
        log: () => undefined,
      });
      const reloadedUrl = await listen(reloaded);
      const againCookie = await cookieFor(reloadedUrl);
      const loaded = (await (
        await fetch(`${reloadedUrl}/api/meal-plan`, { headers: { cookie: againCookie } })
      ).json()) as MealPlanResponse;
      expect(loaded.plan.id).toBe(still.plan.id);
      expect(loaded.plan.entries).toEqual(still.plan.entries);
      expect(loaded.plan.groceryList).toEqual(still.plan.groceryList);
      expect(loaded.archivedPlans).toBe(still.archivedPlans);
    } finally {
      await stop(app);
      if (reloaded) await stop(reloaded);
      await stop(fake).catch(() => undefined);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('checks the recipe index once it has been loaded', async () => {
    const fake = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname === '/api/recipes') {
        sendJson(res, 200, envelope([recipeRecord(KNOWN, 'known-recipe')]));
        return;
      }
      if (url.pathname === '/api/groups/self') {
        sendJson(res, 500, {});
        return;
      }
      if (url.pathname.startsWith('/api/recipes/')) {
        sendJson(res, 200, recipeRecord(KNOWN, 'known-recipe'));
        return;
      }
      sendJson(res, 500, {});
    });
    const mealieUrl = await listen(fake);
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-plan-index-'));
    const app = createApp({
      mealieUrl,
      mealieToken: TOKEN,
      passcode: PASS,
      sessionSecret: SECRET,
      staticDir: stateDir,
      stateDir,
    });
    const url = await listen(app);
    try {
      const cookie = await cookieFor(url);
      const headers = { cookie, 'content-type': 'application/json' };
      const before = await fetch(`${url}/api/meal-plan/recipes`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ recipeId: A }),
      });
      expect(before.status).toBe(200);
      const index = await fetch(`${url}/api/recipes`, { headers: { cookie } });
      expect(index.status).toBe(200);
      const missing = await fetch(`${url}/api/meal-plan/recipes`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ recipeId: B }),
      });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: 'recipe_not_found' });
      const present = await fetch(`${url}/api/meal-plan/recipes`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ recipeId: KNOWN }),
      });
      expect(present.status).toBe(200);
    } finally {
      await stop(app);
      await stop(fake);
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
