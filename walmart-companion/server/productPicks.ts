import { existsSync, readFileSync, renameSync } from 'node:fs';
import path from 'node:path';
import { MAX_PICK_QUANTITY, parseProductLink, SHORT_LINK_HOSTS } from '../shared/productLinks.ts';
import type { ProductLink } from '../shared/productLinks.ts';
import type { ProductPick, ProductPicksResponse, Retailer, SaveProductPickResponse } from '../shared/types.ts';
import { ApiResponseError } from './errors.ts';
import { writeJsonAtomic } from './jsonFile.ts';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_RE = /\p{Cc}/u;
const PRODUCT_ID_RE = /^\d{5,15}$/;
const MAX_PICKS = 2000;
const MAX_LINK_LENGTH = 2048;
const MAX_TEXT_LENGTH = 200;
const REDIRECT_HOPS = 3;

const PRODUCT_ORIGIN: Record<Retailer, string> = {
  walmart: 'https://www.walmart.com',
  samsclub: 'https://www.samsclub.com',
};

const LINK_MESSAGES = {
  no_link: "Paste a Walmart or Sam's Club product link.",
  unsupported_site: "That link isn't from Walmart or Sam's Club.",
  not_product: "That link isn't a product page. Open the product, then copy its link.",
  short_link: "Couldn't open that short link. Open the product and copy the link from the address bar.",
} as const;

type StoreFile = {
  version: 1;
  picks: ProductPick[];
};

export type ProductPicksService = {
  get: () => Promise<ProductPicksResponse>;
  save: (body: unknown) => Promise<SaveProductPickResponse>;
  remove: (body: unknown) => Promise<ProductPicksResponse>;
};

export function createProductPicks(options: {
  stateDir: string;
  now: () => number;
  log: (line: string) => void;
  resolveRedirect?: (url: string) => Promise<string | null>;
}): ProductPicksService {
  const filePath = path.join(options.stateDir, 'product-picks.json');
  const resolveRedirect = options.resolveRedirect ?? ((url: string) => followShortLink(url, options.log));
  let state: StoreFile | null = null;
  let tail: Promise<void> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = tail.then(task);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function iso(): string {
    return new Date(options.now()).toISOString();
  }

  function ensureState(): StoreFile {
    if (state) return state;
    state = loadState();
    return state;
  }

  function loadState(): StoreFile {
    let text: string;
    try {
      text = readFileSync(filePath, 'utf8');
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: string }).code : undefined;
      if (code === 'ENOENT') return { version: 1, picks: [] };
      options.log('product picks file unreadable; starting empty');
      return { version: 1, picks: [] };
    }
    try {
      const parsed = parseStore(JSON.parse(text) as unknown);
      if (!parsed) throw new Error('bad product picks');
      return parsed;
    } catch {
      const dest = corruptDestination();
      try {
        renameSync(filePath, dest);
      } catch {
        // The unreadable file stays put; memory still starts empty.
      }
      options.log(`product picks file unreadable; renamed to ${path.basename(dest)}`);
      return { version: 1, picks: [] };
    }
  }

  function corruptDestination(): string {
    const base = `${filePath}.corrupt-${Math.trunc(options.now())}`;
    if (!existsSync(base)) return base;
    let suffix = 2;
    while (existsSync(`${base}-${suffix}`)) suffix += 1;
    return `${base}-${suffix}`;
  }

  async function persist(current: StoreFile): Promise<void> {
    await writeJsonAtomic(filePath, current);
  }

  function snapshot(current: StoreFile): ProductPicksResponse {
    return { picks: structuredClone(current.picks) };
  }

  async function get(): Promise<ProductPicksResponse> {
    return enqueue(async () => snapshot(ensureState()));
  }

  async function save(body: unknown): Promise<SaveProductPickResponse> {
    return enqueue(async () => {
      const request = readSave(body);
      const link = await resolveProduct(request.link);
      const current = ensureState();
      const saved: ProductPick = {
        key: request.key,
        retailer: link.retailer,
        productId: link.productId,
        productName: link.productName,
        productUrl: link.productUrl,
        quantity: request.quantity,
        itemName: request.itemName,
        updatedAt: iso(),
      };
      const without = current.picks.filter((item) => item.key !== saved.key || item.retailer !== saved.retailer);
      current.picks = newestFirst([...without, saved], saved).slice(0, MAX_PICKS);
      await persist(current);
      const picks = structuredClone(current.picks);
      const pick = picks.find((item) => item.key === saved.key && item.retailer === saved.retailer) ?? structuredClone(saved);
      return { picks, pick };
    });
  }

  async function remove(body: unknown): Promise<ProductPicksResponse> {
    return enqueue(async () => {
      const request = readRemove(body);
      const current = ensureState();
      const next = current.picks.filter((item) => item.key !== request.key || item.retailer !== request.retailer);
      if (next.length === current.picks.length) return snapshot(current);
      current.picks = next;
      await persist(current);
      return snapshot(current);
    });
  }

  async function resolveProduct(text: string): Promise<ProductLink> {
    let current = parseProductLink(text);
    for (let hop = 0; hop < REDIRECT_HOPS && !current.ok && current.reason === 'short_link'; hop += 1) {
      if (!isShortLinkHost(current.url)) invalidLink(LINK_MESSAGES.short_link);
      const target = await redirectTarget(current.url);
      if (!target) invalidLink(LINK_MESSAGES.short_link);
      current = parseProductLink(target);
    }
    if (!current.ok && current.reason === 'short_link') invalidLink(LINK_MESSAGES.short_link);
    if (!current.ok) invalidLink(LINK_MESSAGES[current.reason]);
    return current.link;
  }

  async function redirectTarget(url: string): Promise<string | null> {
    try {
      return await resolveRedirect(url);
    } catch (err) {
      const name = err instanceof Error ? err.name : 'error';
      options.log(`product pick short link failed (${name})`);
      return null;
    }
  }

  return { get, save, remove };
}

async function followShortLink(url: string, log: (line: string) => void): Promise<string | null> {
  let host = '';
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    log('product pick short link failed (url)');
    return null;
  }
  if (!SHORT_LINK_HOSTS.includes(host)) {
    log('product pick short link failed (host)');
    return null;
  }
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(8000),
    });
    const cancel = response.body?.cancel();
    if (cancel) await cancel.catch(() => undefined);
    if (response.status < 300 || response.status >= 400) {
      log(`product pick short link failed (${response.status})`);
      return null;
    }
    const location = response.headers.get('location');
    if (!location) {
      log('product pick short link failed (no location)');
      return null;
    }
    return new URL(location, url).toString();
  } catch (err) {
    const name = err instanceof Error ? err.name : 'error';
    log(`product pick short link failed (${name})`);
    return null;
  }
}

function readSave(body: unknown): { key: string; itemName: string; link: string; quantity: number } {
  if (!isRecord(body)) badRequest('Expected a JSON object');
  return {
    key: readKey(body.key),
    itemName: readItemName(body.itemName),
    link: readLink(body.link),
    quantity: readQuantity(body.quantity),
  };
}

function readRemove(body: unknown): { key: string; retailer: Retailer } {
  if (!isRecord(body)) badRequest('Expected a JSON object');
  const key = readKey(body.key);
  if (body.retailer !== 'walmart' && body.retailer !== 'samsclub') badRequest('Expected retailer walmart or samsclub');
  return { key, retailer: body.retailer };
}

function readKey(value: unknown): string {
  const key = normalizeKey(value);
  if (!key) badRequest('Expected a food: or name: key');
  return key;
}

function normalizeKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (value.startsWith('food:')) {
    const id = value.slice('food:'.length);
    if (!UUID_RE.test(id)) return null;
    return `food:${id.toLowerCase()}`;
  }
  if (value.startsWith('name:')) {
    const name = value.slice('name:'.length);
    if (name.length < 1 || name.length > MAX_TEXT_LENGTH || CONTROL_RE.test(name)) return null;
    return `name:${name}`;
  }
  return null;
}

function readItemName(value: unknown): string {
  if (typeof value !== 'string') badRequest('Expected an item name of 1 to 200 characters');
  const name = value.replace(/\s+/g, ' ').trim();
  if (name.length < 1 || name.length > MAX_TEXT_LENGTH) badRequest('Expected an item name of 1 to 200 characters');
  return name;
}

function readLink(value: unknown): string {
  if (typeof value !== 'string' || value.length < 1 || value.length > MAX_LINK_LENGTH) badRequest('Expected a product link');
  return value;
}

function readQuantity(value: unknown): number {
  if (value === undefined) return 1;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > MAX_PICK_QUANTITY) {
    badRequest(`Quantity must be a whole number from 1 to ${MAX_PICK_QUANTITY}`);
  }
  return value;
}

function parseStore(raw: unknown): StoreFile | null {
  if (!isRecord(raw) || raw.version !== 1 || !Array.isArray(raw.picks)) return null;
  const picks: ProductPick[] = [];
  for (const entry of raw.picks) {
    const pick = parsePick(entry);
    if (pick) picks.push(pick);
  }
  return { version: 1, picks: cleanPicks(picks) };
}

function parsePick(raw: unknown): ProductPick | null {
  if (!isRecord(raw)) return null;
  const key = normalizeKey(raw.key);
  if (!key) return null;
  if (raw.retailer !== 'walmart' && raw.retailer !== 'samsclub') return null;
  if (typeof raw.productId !== 'string' || !PRODUCT_ID_RE.test(raw.productId)) return null;
  if (typeof raw.productName !== 'string' || raw.productName.length > MAX_TEXT_LENGTH) return null;
  if (typeof raw.productUrl !== 'string' || raw.productUrl !== canonicalUrl(raw.retailer, raw.productId)) return null;
  if (typeof raw.quantity !== 'number' || !Number.isInteger(raw.quantity) || raw.quantity < 1 || raw.quantity > MAX_PICK_QUANTITY) {
    return null;
  }
  if (typeof raw.itemName !== 'string' || raw.itemName.length < 1 || raw.itemName.length > MAX_TEXT_LENGTH) return null;
  if (typeof raw.updatedAt !== 'string' || !Number.isFinite(Date.parse(raw.updatedAt))) return null;
  return {
    key,
    retailer: raw.retailer,
    productId: raw.productId,
    productName: raw.productName,
    productUrl: raw.productUrl,
    quantity: raw.quantity,
    itemName: raw.itemName,
    updatedAt: raw.updatedAt,
  };
}

function cleanPicks(picks: ProductPick[]): ProductPick[] {
  const ordered = newestFirst(picks);
  const seen = new Set<string>();
  const unique: ProductPick[] = [];
  for (const pick of ordered) {
    const id = `${pick.retailer}\0${pick.key}`;
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(pick);
    if (unique.length === MAX_PICKS) break;
  }
  return unique;
}

function newestFirst(picks: readonly ProductPick[], prefer?: ProductPick): ProductPick[] {
  return picks
    .map((pick, index) => ({ pick, index }))
    .sort((a, b) => {
      const aTime = Date.parse(a.pick.updatedAt);
      const bTime = Date.parse(b.pick.updatedAt);
      if (aTime !== bTime) return bTime - aTime;
      if (prefer) {
        if (a.pick === prefer) return -1;
        if (b.pick === prefer) return 1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.pick);
}

function canonicalUrl(retailer: Retailer, productId: string): string {
  return `${PRODUCT_ORIGIN[retailer]}/ip/${productId}`;
}

function isShortLinkHost(url: string): boolean {
  try {
    return SHORT_LINK_HOSTS.includes(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

function badRequest(message: string): never {
  throw new ApiResponseError('bad_request', 400, message);
}

function invalidLink(message: string): never {
  throw new ApiResponseError('invalid_product_link', 400, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
