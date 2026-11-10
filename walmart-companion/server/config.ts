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

  const mealie = normalizeHttpUrl(mealieUrl, 'MEALIE_URL');
  if (!mealie.ok) return mealie;

  let mealiePublicUrl: string | undefined;
  const publicRaw = env.MEALIE_PUBLIC_URL;
  if (publicRaw !== undefined && publicRaw.trim() !== '') {
    const parsedPublic = normalizeHttpUrl(publicRaw, 'MEALIE_PUBLIC_URL');
    if (!parsedPublic.ok) return parsedPublic;
    mealiePublicUrl = parsedPublic.url;
  }

  const port = parsePort(env.PORT);
  if (!port.ok) return port;

  const hostValue = env.HOST;
  const host = hostValue === undefined || hostValue.trim() === '' ? '0.0.0.0' : hostValue.trim();
  const staticDir =
    env.STATIC_DIR === undefined || env.STATIC_DIR.trim() === ''
      ? fileURLToPath(new URL('../dist/', import.meta.url))
      : path.resolve(env.STATIC_DIR);
  const stateDir =
    env.STATE_DIR === undefined || env.STATE_DIR.trim() === ''
      ? path.resolve(fileURLToPath(new URL('../state/', import.meta.url)))
      : path.resolve(env.STATE_DIR);

  const chefConfig = readChef(env);
  if (!chefConfig.ok) return chefConfig;

  return {
    ok: true,
    config: {
      mealieUrl: mealie.url,
      mealieToken,
      passcode,
      sessionSecret,
      staticDir,
      stateDir,
      ...(mealiePublicUrl ? { mealiePublicUrl } : {}),
      recipeIndexTtlMs: 15_000,
      mealieWriteTimeoutMs: 30_000,
      host,
      port: port.port,
      ...(chefConfig.chef ? { chef: chefConfig.chef } : {}),
    },
  };
}

const CHEF_MODELS = new Set(['gpt-realtime-2', 'gpt-realtime-2.1']);
const CHEF_VOICES = new Set(['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar']);
const CHEF_EAGERNESS = new Set(['low', 'medium', 'high', 'auto']);

function readChef(
  env: NodeJS.ProcessEnv,
): { ok: true; chef?: ServerConfig['chef'] } | { ok: false; message: string } {
  const flag = (env.CHEF_ENABLED ?? '').trim().toLowerCase();
  if (flag === '' || flag === 'false' || flag === '0' || flag === 'no') return { ok: true };
  if (flag !== 'true' && flag !== '1' && flag !== 'yes') {
    return { ok: false, message: 'CHEF_ENABLED must be true or false' };
  }
  const apiKey = (env.OPENAI_API_KEY ?? '').trim();
  const deviceToken = (env.CHEF_DEVICE_TOKEN ?? '').trim();
  if (!apiKey || !deviceToken) {
    return { ok: false, message: 'CHEF_ENABLED requires OPENAI_API_KEY and CHEF_DEVICE_TOKEN' };
  }
  if (/\s/.test(apiKey) || apiKey.length > 256) {
    return { ok: false, message: 'OPENAI_API_KEY must be a single token' };
  }
  if (deviceToken.length < 32 || deviceToken.length > 128 || !/^[A-Za-z0-9_-]+$/.test(deviceToken)) {
    return { ok: false, message: 'CHEF_DEVICE_TOKEN must be 32 to 128 letters, numbers, underscores, or hyphens' };
  }
  const model = (env.CHEF_REALTIME_MODEL ?? 'gpt-realtime-2.1').trim();
  if (!CHEF_MODELS.has(model)) return { ok: false, message: 'CHEF_REALTIME_MODEL must be gpt-realtime-2 or gpt-realtime-2.1' };
  const voice = (env.CHEF_VOICE ?? 'alloy').trim();
  if (!CHEF_VOICES.has(voice)) return { ok: false, message: 'CHEF_VOICE is not a supported realtime voice' };
  const eagerness = (env.CHEF_EAGERNESS ?? 'low').trim();
  if (!CHEF_EAGERNESS.has(eagerness)) return { ok: false, message: 'CHEF_EAGERNESS must be low, medium, high, or auto' };
  const transcripts = (env.CHEF_LOG_TRANSCRIPTS ?? '').trim().toLowerCase();
  let logTranscripts = false;
  if (transcripts === '' || transcripts === '0' || transcripts === 'false' || transcripts === 'no') logTranscripts = false;
  else if (transcripts === '1' || transcripts === 'true' || transcripts === 'yes') logTranscripts = true;
  else return { ok: false, message: 'CHEF_LOG_TRANSCRIPTS must be true or false' };
  return {
    ok: true,
    chef: {
      openAiApiKey: apiKey,
      deviceToken,
      model,
      voice,
      eagerness: eagerness as 'low' | 'medium' | 'high' | 'auto',
      logTranscripts,
    },
  };
}

function normalizeHttpUrl(raw: string, name: string): { ok: true; url: string } | { ok: false; message: string } {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return { ok: false, message: `${name} must be an absolute http(s) URL` };
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.host === '') {
    return { ok: false, message: `${name} must be an absolute http(s) URL` };
  }
  parsed.username = '';
  parsed.password = '';
  parsed.search = '';
  parsed.hash = '';
  return { ok: true, url: parsed.toString().replace(/\/+$/, '') };
}

function parsePort(raw: string | undefined): { ok: true; port: number } | { ok: false; message: string } {
  if (raw === undefined || raw.trim() === '') return { ok: true, port: 9926 };
  if (!/^\d+$/.test(raw.trim())) return { ok: false, message: 'PORT must be an integer from 1 to 65535' };
  const port = Number(raw.trim());
  if (port < 1 || port > 65535) return { ok: false, message: 'PORT must be an integer from 1 to 65535' };
  return { ok: true, port };
}
