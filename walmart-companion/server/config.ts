import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AppConfig } from './app.ts';

export type ServerConfig = AppConfig & {
  host: string;
  port: number;
};

export type LoadConfigHooks = {
  write?: (message: string) => void;
  exit?: (code: number) => never;
};

const REQUIRED = ['MEALIE_URL', 'MEALIE_API_TOKEN', 'COMPANION_PASSCODE', 'COMPANION_SESSION_SECRET'] as const;

export function loadConfig(env: NodeJS.ProcessEnv = process.env, hooks: LoadConfigHooks = {}): ServerConfig {
  const write = hooks.write ?? ((message: string) => console.error(message));
  const exit = hooks.exit ?? ((code: number): never => process.exit(code));
  const parsed = parseConfig(env);
  if (!parsed.ok) {
    write(parsed.message);
    return exit(1);
  }
  return parsed.config;
}

function parseConfig(env: NodeJS.ProcessEnv): { ok: true; config: ServerConfig } | { ok: false; message: string } {
  const missing = REQUIRED.filter((name) => {
    const value = env[name];
    return typeof value !== 'string' || value.trim() === '';
  });
  if (missing.length > 0) {
    return { ok: false, message: `Missing required environment variable(s): ${missing.join(', ')}` };
  }

  const mealieUrl = env.MEALIE_URL ?? '';
  const mealieToken = env.MEALIE_API_TOKEN ?? '';
  const passcode = env.COMPANION_PASSCODE ?? '';
  const sessionSecret = env.COMPANION_SESSION_SECRET ?? '';
  if (sessionSecret.length < 32) {
    return { ok: false, message: 'COMPANION_SESSION_SECRET must be at least 32 characters' };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(mealieUrl);
  } catch {
    return { ok: false, message: 'MEALIE_URL must be an absolute http(s) URL' };
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    return { ok: false, message: 'MEALIE_URL must be an absolute http(s) URL' };
  }
  parsedUrl.username = '';
  parsedUrl.password = '';
  parsedUrl.search = '';
  parsedUrl.hash = '';
  const normalizedUrl = parsedUrl.toString().replace(/\/+$/, '');

  const port = parsePort(env.PORT);
  if (!port.ok) return port;

  const hostValue = env.HOST;
  const host = hostValue === undefined || hostValue.trim() === '' ? '0.0.0.0' : hostValue.trim();
  const staticDir =
    env.STATIC_DIR === undefined || env.STATIC_DIR.trim() === ''
      ? fileURLToPath(new URL('../dist/', import.meta.url))
      : path.resolve(env.STATIC_DIR);

  return {
    ok: true,
    config: {
      mealieUrl: normalizedUrl,
      mealieToken,
      passcode,
      sessionSecret,
      staticDir,
      host,
      port: port.port,
    },
  };
}

function parsePort(raw: string | undefined): { ok: true; port: number } | { ok: false; message: string } {
  if (raw === undefined || raw.trim() === '') return { ok: true, port: 9926 };
  if (!/^\d+$/.test(raw.trim())) return { ok: false, message: 'PORT must be an integer from 1 to 65535' };
  const port = Number(raw.trim());
  if (port < 1 || port > 65535) return { ok: false, message: 'PORT must be an integer from 1 to 65535' };
  return { ok: true, port };
}
