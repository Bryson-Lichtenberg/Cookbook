import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, type LoadConfigHooks } from '../../server/config.ts';

const SECRET = '0123456789abcdef0123456789abcdef';

function capture(env: NodeJS.ProcessEnv): { messages: string[]; code: number | undefined; config: ReturnType<typeof loadConfig> | undefined } {
  const messages: string[] = [];
  let code: number | undefined;
  let config: ReturnType<typeof loadConfig> | undefined;
  const hooks: LoadConfigHooks = {
    write: (message) => messages.push(message),
    exit: (status) => {
      code = status;
      throw new Error(`exit:${status}`);
    },
  };
  try {
    config = loadConfig(env, hooks);
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith('exit:')) throw err;
  }
  return { messages, code, config };
}

function validEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    MEALIE_URL: 'http://localhost:9925/',
    MEALIE_API_TOKEN: 'token-value-not-printed',
    COMPANION_PASSCODE: 'pass',
    COMPANION_SESSION_SECRET: SECRET,
    ...overrides,
  };
}

describe('loadConfig', () => {
  it('names every missing variable and does not print values', () => {
    const token = 'super-secret-token-value';
    const result = capture({ MEALIE_API_TOKEN: token, COMPANION_PASSCODE: '   ' });
    expect(result.code).toBe(1);
    expect(result.messages).toEqual([
      'Missing required environment variable(s): MEALIE_URL, COMPANION_PASSCODE, COMPANION_SESSION_SECRET',
    ]);
    expect(result.messages.join('\n')).not.toContain(token);
  });

  it('rejects a short session secret without echoing it', () => {
    const secret = 'x'.repeat(31);
    const result = capture(validEnv({ COMPANION_SESSION_SECRET: secret }));
    expect(result.code).toBe(1);
    expect(result.messages).toEqual(['COMPANION_SESSION_SECRET must be at least 32 characters']);
    expect(result.messages.join('\n')).not.toContain(secret);
  });

  it('rejects a bad Mealie URL and an invalid port without echoing them', () => {
    const badUrl = 'not a url secret-value-zz';
    const urlResult = capture(validEnv({ MEALIE_URL: badUrl }));
    expect(urlResult.messages[0]).toBe('MEALIE_URL must be an absolute http(s) URL');
    expect(urlResult.messages.join('\n')).not.toContain('secret-value-zz');

    const portResult = capture(validEnv({ PORT: 'nope' }));
    expect(portResult.messages).toEqual(['PORT must be an integer from 1 to 65535']);
    expect(portResult.messages.join('\n')).not.toContain('nope');
    expect(capture(validEnv({ PORT: '0' })).code).toBe(1);
    expect(capture(validEnv({ PORT: '65536' })).code).toBe(1);
  });

  it('applies defaults and normalizes the Mealie URL', () => {
    const result = capture(validEnv());
    expect(result.code).toBeUndefined();
    expect(result.config?.mealieUrl).toBe('http://localhost:9925');
    expect(result.config?.host).toBe('0.0.0.0');
    expect(result.config?.port).toBe(9926);
    expect(path.resolve(result.config?.staticDir ?? '')).toBe(
      path.resolve(fileURLToPath(new URL('../../dist/', import.meta.url))),
    );
    expect(result.config?.stateDir).toBe(path.resolve(fileURLToPath(new URL('../../state/', import.meta.url))));
    expect(result.config?.mealiePublicUrl).toBeUndefined();
    expect(result.config?.recipeIndexTtlMs).toBe(15_000);
    expect(result.config?.mealieWriteTimeoutMs).toBe(30_000);
    expect(result.config?.chef).toBeUndefined();

    const custom = capture(
      validEnv({
        MEALIE_URL: 'http://user:secretpass@localhost:9925/mealie/',
        HOST: '127.0.0.1',
        PORT: '9931',
        STATIC_DIR: 'public',
      }),
    );
    expect(custom.config).toMatchObject({
      mealieUrl: 'http://localhost:9925/mealie',
      host: '127.0.0.1',
      port: 9931,
      staticDir: path.resolve('public'),
    });
    expect(JSON.stringify(custom.config)).not.toContain('secretpass');
  });

  it('resolves STATE_DIR and normalizes MEALIE_PUBLIC_URL', () => {
    const custom = capture(
      validEnv({
        STATE_DIR: 'data/walmart-companion',
        MEALIE_PUBLIC_URL: 'https://user:public-secret@mealie.example/cook/',
      }),
    );
    expect(custom.code).toBeUndefined();
    expect(custom.config?.stateDir).toBe(path.resolve('data/walmart-companion'));
    expect(custom.config?.mealiePublicUrl).toBe('https://mealie.example/cook');
    expect(JSON.stringify(custom.config)).not.toContain('public-secret');

    const blank = capture(validEnv({ MEALIE_PUBLIC_URL: '   ', STATE_DIR: '   ' }));
    expect(blank.config?.mealiePublicUrl).toBeUndefined();
    expect(blank.config?.stateDir).toBe(path.resolve(fileURLToPath(new URL('../../state/', import.meta.url))));

    const bad = capture(validEnv({ MEALIE_PUBLIC_URL: 'ftp://secret-public.example/mealie' }));
    expect(bad.code).toBe(1);
    expect(bad.messages).toEqual(['MEALIE_PUBLIC_URL must be an absolute http(s) URL']);
    expect(bad.messages.join('\n')).not.toContain('secret-public');
  });

  it('keeps Chef off unless asked, and never echoes the device token or API key', () => {
    const key = 'sk-live-secret-value-should-not-appear';
    const token = 'device-token-0123456789abcdef0123456789abcdef';
    const off = capture(validEnv({ OPENAI_API_KEY: key, CHEF_DEVICE_TOKEN: token }));
    expect(off.config?.chef).toBeUndefined();
    expect(off.messages.join('\n')).not.toContain(key);

    const missing = capture(validEnv({ CHEF_ENABLED: 'true', OPENAI_API_KEY: key }));
    expect(missing.code).toBe(1);
    expect(missing.messages).toEqual(['CHEF_ENABLED requires OPENAI_API_KEY and CHEF_DEVICE_TOKEN']);
    expect(missing.messages.join('\n')).not.toContain(key);

    const on = capture(validEnv({ CHEF_ENABLED: 'true', OPENAI_API_KEY: key, CHEF_DEVICE_TOKEN: token }));
    expect(on.code).toBeUndefined();
    expect(on.messages).toEqual([]);
    expect(on.config?.chef).toMatchObject({
      model: 'gpt-realtime-2.1',
      voice: 'alloy',
      eagerness: 'low',
      openAiApiKey: key,
      deviceToken: token,
      logTranscripts: false,
    });

    const logged = capture(validEnv({ CHEF_ENABLED: 'true', OPENAI_API_KEY: key, CHEF_DEVICE_TOKEN: token, CHEF_LOG_TRANSCRIPTS: '1' }));
    expect(logged.config?.chef?.logTranscripts).toBe(true);
    const badFlag = capture(validEnv({ CHEF_ENABLED: 'true', OPENAI_API_KEY: key, CHEF_DEVICE_TOKEN: token, CHEF_LOG_TRANSCRIPTS: 'sometimes' }));
    expect(badFlag.code).toBe(1);
    expect(badFlag.messages).toEqual(['CHEF_LOG_TRANSCRIPTS must be true or false']);
    expect(badFlag.messages.join('\n')).not.toContain(key);
  });
});
