import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import * as http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { ProductPick, ProductPicksResponse, SaveProductPickResponse } from '../../shared/types.ts';
import { createApp } from '../../server/app.ts';
import { createProductPicks, type ProductPicksService } from '../../server/productPicks.ts';

const TOKEN = 'mealie-token-SHOULD_NOT_leak_zz';
const PASS = 'correct-horse-battery';
const SECRET = '0123456789abcdef0123456789abcdef';
const FOOD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const MILK_KEY = `food:${FOOD}`;
const WALMART_MILK = 'https://www.walmart.com/ip/Great-Value-Whole-Milk/10450114';
const WALMART_EGGS = 'https://www.walmart.com/ip/22222';
const SAMS_MILK = 'https://www.samsclub.com/ip/Member-s-Mark-Milk/13600012345';
const GOTO =
  'https://goto.walmart.com/m/6481393/1398372/16662?veh=aff&sourceid=imp_000011112222333344&u=https://www.walmart.com/ip/20492418995%3F';
const SHORT_MESSAGE = "Couldn't open that short link. Open the product and copy the link from the address bar.";
const T0 = Date.parse('2026-11-08T18:00:00.000Z');

const LINK_CASES: [string, string][] = [
  ['no url here', "Paste a Walmart or Sam's Club product link."],
  ['https://www.amazon.com/dp/B001', "That link isn't from Walmart or Sam's Club."],
  ['https://www.walmart.com/search?q=milk', "That link isn't a product page. Open the product, then copy its link."],
];

type Harness = {
  picks: ProductPicksService;
  dir: string;
  logs: string[];
  clock: { value: number };
};

async function withPicks(
  run: (harness: Harness) => Promise<void>,
  resolveRedirect?: (url: string) => Promise<string | null>,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-picks-'));
  const logs: string[] = [];
  const clock = { value: T0 };
  const picks = createProductPicks({
    stateDir: dir,
    now: () => clock.value,
    log: (line) => logs.push(line),
    resolveRedirect,
  });
  try {
    await run({ picks, dir, logs, clock });
  } finally {
    await rm(dir, { recursive: true, force: true });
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

async function cookieFor(url: string): Promise<string> {
  const res = await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ passcode: PASS }),
  });
  expect(res.status).toBe(204);
  return res.headers.getSetCookie()[0]?.split(';')[0] ?? '';
}

function storedPick(index: number, updatedAt: string): ProductPick {
  const productId = String(10000 + index);
  return {
    key: `name:item-${index}`,
    retailer: 'walmart',
    productId,
    productName: '',
    productUrl: `https://www.walmart.com/ip/${productId}`,
    quantity: 1,
    itemName: `Item ${index}`,
    updatedAt,
  };
}

describe('product picks service', () => {
  it('upserts by key and retailer and moves the saved pick to the front', async () => {
    await withPicks(async ({ picks, clock, dir }) => {
      const first = await picks.save({
        key: `food:${FOOD.toUpperCase()}`,
        itemName: '  Whole   milk\n',
        link: `See ${WALMART_MILK}?athbdg=L1600.`,
        quantity: 2,
      });
      expect(first.pick).toMatchObject({
        key: MILK_KEY,
        retailer: 'walmart',
        productId: '10450114',
        productName: 'Great Value Whole Milk',
        productUrl: 'https://www.walmart.com/ip/10450114',
        quantity: 2,
        itemName: 'Whole milk',
        updatedAt: new Date(T0).toISOString(),
      });
      expect(first.picks[0]).toBe(first.pick);

      const sams = await picks.save({ key: MILK_KEY, itemName: 'Whole milk', link: SAMS_MILK });
      expect(sams.pick).toMatchObject({
        retailer: 'samsclub',
        productId: '13600012345',
        productName: 'Member s Mark Milk',
        productUrl: 'https://www.samsclub.com/ip/13600012345',
        quantity: 1,
      });
      expect(sams.picks.map((pick) => pick.retailer)).toEqual(['samsclub', 'walmart']);

      const eggs = await picks.save({ key: 'name:eggs', itemName: 'Eggs', link: WALMART_EGGS });
      expect(eggs.picks.map((pick) => `${pick.retailer}:${pick.key}`)).toEqual([
        'walmart:name:eggs',
        'samsclub:' + MILK_KEY,
        'walmart:' + MILK_KEY,
      ]);
      expect(eggs.picks[0]?.productName).toBe('');

      clock.value += 1000;
      const replaced = await picks.save({
        key: MILK_KEY,
        itemName: 'Whole milk',
        link: 'https://www.walmart.com/ip/Organic-Milk/20492418995',
        quantity: 3,
      });
      expect(replaced.picks.map((pick) => `${pick.retailer}:${pick.productId}`)).toEqual([
        'walmart:20492418995',
        'walmart:22222',
        'samsclub:13600012345',
      ]);
      expect(replaced.pick.quantity).toBe(3);
      expect(replaced.pick.updatedAt).toBe(new Date(clock.value).toISOString());
      expect(replaced.picks[2]).toMatchObject({ retailer: 'samsclub', productId: '13600012345', quantity: 1 });

      const file = JSON.parse(await readFile(path.join(dir, 'product-picks.json'), 'utf8')) as {
        version: number;
        picks: ProductPick[];
      };
      expect(file.version).toBe(1);
      expect(file.picks).toHaveLength(3);
    });
  });

  it('removes one retailer and leaves the file untouched when nothing changes', async () => {
    await withPicks(async ({ picks, dir }) => {
      await expect(picks.remove({ key: MILK_KEY, retailer: 'walmart' })).resolves.toEqual({ picks: [] });
      await expect(readFile(path.join(dir, 'product-picks.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });

      await picks.save({ key: MILK_KEY, itemName: 'Milk', link: WALMART_MILK });
      await picks.save({ key: MILK_KEY, itemName: 'Milk', link: SAMS_MILK });
      await picks.save({ key: 'name:eggs', itemName: 'Eggs', link: WALMART_EGGS });
      const removed = await picks.remove({ key: MILK_KEY, retailer: 'walmart' });
      expect(removed.picks.map((pick) => `${pick.retailer}:${pick.key}`)).toEqual(['walmart:name:eggs', 'samsclub:' + MILK_KEY]);

      const file = path.join(dir, 'product-picks.json');
      const before = await readFile(file, 'utf8');
      const again = await picks.remove({ key: MILK_KEY, retailer: 'walmart' });
      expect(again.picks).toEqual(removed.picks);
      expect(await readFile(file, 'utf8')).toBe(before);
    });
  });

  it('rejects malformed bodies with specific messages', async () => {
    await withPicks(async ({ picks }) => {
      const quantityMessage = 'Quantity must be a whole number from 1 to 24';
      const nameMessage = 'Expected an item name of 1 to 200 characters';
      await expect(picks.save(null)).rejects.toMatchObject({ error: 'bad_request', httpStatus: 400, message: 'Expected a JSON object' });
      await expect(picks.save([])).rejects.toMatchObject({ message: 'Expected a JSON object' });
      await expect(picks.save({})).rejects.toMatchObject({ message: 'Expected a food: or name: key' });
      await expect(picks.save({ key: 'food:not-a-uuid' })).rejects.toMatchObject({ message: 'Expected a food: or name: key' });
      await expect(picks.save({ key: 'name:' })).rejects.toMatchObject({ message: 'Expected a food: or name: key' });
      await expect(picks.save({ key: `name:${'a'.repeat(201)}` })).rejects.toMatchObject({ message: 'Expected a food: or name: key' });
      await expect(picks.save({ key: 'name:bad\nkey' })).rejects.toMatchObject({ message: 'Expected a food: or name: key' });
      await expect(picks.save({ key: 'store:milk' })).rejects.toMatchObject({ message: 'Expected a food: or name: key' });
      await expect(picks.save({ key: MILK_KEY })).rejects.toMatchObject({ message: nameMessage });
      await expect(picks.save({ key: MILK_KEY, itemName: '   ' })).rejects.toMatchObject({ message: nameMessage });
      await expect(picks.save({ key: MILK_KEY, itemName: 'a'.repeat(201) })).rejects.toMatchObject({ message: nameMessage });
      await expect(picks.save({ key: MILK_KEY, itemName: 'Milk' })).rejects.toMatchObject({ message: 'Expected a product link' });
      await expect(picks.save({ key: MILK_KEY, itemName: 'Milk', link: '' })).rejects.toMatchObject({ message: 'Expected a product link' });
      const longLink = `${WALMART_MILK}${' '.repeat(2049 - WALMART_MILK.length)}`;
      await expect(picks.save({ key: MILK_KEY, itemName: 'Milk', link: longLink })).rejects.toMatchObject({
        message: 'Expected a product link',
      });
      for (const quantity of [0, 25, 1.5, -1, Number.NaN, '2', null, true]) {
        await expect(picks.save({ key: MILK_KEY, itemName: 'Milk', link: WALMART_MILK, quantity })).rejects.toMatchObject({
          error: 'bad_request',
          message: quantityMessage,
        });
      }
      const edge = await picks.save({
        key: `name:${'b'.repeat(200)}`,
        itemName: ` ${'c'.repeat(200)} `,
        link: WALMART_MILK + ' '.repeat(2048 - WALMART_MILK.length),
        quantity: 24,
      });
      expect(edge.pick.itemName).toHaveLength(200);
      expect(edge.pick.quantity).toBe(24);

      await expect(picks.remove(null)).rejects.toMatchObject({ message: 'Expected a JSON object' });
      await expect(picks.remove({ key: MILK_KEY })).rejects.toMatchObject({ message: 'Expected retailer walmart or samsclub' });
      await expect(picks.remove({ key: MILK_KEY, retailer: 'Walmart' })).rejects.toMatchObject({
        message: 'Expected retailer walmart or samsclub',
      });
      await expect(picks.remove({ key: 'nope', retailer: 'walmart' })).rejects.toMatchObject({
        message: 'Expected a food: or name: key',
      });
    });
  });

  it('uses the exact invalid-link messages and does not fetch store pages', async () => {
    const calls: string[] = [];
    await withPicks(async ({ picks }) => {
      for (const [link, message] of LINK_CASES) {
        await expect(picks.save({ key: MILK_KEY, itemName: 'Milk', link })).rejects.toMatchObject({
          error: 'invalid_product_link',
          httpStatus: 400,
          message,
        });
      }
      expect(calls).toEqual([]);
      const saved = await picks.save({ key: MILK_KEY, itemName: 'Milk', link: WALMART_MILK });
      expect(saved.pick.productId).toBe('10450114');
      expect(calls).toEqual([]);
    }, async (url) => {
      calls.push(url);
      return null;
    });
  });

  it('follows a short link through goto.walmart.com and stops after 3 hops', async () => {
    const calls: string[] = [];
    await withPicks(async ({ picks }) => {
      const saved = await picks.save({ key: MILK_KEY, itemName: 'Milk', link: 'https://walmrt.us/4wzBbwY' });
      expect(calls).toEqual(['https://walmrt.us/4wzBbwY']);
      expect(saved.pick).toMatchObject({
        retailer: 'walmart',
        productId: '20492418995',
        productUrl: 'https://www.walmart.com/ip/20492418995',
      });
    }, async (url) => {
      calls.push(url);
      return GOTO;
    });

    const hops: string[] = [];
    await withPicks(async ({ picks }) => {
      const saved = await picks.save({ key: 'name:hops', itemName: 'Hops', link: 'https://walmrt.us/a' });
      expect(hops).toEqual(['https://walmrt.us/a', 'https://walmrt.us/b', 'https://walmrt.us/c']);
      expect(saved.pick.productId).toBe('10450114');
    }, async (url) => {
      hops.push(url);
      if (url === 'https://walmrt.us/a') return 'https://walmrt.us/b';
      if (url === 'https://walmrt.us/b') return 'https://walmrt.us/c';
      return WALMART_MILK;
    });

    const limited: string[] = [];
    await withPicks(async ({ picks, dir }) => {
      await expect(picks.save({ key: MILK_KEY, itemName: 'Milk', link: 'https://walmrt.us/start' })).rejects.toMatchObject({
        error: 'invalid_product_link',
        message: SHORT_MESSAGE,
      });
      expect(limited).toHaveLength(3);
      expect(limited.every((url) => new URL(url).hostname === 'walmrt.us')).toBe(true);
      await expect(readFile(path.join(dir, 'product-picks.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    }, async (url) => {
      limited.push(url);
      return `https://walmrt.us/hop-${limited.length}`;
    });
  });

  it('reports an unresolved short link without logging the url', async () => {
    await withPicks(async ({ picks, logs }) => {
      await expect(picks.save({ key: MILK_KEY, itemName: 'Milk', link: 'https://walmrt.us/missing' })).rejects.toMatchObject({
        message: SHORT_MESSAGE,
      });
      expect(logs).toEqual([]);
    }, async () => null);

    await withPicks(async ({ picks, logs }) => {
      await expect(picks.save({ key: MILK_KEY, itemName: 'Milk', link: 'https://walmrt.us/boom' })).rejects.toMatchObject({
        message: SHORT_MESSAGE,
      });
      expect(logs).toEqual(['product pick short link failed (Error)']);
      expect(logs.join('\n')).not.toContain('secret-value');
    }, async () => {
      throw new Error('boom https://walmrt.us/boom?token=secret-value');
    });
  });

  it('follows a walmrt.us redirect with fetch and never requests a store host', async () => {
    const requested: string[] = [];
    let cancelled = false;
    vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
      const href = typeof input === 'string' ? input : input.toString();
      requested.push(href);
      expect(init?.method).toBe('GET');
      expect(init?.redirect).toBe('manual');
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1]));
          controller.close();
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(body, { status: 301, headers: { location: GOTO } });
    });
    try {
      await withPicks(async ({ picks }) => {
        const saved = await picks.save({ key: MILK_KEY, itemName: 'Milk', link: 'Share https://walmrt.us/4wzBbwY please' });
        expect(requested).toEqual(['https://walmrt.us/4wzBbwY']);
        expect(cancelled).toBe(true);
        expect(saved.pick.productId).toBe('20492418995');
      });
    } finally {
      vi.unstubAllGlobals();
    }

    const logs: string[] = [];
    vi.stubGlobal('fetch', async () => {
      throw new Error('getaddrinfo https://walmrt.us/x?token=secret-value');
    });
    try {
      const dir = await mkdtemp(path.join(os.tmpdir(), 'wc-picks-'));
      try {
        const picks = createProductPicks({ stateDir: dir, now: () => T0, log: (line) => logs.push(line) });
        await expect(picks.save({ key: MILK_KEY, itemName: 'Milk', link: 'https://walmrt.us/x' })).rejects.toMatchObject({
          message: SHORT_MESSAGE,
        });
        expect(logs).toEqual(['product pick short link failed (Error)']);
        expect(logs.join('\n')).not.toContain('secret-value');
        expect(logs.join('\n')).not.toContain('walmrt.us');
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('drops invalid stored picks and renames an unreadable file', async () => {
    await withPicks(async ({ picks, dir }) => {
      const good = storedPick(1, '2026-01-02T00:00:00.000Z');
      const older = storedPick(2, '2020-01-01T00:00:00.000Z');
      const duplicate = { ...good, quantity: 4, updatedAt: '2024-01-01T00:00:00.000Z' };
      await writeFile(
        path.join(dir, 'product-picks.json'),
        JSON.stringify({
          version: 1,
          picks: [older, { ...good, key: 'nope' }, { ...good, productUrl: 'https://evil.example/ip/10001' }, duplicate, good],
        }),
      );
      const loaded = await picks.get();
      expect(loaded.picks.map((pick) => pick.key)).toEqual(['name:item-1', 'name:item-2']);
      expect(loaded.picks[0]?.quantity).toBe(1);
      const names = await readdir(dir);
      expect(names).toEqual(['product-picks.json']);
    });

    await withPicks(async ({ picks, dir, logs, clock }) => {
      await writeFile(path.join(dir, 'product-picks.json'), '{');
      const loaded = await picks.get();
      expect(loaded.picks).toEqual([]);
      const names = await readdir(dir);
      expect(names).toEqual([`product-picks.json.corrupt-${clock.value}`]);
      expect(logs.some((line) => line.includes('product picks file unreadable'))).toBe(true);
    });

    await withPicks(async ({ picks, dir, clock }) => {
      await writeFile(path.join(dir, 'product-picks.json'), JSON.stringify({ version: 2, picks: [] }));
      expect((await picks.get()).picks).toEqual([]);
      const names = await readdir(dir);
      expect(names).toEqual([`product-picks.json.corrupt-${clock.value}`]);
    });
  });

  it('caps the file at 2000 picks by dropping the oldest', async () => {
    await withPicks(async ({ picks, dir, clock }) => {
      const seeded = Array.from({ length: 2000 }, (_, index) =>
        storedPick(index, new Date(Date.UTC(2020, 0, 1) + index * 1000).toISOString()),
      );
      await writeFile(path.join(dir, 'product-picks.json'), JSON.stringify({ version: 1, picks: seeded }));
      clock.value = Date.parse('2026-06-01T00:00:00.000Z');
      const saved = await picks.save({ key: 'name:fresh', itemName: 'Fresh', link: WALMART_MILK });
      expect(saved.picks).toHaveLength(2000);
      expect(saved.picks[0]?.key).toBe('name:fresh');
      expect(saved.picks.some((pick) => pick.key === 'name:item-0')).toBe(false);
      expect(saved.picks.some((pick) => pick.key === 'name:item-1')).toBe(true);
      const file = JSON.parse(await readFile(path.join(dir, 'product-picks.json'), 'utf8')) as { picks: ProductPick[] };
      expect(file.picks).toHaveLength(2000);
    });
  });
});

describe('product picks API', () => {
  it('requires a session, rejects the wrong method, and rejects a bad JSON body', async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-picks-http-'));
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
      const open = await fetch(`${url}/api/product-picks`);
      expect(open.status).toBe(401);
      expect(await open.json()).toMatchObject({ error: 'unauthorized' });
      const openRemove = await fetch(`${url}/api/product-picks/remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: MILK_KEY, retailer: 'walmart' }),
      });
      expect(openRemove.status).toBe(401);

      const wrong = await fetch(`${url}/api/product-picks`, { method: 'DELETE' });
      expect(wrong.status).toBe(405);
      expect(wrong.headers.get('allow')).toBe('GET, POST');
      const wrongRemove = await fetch(`${url}/api/product-picks/remove`);
      expect(wrongRemove.status).toBe(405);
      expect(wrongRemove.headers.get('allow')).toBe('POST');

      const cookie = await cookieFor(url);
      const badJson = await fetch(`${url}/api/product-picks`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: '{',
      });
      expect(badJson.status).toBe(400);
      expect(await badJson.json()).toEqual({ error: 'bad_request', message: 'Expected a JSON body' });
      const badRemove = await fetch(`${url}/api/product-picks/remove`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: '{',
      });
      expect(badRemove.status).toBe(400);
      expect(await badRemove.json()).toEqual({ error: 'bad_request', message: 'Expected a JSON body' });
    } finally {
      await stop(app);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('saves and reads a pick, then serves it from a new process on the same directory', async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-picks-http-'));
    const config = {
      mealieUrl: 'http://127.0.0.1:9',
      mealieToken: TOKEN,
      passcode: PASS,
      sessionSecret: SECRET,
      staticDir: stateDir,
      stateDir,
      now: () => T0,
    };
    const app = createApp(config);
    const url = await listen(app);
    let saved: SaveProductPickResponse;
    try {
      const cookie = await cookieFor(url);
      const res = await fetch(`${url}/api/product-picks`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({
          key: `food:${FOOD.toUpperCase()}`,
          itemName: '  Whole   milk ',
          link: `Check this ${WALMART_MILK}.`,
          quantity: 2,
        }),
      });
      expect(res.status).toBe(200);
      saved = (await res.json()) as SaveProductPickResponse;
      expect(saved.pick).toMatchObject({
        key: MILK_KEY,
        retailer: 'walmart',
        productId: '10450114',
        productName: 'Great Value Whole Milk',
        quantity: 2,
        itemName: 'Whole milk',
      });
      const listed = await fetch(`${url}/api/product-picks`, { headers: { cookie } });
      expect(listed.status).toBe(200);
      expect(await listed.json()).toEqual({ picks: saved.picks });
    } finally {
      await stop(app);
    }

    const again = createApp(config);
    const againUrl = await listen(again);
    try {
      const cookie = await cookieFor(againUrl);
      const listed = await fetch(`${againUrl}/api/product-picks`, { headers: { cookie } });
      const body = (await listed.json()) as ProductPicksResponse;
      expect(body.picks).toEqual(saved!.picks);
      const removed = await fetch(`${againUrl}/api/product-picks/remove`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ key: MILK_KEY, retailer: 'walmart' }),
      });
      expect(removed.status).toBe(200);
      expect(await removed.json()).toEqual({ picks: [] });
    } finally {
      await stop(again);
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  it('uses the injected redirect resolver and maps an invalid link', async () => {
    const stateDir = await mkdtemp(path.join(os.tmpdir(), 'wc-picks-http-'));
    const calls: string[] = [];
    const app = createApp({
      mealieUrl: 'http://127.0.0.1:9',
      mealieToken: TOKEN,
      passcode: PASS,
      sessionSecret: SECRET,
      staticDir: stateDir,
      stateDir,
      resolveRedirect: async (url) => {
        calls.push(url);
        return WALMART_MILK;
      },
    });
    const url = await listen(app);
    try {
      const cookie = await cookieFor(url);
      const res = await fetch(`${url}/api/product-picks`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'name:milk', itemName: 'Milk', link: 'https://walmrt.us/abc' }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as SaveProductPickResponse;
      expect(calls).toEqual(['https://walmrt.us/abc']);
      expect(body.pick.productId).toBe('10450114');

      const bad = await fetch(`${url}/api/product-picks`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'name:milk', itemName: 'Milk', link: 'https://www.walmart.com/search?q=milk' }),
      });
      expect(bad.status).toBe(400);
      expect(await bad.json()).toEqual({
        error: 'invalid_product_link',
        message: "That link isn't a product page. Open the product, then copy its link.",
      });
      expect(calls).toEqual(['https://walmrt.us/abc']);
    } finally {
      await stop(app);
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
