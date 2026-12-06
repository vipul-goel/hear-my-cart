import { createHmac } from 'node:crypto';
import { inspect } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { Secret, type AppConfig } from '../../../config/index.js';
import { VOICE_INCOMING_PATH, VOICE_RELAY_PATH, VOICE_STATUS_PATH } from '../types.js';
import {
  RELAY_URL_CANDIDATES,
  parsePublicOrigin,
  relaySocketUrl,
  type PublicOrigin,
} from './public-url.js';
import { createSignatureValidator } from './validator.js';

/*
 * Every expected signature is computed here with node:crypto, independently of the SDK: HMAC-SHA1
 * with the signing secret over the URL followed by each form field's name and value in sorted
 * name order, in base64. So the URL the validator builds is checked by the test, not by the SDK.
 */

const ACCOUNT = 'AC' + 'f'.repeat(32);
const OTHER_ACCOUNT = 'AC' + 'e'.repeat(32);
const TOKEN = 't'.repeat(32);
const OTHER_TOKEN = 'u'.repeat(32);
const CALL = 'CA' + 'a'.repeat(32);
const ORIGIN = 'https://example.com';

function sign(token: string, url: string, params: Readonly<Record<string, string>> = {}): string {
  let data = url;
  for (const key of Object.keys(params).sort()) data += `${key}${params[key] ?? ''}`;
  return createHmac('sha1', token).update(data, 'utf8').digest('base64');
}

interface ConfigParts {
  readonly publicBaseUrl?: string | null;
  readonly accountSid?: string | null;
  readonly authToken?: string | null;
}

function configWith(parts: ConfigParts = {}): Pick<AppConfig, 'publicBaseUrl' | 'twilio'> {
  const secret = (value: string | null): Secret | null =>
    value === null ? null : new Secret(value);
  return {
    publicBaseUrl: parts.publicBaseUrl === undefined ? ORIGIN : parts.publicBaseUrl,
    twilio: {
      accountSid: secret(parts.accountSid === undefined ? ACCOUNT : parts.accountSid),
      authToken: secret(parts.authToken === undefined ? TOKEN : parts.authToken),
      phoneNumber: new Secret('+15005550006'),
    },
  };
}

/** A copy of `params` without the field `name`. */
function without(params: Readonly<Record<string, string>>, name: string): Record<string, string> {
  return Object.fromEntries(Object.entries(params).filter(([key]) => key !== name));
}

function form(overrides: Readonly<Record<string, string>> = {}): Record<string, string> {
  return {
    AccountSid: ACCOUNT,
    CallSid: CALL,
    CallStatus: 'ringing',
    From: '+15005550006',
    To: '+14155550100',
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('[T15] webhook signatures are checked against the public URL', () => {
  it('[T15] accepts a signature over the public origin, the constant path and the form fields', () => {
    const validator = createSignatureValidator(configWith());
    for (const path of [VOICE_INCOMING_PATH, VOICE_STATUS_PATH]) {
      const params = form();
      const signature = sign(TOKEN, `${ORIGIN}${path}`, params);
      expect(validator.validateWebhook({ path, signature, params })).toEqual({ ok: true });
    }
  });

  it('[T15] refuses a signature computed over any other URL, including the Host-header URL', () => {
    const validator = createSignatureValidator(configWith());
    const params = form();
    const others = [
      `https://example.net${VOICE_INCOMING_PATH}`,
      `http://example.com${VOICE_INCOMING_PATH}`,
      `http://127.0.0.1:3000${VOICE_INCOMING_PATH}`,
      `${ORIGIN}${VOICE_STATUS_PATH}`,
      `${ORIGIN}${VOICE_INCOMING_PATH}/`,
      `${ORIGIN}${VOICE_INCOMING_PATH}?a=b`,
      `${ORIGIN}:8443${VOICE_INCOMING_PATH}`,
    ];
    for (const url of others) {
      const signature = sign(TOKEN, url, params);
      expect(
        validator.validateWebhook({ path: VOICE_INCOMING_PATH, signature, params }),
        url,
      ).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('[T15] pins the port variants of the public URL that a webhook signature may use', () => {
    const cases: [string, string, boolean][] = [
      // An origin without a port: the SDK also accepts :443 written out, and nothing else.
      [ORIGIN, `https://example.com${VOICE_INCOMING_PATH}`, true],
      [ORIGIN, `https://example.com:443${VOICE_INCOMING_PATH}`, true],
      [ORIGIN, `https://example.com:80${VOICE_INCOMING_PATH}`, false],
      [ORIGIN, `https://example.com:8443${VOICE_INCOMING_PATH}`, false],
      // An origin that names a port: as configured, or with the port removed, and nothing else.
      ['https://example.com:8443', `https://example.com:8443${VOICE_INCOMING_PATH}`, true],
      ['https://example.com:8443', `https://example.com${VOICE_INCOMING_PATH}`, true],
      ['https://example.com:8443', `https://example.com:9443${VOICE_INCOMING_PATH}`, false],
      ['https://example.com:8443', `https://example.com:443${VOICE_INCOMING_PATH}`, false],
    ];
    for (const [publicBaseUrl, url, accepted] of cases) {
      const validator = createSignatureValidator(configWith({ publicBaseUrl }));
      const params = form();
      const signature = sign(TOKEN, url, params);
      expect(
        validator.validateWebhook({ path: VOICE_INCOMING_PATH, signature, params }),
        `${publicBaseUrl} ${url}`,
      ).toEqual(accepted ? { ok: true } : { ok: false, reason: 'invalid' });
    }
  });

  it('[T15] refuses a tampered, added or removed form field', () => {
    const validator = createSignatureValidator(configWith());
    const signed = form();
    const signature = sign(TOKEN, `${ORIGIN}${VOICE_INCOMING_PATH}`, signed);
    const tampered = [
      form({ CallSid: 'CA' + 'b'.repeat(32) }),
      form({ CallStatus: 'completed' }),
      { ...signed, Extra: 'x' },
      without(signed, 'From'),
    ];
    for (const params of tampered) {
      expect(validator.validateWebhook({ path: VOICE_INCOMING_PATH, signature, params })).toEqual({
        ok: false,
        reason: 'invalid',
      });
    }
  });

  it('[T15] refuses a tampered signature and a signature made with another signing secret', () => {
    const validator = createSignatureValidator(configWith());
    const params = form();
    const url = `${ORIGIN}${VOICE_INCOMING_PATH}`;
    const good = sign(TOKEN, url, params);
    const flipped = (good.startsWith('A') ? 'B' : 'A') + good.slice(1);
    for (const signature of [flipped, good.slice(1), `${good}=`, sign(OTHER_TOKEN, url, params)]) {
      expect(validator.validateWebhook({ path: VOICE_INCOMING_PATH, signature, params })).toEqual({
        ok: false,
        reason: 'invalid',
      });
    }
  });

  it('[T15] reports a missing or empty signature as missing', () => {
    const validator = createSignatureValidator(configWith());
    for (const signature of [undefined, '']) {
      expect(
        validator.validateWebhook({ path: VOICE_INCOMING_PATH, signature, params: form() }),
      ).toEqual({ ok: false, reason: 'missing' });
    }
  });

  it('[T15] refuses a correctly signed request that names another account or none', () => {
    const validator = createSignatureValidator(configWith());
    const url = `${ORIGIN}${VOICE_INCOMING_PATH}`;
    const cases = [
      form({ AccountSid: OTHER_ACCOUNT }),
      form({ AccountSid: ACCOUNT.toUpperCase() }),
      form({ AccountSid: ACCOUNT.slice(0, -1) }),
      form({ AccountSid: '' }),
      without(form(), 'AccountSid'),
    ];
    for (const params of cases) {
      const signature = sign(TOKEN, url, params);
      expect(validator.validateWebhook({ path: VOICE_INCOMING_PATH, signature, params })).toEqual({
        ok: false,
        reason: 'wrong-account',
      });
    }
  });

  it('[T15] refuses everything as not-configured when the origin, account or secret is missing', () => {
    const configs: ConfigParts[] = [
      { publicBaseUrl: null },
      { accountSid: null },
      { authToken: null },
      { authToken: '' },
      { publicBaseUrl: null, accountSid: null, authToken: null },
      { publicBaseUrl: `${ORIGIN}/base` },
      { publicBaseUrl: 'ftp://example.com' },
    ];
    for (const parts of configs) {
      const validator = createSignatureValidator(configWith(parts));
      const params = form();
      const signature = sign(TOKEN, `${ORIGIN}${VOICE_INCOMING_PATH}`, params);
      for (const given of [signature, undefined]) {
        expect(
          validator.validateWebhook({ path: VOICE_INCOMING_PATH, signature: given, params }),
        ).toEqual({ ok: false, reason: 'not-configured' });
      }
      expect(validator.validateHandshake({ signature: sign(TOKEN, relayUrl()) })).toEqual({
        ok: false,
        reason: 'not-configured',
      });
      expect(validator.isExpectedAccount(ACCOUNT)).toBe(false);
    }
  });
});

function origin(value: string): PublicOrigin {
  const parsed = parsePublicOrigin(value);
  if (parsed === null) throw new Error('expected an origin');
  return parsed;
}

function relayUrl(value = ORIGIN): string {
  return relaySocketUrl(origin(value));
}

describe('[T15] handshake signatures are checked against a fixed list of relay URL forms', () => {
  it('[T15] the list has exactly the three forms, each with a label of letters and hyphens', () => {
    expect(RELAY_URL_CANDIDATES.map((candidate) => candidate.label)).toEqual([
      'wss-url',
      'wss-url-with-port',
      'https-url',
    ]);
    expect(RELAY_URL_CANDIDATES.map((candidate) => candidate.url(origin(ORIGIN)))).toEqual([
      `wss://example.com${VOICE_RELAY_PATH}`,
      `wss://example.com:443${VOICE_RELAY_PATH}`,
      `https://example.com${VOICE_RELAY_PATH}`,
    ]);
    expect(
      RELAY_URL_CANDIDATES.map((candidate) => candidate.url(origin('http://localhost'))),
    ).toEqual([
      `ws://localhost${VOICE_RELAY_PATH}`,
      `ws://localhost:80${VOICE_RELAY_PATH}`,
      `http://localhost${VOICE_RELAY_PATH}`,
    ]);
    // An origin that names its own port has no default-port form.
    expect(
      RELAY_URL_CANDIDATES.map((candidate) => candidate.url(origin('https://example.com:8443'))),
    ).toEqual([
      `wss://example.com:8443${VOICE_RELAY_PATH}`,
      null,
      `https://example.com:8443${VOICE_RELAY_PATH}`,
    ]);
    for (const candidate of RELAY_URL_CANDIDATES) expect(candidate.label).toMatch(/^[a-z-]+$/);
    expect(Object.isFrozen(RELAY_URL_CANDIDATES)).toBe(true);
  });

  it('[T15] pins which signed URL each form accepts for an https origin without a port', () => {
    const validator = createSignatureValidator(configWith());
    const expected: [string, string | null][] = [
      [`wss://example.com${VOICE_RELAY_PATH}`, 'wss-url'],
      // The SDK adds :80 to a port-less URL of any scheme other than https.
      [`wss://example.com:80${VOICE_RELAY_PATH}`, 'wss-url'],
      [`wss://example.com:443${VOICE_RELAY_PATH}`, 'wss-url-with-port'],
      [`https://example.com${VOICE_RELAY_PATH}`, 'https-url'],
      [`https://example.com:443${VOICE_RELAY_PATH}`, 'https-url'],
      [`wss://example.com:8443${VOICE_RELAY_PATH}`, null],
      [`https://example.com:8443${VOICE_RELAY_PATH}`, null],
      [`https://example.com:80${VOICE_RELAY_PATH}`, null],
      [`ws://example.com${VOICE_RELAY_PATH}`, null],
      [`ws://example.com:80${VOICE_RELAY_PATH}`, null],
    ];
    for (const [url, form] of expected) {
      expect(validator.validateHandshake({ signature: sign(TOKEN, url) }), url).toEqual(
        form === null ? { ok: false, reason: 'invalid' } : { ok: true, form },
      );
    }
  });

  it('[T15] pins which signed URL each form accepts for an origin that names a port', () => {
    const validator = createSignatureValidator(
      configWith({ publicBaseUrl: 'https://example.com:8443' }),
    );
    const expected: [string, string | null][] = [
      [`wss://example.com:8443${VOICE_RELAY_PATH}`, 'wss-url'],
      // The SDK also accepts a URL with its port removed.
      [`wss://example.com${VOICE_RELAY_PATH}`, 'wss-url'],
      [`https://example.com:8443${VOICE_RELAY_PATH}`, 'https-url'],
      [`https://example.com${VOICE_RELAY_PATH}`, 'https-url'],
      [`wss://example.com:443${VOICE_RELAY_PATH}`, null],
      [`wss://example.com:80${VOICE_RELAY_PATH}`, null],
      [`wss://example.com:9443${VOICE_RELAY_PATH}`, null],
      [`https://example.com:443${VOICE_RELAY_PATH}`, null],
      [`https://example.com:9443${VOICE_RELAY_PATH}`, null],
    ];
    for (const [url, form] of expected) {
      expect(validator.validateHandshake({ signature: sign(TOKEN, url) }), url).toEqual(
        form === null ? { ok: false, reason: 'invalid' } : { ok: true, form },
      );
    }
  });

  it('[T15] pins which signed URL each form accepts for an http origin without a port', () => {
    const validator = createSignatureValidator(configWith({ publicBaseUrl: 'http://localhost' }));
    const expected: [string, string | null][] = [
      [`ws://localhost${VOICE_RELAY_PATH}`, 'wss-url'],
      // The SDK's own :80 variant of the ws form comes before the default-port form.
      [`ws://localhost:80${VOICE_RELAY_PATH}`, 'wss-url'],
      [`http://localhost${VOICE_RELAY_PATH}`, 'https-url'],
      [`http://localhost:80${VOICE_RELAY_PATH}`, 'https-url'],
      [`ws://localhost:443${VOICE_RELAY_PATH}`, null],
      [`ws://localhost:8080${VOICE_RELAY_PATH}`, null],
      [`http://localhost:8080${VOICE_RELAY_PATH}`, null],
      [`wss://localhost${VOICE_RELAY_PATH}`, null],
    ];
    for (const [url, form] of expected) {
      expect(validator.validateHandshake({ signature: sign(TOKEN, url) }), url).toEqual(
        form === null ? { ok: false, reason: 'invalid' } : { ok: true, form },
      );
    }
  });

  it('[T15] maps an http origin to ws for the socket form', () => {
    const origin = 'http://127.0.0.1:3000';
    const validator = createSignatureValidator(configWith({ publicBaseUrl: origin }));
    expect(relayUrl(origin)).toBe(`ws://127.0.0.1:3000${VOICE_RELAY_PATH}`);
    expect(
      validator.validateHandshake({
        signature: sign(TOKEN, `ws://127.0.0.1:3000${VOICE_RELAY_PATH}`),
      }),
    ).toEqual({ ok: true, form: 'wss-url' });
    expect(
      validator.validateHandshake({
        signature: sign(TOKEN, `http://127.0.0.1:3000${VOICE_RELAY_PATH}`),
      }),
    ).toEqual({ ok: true, form: 'https-url' });
  });

  it('[T15] refuses a signature over another host, another path, an added query or another secret', () => {
    const validator = createSignatureValidator(configWith());
    const others = [
      sign(TOKEN, `wss://example.net${VOICE_RELAY_PATH}`),
      sign(TOKEN, `https://example.net${VOICE_RELAY_PATH}`),
      sign(TOKEN, `wss://example.com${VOICE_INCOMING_PATH}`),
      sign(TOKEN, `wss://example.com${VOICE_RELAY_PATH}/`),
      sign(TOKEN, `wss://example.com/voice/relay2`),
      sign(TOKEN, `wss://example.com${VOICE_RELAY_PATH}?a=b`),
      sign(TOKEN, `https://example.com${VOICE_RELAY_PATH}?a=b`),
      sign(TOKEN, `ws://example.com${VOICE_RELAY_PATH}`),
      sign(TOKEN, `http://example.com${VOICE_RELAY_PATH}`),
      sign(TOKEN, `wss://example.com${VOICE_RELAY_PATH}`, { CallSid: CALL }),
      sign(OTHER_TOKEN, `wss://example.com${VOICE_RELAY_PATH}`),
    ];
    for (const signature of others) {
      expect(validator.validateHandshake({ signature })).toEqual({ ok: false, reason: 'invalid' });
    }
  });

  it('[T15] reports a missing or empty handshake signature as missing', () => {
    const validator = createSignatureValidator(configWith());
    for (const signature of [undefined, '']) {
      expect(validator.validateHandshake({ signature })).toEqual({ ok: false, reason: 'missing' });
    }
  });
});

describe('[T15] the expected account', () => {
  it('[T15] is the configured account and nothing else', () => {
    const validator = createSignatureValidator(configWith());
    expect(validator.isExpectedAccount(ACCOUNT)).toBe(true);
    for (const other of [
      OTHER_ACCOUNT,
      ACCOUNT.toUpperCase(),
      ACCOUNT.slice(1),
      `${ACCOUNT} `,
      '',
    ]) {
      expect(validator.isExpectedAccount(other)).toBe(false);
    }
  });

  it('[T15] is no account at all when none is configured', () => {
    const validator = createSignatureValidator(configWith({ accountSid: null }));
    expect(validator.isExpectedAccount(ACCOUNT)).toBe(false);
  });
});

describe('[T15] the signing secret stays inside the validator', () => {
  it('[T15] no result, printout or console line carries the secret, and the SDK never warns', () => {
    const warn = vi.spyOn(console, 'warn');
    const error = vi.spyOn(console, 'error');
    const log = vi.spyOn(console, 'log');
    const validator = createSignatureValidator(configWith());
    const params = form();
    const results: unknown[] = [
      validator.validateWebhook({
        path: VOICE_INCOMING_PATH,
        signature: sign(TOKEN, `${ORIGIN}${VOICE_INCOMING_PATH}`, params),
        params,
      }),
      validator.validateWebhook({ path: VOICE_INCOMING_PATH, signature: 'x', params }),
      validator.validateWebhook({ path: VOICE_INCOMING_PATH, signature: undefined, params }),
      validator.validateHandshake({ signature: sign(TOKEN, relayUrl()) }),
      validator.validateHandshake({ signature: 'x' }),
    ];
    const printed = JSON.stringify(results) + JSON.stringify(validator) + inspect(validator);
    expect(printed).not.toContain(TOKEN);
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it('[T15] the validator offers the three checks and nothing that skips them', () => {
    const validator = createSignatureValidator(configWith());
    expect(Object.keys(validator).sort()).toEqual([
      'isExpectedAccount',
      'validateHandshake',
      'validateWebhook',
    ]);
  });
});

describe('[T15] public origin parsing', () => {
  it('[T15] accepts a plain http or https origin and nothing else', () => {
    expect(parsePublicOrigin('https://example.com')).toEqual({
      httpOrigin: 'https://example.com',
      socketOrigin: 'wss://example.com',
      socketOriginWithDefaultPort: 'wss://example.com:443',
    });
    expect(parsePublicOrigin('http://localhost')).toEqual({
      httpOrigin: 'http://localhost',
      socketOrigin: 'ws://localhost',
      socketOriginWithDefaultPort: 'ws://localhost:80',
    });
    expect(parsePublicOrigin('http://localhost:3000')).toEqual({
      httpOrigin: 'http://localhost:3000',
      socketOrigin: 'ws://localhost:3000',
      socketOriginWithDefaultPort: null,
    });
    expect(parsePublicOrigin('https://example.com:443')?.socketOriginWithDefaultPort).toBeNull();
    for (const value of [
      '',
      'example.com',
      'https://example.com/',
      'https://example.com/base',
      'https://example.com?a=b',
      // Credentials in the URL, assembled here so the text is not read as an address.
      'https://user' + '@' + 'example.com',
      'wss://example.com',
      ' https://example.com',
    ]) {
      expect(parsePublicOrigin(value), value).toBeNull();
    }
  });
});
