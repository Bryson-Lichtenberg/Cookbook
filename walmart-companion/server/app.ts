import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import type { ApiError } from '../shared/types.ts';
import {
  clearSessionCookieHeader,
  clientAddress,
  createLoginRateLimiter,
  passcodeMatches,
  sessionCookieHeader,
  sessionIsValid,
} from './auth.ts';
import { isApiResponseError } from './errors.ts';
import { SECURITY_HEADERS, sendEmpty, sendJson } from './headers.ts';
import { createChefGateway, type ChefSettings } from './chef/gateway.ts';
import { createMealPlan } from './mealPlan.ts';
import { createMealieClient, isMealieError } from './mealie.ts';
import { createProductPicks } from './productPicks.ts';
import { createRecipeIndex } from './recipes.ts';
import { handleStatic } from './static.ts';

export type AppConfig = {
  mealieUrl: string;
  mealieToken: string;
  passcode: string;
  sessionSecret: string;
  staticDir: string;
  stateDir: string;
  mealiePublicUrl?: string;
  mealieTimeoutMs?: number;
  recipeIndexTtlMs?: number;
  mealieWriteTimeoutMs?: number;
  warmRecipeIndex?: boolean;
  now?: () => number;
  log?: (line: string) => void;
  /** Test hook. Production follows walmrt.us redirects and never fetches store pages. */
  resolveRedirect?: (url: string) => Promise<string | null>;
  /** Absent when Chef is off. The browser passcode does not authorize this. */
  chef?: ChefSettings;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9-]+$/;
const MAX_LOGIN_BODY = 4096;
const MAX_JSON_BODY = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_INDEX_TTL_MS = 15_000;
const DEFAULT_WRITE_TIMEOUT_MS = 30_000;

const IMAGE_FILES = {
  tiny: 'tiny-original.webp',
  min: 'min-original.webp',
  original: 'original.webp',
} as const;

type ImageSize = keyof typeof IMAGE_FILES;

type RouteKind =
  | 'health'
  | 'session'
  | 'login'
  | 'logout'
  | 'lists'
  | 'items'
  | 'recipes'
  | 'recipe'
  | 'recipe-image'
  | 'meal-plan'
  | 'meal-plan-add'
  | 'meal-plan-recipe'
  | 'meal-plan-order'
  | 'meal-plan-reset'
  | 'meal-plan-grocery'
  | 'product-picks'
  | 'product-picks-remove';

type KnownRoute = {
  allow: readonly string[];
  id?: string;
  slug?: string;
  size?: string;
  kind: RouteKind;
};

export function createApp(config: AppConfig): http.Server {
  const now = config.now ?? (() => Date.now());
  const log = config.log ?? ((line: string) => console.log(line));
  const timeoutMs = config.mealieTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  const limiter = createLoginRateLimiter(now);
  const mealie = createMealieClient({
    baseUrl: config.mealieUrl,
    token: config.mealieToken,
    timeoutMs,
    writeTimeoutMs: config.mealieWriteTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS,
    log: (line) => log(redact(line)),
  });
  const recipes = createRecipeIndex({
    client: mealie,
    stateDir: config.stateDir,
    ttlMs: config.recipeIndexTtlMs ?? DEFAULT_INDEX_TTL_MS,
    now,
    log: (line) => log(redact(line)),
    mealiePublicUrl: config.mealiePublicUrl,
  });
  const mealPlan = createMealPlan({
    stateDir: config.stateDir,
    now,
    log: (line) => log(redact(line)),
    recipes,
    mealie,
  });
  const productPicks = createProductPicks({
    stateDir: config.stateDir,
    now,
    log: (line) => log(redact(line)),
    resolveRedirect: config.resolveRedirect,
  });
  if (config.warmRecipeIndex) void recipes.warm();
  const chef = config.chef
    ? createChefGateway({
        ...config.chef,
        recipes,
        mealPlan,
        now,
        log: (line) => log(redact(line)),
        redact,
        callLogPath: path.join(config.stateDir, 'chef-calls.jsonl'),
        mealie,
      })
    : null;

  function redact(line: string): string {
    let out = line;
    const secrets = [config.mealieToken, config.sessionSecret, config.passcode, config.chef?.openAiApiKey, config.chef?.deviceToken];
    for (const secret of secrets) {
      if (!secret || secret.length < 8 || !out.includes(secret)) continue;
      out = out.split(secret).join('[redacted]');
    }
    return out.replace(/[\r\n]+/g, ' ');
  }

  async function handle(req: IncomingMessage, res: ServerResponse, requestUrl: URL): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && !originAllowed(req)) {
      drain(req);
      sendJson(res, 403, errorBody('forbidden_origin', 'Origin not allowed'));
      return;
    }
    const pathname = requestUrl.pathname;
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      await handleApi(req, res, requestUrl, method);
      return;
    }
    drain(req);
    await handleStatic(req, res, req.url ?? '/', config.staticDir);
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, requestUrl: URL, method: string): Promise<void> {
    if (requestUrl.pathname === '/api/chef/calls/end') {
      if (!chef) {
        drain(req);
        sendJson(res, 404, errorBody('not_found', 'Not found'));
        return;
      }
      if (method !== 'POST') {
        drain(req);
        sendJson(res, 405, errorBody('method_not_allowed', 'Method not allowed'), { Allow: 'POST' });
        return;
      }
      await chef.handleEnd(req, res);
      return;
    }
    if (requestUrl.pathname === '/api/chef/display/card' || requestUrl.pathname === '/api/chef/display') {
      if (!chef) {
        drain(req);
        sendJson(res, 404, errorBody('not_found', 'Not found'));
        return;
      }
      if (method !== 'GET') {
        drain(req);
        sendJson(res, 405, errorBody('method_not_allowed', 'Method not allowed'), { Allow: 'GET' });
        return;
      }
      if (requestUrl.pathname === '/api/chef/display/card') await chef.handleDisplayCard(req, res, requestUrl);
      else await chef.handleDisplay(req, res, requestUrl);
      return;
    }
    if (requestUrl.pathname === '/api/chef/calls') {
      if (!chef) {
        drain(req);
        sendJson(res, 404, errorBody('not_found', 'Not found'));
        return;
      }
      if (method !== 'POST') {
        drain(req);
        sendJson(res, 405, errorBody('method_not_allowed', 'Method not allowed'), { Allow: 'POST' });
        return;
      }
      await chef.handle(req, res);
      return;
    }
    const route = matchRoute(requestUrl.pathname);
    if (!route) {
      drain(req);
      sendJson(res, 404, errorBody('not_found', 'Not found'));
      return;
    }
    if (!route.allow.includes(method)) {
      drain(req);
      sendJson(res, 405, errorBody('method_not_allowed', 'Method not allowed'), { Allow: route.allow.join(', ') });
      return;
    }
    if (!pathOk(route)) {
      drain(req);
      sendJson(res, 400, errorBody('bad_request', pathError(route)));
      return;
    }

    try {
      if (route.kind === 'health') {
        drain(req);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (route.kind === 'session') {
        drain(req);
        sendJson(res, 200, { authenticated: authenticated(req) });
        return;
      }
      if (route.kind === 'login') {
        await handleLogin(req, res);
        return;
      }
      if (route.kind === 'logout') {
        drain(req);
        sendEmpty(res, 204, { 'Set-Cookie': clearSessionCookieHeader() });
        return;
      }
      if (!authenticated(req)) {
        drain(req);
        sendJson(res, 401, errorBody('unauthorized', 'Authentication required'));
        return;
      }
      if (route.kind === 'lists') {
        drain(req);
        const lists = await mealie.fetchLists();
        sendJson(res, 200, { lists });
        return;
      }
      if (route.kind === 'items') {
        const listId = route.id ?? '';
        drain(req);
        const fetched = await mealie.fetchListItems(listId);
        sendJson(res, 200, {
          listId,
          listName: fetched.listName,
          items: fetched.items,
          fetchedAt: new Date(now()).toISOString(),
        });
        return;
      }
      if (route.kind === 'recipes') {
        drain(req);
        const index = await recipes.getIndex();
        sendJsonMaybeGzip(req, res, index);
        return;
      }
      if (route.kind === 'recipe') {
        drain(req);
        const recipe = await recipes.getDetail(route.slug ?? '');
        sendJson(res, 200, { recipe });
        return;
      }
      if (route.kind === 'recipe-image') {
        drain(req);
        await sendRecipeImage(res, requestUrl, route.id ?? '', route.size as ImageSize);
        return;
      }
      if (route.kind === 'meal-plan') {
        drain(req);
        sendJson(res, 200, await mealPlan.get());
        return;
      }
      if (route.kind === 'product-picks' && method === 'GET') {
        drain(req);
        sendJson(res, 200, await productPicks.get());
        return;
      }
      if (route.kind === 'meal-plan-reset') {
        const body = await readLimitedJson(req, MAX_JSON_BODY, true);
        if (!body.ok) {
          sendJson(res, 400, errorBody('bad_request', 'Expected a JSON body'));
          return;
        }
        sendJson(res, 200, await mealPlan.reset(body.value));
        return;
      }
      if (route.kind === 'meal-plan-recipe' && method === 'DELETE') {
        drain(req);
        sendJson(res, 200, await mealPlan.remove(route.id ?? ''));
        return;
      }
      const body = await readLimitedJson(req, MAX_JSON_BODY);
      if (!body.ok) {
        sendJson(res, 400, errorBody('bad_request', 'Expected a JSON body'));
        return;
      }
      if (route.kind === 'meal-plan-add') {
        sendJson(res, 200, await mealPlan.add(body.value));
        return;
      }
      if (route.kind === 'meal-plan-recipe') {
        sendJson(res, 200, await mealPlan.update(route.id ?? '', body.value));
        return;
      }
      if (route.kind === 'meal-plan-order') {
        sendJson(res, 200, await mealPlan.reorder(body.value));
        return;
      }
      if (route.kind === 'product-picks') {
        sendJson(res, 200, await productPicks.save(body.value));
        return;
      }
      if (route.kind === 'product-picks-remove') {
        sendJson(res, 200, await productPicks.remove(body.value));
        return;
      }
      sendJson(res, 200, await mealPlan.grocery(body.value));
    } catch (err) {
      if (isApiResponseError(err)) {
        if (!res.headersSent) sendJson(res, err.httpStatus, errorBody(err.error, err.message));
        return;
      }
      if (isMealieError(err)) {
        if (!res.headersSent) sendJson(res, err.httpStatus, errorBody(err.mealieCode, err.message));
        return;
      }
      throw err;
    }
  }

  async function sendRecipeImage(res: ServerResponse, requestUrl: URL, recipeId: string, size: ImageSize): Promise<void> {
    const image = await mealie.fetchRecipeImage(recipeId, IMAGE_FILES[size]);
    const headers: Record<string, string | number> = {
      ...SECURITY_HEADERS,
      'Content-Type': image.contentType,
      'Cache-Control': requestUrl.searchParams.has('v')
        ? 'private, max-age=31536000, immutable'
        : 'private, max-age=300',
    };
    if (image.contentLength !== undefined) headers['Content-Length'] = image.contentLength;
    res.writeHead(200, headers);
    if (!image.body) {
      res.end();
      return;
    }
    const reader = image.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (!res.write(value)) await new Promise((resolve) => res.once('drain', resolve));
      }
    } finally {
      res.end();
    }
  }

  async function handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readLimitedJson(req, MAX_LOGIN_BODY);
    const passcode = body.ok && isRecord(body.value) && typeof body.value.passcode === 'string' ? body.value.passcode : null;
    if (passcode === null) {
      sendJson(res, 400, errorBody('bad_request', 'Expected a JSON object with a string passcode'));
      return;
    }
    const ip = clientAddress(req);
    const limit = limiter.check(ip);
    if (limit.limited) {
      sendJson(res, 429, errorBody('rate_limited', 'Too many login attempts. Try again later.', limit.retryAfterSeconds), {
        'Retry-After': limit.retryAfterSeconds,
      });
      return;
    }
    if (!passcodeMatches(passcode, config.passcode)) {
      limiter.recordFailure(ip);
      sendJson(res, 401, errorBody('invalid_passcode', 'Incorrect passcode'));
      return;
    }
    limiter.reset(ip);
    sendEmpty(res, 204, { 'Set-Cookie': sessionCookieHeader(config.sessionSecret, now()) });
  }

  function authenticated(req: IncomingMessage): boolean {
    const header = req.headers.cookie;
    return sessionIsValid(typeof header === 'string' ? header : undefined, config.sessionSecret, now());
  }

  const server = http.createServer((req, res) => {
    const started = now();
    let requestUrl = new URL('http://127.0.0.1/');
    try {
      requestUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      requestUrl = new URL('http://127.0.0.1/');
    }
    const pathname = requestUrl.pathname;
    res.on('finish', () => {
      const status = res.statusCode;
      if (status >= 200 && status < 300 && (pathname === '/api/chef/display' || pathname === '/api/chef/display/card')) return;
      log(redact(`${(req.method ?? 'GET').toUpperCase()} ${pathname} ${status} ${Math.max(0, now() - started)}ms`));
    });
    void handle(req, res, requestUrl).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : 'unexpected error';
      log(redact(message));
      if (!res.headersSent) sendJson(res, 500, errorBody('internal_error', 'Internal error'));
      else if (!res.writableEnded) res.end();
    });
  });

  // Requests that never parse as HTTP (e.g. a phone browser forcing https://) skip the request log otherwise.
  server.on('clientError', (err: NodeJS.ErrnoException, socket) => {
    if (err.code !== 'ECONNRESET') {
      const hint = err.code === 'HPE_INVALID_METHOD' ? ' (looks like an https:// request; use http://)' : '';
      log(`rejected non-HTTP request ${err.code ?? 'unknown'}${hint}`);
    }
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });

  server.on('close', () => {
    chef?.closeAll();
  });

  return server;
}

function matchRoute(pathname: string): KnownRoute | null {
  if (pathname === '/api/health') return { kind: 'health', allow: ['GET'] };
  if (pathname === '/api/session') return { kind: 'session', allow: ['GET'] };
  if (pathname === '/api/login') return { kind: 'login', allow: ['POST'] };
  if (pathname === '/api/logout') return { kind: 'logout', allow: ['POST'] };
  if (pathname === '/api/shopping-lists') return { kind: 'lists', allow: ['GET'] };
  const items = /^\/api\/shopping-lists\/([^/]+)\/items$/.exec(pathname);
  if (items?.[1]) return { kind: 'items', allow: ['GET'], id: items[1] };
  if (pathname === '/api/recipes') return { kind: 'recipes', allow: ['GET'] };
  const recipe = /^\/api\/recipes\/([^/]+)$/.exec(pathname);
  if (recipe?.[1]) return { kind: 'recipe', allow: ['GET'], slug: recipe[1] };
  const image = /^\/api\/recipe-images\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (image?.[1] && image[2]) return { kind: 'recipe-image', allow: ['GET'], id: image[1], size: image[2] };
  if (pathname === '/api/meal-plan') return { kind: 'meal-plan', allow: ['GET'] };
  if (pathname === '/api/meal-plan/recipes') return { kind: 'meal-plan-add', allow: ['POST'] };
  if (pathname === '/api/meal-plan/order') return { kind: 'meal-plan-order', allow: ['PUT'] };
  if (pathname === '/api/meal-plan/reset') return { kind: 'meal-plan-reset', allow: ['POST'] };
  if (pathname === '/api/meal-plan/grocery-list') return { kind: 'meal-plan-grocery', allow: ['POST'] };
  if (pathname === '/api/product-picks/remove') return { kind: 'product-picks-remove', allow: ['POST'] };
  if (pathname === '/api/product-picks') return { kind: 'product-picks', allow: ['GET', 'POST'] };
  const planRecipe = /^\/api\/meal-plan\/recipes\/([^/]+)$/.exec(pathname);
  if (planRecipe?.[1]) return { kind: 'meal-plan-recipe', allow: ['PATCH', 'DELETE'], id: planRecipe[1] };
  return null;
}

function pathOk(route: KnownRoute): boolean {
  if (route.kind === 'items') return UUID_RE.test(route.id ?? '');
  if (route.kind === 'recipe') return SLUG_RE.test(route.slug ?? '');
  if (route.kind === 'recipe-image') return UUID_RE.test(route.id ?? '') && isImageSize(route.size);
  if (route.kind === 'meal-plan-recipe') return UUID_RE.test(route.id ?? '');
  return true;
}

function pathError(route: KnownRoute): string {
  if (route.kind === 'items') return 'List id must be a UUID';
  if (route.kind === 'recipe') return 'Recipe slug is invalid';
  if (route.kind === 'recipe-image') return 'Recipe image path is invalid';
  return 'Recipe id must be a UUID';
}

function isImageSize(value: string | undefined): value is ImageSize {
  return value === 'tiny' || value === 'min' || value === 'original';
}

function sendJsonMaybeGzip(req: IncomingMessage, res: ServerResponse, body: unknown): void {
  const json = JSON.stringify(body);
  if (!acceptsGzip(req.headers['accept-encoding'])) {
    sendJson(res, 200, body, { Vary: 'Accept-Encoding' });
    return;
  }
  const payload = gzipSync(json);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Encoding': 'gzip',
    Vary: 'Accept-Encoding',
    'Content-Length': payload.length,
  });
  res.end(payload);
}

function acceptsGzip(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header.join(',') : (header ?? '');
  for (const part of value.split(',')) {
    const [tokenRaw, ...params] = part.split(';');
    if (tokenRaw?.trim().toLowerCase() !== 'gzip') continue;
    for (const param of params) {
      const [key, raw] = param.split('=');
      if (key?.trim().toLowerCase() !== 'q') continue;
      const quality = Number(raw?.trim());
      return Number.isFinite(quality) && quality > 0;
    }
    return true;
  }
  return false;
}

function originAllowed(req: IncomingMessage): boolean {
  const originHeader = req.headers.origin;
  if (originHeader === undefined) return true;
  const originValue = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!originValue) return true;
  let originHost: string;
  try {
    const url = new URL(originValue);
    if (!url.host) return false;
    originHost = url.host;
  } catch {
    return false;
  }
  const hostHeader = req.headers.host;
  if (!hostHeader) return false;
  const host = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  return originHost.toLowerCase() === host.trim().toLowerCase();
}

async function readLimitedJson(
  req: IncomingMessage,
  maxBytes: number,
  allowEmpty = false,
): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const declared = req.headers['content-length'];
  if (typeof declared === 'string' && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    drain(req);
    return { ok: false };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let tooBig = false;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) tooBig = true;
    else chunks.push(buf);
  }
  if (tooBig) return { ok: false };
  const text = Buffer.concat(chunks).toString('utf8');
  if (allowEmpty && text.length === 0) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

function errorBody(error: ApiError['error'], message: string, retryAfterSeconds?: number): ApiError {
  if (retryAfterSeconds === undefined) return { error, message };
  return { error, message, retryAfterSeconds };
}

function drain(req: IncomingMessage): void {
  req.resume();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
