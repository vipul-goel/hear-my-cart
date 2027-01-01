import { inspect } from 'node:util';

import { AI_PROVIDERS, ENV_KEYS, type EnvIssue } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  LOCAL_HOST,
  PRODUCTION_HOST,
  SECRET_PLACEHOLDER,
  Secret,
  describeStartup,
  formatConfigIssues,
  loadConfig,
  readProcessEnv,
  type AppConfig,
} from './index.js';

/** The live provider's name, taken from the contract so it is not repeated here. */
function liveProvider(): string {
  const provider = AI_PROVIDERS.find((name) => name !== 'fake');
  if (provider === undefined) throw new Error('the contract lists no live provider');
  return provider;
}

/** A complete production environment. Secret-shaped values are built at run time. */
function productionSource(): Record<string, string> {
  return {
    APP_MODE: 'production',
    PUBLIC_BASE_URL: 'https://example.com',
    TWILIO_ACCOUNT_SID: 'AC' + 'f'.repeat(32),
    TWILIO_AUTH_TOKEN: 't'.repeat(40),
    TWILIO_PHONE_NUMBER: '+15005550006',
    AI_PROVIDER: liveProvider(),
    AI_MODEL: 'test-model',
    AI_API_KEY: 'k'.repeat(40),
    SESSION_SECRET: 's'.repeat(48),
  };
}

/**
 * The supplied values a refusal must never repeat. APP_MODE is left out on purpose: its value
 * `production` is also a word of the authored messages ("is required in production").
 */
function suppliedValues(source: Record<string, string>): string[] {
  return Object.entries(source)
    .filter(([key]) => key !== 'APP_MODE')
    .map(([, value]) => value);
}

function expectRefused(source: Record<string, string>): readonly EnvIssue[] {
  const result = loadConfig(source);
  if (result.ok) throw new Error('expected the configuration to be refused');
  return result.issues;
}

function expectLoaded(source: Record<string, string>): AppConfig {
  const result = loadConfig(source);
  if (!result.ok)
    throw new Error(`expected a configuration: ${formatConfigIssues(result.issues).join('; ')}`);
  return result.config;
}

function expectNoValueIn(lines: readonly string[], values: readonly string[]): void {
  const text = lines.join('\n');
  for (const value of values) expect(text).not.toContain(value);
}

describe('[F10] local start with no secrets', () => {
  it('[F10] an empty environment loads in local mode with the fake provider on port 3000', () => {
    const config = expectLoaded({});
    expect(config.mode).toBe('local');
    expect(config.host).toBe(LOCAL_HOST);
    expect(config.port).toBe(3000);
    expect(config.publicBaseUrl).toBeNull();
    expect(config.ai).toEqual({ provider: 'fake', model: null, apiKey: null });
    expect(config.twilio).toEqual({ accountSid: null, authToken: null, phoneNumber: null });
    expect(config.playbackTracker).toBe('fail-closed');
    expect(config.voiceFlow).toBe('full');
  });

  it('[F10] an empty environment gets every default timing and rate of the configuration table', () => {
    const config = expectLoaded({});
    expect(config.timing).toEqual({
      modelTimeoutMs: 3000,
      consentGuardMs: 300,
      pairAcceptMs: 30_000,
      welcomeRepeatMs: 8000,
      codeEntryIdleMs: 10_000,
      alertQuietMs: 1500,
      coalesceMs: 750,
      billTotalPauseMs: 2000,
      heartbeatMs: 5000,
      staleAfterMs: 15_000,
      sessionIdleMs: 1_800_000,
      sessionWarnMs: 120_000,
      soloEndQuietMs: 10_000,
    });
    expect(config.rateLimit).toEqual({
      windowMs: 600_000,
      pairAttemptsPerWindow: 5,
      lanesPerIpPerWindow: 10,
    });
  });

  it('[T15] no proxy is trusted unless the environment says how many there are', () => {
    expect(expectLoaded({}).trustedProxyCount).toBe(0);
    expect(expectLoaded(productionSource()).trustedProxyCount).toBe(0);
    const behindOne = { ...productionSource(), TRUSTED_PROXY_COUNT: '1' };
    expect(expectLoaded(behindOne).trustedProxyCount).toBe(1);
    expect(expectRefused({ ...productionSource(), TRUSTED_PROXY_COUNT: '11' })).toEqual([
      { key: 'TRUSTED_PROXY_COUNT', message: 'must be at most 10' },
    ]);
  });

  it('[F10] local mode generates a session secret of at least 32 characters per start', () => {
    const first = expectLoaded({});
    const second = expectLoaded({});
    expect(first.sessionSecretSource).toBe('generated');
    expect(first.sessionSecret.reveal().length).toBeGreaterThanOrEqual(32);
    expect(first.sessionSecret.reveal()).not.toBe(second.sessionSecret.reveal());
  });

  it('[F10] an injected generator supplies the local session secret', () => {
    const result = loadConfig({}, { generateSessionSecret: () => 'g'.repeat(40) });
    if (!result.ok) throw new Error('expected a configuration');
    expect(result.config.sessionSecret.reveal()).toBe('g'.repeat(40));
  });

  it('[F10] a configured session secret is used as given', () => {
    const config = expectLoaded({ SESSION_SECRET: 's'.repeat(48) });
    expect(config.sessionSecretSource).toBe('environment');
    expect(config.sessionSecret.reveal()).toBe('s'.repeat(48));
  });

  it('[F10] values set in local mode are typed and read', () => {
    const config = expectLoaded({
      PORT: '4100',
      PLAYBACK_TRACKER: 'event',
      VOICE_FLOW: 'probe',
      PUBLIC_BASE_URL: 'http://example.com/',
      HEARTBEAT_MS: '2000',
      BILL_TOTAL_PAUSE_MS: '3000',
    });
    expect(config.port).toBe(4100);
    expect(config.playbackTracker).toBe('event');
    expect(config.voiceFlow).toBe('probe');
    expect(config.publicBaseUrl).toBe('http://example.com');
    expect(config.timing.heartbeatMs).toBe(2000);
    expect(config.timing.billTotalPauseMs).toBe(3000);
  });

  it('[F10] the configuration is deeply frozen', () => {
    const config = expectLoaded({});
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.timing)).toBe(true);
    expect(Object.isFrozen(config.rateLimit)).toBe(true);
    expect(Object.isFrozen(config.ai)).toBe(true);
    expect(Object.isFrozen(config.twilio)).toBe(true);
  });

  it('[F10] a bad local value is refused without throwing', () => {
    const issues = expectRefused({ PORT: 'eighty' });
    expect(issues.map((issue) => issue.key)).toEqual(['PORT']);
  });

  it('[F10] the process reader copies only the keys of the configuration table', () => {
    const source = readProcessEnv();
    const known = new Set<string>(ENV_KEYS);
    for (const key of Object.keys(source)) expect(known.has(key)).toBe(true);
    expect(Object.isFrozen(source)).toBe(true);
  });

  it('[F10] the process reader copies a known key and drops an unknown one', () => {
    const knownKey = 'PORT';
    const unknownKey = 'HMC_TEST_UNKNOWN_SETTING';
    expect(ENV_KEYS).toContain(knownKey);
    const saved = { known: process.env[knownKey], unknown: process.env[unknownKey] };
    try {
      process.env[knownKey] = '3456';
      process.env[unknownKey] = 'quietvalue';
      const source = readProcessEnv();
      expect(source[knownKey]).toBe('3456');
      expect(Object.keys(source)).not.toContain(unknownKey);
      expect(Object.values(source)).not.toContain('quietvalue');
    } finally {
      if (saved.known === undefined) delete process.env[knownKey];
      else process.env[knownKey] = saved.known;
      if (saved.unknown === undefined) delete process.env[unknownKey];
      else process.env[unknownKey] = saved.unknown;
    }
    expect(process.env[unknownKey]).toBeUndefined();
  });
});

describe('[T15] production refuses unsafe starts', () => {
  it('[T15] a complete production environment loads and listens on every interface', () => {
    const config = expectLoaded(productionSource());
    expect(config.mode).toBe('production');
    expect(config.host).toBe(PRODUCTION_HOST);
    expect(config.sessionSecretSource).toBe('environment');
    expect(config.publicBaseUrl).toBe('https://example.com');
  });

  const requiredKeys = [
    'PUBLIC_BASE_URL',
    'TWILIO_ACCOUNT_SID',
    'TWILIO_AUTH_TOKEN',
    'TWILIO_PHONE_NUMBER',
    'AI_MODEL',
    'AI_API_KEY',
    'SESSION_SECRET',
  ] as const;

  for (const key of requiredKeys) {
    it(`[T15] production without ${key} is refused, naming the key and no value`, () => {
      const source = productionSource();
      delete source[key];
      const issues = expectRefused(source);
      expect(issues.map((issue) => issue.key)).toContain(key);
      const lines = formatConfigIssues(issues);
      expect(lines.some((line) => line.startsWith(`${key}: `))).toBe(true);
      expectNoValueIn(lines, suppliedValues(source));
    });
  }

  it('[T15] production with the fake provider is refused', () => {
    const source = { ...productionSource(), AI_PROVIDER: 'fake' };
    const issues = expectRefused(source);
    const lines = formatConfigIssues(issues);
    expect(lines).toContain('AI_PROVIDER: the fake provider is refused in production');
    expectNoValueIn(
      lines,
      suppliedValues(source).filter((value) => value !== 'fake'),
    );
  });

  it('[T15] production with no provider set falls back to the fake provider and is refused', () => {
    const source = productionSource();
    delete source.AI_PROVIDER;
    const lines = formatConfigIssues(expectRefused(source));
    expect(lines).toContain('AI_PROVIDER: the fake provider is refused in production');
  });

  it('[T15] production with a non-HTTPS public URL is refused', () => {
    const source = { ...productionSource(), PUBLIC_BASE_URL: 'http://example.com' };
    const lines = formatConfigIssues(expectRefused(source));
    expect(lines).toEqual(['PUBLIC_BASE_URL: must use https in production']);
    expectNoValueIn(lines, suppliedValues(source));
  });

  it('[T15] production with an empty environment names every missing key', () => {
    const keys = expectRefused({ APP_MODE: 'production' }).map((issue) => issue.key);
    for (const key of [...requiredKeys, 'AI_PROVIDER'] as const) expect(keys).toContain(key);
  });

  it('[T15] an invalid secret-shaped value is refused without repeating it', () => {
    const badKey = 'k'.repeat(20) + ' ' + 'k'.repeat(20);
    const badToken = 'x'.repeat(10);
    const source = { ...productionSource(), AI_API_KEY: badKey, TWILIO_AUTH_TOKEN: badToken };
    const issues = expectRefused(source);
    const lines = formatConfigIssues(issues);
    expect(lines).toContain('AI_API_KEY: must not contain whitespace');
    expect(lines).toContain('TWILIO_AUTH_TOKEN: must be at least 32 characters');
    expectNoValueIn(lines, [badKey, badToken, 'k'.repeat(20), 'x'.repeat(10)]);
  });

  it('[T15] the formatter writes the key and the authored message only', () => {
    expect(
      formatConfigIssues([
        { key: 'PUBLIC_BASE_URL', message: 'must use https in production' },
        { key: null, message: 'has an invalid value' },
      ]),
    ).toEqual([
      'PUBLIC_BASE_URL: must use https in production',
      'configuration: has an invalid value',
    ]);
  });
});

describe('[T15] secrets stay out of anything serialised by accident', () => {
  const config = (): AppConfig => expectLoaded(productionSource());

  const secretValues = (): string[] => {
    const source = productionSource();
    return [
      source.SESSION_SECRET,
      source.TWILIO_AUTH_TOKEN,
      source.AI_API_KEY,
      source.TWILIO_ACCOUNT_SID,
      source.TWILIO_PHONE_NUMBER,
    ].filter((value): value is string => value !== undefined);
  };

  it('[T15] JSON.stringify of the configuration reveals no secret', () => {
    const text = JSON.stringify(config());
    for (const value of secretValues()) expect(text).not.toContain(value);
    expect(text).toContain(SECRET_PLACEHOLDER);
  });

  it('[T15] util.inspect of the configuration reveals no secret, even with hidden fields shown', () => {
    const texts = [
      inspect(config(), { depth: null }),
      inspect(config(), { depth: null, showHidden: true }),
    ];
    for (const text of texts) {
      for (const value of secretValues()) expect(text).not.toContain(value);
    }
  });

  it('[T15] string conversion of a secret shows the placeholder', () => {
    const secret = config().sessionSecret;
    expect(String(secret)).toBe(SECRET_PLACEHOLDER);
    expect(`${secret.toString()}`).toBe(SECRET_PLACEHOLDER);
    expect(`${String(secret)}`).toBe(SECRET_PLACEHOLDER);
    expect(Object.keys(secret)).toEqual([]);
    expect(secret.reveal()).toBe('s'.repeat(48));
    expect(secret.length).toBe(48);
  });

  it('[T15] a secret cannot be changed after it is made', () => {
    const secret = new Secret('v'.repeat(40));
    expect(Object.isFrozen(secret)).toBe(true);
  });

  it('[T15] the start-up summary holds the stated fields and no secret', () => {
    const summary = describeStartup(config(), { port: 3000, webServed: false });
    expect(summary).toEqual({
      mode: 'production',
      port: 3000,
      voiceFlow: 'full',
      playbackTracker: 'fail-closed',
      aiProvider: liveProvider(),
      webBuild: 'not served',
    });
    const text = JSON.stringify(summary);
    for (const value of secretValues()) expect(text).not.toContain(value);
  });
});
