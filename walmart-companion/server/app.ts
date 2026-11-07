import * as http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiError } from '../shared/types.ts';
import {
  clearSessionCookieHeader,
  clientAddress,
  createLoginRateLimiter,
  passcodeMatches,
  sessionCookieHeader,
  sessionIsValid,
} from './auth.ts';
import { sendEmpty, sendJson } from './headers.ts';
import { createMealieClient, isMealieError } from './mealie.ts';
import { handleStatic } from './static.ts';

export type AppConfig = {
  mealieUrl: string;
  mealieToken: string;
  passcode: string;
  sessionSecret: string;
  staticDir: string;
  mealieTimeoutMs?: number;
  now?: () => number;
  log?: (line: string) => void;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_LOGIN_BODY = 4096;
const DEFAULT_TIMEOUT_MS = 8000;

type KnownRoute = {
  allow: string;
  id?: string;
  kind: 'health' | 'session' | 'login' | 'logout' | 'lists' | 'items';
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
    log: (line) => log(redact(line)),
  });

  function redact(line: string): string {
    let out = line;
    for (const secret of [config.mealieToken, config.sessionSecret, config.passcode]) {
      if (secret.length < 8 || !out.includes(secret)) continue;
      out = out.split(secret).join('[redacted]');
    }
    return out.replace(/[\r\n]+/g, ' ');
  }

  async function handle(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    if ((req.method ?? 'GET').toUpperCase() === 'POST' && !originAllowed(req)) {
      drain(req);
      sendJson(res, 403, errorBody('forbidden_origin', 'Origin not allowed'));
      return;
    }
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      await handleApi(req, res, pathname);
      return;
    }
    drain(req);
    await handleStatic(req, res, req.url ?? '/', config.staticDir);
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    const method = (req.method ?? 'GET').toUpperCase();
    const route = matchRoute(pathname);
    if (!route) {
      drain(req);
      sendJson(res, 404, errorBody('not_found', 'Not found'));
      return;
    }
    if (method !== allowedMethod(route.kind)) {
      drain(req);
      sendJson(res, 405, errorBody('method_not_allowed', 'Method not allowed'), { Allow: route.allow });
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
      if (route.kind === 'items' && !UUID_RE.test(route.id ?? '')) {
        drain(req);
        sendJson(res, 400, errorBody('bad_request', 'List id must be a UUID'));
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
      const listId = route.id ?? '';
      drain(req);
      const fetched = await mealie.fetchListItems(listId);
      sendJson(res, 200, {
        listId,
        listName: fetched.listName,
        items: fetched.items,
        fetchedAt: new Date(now()).toISOString(),
      });
    } catch (err) {
      if (isMealieError(err)) {
        if (!res.headersSent) sendJson(res, err.httpStatus, errorBody(err.mealieCode, err.message));
        return;
      }
      throw err;
    }
  }

  async function handleLogin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readLoginBody(req);
    if (!body.ok) {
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
    if (!passcodeMatches(body.passcode, config.passcode)) {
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
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = '/';
    }
    res.on('finish', () => {
      log(redact(`${(req.method ?? 'GET').toUpperCase()} ${pathname} ${res.statusCode} ${Math.max(0, now() - started)}ms`));
    });
    void handle(req, res, pathname).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : 'unexpected error';
      log(redact(message));
      if (!res.headersSent) sendJson(res, 500, errorBody('internal_error', 'Internal error'));
      else res.end();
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

  return server;
}

function matchRoute(pathname: string): KnownRoute | null {
  if (pathname === '/api/health') return { kind: 'health', allow: 'GET' };
  if (pathname === '/api/session') return { kind: 'session', allow: 'GET' };
  if (pathname === '/api/login') return { kind: 'login', allow: 'POST' };
  if (pathname === '/api/logout') return { kind: 'logout', allow: 'POST' };
  if (pathname === '/api/shopping-lists') return { kind: 'lists', allow: 'GET' };
  const items = /^\/api\/shopping-lists\/([^/]+)\/items$/.exec(pathname);
  if (items?.[1]) return { kind: 'items', allow: 'GET', id: items[1] };
  return null;
}

function allowedMethod(kind: KnownRoute['kind']): string {
  if (kind === 'login' || kind === 'logout') return 'POST';
  return 'GET';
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

async function readLoginBody(
  req: IncomingMessage,
): Promise<{ ok: true; passcode: string } | { ok: false }> {
  const declared = req.headers['content-length'];
  if (typeof declared === 'string' && /^\d+$/.test(declared) && Number(declared) > MAX_LOGIN_BODY) {
    drain(req);
    return { ok: false };
  }
  const chunks: Buffer[] = [];
  let size = 0;
  let tooBig = false;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_LOGIN_BODY) tooBig = true;
    else chunks.push(buf);
  }
  if (tooBig) return { ok: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return { ok: false };
  }
  if (!isRecord(parsed) || typeof parsed.passcode !== 'string') return { ok: false };
  return { ok: true, passcode: parsed.passcode };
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
