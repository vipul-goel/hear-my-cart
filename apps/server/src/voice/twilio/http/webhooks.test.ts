import { createHmac } from 'node:crypto';

import { CallSidSchema, type CallSid } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp, type App } from '../../../app.js';
import { loadConfig, type AppConfig } from '../../../config/index.js';
import { installRequestHandling } from '../../../http/index.js';
import {
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type LineCapture,
} from '../../../logging/index.js';
import { MAX_LIVE_CALLS, createPendingCallStore } from '../pending-calls.js';
import { createSignatureValidator, parsePublicOrigin } from '../signature/index.js';
import { HANGUP_TWIML, REJECT_BUSY_TWIML, buildConnectTwiml } from '../twiml/index.js';
import {
  SIGNATURE_HEADER,
  VOICE_INCOMING_PATH,
  VOICE_STATUS_PATH,
  type EndedCall,
  type PendingCallStore,
} from '../types.js';
import { VOICE_WEBHOOK_BODY_LIMIT, registerVoiceWebhooks } from './webhooks.js';

/*
 * Every signature here is computed with node:crypto, apart from the SDK: HMAC-SHA1 with the
 * signing secret over the URL followed by each form field's name and value in sorted name order,
 * in base64. Every secret-like value is built at run time.
 */

const ORIGIN = 'https://example.com';
const ACCOUNT = 'AC' + 'f'.repeat(32);
const OTHER_ACCOUNT = 'AC' + 'e'.repeat(32);
const TOKEN = 't'.repeat(32);
const OTHER_TOKEN = 'u'.repeat(32);
const CALLER = '+15005550006';
const NUMBER = '+14155550100';
const FORM_TYPE = 'application/x-www-form-urlencoded';
const XML_TYPE = 'text/xml; charset=utf-8';
const PLAIN_TYPE = 'text/plain; charset=utf-8';

function sid(index: number): CallSid {
  return CallSidSchema.parse('CA' + index.toString(16).padStart(32, '0'));
}

function sign(token: string, url: string, params: Readonly<Record<string, string>>): string {
  let data = url;
  for (const key of Object.keys(params).sort()) data += `${key}${params[key] ?? ''}`;
  return createHmac('sha1', token).update(data, 'utf8').digest('base64');
}

function encode(fields: Readonly<Record<string, string>>): string {
  return new URLSearchParams(Object.entries(fields)).toString();
}

/** The fields of an incoming-call webhook. */
function incomingFields(
  callSid: CallSid,
  overrides: Record<string, string> = {},
): Record<string, string> {
  return {
    AccountSid: ACCOUNT,
    CallSid: callSid,
    From: CALLER,
    To: NUMBER,
    CallStatus: 'ringing',
    ...overrides,
  };
}

/** The fields of a `<Connect action>` callback. */
function connectActionFields(callSid: CallSid, sessionStatus = 'ended'): Record<string, string> {
  return { AccountSid: ACCOUNT, CallSid: callSid, SessionStatus: sessionStatus };
}

/** The fields of the number's status callback. */
function statusCallbackFields(callSid: CallSid, callStatus = 'completed'): Record<string, string> {
  return {
    AccountSid: ACCOUNT,
    CallSid: callSid,
    From: CALLER,
    To: NUMBER,
    CallStatus: callStatus,
  };
}

function configFrom(source: Record<string, string>): AppConfig {
  const result = loadConfig(source);
  if (!result.ok) throw new Error('expected a configuration');
  return result.config;
}

function fullSource(): Record<string, string> {
  return {
    PUBLIC_BASE_URL: ORIGIN,
    TWILIO_ACCOUNT_SID: ACCOUNT,
    TWILIO_AUTH_TOKEN: TOKEN,
    TWILIO_PHONE_NUMBER: NUMBER,
  };
}

interface Harness {
  readonly fastify: FastifyInstance;
  readonly store: PendingCallStore;
  readonly ended: EndedCall[];
  readonly capture: LineCapture;
}

const open: { close(): Promise<unknown> }[] = [];

afterEach(async () => {
  await Promise.all(open.splice(0).map((item) => item.close()));
});

/**
 * A small app with the root request handling of the real one and the webhooks registered on it,
 * with a real validator built from `config` and a real call store.
 */
async function harness(
  config: AppConfig = configFrom(fullSource()),
  beforeReady?: (fastify: FastifyInstance) => void,
): Promise<Harness> {
  const capture = createLineCapture();
  const logger = createLogger({ destination: capture.destination });
  const scheduler = createFakeScheduler(1_000_000);
  const store = createPendingCallStore({
    clock: scheduler,
    scheduler,
    random: createSeededRandom(5),
    reportError: () => undefined,
  });
  const ended: EndedCall[] = [];
  store.onEnded((call) => ended.push(call));

  const loggerInstance: FastifyBaseLogger = logger;
  const fastify: FastifyInstance = Fastify({
    loggerInstance,
    logController: new LogController({ disableRequestLogging: true }),
  });
  open.push(fastify);
  installRequestHandling(fastify, scheduler);
  await registerVoiceWebhooks(fastify, {
    config,
    logger,
    clock: scheduler,
    signatures: createSignatureValidator(config),
    calls: store,
  });
  beforeReady?.(fastify);
  await fastify.ready();
  return { fastify, store, ended, capture };
}

interface PostOptions {
  /** The form fields sent and, unless `signature` says otherwise, signed. */
  readonly fields: Readonly<Record<string, string>>;
  /** The signature header. Default: a signature over the public URL and `fields`. Null: none. */
  readonly signature?: string | readonly string[] | null;
  readonly headers?: Readonly<Record<string, string>>;
  /** The raw body. Default: `fields`, form-encoded. */
  readonly payload?: string;
  readonly contentType?: string;
  /** The request path. Default: `path`. */
  readonly url?: string;
}

function post(fastify: FastifyInstance, path: string, options: PostOptions) {
  const signature =
    options.signature === undefined
      ? sign(TOKEN, `${ORIGIN}${path}`, options.fields)
      : options.signature;
  const headers: Record<string, string | string[]> = {
    'content-type': options.contentType ?? FORM_TYPE,
    ...options.headers,
  };
  if (signature !== null) {
    headers[SIGNATURE_HEADER] = typeof signature === 'string' ? signature : [...signature];
  }
  return fastify.inject({
    method: 'POST',
    url: options.url ?? path,
    headers,
    payload: options.payload ?? encode(options.fields),
  });
}

/** A copy of `record` without the named fields. */
function omit(record: Record<string, unknown>, names: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => !names.includes(key)));
}

function relayTokenOf(body: string): string {
  const token = /<Parameter name="relayToken" value="([^"]*)"\/>/.exec(body)?.[1];
  if (token === undefined) throw new Error('no relay token in the TwiML');
  return token;
}

function publicOrigin() {
  const origin = parsePublicOrigin(ORIGIN);
  if (origin === null) throw new Error('expected an origin');
  return origin;
}

/** Admits a call through the webhook and returns its relay token. */
async function admitThroughWebhook(fastify: FastifyInstance, callSid: CallSid): Promise<string> {
  const response = await post(fastify, VOICE_INCOMING_PATH, { fields: incomingFields(callSid) });
  expect(response.statusCode).toBe(200);
  return relayTokenOf(response.body);
}

function expectRefused(
  response: { statusCode: number; body: string; headers: Record<string, unknown> },
  status = 403,
): void {
  expect(response.statusCode).toBe(status);
  expect(response.body).toBe('');
  expect(response.headers['content-type']).toBe(PLAIN_TYPE);
  expect(response.headers['cache-control']).toBe('no-store');
}

function refusalReasons(capture: LineCapture): unknown[] {
  return capture
    .records()
    .filter((record) => record.msg === 'voice webhook refused')
    .map((record) => record.reason);
}

describe('[T15] webhooks validate against the public URL, never the Host header', () => {
  it('[T15] a request signed for the public URL is served whatever its Host and forwarded headers say', async () => {
    const { fastify, store, ended } = await harness();
    const misleading = {
      host: 'internal.example.net:8080',
      'x-forwarded-host': 'example.org',
      'x-forwarded-proto': 'http',
      forwarded: 'host=example.org;proto=http',
    };
    const incoming = await post(fastify, VOICE_INCOMING_PATH, {
      fields: incomingFields(sid(1)),
      headers: misleading,
    });
    expect(incoming.statusCode).toBe(200);
    expect(incoming.headers['content-type']).toBe(XML_TYPE);
    expect(store.counts().pending).toBe(1);

    const status = await post(fastify, VOICE_STATUS_PATH, {
      fields: statusCallbackFields(sid(1)),
      headers: misleading,
    });
    expect(status.statusCode).toBe(200);
    expect(ended.map((call) => call.source)).toEqual(['status']);
  });

  it('[T15] a request signed for the URL its Host header names is refused and changes nothing', async () => {
    const { fastify, store, ended, capture } = await harness();
    const fields = incomingFields(sid(1));
    for (const url of [
      `https://example.net${VOICE_INCOMING_PATH}`,
      `http://example.net${VOICE_INCOMING_PATH}`,
      `http://example.net:8080${VOICE_INCOMING_PATH}`,
    ]) {
      const response = await post(fastify, VOICE_INCOMING_PATH, {
        fields,
        signature: sign(TOKEN, url, fields),
        headers: {
          host: new URL(url).host,
          'x-forwarded-proto': new URL(url).protocol.slice(0, -1),
        },
      });
      expectRefused(response);
    }
    expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
    expect(ended).toEqual([]);
    expect(refusalReasons(capture)).toEqual(['invalid', 'invalid', 'invalid']);
  });
});

/** Ways of forging a webhook. Each returns the options for `post` on `path`. */
function forgeries(path: string, callSid: CallSid): [string, PostOptions, string][] {
  const fields =
    path === VOICE_INCOMING_PATH ? incomingFields(callSid) : statusCallbackFields(callSid);
  const url = `${ORIGIN}${path}`;
  const good = sign(TOKEN, url, fields);
  const otherAccount = { ...fields, AccountSid: OTHER_ACCOUNT };
  return [
    ['a tampered body', { fields: { ...fields, From: NUMBER }, signature: good }, 'invalid'],
    [
      'an added field',
      { fields: { ...fields, CallStatus: 'canceled', Extra: 'x' }, signature: good },
      'invalid',
    ],
    [
      'a tampered signature',
      { fields, signature: (good.startsWith('A') ? 'B' : 'A') + good.slice(1) },
      'invalid',
    ],
    ['another signing secret', { fields, signature: sign(OTHER_TOKEN, url, fields) }, 'invalid'],
    ['a missing signature', { fields, signature: null }, 'missing'],
    ['an empty signature', { fields, signature: '' }, 'missing'],
    [
      'another account',
      { fields: otherAccount, signature: sign(TOKEN, url, otherAccount) },
      'wrong-account',
    ],
    ['a repeated signature header', { fields, signature: [good, good] }, 'invalid'],
    [
      'a repeated form field',
      { fields, signature: good, payload: `${encode(fields)}&CallSid=${callSid}` },
      'invalid',
    ],
    [
      'a JSON body, as a register command would be',
      { fields, signature: good, payload: JSON.stringify(fields), contentType: 'application/json' },
      'invalid',
    ],
    [
      'a plain-text body',
      { fields, signature: good, payload: encode(fields), contentType: 'text/plain' },
      'invalid',
    ],
  ];
}

describe('[T15] a forged webhook is refused with 403, no TwiML and no change', () => {
  it('[T15] every forgery of the incoming-call webhook is refused and admits nothing', async () => {
    const { fastify, store, ended, capture } = await harness();
    // A call already waiting: a forged incoming webhook for it must not replace its token.
    const waitingToken = await admitThroughWebhook(fastify, sid(1));
    const before = store.counts();

    for (const callSid of [sid(1), sid(2)]) {
      for (const [name, options, reason] of forgeries(VOICE_INCOMING_PATH, callSid)) {
        capture.clear();
        const response = await post(fastify, VOICE_INCOMING_PATH, options);
        expectRefused(response);
        expect(response.body, name).not.toContain('Response');
        expect(refusalReasons(capture), name).toEqual([reason]);
        expect(store.counts(), name).toEqual(before);
      }
    }
    expect(ended).toEqual([]);
    expect(store.claim(sid(1), waitingToken).ok).toBe(true);
  });

  it('[T15] every forgery of the status webhook is refused and ends nothing', async () => {
    const { fastify, store, ended, capture } = await harness();
    const token = await admitThroughWebhook(fastify, sid(1));
    expect(store.claim(sid(1), token).ok).toBe(true);
    const before = store.counts();

    for (const [name, options, reason] of forgeries(VOICE_STATUS_PATH, sid(1))) {
      capture.clear();
      const response = await post(fastify, VOICE_STATUS_PATH, options);
      expectRefused(response);
      expect(response.body, name).not.toContain('Response');
      expect(refusalReasons(capture), name).toEqual([reason]);
      expect(store.counts(), name).toEqual(before);
    }
    expect(ended).toEqual([]);
  });

  it('[F05] a webhook with an invalid signature is rejected on both routes', async () => {
    const { fastify } = await harness();
    for (const path of [VOICE_INCOMING_PATH, VOICE_STATUS_PATH]) {
      expectRefused(await post(fastify, path, { fields: incomingFields(sid(3)), signature: 'x' }));
    }
  });

  it('[T15] a signed request without a usable call is a 400 and changes nothing', async () => {
    const { fastify, store, ended, capture } = await harness();
    for (const path of [VOICE_INCOMING_PATH, VOICE_STATUS_PATH]) {
      for (const callSid of [null, '', 'CA123', `${sid(1)}0`, 'XY' + 'a'.repeat(32)]) {
        const fields: Record<string, string> = { AccountSid: ACCOUNT, CallStatus: 'completed' };
        if (callSid !== null) fields.CallSid = callSid;
        expectRefused(await post(fastify, path, { fields }), 400);
      }
    }
    expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
    expect(ended).toEqual([]);
    expect(new Set(refusalReasons(capture))).toEqual(new Set(['unreadable-call']));
  });

  it('[T15] a body over the limit is refused before it is parsed and changes nothing', async () => {
    const { fastify, store } = await harness();
    const fields = incomingFields(sid(1), { Padding: 'p'.repeat(VOICE_WEBHOOK_BODY_LIMIT) });
    const response = await post(fastify, VOICE_INCOMING_PATH, { fields });
    expect(response.statusCode).toBe(413);
    expect(response.body).not.toContain('Response');
    expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
  });

  it('[T15] a content type the framework cannot read is refused before the check and changes nothing', async () => {
    const { fastify, store, ended } = await harness();
    const token = await admitThroughWebhook(fastify, sid(1));
    const before = store.counts();
    for (const [path, fields] of [
      [VOICE_INCOMING_PATH, incomingFields(sid(1))],
      [VOICE_INCOMING_PATH, incomingFields(sid(2))],
      [VOICE_STATUS_PATH, statusCallbackFields(sid(1))],
    ] as const) {
      const response = await post(fastify, path, { fields, contentType: 'not a media type' });
      expect(response.statusCode).toBe(415);
      expect(response.body).not.toContain('Response');
    }
    expect(store.counts()).toEqual(before);
    expect(ended).toEqual([]);
    expect(store.claim(sid(1), token).ok).toBe(true);
  });
});

describe('[T15] the incoming-call TwiML carries a one-use relay token', () => {
  it('[T15] answers with the TwiML for the token the store issued, as XML that is not cached', async () => {
    const { fastify, store } = await harness();
    const response = await post(fastify, VOICE_INCOMING_PATH, { fields: incomingFields(sid(1)) });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe(XML_TYPE);
    expect(response.headers['cache-control']).toBe('no-store');

    const token = relayTokenOf(response.body);
    expect(response.body).toBe(buildConnectTwiml({ origin: publicOrigin(), relayToken: token }));
    expect(store.claim(sid(1), token).ok).toBe(true);
    expect(store.claim(sid(1), token)).toEqual({ ok: false, reason: 'token-used' });
  });

  it('[T15] a second signed webhook for a waiting call makes the first token useless', async () => {
    const { fastify, store } = await harness();
    const first = await admitThroughWebhook(fastify, sid(1));
    const second = await admitThroughWebhook(fastify, sid(1));
    expect(second).not.toBe(first);
    expect(store.counts().pending).toBe(1);
    expect(store.claim(sid(1), first)).toEqual({ ok: false, reason: 'token-mismatch' });
    expect(store.claim(sid(1), second).ok).toBe(true);
    expect(store.claim(sid(1), first)).toEqual({ ok: false, reason: 'token-used' });
  });

  it('[T15] a call that is already connected or over is hung up, and a full store rejects as busy', async () => {
    const { fastify, store } = await harness();
    const token = await admitThroughWebhook(fastify, sid(1));
    store.claim(sid(1), token);

    const connected = await post(fastify, VOICE_INCOMING_PATH, { fields: incomingFields(sid(1)) });
    expect(connected.statusCode).toBe(200);
    expect(connected.headers['content-type']).toBe(XML_TYPE);
    expect(connected.body).toBe(HANGUP_TWIML);

    store.end(sid(1), 'socket');
    const over = await post(fastify, VOICE_INCOMING_PATH, { fields: incomingFields(sid(1)) });
    expect(over.body).toBe(HANGUP_TWIML);

    for (let index = 0; index < MAX_LIVE_CALLS; index += 1) store.admit(sid(100 + index));
    const before = store.counts();
    const full = await post(fastify, VOICE_INCOMING_PATH, { fields: incomingFields(sid(2)) });
    expect(full.statusCode).toBe(200);
    expect(full.body).toBe(REJECT_BUSY_TWIML);
    expect(store.counts()).toEqual(before);
  });
});

describe('[T14] the end of a call through the status webhook', () => {
  it('[T14] the Connect action and the status callback, in either order and twice each, end the call once', async () => {
    const orders = [
      ['action', 'callback', 'action', 'callback'],
      ['callback', 'action', 'callback', 'action'],
      ['action', 'action', 'callback', 'callback'],
      ['callback', 'callback', 'action', 'action'],
    ] as const;
    for (const order of orders) {
      const { fastify, store, ended } = await harness();
      const token = await admitThroughWebhook(fastify, sid(1));
      store.claim(sid(1), token);

      for (const kind of order) {
        const fields =
          kind === 'action' ? connectActionFields(sid(1)) : statusCallbackFields(sid(1));
        const response = await post(fastify, VOICE_STATUS_PATH, { fields });
        expect(response.statusCode).toBe(200);
        expect(response.headers['content-type']).toBe(XML_TYPE);
        expect(response.body).toBe(HANGUP_TWIML);
      }
      expect(ended).toHaveLength(1);
      expect(ended[0]).toMatchObject({ source: 'status', wasConnected: true });
      expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 1 });
    }
  });

  it('[T14] each session status and call status that means the end ends the call', async () => {
    const cases = [
      ...['ended', 'failed', 'completed'].map((value) => connectActionFields(sid(1), value)),
      ...['completed', 'busy', 'failed', 'no-answer', 'canceled'].map((value) =>
        statusCallbackFields(sid(1), value),
      ),
    ];
    for (const fields of cases) {
      const { fastify, store, ended } = await harness();
      const token = await admitThroughWebhook(fastify, sid(1));
      store.claim(sid(1), token);
      const response = await post(fastify, VOICE_STATUS_PATH, { fields });
      expect(response.body).toBe(HANGUP_TWIML);
      expect(ended.map((call) => call.source)).toEqual(['status']);
    }
  });

  it('[T14] a status that does not mean the end is a no-op answered with a hang-up', async () => {
    const { fastify, store, ended } = await harness();
    const token = await admitThroughWebhook(fastify, sid(1));
    store.claim(sid(1), token);
    const cases = [
      ...['queued', 'ringing', 'in-progress', 'Completed', ''].map((value) =>
        statusCallbackFields(sid(1), value),
      ),
      ...['in-progress', 'ENDED', ''].map((value) => connectActionFields(sid(1), value)),
      { AccountSid: ACCOUNT, CallSid: sid(1) },
    ];
    for (const fields of cases) {
      const response = await post(fastify, VOICE_STATUS_PATH, { fields });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(HANGUP_TWIML);
    }
    expect(ended).toEqual([]);
    expect(store.counts()).toEqual({ pending: 0, connected: 1, ended: 0 });
  });

  it('[T14] a status callback after the relay socket closed is a no-op', async () => {
    const { fastify, store, ended } = await harness();
    const token = await admitThroughWebhook(fastify, sid(1));
    store.claim(sid(1), token);
    expect(store.end(sid(1), 'socket')).toBe('ended');

    for (const fields of [statusCallbackFields(sid(1)), connectActionFields(sid(1), 'failed')]) {
      const response = await post(fastify, VOICE_STATUS_PATH, { fields });
      expect(response.statusCode).toBe(200);
      expect(response.body).toBe(HANGUP_TWIML);
    }
    expect(ended.map((call) => call.source)).toEqual(['socket']);
  });

  it('[T14] a failed relay session ends a call whose socket never connected, and its token stops working', async () => {
    const { fastify, store, ended } = await harness();
    const token = await admitThroughWebhook(fastify, sid(1));
    await post(fastify, VOICE_STATUS_PATH, { fields: connectActionFields(sid(1), 'failed') });
    expect(ended).toMatchObject([{ source: 'status', wasConnected: false }]);
    expect(store.claim(sid(1), token)).toEqual({ ok: false, reason: 'ended' });
  });

  it('[T14] a status for a call that was never admitted changes nothing', async () => {
    const { fastify, store, ended } = await harness();
    const response = await post(fastify, VOICE_STATUS_PATH, {
      fields: statusCallbackFields(sid(9)),
    });
    expect(response.body).toBe(HANGUP_TWIML);
    expect(ended).toEqual([]);
    expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
  });
});

/** Configurations that lack the public origin, the account or the signing secret. */
function unconfigured(): [string, AppConfig][] {
  const base = configFrom(fullSource());
  const cases: [string, AppConfig][] = [['nothing set, local', configFrom({})]];
  for (const mode of ['local', 'production'] as const) {
    const variants: [
      string,
      Partial<{ publicBaseUrl: null; accountSid: null; authToken: null }>,
    ][] = [
      ['no public URL', { publicBaseUrl: null }],
      ['no account', { accountSid: null }],
      ['no signing secret', { authToken: null }],
      ['nothing', { publicBaseUrl: null, accountSid: null, authToken: null }],
    ];
    for (const [name, missing] of variants) {
      const config: AppConfig = {
        ...base,
        mode,
        publicBaseUrl: missing.publicBaseUrl === null ? null : base.publicBaseUrl,
        twilio: {
          ...base.twilio,
          accountSid: missing.accountSid === null ? null : base.twilio.accountSid,
          authToken: missing.authToken === null ? null : base.twilio.authToken,
        },
      };
      cases.push([`${name}, ${mode}`, config]);
    }
  }
  return cases;
}

describe('[T15] there is no bypass', () => {
  it('[T15] without a signing secret, account or public URL every request is refused, in local and production mode', async () => {
    for (const [name, config] of unconfigured()) {
      const { fastify, store, ended, capture } = await harness(config);
      for (const path of [VOICE_INCOMING_PATH, VOICE_STATUS_PATH]) {
        for (const signature of [undefined, null, 'x']) {
          const response = await post(fastify, path, { fields: incomingFields(sid(1)), signature });
          expectRefused(response);
        }
      }
      expect(store.counts(), name).toEqual({ pending: 0, connected: 0, ended: 0 });
      expect(ended, name).toEqual([]);
      expect(new Set(refusalReasons(capture)), name).toEqual(new Set(['not-configured']));
    }
  });

  it('[T15] headers, query strings and fields that look like switches change nothing', async () => {
    const { fastify, store } = await harness();
    const fields = incomingFields(sid(1), { validate: 'false', debug: 'true', bypass: 'true' });
    const attempts: PostOptions[] = [
      { fields, signature: null, headers: { 'x-skip-validation': 'true', 'x-debug': '1' } },
      { fields, signature: null, url: `${VOICE_INCOMING_PATH}?validate=false&debug=true` },
      { fields, signature: 'x', headers: { 'x-twilio-signature-valid': 'true' } },
      { fields, signature: sign(TOKEN, `${ORIGIN}${VOICE_INCOMING_PATH}?validate=false`, fields) },
    ];
    for (const attempt of attempts) {
      expectRefused(await post(fastify, VOICE_INCOMING_PATH, attempt));
    }
    expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
  });

  it('[T15] only POST on the two paths is served; anything else is not found and changes nothing', async () => {
    const { fastify, store } = await harness();
    for (const path of [VOICE_INCOMING_PATH, VOICE_STATUS_PATH]) {
      for (const method of ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'] as const) {
        const response = await fastify.inject({ method, url: path });
        expect(response.statusCode, `${method} ${path}`).toBe(404);
      }
    }
    for (const url of [`${VOICE_INCOMING_PATH}/`, '/voice', '/voice/incoming/x', '/voice/relay']) {
      const fields = incomingFields(sid(1));
      const response = await post(fastify, VOICE_INCOMING_PATH, { fields, url });
      expect(response.statusCode, url).toBe(404);
    }
    expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
  });

  it('[T15] the webhook body parsing stays inside the webhook scope', async () => {
    const { fastify } = await harness(undefined, (instance) => {
      instance.post('/elsewhere', (request, reply) => reply.send({ echoed: request.body }));
    });
    const response = await fastify.inject({
      method: 'POST',
      url: '/elsewhere',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ a: 'b' }),
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ echoed: { a: 'b' } });

    const form = await fastify.inject({
      method: 'POST',
      url: '/elsewhere',
      headers: { 'content-type': FORM_TYPE },
      payload: 'a=b',
    });
    expect(form.statusCode).toBe(415);
  });
});

describe('[T15] webhook logs', () => {
  it('[T15] no line carries a call SID, account SID, phone number, relay token, signature or URL', async () => {
    const { fastify, store, ended, capture } = await harness();
    const admittedSignature = sign(
      TOKEN,
      `${ORIGIN}${VOICE_INCOMING_PATH}`,
      incomingFields(sid(1)),
    );
    const forged = incomingFields(sid(2), { AccountSid: OTHER_ACCOUNT });
    const forgedSignature = sign(TOKEN, `${ORIGIN}${VOICE_INCOMING_PATH}`, forged);
    const endedSignature = sign(
      TOKEN,
      `${ORIGIN}${VOICE_STATUS_PATH}`,
      statusCallbackFields(sid(1)),
    );

    // An admitted call, two refused calls and an ended call.
    const admitted = await post(fastify, VOICE_INCOMING_PATH, {
      fields: incomingFields(sid(1)),
      signature: admittedSignature,
    });
    const token = relayTokenOf(admitted.body);
    store.claim(sid(1), token);
    await post(fastify, VOICE_INCOMING_PATH, { fields: forged, signature: forgedSignature });
    await post(fastify, VOICE_INCOMING_PATH, {
      fields: incomingFields(sid(3)),
      signature: 'Zm9yZ2Vk',
    });
    await post(fastify, VOICE_STATUS_PATH, {
      fields: statusCallbackFields(sid(1)),
      signature: endedSignature,
    });
    expect(ended).toHaveLength(1);

    const text = capture.lines.join('');
    const forbidden = [
      sid(1),
      sid(2),
      sid(3),
      ACCOUNT,
      OTHER_ACCOUNT,
      TOKEN,
      token,
      admittedSignature,
      forgedSignature,
      endedSignature,
      'Zm9yZ2Vk',
      CALLER,
      CALLER.slice(1),
      NUMBER,
      NUMBER.slice(1),
      'example.com',
      'https:',
      'wss:',
      '[redacted]',
    ];
    for (const value of forbidden) expect(text).not.toContain(value);
    expect(/[0-9]{4,}/.test(joinSeparatedDigits(capture.textWithoutOwnedNumbers()))).toBe(false);

    // The webhook lines say only a handle, a fixed outcome and a fixed reason.
    const own = capture
      .records()
      .filter((record) => record.msg !== 'request completed')
      .map((record) => omit(record, ['level', 'time']));
    expect(own).toEqual([
      { msg: 'incoming call admitted', call: ended[0]?.handle, outcome: 'admitted' },
      { msg: 'voice webhook refused', outcome: 'refused', reason: 'wrong-account' },
      { msg: 'voice webhook refused', outcome: 'refused', reason: 'invalid' },
      { msg: 'call status received', outcome: 'ended' },
    ]);
  });

  it('[T15] the lines for hung-up, ended, repeated and unknown calls say only fixed words', async () => {
    const { fastify, store, capture } = await harness();
    const token = await admitThroughWebhook(fastify, sid(1));
    store.claim(sid(1), token);
    await post(fastify, VOICE_INCOMING_PATH, { fields: incomingFields(sid(1)) });
    await post(fastify, VOICE_STATUS_PATH, { fields: connectActionFields(sid(1)) });
    await post(fastify, VOICE_STATUS_PATH, { fields: statusCallbackFields(sid(1)) });
    await post(fastify, VOICE_STATUS_PATH, { fields: statusCallbackFields(sid(7), 'ringing') });
    await post(fastify, VOICE_STATUS_PATH, { fields: statusCallbackFields(sid(8)) });
    await post(fastify, VOICE_INCOMING_PATH, { fields: incomingFields(sid(1)) });

    const own = capture
      .records()
      .filter((record) => record.msg !== 'request completed')
      .map((record) => omit(record, ['level', 'time', 'call']));
    expect(own).toEqual([
      { msg: 'incoming call admitted', outcome: 'admitted' },
      { msg: 'incoming call not connected', outcome: 'hung-up', reason: 'connected' },
      { msg: 'call status received', outcome: 'ended' },
      { msg: 'call status received', outcome: 'already-ended' },
      { msg: 'call status received', outcome: 'not-over' },
      { msg: 'call status received', outcome: 'unknown-call' },
      { msg: 'incoming call not connected', outcome: 'hung-up', reason: 'ended' },
    ]);
    expect(capture.lines.join('')).not.toContain('[redacted]');
  });
});

describe('[T15] the webhooks in the real app', () => {
  async function realApp(
    source: Record<string, string>,
  ): Promise<{ app: App; capture: LineCapture }> {
    const scheduler = createFakeScheduler(1_000_000);
    const capture = createLineCapture();
    const app = await buildApp({
      config: configFrom(source),
      logger: createLogger({ level: 'trace', destination: capture.destination }),
      clock: scheduler,
      scheduler,
      random: createSeededRandom(13),
      webRoot: null,
    });
    open.push(app);
    return { app, capture };
  }

  it('[T15] with no secrets configured, both webhooks refuse even a request signed with a guessed secret', async () => {
    const { app } = await realApp({});
    for (const path of [VOICE_INCOMING_PATH, VOICE_STATUS_PATH]) {
      for (const signature of [undefined, null]) {
        expectRefused(await post(app.fastify, path, { fields: incomingFields(sid(1)), signature }));
      }
    }
  });

  it('[T15] a request signed for the public URL is admitted whatever the Host header says', async () => {
    const { app } = await realApp(fullSource());
    const response = await post(app.fastify, VOICE_INCOMING_PATH, {
      fields: incomingFields(sid(1)),
      headers: { host: '127.0.0.1:3000', 'x-forwarded-host': 'example.org' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).toBe(
      buildConnectTwiml({ origin: publicOrigin(), relayToken: relayTokenOf(response.body) }),
    );

    const forged = incomingFields(sid(2));
    const hostSigned = await post(app.fastify, VOICE_INCOMING_PATH, {
      fields: forged,
      signature: sign(TOKEN, `http://127.0.0.1:3000${VOICE_INCOMING_PATH}`, forged),
      headers: { host: '127.0.0.1:3000' },
    });
    expectRefused(hostSigned);
  });

  it('[T15] a body over the limit and an unreadable content type are refused before the check, change nothing and log nothing sensitive', async () => {
    const { app, capture } = await realApp(fullSource());
    const marker = 'quietbodymarker';
    const signed = (path: string, fields: Record<string, string>): string =>
      sign(TOKEN, `${ORIGIN}${path}`, fields);
    const sentSignatures: string[] = [];
    const send = async (path: string, fields: Record<string, string>, contentType?: string) => {
      const signature = signed(path, fields);
      sentSignatures.push(signature);
      return post(app.fastify, path, { fields, signature, contentType });
    };

    // A call waiting for its socket, so a refused status webhook has something it could end.
    expect((await send(VOICE_INCOMING_PATH, incomingFields(sid(2)))).statusCode).toBe(200);
    capture.clear();

    const padding = { Note: marker, Padding: 'p'.repeat(VOICE_WEBHOOK_BODY_LIMIT) };
    const refused = [
      await send(VOICE_INCOMING_PATH, incomingFields(sid(1), padding)),
      await send(VOICE_STATUS_PATH, { ...statusCallbackFields(sid(2)), ...padding }),
      await send(VOICE_INCOMING_PATH, incomingFields(sid(1), { Note: marker }), 'not a media type'),
      await send(
        VOICE_STATUS_PATH,
        { ...statusCallbackFields(sid(2)), Note: marker },
        'not a media type',
      ),
    ];
    expect(refused.map((response) => response.statusCode)).toEqual([413, 413, 415, 415]);
    for (const response of refused) {
      expect(response.body).not.toContain('Response');
      expect(response.body).not.toContain(marker);
    }
    const requestLines = capture.records().filter((record) => record.msg === 'request completed');
    expect(requestLines.map((record) => [record.route, record.statusCode])).toEqual([
      [VOICE_INCOMING_PATH, 413],
      [VOICE_STATUS_PATH, 413],
      [VOICE_INCOMING_PATH, 415],
      [VOICE_STATUS_PATH, 415],
    ]);
    expect(capture.records().filter((record) => record.msg === 'voice webhook refused')).toEqual(
      [],
    );

    const text = capture.lines.join('');
    for (const value of [
      sid(1),
      sid(2),
      ACCOUNT,
      OTHER_ACCOUNT,
      TOKEN,
      CALLER,
      CALLER.slice(1),
      NUMBER,
      NUMBER.slice(1),
      marker,
      ...sentSignatures,
    ]) {
      expect(text).not.toContain(value);
    }

    // The store is as it was: the refused call was never admitted, and the waiting call is still
    // there for a signed status callback to end.
    capture.clear();
    await send(VOICE_STATUS_PATH, statusCallbackFields(sid(1)));
    await send(VOICE_STATUS_PATH, statusCallbackFields(sid(2)));
    expect(
      capture
        .records()
        .filter((record) => record.msg === 'call status received')
        .map((record) => record.outcome),
    ).toEqual(['unknown-call', 'ended']);
  });
});

describe('[T15] a body as the platform encodes it', () => {
  const ACCENTED = 'São Paulo über café';

  /** The base fields percent-encoded, plus spaces as `+` and `%20`, a non-ASCII and an empty value. */
  function platformBody(base: Readonly<Record<string, string>>): string {
    const pairs = Object.entries(base).map(
      ([name, value]) => `${name}=${encodeURIComponent(value)}`,
    );
    pairs.push(
      'SpacedPlus=two+words',
      'SpacedPercent=two%20words',
      `Accented=${encodeURIComponent(ACCENTED)}`,
      'Empty=',
    );
    return pairs.join('&');
  }

  /** The same fields as the platform signs them: decoded. */
  function decodedFields(base: Readonly<Record<string, string>>): Record<string, string> {
    return {
      ...base,
      SpacedPlus: 'two words',
      SpacedPercent: 'two words',
      Accented: ACCENTED,
      Empty: '',
    };
  }

  it('[T15] a form with a charset parameter, encoded spaces, non-ASCII and empty values validates on both routes', async () => {
    const { fastify, store, ended } = await harness();
    const contentType = 'application/x-www-form-urlencoded; charset=UTF-8';

    const incoming = incomingFields(sid(1));
    const admitted = await post(fastify, VOICE_INCOMING_PATH, {
      fields: decodedFields(incoming),
      payload: platformBody(incoming),
      contentType,
    });
    expect(admitted.statusCode).toBe(200);
    expect(admitted.headers['content-type']).toBe(XML_TYPE);
    expect(store.counts().pending).toBe(1);

    const status = statusCallbackFields(sid(1));
    const over = await post(fastify, VOICE_STATUS_PATH, {
      fields: decodedFields(status),
      payload: platformBody(status),
      contentType,
    });
    expect(over.statusCode).toBe(200);
    expect(over.body).toBe(HANGUP_TWIML);
    expect(ended.map((call) => call.source)).toEqual(['status']);
  });
});
