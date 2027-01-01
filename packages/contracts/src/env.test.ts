import { describe, expect, it } from 'vitest';
import { ENV_KEYS, ENV_WITHHELD_MESSAGE, EnvSchema, parseEnv } from './env.js';
import type { EnvKey, EnvParseResult, EnvSource } from './env.js';

/** A complete production configuration. Secret-like values are built at run time. */
const production = (): Record<string, string> => ({
  APP_MODE: 'production',
  PUBLIC_BASE_URL: 'https://demo.example.com',
  TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32),
  TWILIO_AUTH_TOKEN: 't'.repeat(32),
  TWILIO_PHONE_NUMBER: '+15005550006',
  AI_PROVIDER: 'anthropic',
  AI_MODEL: 'example-model-1',
  AI_API_KEY: 'k'.repeat(40),
  SESSION_SECRET: 's'.repeat(48),
});

const without = (source: Record<string, string>, key: string): Record<string, string> => {
  const copy = { ...source };
  delete copy[key];
  return copy;
};

/** The distinct keys named by a failure, in the order first named. A key may carry several issues. */
const issueKeys = (result: EnvParseResult): (EnvKey | null)[] =>
  result.ok ? [] : [...new Set(result.issues.map((issue) => issue.key))];

const DEFAULTS = {
  APP_MODE: 'local',
  PORT: 3000,
  AI_PROVIDER: 'fake',
  PLAYBACK_TRACKER: 'fail-closed',
  VOICE_FLOW: 'full',
  MODEL_TIMEOUT_MS: 3000,
  CONSENT_GUARD_MS: 300,
  PAIR_ACCEPT_MS: 30000,
  WELCOME_REPEAT_MS: 8000,
  CODE_ENTRY_IDLE_MS: 10000,
  ALERT_QUIET_MS: 1500,
  COALESCE_MS: 750,
  BILL_TOTAL_PAUSE_MS: 2000,
  HEARTBEAT_MS: 5000,
  STALE_AFTER_MS: 15000,
  SESSION_IDLE_MS: 1800000,
  SESSION_WARN_MS: 120000,
  SOLO_END_QUIET_MS: 10000,
  RATE_WINDOW_MS: 600000,
  PAIR_ATTEMPTS_PER_WINDOW: 5,
  LANES_PER_IP_PER_WINDOW: 10,
  TRUSTED_PROXY_COUNT: 0,
};

const NUMERIC_KEYS = Object.entries(DEFAULTS)
  .filter(([, value]) => typeof value === 'number')
  .map(([key]) => key);

describe('environment: keys and local defaults', () => {
  it('[F10] lists exactly the configuration keys', () => {
    expect([...ENV_KEYS].sort()).toEqual(
      [
        ...Object.keys(DEFAULTS),
        'PUBLIC_BASE_URL',
        'TWILIO_ACCOUNT_SID',
        'TWILIO_AUTH_TOKEN',
        'TWILIO_PHONE_NUMBER',
        'AI_MODEL',
        'AI_API_KEY',
        'SESSION_SECRET',
      ].sort(),
    );
    expect(Object.keys(EnvSchema.shape).sort()).toEqual([...ENV_KEYS].sort());
  });

  it('[F10] an empty environment starts local mode with every default and no secrets', () => {
    const result = parseEnv({});
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env).toMatchObject(DEFAULTS);
    expect(result.env.PUBLIC_BASE_URL).toBeUndefined();
    expect(result.env.TWILIO_ACCOUNT_SID).toBeUndefined();
    expect(result.env.TWILIO_AUTH_TOKEN).toBeUndefined();
    expect(result.env.TWILIO_PHONE_NUMBER).toBeUndefined();
    expect(result.env.AI_MODEL).toBeUndefined();
    expect(result.env.AI_API_KEY).toBeUndefined();
    expect(result.env.SESSION_SECRET).toBeUndefined();
  });

  it('[F10] keys that are not configuration keys are ignored', () => {
    const result = parseEnv({ PATH: '/bin', HOME: '/home/demo', NODE_ENV: 'test', PORT: '4000' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.env.PORT).toBe(4000);
      expect(Object.keys(result.env)).not.toContain('PATH');
    }
  });

  it('[F10] an empty or whitespace-only value counts as unset', () => {
    const result = parseEnv({
      PORT: '',
      APP_MODE: '   ',
      SESSION_SECRET: '\t',
      AI_MODEL: undefined,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.env.PORT).toBe(3000);
      expect(result.env.APP_MODE).toBe('local');
      expect(result.env.SESSION_SECRET).toBeUndefined();
    }
  });

  it('[F10] inherited properties of the source are not read', () => {
    const inherited = Object.create({ APP_MODE: 'production' }) as EnvSource;
    const result = parseEnv(inherited);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.env.APP_MODE).toBe('local');
  });

  it('[F10] numbers are whole numbers in plain digits only', () => {
    for (const key of NUMERIC_KEYS) {
      const good = parseEnv({ [key]: String(DEFAULTS[key as keyof typeof DEFAULTS]) });
      expect(good.ok, key).toBe(true);
      for (const bad of [
        '1e3',
        '3000ms',
        ' 3000',
        '3000 ',
        '-1',
        '3.5',
        '0x10',
        '03000',
        '+5',
        'NaN',
      ]) {
        const result = parseEnv({ [key]: bad });
        expect(result.ok, `${key}=${bad}`).toBe(false);
        expect(issueKeys(result), `${key}=${bad}`).toEqual([key]);
      }
    }
  });

  it('[F10] numbers outside their bounds are rejected with the key named', () => {
    expect(issueKeys(parseEnv({ PORT: '0' }))).toEqual(['PORT']);
    expect(issueKeys(parseEnv({ PORT: '65536' }))).toEqual(['PORT']);
    expect(issueKeys(parseEnv({ MODEL_TIMEOUT_MS: '99999999999' }))).toEqual(['MODEL_TIMEOUT_MS']);
    expect(issueKeys(parseEnv({ PAIR_ATTEMPTS_PER_WINDOW: '0' }))).toEqual([
      'PAIR_ATTEMPTS_PER_WINDOW',
    ]);
    const parsed = parseEnv({ PORT: '8080', MODEL_TIMEOUT_MS: '2500' });
    expect(parsed.ok && parsed.env.PORT === 8080 && parsed.env.MODEL_TIMEOUT_MS === 2500).toBe(
      true,
    );
  });

  it('[F03] the pause before the total is 1 to 60000 milliseconds', () => {
    for (const good of ['1', '2000', '60000']) {
      const set = parseEnv({ BILL_TOTAL_PAUSE_MS: good });
      expect(set.ok && set.env.BILL_TOTAL_PAUSE_MS).toBe(Number(good));
    }
    for (const bad of ['0', '60001']) {
      expect(issueKeys(parseEnv({ BILL_TOTAL_PAUSE_MS: bad })), bad).toEqual([
        'BILL_TOTAL_PAUSE_MS',
      ]);
    }
  });

  it('[T15] the number of trusted proxies is 0 to 10, and none is trusted unless it is set', () => {
    for (const mode of [{}, production()]) {
      const unset = parseEnv(mode);
      expect(unset.ok && unset.env.TRUSTED_PROXY_COUNT).toBe(0);
      for (const count of [0, 1, 10]) {
        const set = parseEnv({ ...mode, TRUSTED_PROXY_COUNT: String(count) });
        expect(set.ok && set.env.TRUSTED_PROXY_COUNT).toBe(count);
      }
      for (const bad of ['11', '-1', '1.5', 'true', 'loopback', '::1']) {
        const refused = parseEnv({ ...mode, TRUSTED_PROXY_COUNT: bad });
        expect(issueKeys(refused), bad).toEqual(['TRUSTED_PROXY_COUNT']);
      }
    }
  });

  it('[F10] the heartbeat is shorter than the stale threshold, and the warning shorter than idle expiry', () => {
    expect(issueKeys(parseEnv({ HEARTBEAT_MS: '15000' }))).toEqual(['STALE_AFTER_MS']);
    expect(issueKeys(parseEnv({ SESSION_WARN_MS: '1800000' }))).toEqual(['SESSION_WARN_MS']);
  });

  it('[F10] choices accept only their listed values', () => {
    expect(issueKeys(parseEnv({ APP_MODE: 'staging' }))).toEqual(['APP_MODE']);
    expect(issueKeys(parseEnv({ AI_PROVIDER: 'mock' }))).toEqual(['AI_PROVIDER']);
    expect(issueKeys(parseEnv({ PLAYBACK_TRACKER: 'scripted' }))).toEqual(['PLAYBACK_TRACKER']);
    expect(issueKeys(parseEnv({ VOICE_FLOW: 'debug' }))).toEqual(['VOICE_FLOW']);
    const chosen = parseEnv({ PLAYBACK_TRACKER: 'event', VOICE_FLOW: 'probe' });
    expect(
      chosen.ok && chosen.env.PLAYBACK_TRACKER === 'event' && chosen.env.VOICE_FLOW === 'probe',
    ).toBe(true);
  });

  it('[F10] the public base URL is an origin; a trailing slash is dropped', () => {
    const local = parseEnv({ PUBLIC_BASE_URL: 'http://localhost:3000/' });
    expect(local.ok && local.env.PUBLIC_BASE_URL === 'http://localhost:3000').toBe(true);
    for (const bad of [
      'https://demo.example.com/voice',
      'https://demo.example.com?x=1',
      'https://demo.example.com#top',
      // Credentials in the URL, assembled here so the text is not read as an address.
      'https://user' + '@' + 'demo.example.com',
      'ftp://demo.example.com',
      'demo.example.com',
      'wss://demo.example.com',
    ]) {
      expect(issueKeys(parseEnv({ PUBLIC_BASE_URL: bad })), bad).toEqual(['PUBLIC_BASE_URL']);
    }
  });

  it('[F10] local mode with the live provider still needs a model and a key', () => {
    expect(issueKeys(parseEnv({ AI_PROVIDER: 'anthropic' })).sort()).toEqual(
      ['AI_API_KEY', 'AI_MODEL'].sort(),
    );
    const live = parseEnv({
      AI_PROVIDER: 'anthropic',
      AI_MODEL: 'example-model-1',
      AI_API_KEY: 'k'.repeat(40),
    });
    expect(live.ok).toBe(true);
  });

  it('[F10] parseEnv reports a failure for values that are not strings, and never throws', () => {
    const odd = { PORT: 3000, APP_MODE: null } as unknown as EnvSource;
    expect(() => parseEnv(odd)).not.toThrow();
    expect(issueKeys(parseEnv(odd)).sort()).toEqual(['APP_MODE', 'PORT'].sort());
  });
});

describe('environment: production rules', () => {
  it('[T15] a complete production configuration is accepted', () => {
    const result = parseEnv(production());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.env.APP_MODE).toBe('production');
      expect(result.env.AI_PROVIDER).toBe('anthropic');
      expect(result.env.PUBLIC_BASE_URL).toBe('https://demo.example.com');
    }
  });

  for (const key of [
    'PUBLIC_BASE_URL',
    'TWILIO_ACCOUNT_SID',
    'TWILIO_AUTH_TOKEN',
    'TWILIO_PHONE_NUMBER',
    'AI_MODEL',
    'AI_API_KEY',
    'SESSION_SECRET',
  ]) {
    it(`[T15] production refuses to start without ${key}`, () => {
      const missing = parseEnv(without(production(), key));
      expect(missing.ok).toBe(false);
      expect(issueKeys(missing)).toEqual([key]);
      const blank = parseEnv({ ...production(), [key]: '  ' });
      expect(issueKeys(blank)).toEqual([key]);
    });
  }

  it('[T15] production refuses the fake provider, set or defaulted', () => {
    expect(issueKeys(parseEnv({ ...production(), AI_PROVIDER: 'fake' }))).toEqual(['AI_PROVIDER']);
    expect(issueKeys(parseEnv(without(production(), 'AI_PROVIDER')))).toEqual(['AI_PROVIDER']);
  });

  it('[T15] production refuses a public URL that is not https', () => {
    const result = parseEnv({ ...production(), PUBLIC_BASE_URL: 'http://demo.example.com' });
    expect(issueKeys(result)).toEqual(['PUBLIC_BASE_URL']);
  });

  it('[T15] production refuses a short session secret', () => {
    const result = parseEnv({ ...production(), SESSION_SECRET: 's'.repeat(31) });
    expect(issueKeys(result)).toEqual(['SESSION_SECRET']);
  });

  it('[T15] production with nothing set names every missing key', () => {
    const result = parseEnv({ APP_MODE: 'production' });
    expect(result.ok).toBe(false);
    expect(issueKeys(result).sort()).toEqual(
      [
        'AI_PROVIDER',
        'PUBLIC_BASE_URL',
        'TWILIO_ACCOUNT_SID',
        'TWILIO_AUTH_TOKEN',
        'TWILIO_PHONE_NUMBER',
        'AI_MODEL',
        'AI_API_KEY',
        'SESSION_SECRET',
      ].sort(),
    );
  });

  it('[T15] a failure names the key and never the supplied value', () => {
    const sessionSecret = 's'.repeat(24) + ' ' + 'q'.repeat(24);
    const apiKey = 'k'.repeat(20) + ' ' + 'k'.repeat(20);
    const authToken = 't'.repeat(16);
    const accountSid = 'AC' + 'z'.repeat(32);
    const phone = '+' + 'n'.repeat(11);
    const url = 'https://demo.example.com/hook?' + 'token=' + 'v'.repeat(32);
    const port = '9'.repeat(12);
    const result = parseEnv({
      ...production(),
      SESSION_SECRET: sessionSecret,
      AI_API_KEY: apiKey,
      TWILIO_AUTH_TOKEN: authToken,
      TWILIO_ACCOUNT_SID: accountSid,
      TWILIO_PHONE_NUMBER: phone,
      PUBLIC_BASE_URL: url,
      PORT: port,
      APP_MODE: 'production',
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(issueKeys(result).sort()).toEqual(
      [
        'SESSION_SECRET',
        'AI_API_KEY',
        'TWILIO_AUTH_TOKEN',
        'TWILIO_ACCOUNT_SID',
        'TWILIO_PHONE_NUMBER',
        'PUBLIC_BASE_URL',
        'PORT',
      ].sort(),
    );
    const report = JSON.stringify(result);
    for (const value of [sessionSecret, apiKey, authToken, accountSid, phone, url, port]) {
      expect(report).not.toContain(value);
    }
    for (const fragment of ['q'.repeat(24), 'v'.repeat(32), 'z'.repeat(32)]) {
      expect(report).not.toContain(fragment);
    }
    for (const issue of result.issues) {
      expect(issue.message.length).toBeGreaterThan(0);
      expect(Object.keys(issue).sort()).toEqual(['key', 'message']);
    }
  });
});

describe('environment: issue messages', () => {
  const issuesOf = (result: EnvParseResult) => (result.ok ? [] : result.issues);

  it('[T15] the fake provider in production is refused with its own message', () => {
    expect(issuesOf(parseEnv({ ...production(), AI_PROVIDER: 'fake' }))).toEqual([
      { key: 'AI_PROVIDER', message: 'the fake provider is refused in production' },
    ]);
  });

  it('[T15] a plain http URL in production is refused with its own message', () => {
    expect(
      issuesOf(parseEnv({ ...production(), PUBLIC_BASE_URL: 'http://demo.example.com' })),
    ).toEqual([{ key: 'PUBLIC_BASE_URL', message: 'must use https in production' }]);
  });

  it('[F10] a number below its bound shows the bound, even when the value occurs in it', () => {
    expect(issuesOf(parseEnv({ MODEL_TIMEOUT_MS: '10' }))).toEqual([
      { key: 'MODEL_TIMEOUT_MS', message: 'must be at least 100' },
    ]);
  });

  it('[F10] a choice outside the list shows the allowed options', () => {
    expect(issuesOf(parseEnv({ APP_MODE: 'prod' }))).toEqual([
      { key: 'APP_MODE', message: 'must be one of: local, production' },
    ]);
    expect(issuesOf(parseEnv({ AI_PROVIDER: 'mock' }))).toEqual([
      { key: 'AI_PROVIDER', message: 'must be one of: fake, anthropic' },
    ]);
    expect(issuesOf(parseEnv({ PLAYBACK_TRACKER: 'scripted' }))).toEqual([
      { key: 'PLAYBACK_TRACKER', message: 'must be one of: fail-closed, event' },
    ]);
    expect(issuesOf(parseEnv({ VOICE_FLOW: 'debug' }))).toEqual([
      { key: 'VOICE_FLOW', message: 'must be one of: full, probe' },
    ]);
  });

  it('[T15] a secret-like value never appears in any issue for the secret and identity keys', () => {
    const fragment = 'Zq7' + 'x'.repeat(29);
    const cases: Record<string, string[]> = {
      SESSION_SECRET: [fragment + ' ' + fragment, fragment.slice(0, 20), fragment.repeat(40)],
      AI_API_KEY: [fragment + ' ' + fragment, fragment.slice(0, 10), fragment.repeat(20)],
      TWILIO_AUTH_TOKEN: [fragment + ' ' + fragment, fragment.slice(0, 16), fragment.repeat(10)],
      TWILIO_ACCOUNT_SID: ['AC' + fragment, fragment],
      TWILIO_PHONE_NUMBER: ['+' + fragment, fragment],
      PUBLIC_BASE_URL: [
        'https://demo.example.com/' + fragment,
        'https://demo.example.com?k=' + fragment,
        'ftp://' + fragment + '.example.com',
        fragment,
      ],
    };
    for (const [key, values] of Object.entries(cases)) {
      for (const value of values) {
        const issues = issuesOf(parseEnv({ ...production(), [key]: value }));
        expect(issues.length, `${key} case`).toBeGreaterThan(0);
        for (const issue of issues) {
          expect(issue.key).toBe(key);
          expect(issue.message).not.toContain(fragment);
          expect(issue.message).not.toContain(value);
          expect(issue.message).not.toBe(ENV_WITHHELD_MESSAGE);
        }
      }
    }
  });

  it('[T15] a message that is not authored is withheld', () => {
    const odd = { PORT: 3000, SESSION_SECRET: 4242 } as unknown as EnvSource;
    const issues = issuesOf(parseEnv(odd));
    expect(issues).toEqual([
      { key: 'PORT', message: ENV_WITHHELD_MESSAGE },
      { key: 'SESSION_SECRET', message: ENV_WITHHELD_MESSAGE },
    ]);
    expect(ENV_WITHHELD_MESSAGE).toBe('has an invalid value');
  });
});
