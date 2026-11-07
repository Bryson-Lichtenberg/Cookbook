import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const SESSION_COOKIE = 'wc_session';
export const SESSION_MAX_AGE_SECONDS = 2_592_000;
const SESSION_MAX_AGE_MS = SESSION_MAX_AGE_SECONDS * 1000;
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 5 * 60 * 1000;
const MAX_FAILURES = 5;

const COOKIE_ATTRS = 'HttpOnly; SameSite=Strict; Path=/';

export function passcodeMatches(input: string, expected: string): boolean {
  const actual = createHash('sha256').update(input, 'utf8').digest();
  const wanted = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(actual, wanted);
}

export function sessionCookieHeader(secret: string, nowMs: number): string {
  const expiry = String(nowMs + SESSION_MAX_AGE_MS);
  const signature = sign(secret, expiry);
  return `${SESSION_COOKIE}=${expiry}.${signature}; ${COOKIE_ATTRS}; Max-Age=${SESSION_MAX_AGE_SECONDS}`;
}

export function clearSessionCookieHeader(): string {
  return `${SESSION_COOKIE}=; ${COOKIE_ATTRS}; Max-Age=0`;
}

export function sessionIsValid(cookieHeader: string | undefined, secret: string, nowMs: number): boolean {
  const value = readCookie(cookieHeader, SESSION_COOKIE);
  if (!value) return false;
  const dot = value.indexOf('.');
  if (dot <= 0) return false;
  const expiry = value.slice(0, dot);
  const signature = value.slice(dot + 1);
  if (!/^\d+$/.test(expiry)) return false;
  const expected = sign(secret, expiry);
  if (!fixedEqual(signature, expected)) return false;
  const expiryMs = Number(expiry);
  if (!Number.isSafeInteger(expiryMs) || expiryMs <= nowMs) return false;
  return true;
}

export function clientAddress(req: IncomingMessage): string {
  const address = req.socket.remoteAddress;
  return address && address.length > 0 ? address : 'unknown';
}

type Bucket = {
  failures: number[];
  lockedUntil: number;
};

export type RateLimit =
  | { limited: false }
  | { limited: true; retryAfterSeconds: number };

export type LoginRateLimiter = {
  check: (ip: string) => RateLimit;
  recordFailure: (ip: string) => void;
  reset: (ip: string) => void;
};

export function createLoginRateLimiter(now: () => number): LoginRateLimiter {
  const buckets = new Map<string, Bucket>();

  function check(ip: string): RateLimit {
    const bucket = buckets.get(ip);
    if (!bucket) return { limited: false };
    const time = now();
    if (bucket.lockedUntil > time) {
      const retryAfterSeconds = Math.max(1, Math.ceil((bucket.lockedUntil - time) / 1000));
      return { limited: true, retryAfterSeconds };
    }
    if (bucket.lockedUntil !== 0 && bucket.lockedUntil <= time) {
      buckets.delete(ip);
    }
    return { limited: false };
  }

  function recordFailure(ip: string): void {
    const time = now();
    let bucket = buckets.get(ip);
    if (!bucket || (bucket.lockedUntil !== 0 && bucket.lockedUntil <= time)) {
      bucket = { failures: [], lockedUntil: 0 };
      buckets.set(ip, bucket);
    }
    const windowStart = time - FAILURE_WINDOW_MS;
    bucket.failures = bucket.failures.filter((stamp) => stamp > windowStart);
    bucket.failures.push(time);
    if (bucket.failures.length >= MAX_FAILURES) {
      bucket.lockedUntil = time + LOCKOUT_MS;
    }
  }

  function reset(ip: string): void {
    buckets.delete(ip);
  }

  return { check, recordFailure, reset };
}

function sign(secret: string, expiry: string): string {
  return createHmac('sha256', secret).update(expiry, 'utf8').digest('base64url');
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    return part.slice(eq + 1).trim();
  }
  return undefined;
}

function fixedEqual(actual: string, expected: string): boolean {
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
