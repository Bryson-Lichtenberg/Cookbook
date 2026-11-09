import { mkdtemp, rm } from 'node:fs/promises';
import * as http from 'node:http';
import type { ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { RecipeDetailResponse, RecipeIndexResponse } from '../../shared/types.ts';
import { createApp } from '../../server/app.ts';

const TOKEN = 'mealie-token-SHOULD_NOT_leak_zz';
const PASS = 'correct-horse-battery';
const SECRET = '0123456789abcdef0123456789abcdef';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const C = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TEST_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CSP =
  "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

type RecipeRecord = {
  id: string;
  slug: string;
  name: string;
  updatedAt: string;
  tags?: { name: string }[];
};

type Hit = { method: string; path: string; search: string; authorization?: string; accept?: string };

function fullOf(record: RecipeRecord): Record<string, unknown> {
  return {
    ...record,
    createdAt: '2026-01-01T00:00:00.000Z',
    image: 'imgkey',
    tools: [],
    recipeServings: 2,
    recipeIngredient: [{ quantity: 1, food: { name: 'Salt' }, display: '1 salt', note: '', title: null, unit: null }],
    recipeInstructions: [{ text: 'Stir.' }],
    notes: [],
    extras: { sourceSection: 'Breakfast' },
  };
}

function summaryOf(record: RecipeRecord): Record<string, unknown> {
  return {
    id: record.id,
    slug: record.slug,
    name: record.name,
    image: 'imgkey',
    updatedAt: record.updatedAt,
    tags: record.tags ?? [],
  };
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

function json(res: ServerResponse, status: number, body: unknown, extra?: Record<string, string | number>): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...extra });
  res.end(payload);
}

async function waitFor(check: () => boolean): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > 1500) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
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

describe('recipe index API', () => {
  it('caches summaries, refetches only changes, and serves a restart from disk', async () => {
    const hits: Hit[] = [];
    let clock = 1_700_000_000_000;
    let down = false;
    let recipes: RecipeRecord[] = [
      { id: A, slug: 'salt-chicken', name: 'Salt Chicken', updatedAt: 't1' },
      { id: TEST_ID, slug: 'test-drink', name: 'TEST drink', updatedAt: 't1', tags: [{ name: 'TEST' }] },
      { id: B, slug: 'pepper-rice', name: 'Pepper Rice', updatedAt: 't1' },
    ];
    const fake = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      hits.push({
        method: req.method ?? '',
        path: url.pathname,
        search: url.search,
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        accept: typeof req.headers.accept === 'string' ? req.headers.accept : undefined,
      });
      if (down) {
        res.writeHead(500);
        res.end('down');
        return;
      }
      if (url.pathname === '/api/groups/self') {
        json(res, 200, { id: 'group', name: 'Home', slug: 'home' });
        return;
      }
      if (url.pathname === '/api/recipes') {
        const page = Number(url.searchParams.get('page'));
        const items = page === 1 ? recipes.slice(0, 2) : recipes.slice(2);
        json(res, 200, { page, per_page: 200, total: recipes.length, total_pages: 2, items: items.map(summaryOf) });
        return;
      }
      const slug = url.pathname.replace('/api/recipes/', '');
      const record = recipes.find((item) => item.slug === slug);
      if (!record) {
        json(res, 404, { detail: 'missing' });
        return;
      }
      json(res, 200, fullOf(record));
    });
    const mealieUrl = await listen(fake);
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-recipes-'));
    const logs: string[] = [];
    const app = createApp({
      mealieUrl,
      mealieToken: TOKEN,
      passcode: PASS,
      sessionSecret: SECRET,
      staticDir: stateDir,
      stateDir,
      mealiePublicUrl: 'http://mealie.example',
      now: () => clock,
      recipeIndexTtlMs: 15_000,
      log: (line) => logs.push(line),
    });
    const url = await listen(app);
    try {
      const open = await fetch(`${url}/api/recipes`);
      expect(open.status).toBe(401);

      const cookie = await cookieFor(url);
      const first = await fetch(`${url}/api/recipes`, { headers: { cookie, 'accept-encoding': 'gzip' } });
      expect(first.status).toBe(200);
      expect(first.headers.get('content-encoding')).toBe('gzip');
      expect(first.headers.get('vary')).toBe('Accept-Encoding');
      expect(first.headers.get('cache-control')).toBe('no-store');
      const index = (await first.json()) as RecipeIndexResponse;
      expect(index.stale).toBe(false);
      expect(index.recipes.map((item) => item.slug)).toEqual(['salt-chicken', 'pepper-rice']);
      expect(index.recipes[0]?.foods).toEqual(['salt']);
      expect(index.recipes[0]?.section).toBe('Breakfast');
      const pages = hits.filter((hit) => hit.path === '/api/recipes').map((hit) => new URLSearchParams(hit.search).get('perPage'));
      expect(pages).toEqual(['200', '200']);
      const fullPaths = hits.filter((hit) => hit.path.startsWith('/api/recipes/')).map((hit) => hit.path);
      expect(fullPaths).toEqual(['/api/recipes/salt-chicken', '/api/recipes/pepper-rice']);
      expect(hits.some((hit) => hit.path === '/api/groups/self')).toBe(true);

      const beforeSecond = hits.length;
      const plain = await fetch(`${url}/api/recipes`, { headers: { cookie, 'accept-encoding': 'identity' } });
      expect(plain.headers.get('content-encoding')).toBeNull();
      expect(plain.headers.get('vary')).toBe('Accept-Encoding');
      const plainBody = (await plain.json()) as RecipeIndexResponse;
      expect(plainBody.recipes).toHaveLength(2);
      expect(hits.length).toBe(beforeSecond);

      const detail = await fetch(`${url}/api/recipes/pepper-rice`, { headers: { cookie } });
      expect(detail.status).toBe(200);
      const detailBody = (await detail.json()) as RecipeDetailResponse;
      expect(detailBody.recipe.mealieUrl).toBe('http://mealie.example/g/home/r/pepper-rice');
      expect(detailBody.recipe.name).toBe('Pepper Rice');
      expect(hits.length).toBe(beforeSecond);

      const badSlug = await fetch(`${url}/api/recipes/Not_A_Slug`, { headers: { cookie } });
      expect(badSlug.status).toBe(400);
      expect(await badSlug.json()).toMatchObject({ error: 'bad_request' });
      for (const attempt of ['%2e%2e', '..%2f..%2fapi%2fusers', 'pepper-rice%2f..']) {
        const traversal = await fetch(`${url}/api/recipes/${attempt}`, { headers: { cookie } });
        expect([400, 404]).toContain(traversal.status);
      }
      expect(hits.length).toBe(beforeSecond);
      const missing = await fetch(`${url}/api/recipes/does-not-exist`, { headers: { cookie } });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: 'recipe_not_found' });

      clock += 16_000;
      recipes = [
        { id: B, slug: 'pepper-rice', name: 'Pepper Rice', updatedAt: 't2' },
        { id: C, slug: 'citrus-salad', name: 'Citrus Salad', updatedAt: 't1' },
      ];
      const refreshed = await fetch(`${url}/api/recipes`, { headers: { cookie } });
      const refreshedBody = (await refreshed.json()) as RecipeIndexResponse;
      expect(refreshedBody.recipes.map((item) => item.slug)).toEqual(['pepper-rice', 'citrus-salad']);
      const fullAfter = hits.filter((hit) => hit.path.startsWith('/api/recipes/')).map((hit) => hit.path);
      expect(fullAfter).toEqual([
        '/api/recipes/salt-chicken',
        '/api/recipes/pepper-rice',
        '/api/recipes/pepper-rice',
        '/api/recipes/citrus-salad',
      ]);

      const restarted = createApp({
        mealieUrl,
        mealieToken: TOKEN,
        passcode: PASS,
        sessionSecret: SECRET,
        staticDir: stateDir,
        stateDir,
        mealiePublicUrl: 'http://mealie.example',
        now: () => clock,
        recipeIndexTtlMs: 15_000,
        log: (line) => logs.push(line),
      });
      const restartedUrl = await listen(restarted);
      try {
        const againCookie = await cookieFor(restartedUrl);
        const marker = hits.length;
        const again = await fetch(`${restartedUrl}/api/recipes/citrus-salad`, { headers: { cookie: againCookie } });
        expect(again.status).toBe(200);
        expect(((await again.json()) as RecipeDetailResponse).recipe.name).toBe('Citrus Salad');
        expect(hits.length).toBe(marker);

        down = true;
        clock += 16_000;
        const stale = await fetch(`${restartedUrl}/api/recipes`, { headers: { cookie: againCookie } });
        expect(stale.status).toBe(200);
        const staleBody = (await stale.json()) as RecipeIndexResponse;
        expect(staleBody.stale).toBe(true);
        expect(staleBody.recipes.map((item) => item.slug)).toEqual(['pepper-rice', 'citrus-salad']);
        const staleDetail = await fetch(`${restartedUrl}/api/recipes/missing-slug`, { headers: { cookie: againCookie } });
        expect(staleDetail.status).toBe(404);
        expect(await staleDetail.json()).toMatchObject({ error: 'recipe_not_found' });
      } finally {
        await stop(restarted);
      }
      expect(logs.join('\n')).not.toContain(TOKEN);
    } finally {
      await stop(app);
      await stop(fake);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('returns 503 when Mealie is down and nothing is cached', async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-recipes-empty-'));
    const app = createApp({
      mealieUrl: 'http://127.0.0.1:9',
      mealieToken: TOKEN,
      passcode: PASS,
      sessionSecret: SECRET,
      staticDir: stateDir,
      stateDir,
      recipeIndexTtlMs: 15_000,
    });
    const url = await listen(app);
    try {
      const cookie = await cookieFor(url);
      const res = await fetch(`${url}/api/recipes`, { headers: { cookie } });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: 'mealie_unavailable' });
    } finally {
      await stop(app);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('shares one refresh and fetches at most four full recipes at a time', async () => {
    const hits: string[] = [];
    let releaseSummaries: (() => void) | undefined;
    const held: ServerResponse[] = [];
    const records = ['one', 'two', 'three', 'four', 'five', 'six'].map((slug, index) => ({
      id: `eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee${index}`,
      slug,
      name: slug,
      updatedAt: 't1',
    }));
    const fake = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      hits.push(url.pathname + url.search);
      if (url.pathname === '/api/groups/self') {
        json(res, 200, { slug: 'home', id: 'g', name: 'Home' });
        return;
      }
      if (url.pathname === '/api/recipes') {
        void new Promise<void>((resolve) => {
          releaseSummaries = resolve;
        }).then(() => {
          json(res, 200, { page: 1, per_page: 200, total: records.length, total_pages: 1, items: records.map(summaryOf) });
        });
        return;
      }
      held.push(res);
    });
    const mealieUrl = await listen(fake);
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-recipes-pool-'));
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
      const first = fetch(`${url}/api/recipes`, { headers: { cookie } });
      const second = fetch(`${url}/api/recipes`, { headers: { cookie } });
      await waitFor(() => hits.filter((hit) => hit.startsWith('/api/recipes?')).length === 1);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(hits.filter((hit) => hit.startsWith('/api/recipes?'))).toHaveLength(1);
      releaseSummaries?.();
      await waitFor(() => held.length >= 4);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(held).toHaveLength(4);
      for (const waiting of held.splice(0)) {
        json(waiting, 200, fullOf(records[0] ?? records[0]!));
      }
      await waitFor(() => held.length + 4 >= 6 || hits.filter((hit) => hit.startsWith('/api/recipes/')).length >= 6);
      while (held.length > 0) {
        const waiting = held.shift();
        if (waiting) json(waiting, 200, fullOf(records[0]!));
      }
      await waitFor(() => hits.filter((hit) => hit.startsWith('/api/recipes/')).length >= 6);
      const bodies = await Promise.all([first, second]);
      expect(bodies[0]?.status).toBe(200);
      expect(bodies[1]?.status).toBe(200);
    } finally {
      for (const waiting of held) waiting.end();
      await stop(app);
      await stop(fake);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('proxies recipe images and gzip-negotiates the index', async () => {
    const hits: Hit[] = [];
    const fake = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      hits.push({
        method: req.method ?? '',
        path: url.pathname,
        search: url.search,
        authorization: typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined,
        accept: typeof req.headers.accept === 'string' ? req.headers.accept : undefined,
      });
      if (url.pathname.includes(`/${B}/`)) {
        json(res, 404, { detail: 'nope' });
        return;
      }
      if (url.pathname.includes('/images/tiny-original.webp')) {
        res.writeHead(401);
        res.end('no');
        return;
      }
      if (url.pathname.includes('/images/min-original.webp')) {
        res.writeHead(500);
        res.end('boom');
        return;
      }
      if (url.pathname.includes('/images/original.webp')) {
        const body = Buffer.from('webp-bytes');
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': body.length });
        res.end(body);
        return;
      }
      if (url.pathname === '/api/recipes') {
        json(res, 200, { page: 1, per_page: 200, total: 0, total_pages: 1, items: [] });
        return;
      }
      json(res, 404, {});
    });
    const mealieUrl = await listen(fake);
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-images-'));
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
      const imagePath = `/api/recipe-images/${A}/original`;
      const locked = await fetch(`${url}${imagePath}`);
      expect(locked.status).toBe(401);
      const badId = await fetch(`${url}/api/recipe-images/not-a-uuid/original`);
      expect(badId.status).toBe(400);
      const badSize = await fetch(`${url}/api/recipe-images/${A}/huge`);
      expect(badSize.status).toBe(400);

      const cookie = await cookieFor(url);
      const image = await fetch(`${url}${imagePath}?v=imgkey`, { headers: { cookie } });
      expect(image.status).toBe(200);
      expect(image.headers.get('content-type')).toBe('image/jpeg');
      expect(image.headers.get('content-length')).toBe(String(Buffer.byteLength('webp-bytes')));
      expect(image.headers.get('cache-control')).toBe('private, max-age=31536000, immutable');
      expect(image.headers.get('content-security-policy')).toBe(CSP);
      expect(image.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await image.text()).toBe('webp-bytes');
      expect([...image.headers.keys()].some((key) => key.startsWith('access-control-'))).toBe(false);
      const short = await fetch(`${url}${imagePath}`, { headers: { cookie } });
      expect(short.headers.get('cache-control')).toBe('private, max-age=300');
      await short.arrayBuffer();

      const missing = await fetch(`${url}/api/recipe-images/${B}/original`, { headers: { cookie } });
      expect(missing.status).toBe(404);
      expect(await missing.json()).toMatchObject({ error: 'not_found' });
      const denied = await fetch(`${url}/api/recipe-images/${A}/tiny`, { headers: { cookie } });
      expect(denied.status).toBe(502);
      expect(await denied.json()).toMatchObject({ error: 'mealie_auth_failed' });
      const unavailable = await fetch(`${url}/api/recipe-images/${A}/min`, { headers: { cookie } });
      expect(unavailable.status).toBe(503);
      expect(await unavailable.json()).toMatchObject({ error: 'mealie_unavailable' });

      const imageHits = hits.filter((hit) => hit.path.includes('/images/'));
      expect(imageHits.every((hit) => hit.authorization === `Bearer ${TOKEN}`)).toBe(true);
      expect(imageHits.map((hit) => hit.path)).toEqual([
        `/api/media/recipes/${A}/images/original.webp`,
        `/api/media/recipes/${A}/images/original.webp`,
        `/api/media/recipes/${B}/images/original.webp`,
        `/api/media/recipes/${A}/images/tiny-original.webp`,
        `/api/media/recipes/${A}/images/min-original.webp`,
      ]);
      expect(imageHits.every((hit) => hit.accept === 'image/webp')).toBe(true);

      const gzip = await fetch(`${url}/api/recipes`, { headers: { cookie, 'accept-encoding': 'gzip, deflate' } });
      expect(gzip.headers.get('content-encoding')).toBe('gzip');
      expect(await gzip.json()).toMatchObject({ recipes: [], stale: false });
      const identity = await fetch(`${url}/api/recipes`, { headers: { cookie, 'accept-encoding': 'gzip;q=0' } });
      expect(identity.headers.get('content-encoding')).toBeNull();
      expect(await identity.json()).toMatchObject({ recipes: [] });
    } finally {
      await stop(app);
      await stop(fake);
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
