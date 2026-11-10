import { passcodeMatches } from '../auth.ts';

const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const LOCKOUT_MS = 5 * 60 * 1000;
const MAX_FAILURES = 5;
const CALL_WINDOW_MS = 60 * 1000;
const MAX_CALLS = 8;

type FailureBucket = { failures: number[]; lockedUntil: number };

export type DeviceAuthResult =
  | { ok: true }
  | { ok: false; status: 401 | 429; error: 'unauthorized' | 'rate_limited'; message: string; retryAfterSeconds?: number };

export type DeviceGuard = {
  authorize: (ip: string, authorization: string | undefined) => DeviceAuthResult;
  recordCall: (ip: string) => DeviceAuthResult;
};

export function createDeviceGuard(token: string, now: () => number): DeviceGuard {
  const failures = new Map<string, FailureBucket>();
  const calls = new Map<string, number[]>();

  function authorize(ip: string, authorization: string | undefined): DeviceAuthResult {
    const locked = lockout(ip);
    if (locked) return locked;
    const presented = bearer(authorization);
    if (!passcodeMatches(presented, token)) {
      recordFailure(ip);
      return { ok: false, status: 401, error: 'unauthorized', message: 'Authentication required' };
    }
    return { ok: true };
  }

  function recordCall(ip: string): DeviceAuthResult {
    const time = now();
    const recent = (calls.get(ip) ?? []).filter((stamp) => time - stamp < CALL_WINDOW_MS);
    if (recent.length >= MAX_CALLS) {
      const retryAfterSeconds = Math.max(1, Math.ceil((CALL_WINDOW_MS - (time - (recent[0] ?? time))) / 1000));
      calls.set(ip, recent);
      return {
        ok: false,
        status: 429,
        error: 'rate_limited',
        message: 'Too many Chef calls. Try again later.',
        retryAfterSeconds,
      };
    }
    recent.push(time);
    calls.set(ip, recent);
    return { ok: true };
  }

  function lockout(ip: string): DeviceAuthResult | null {
    const bucket = failures.get(ip);
    if (!bucket || bucket.lockedUntil <= now()) {
      if (bucket && bucket.lockedUntil !== 0 && bucket.lockedUntil <= now()) failures.delete(ip);
      return null;
    }
    return {
      ok: false,
      status: 429,
      error: 'rate_limited',
      message: 'Too many Chef calls. Try again later.',
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.lockedUntil - now()) / 1000)),
    };
  }

  function recordFailure(ip: string): void {
    const time = now();
    const bucket = failures.get(ip) ?? { failures: [], lockedUntil: 0 };
    bucket.failures = bucket.failures.filter((stamp) => time - stamp < FAILURE_WINDOW_MS);
    bucket.failures.push(time);
    if (bucket.failures.length >= MAX_FAILURES) {
      bucket.lockedUntil = time + LOCKOUT_MS;
      bucket.failures = [];
    }
    failures.set(ip, bucket);
  }

  return { authorize, recordCall };
}

function bearer(authorization: string | undefined): string {
  if (!authorization) return '';
  const match = /^Bearer (.+)$/.exec(authorization);
  return match?.[1] ?? '';
}
