import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import { loadConfig } from '../config/index.js';
import {
  KEYPAD_CHARACTER,
  LOGGABLE_IDENTIFIER_MAX_LENGTH,
  LOGGER_NUMERIC_FIELDS,
  REDACTED,
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type AppLogger,
  type LineCapture,
} from './index.js';

/*
 * Every test here sends sensitive input through a real logger into a capturing destination and
 * checks the captured lines. Sensitive values are assembled at run time and never appear in a
 * test title.
 */

/** A labelled input: the label goes into the test title, the text into the logger. */
interface Case {
  readonly label: string;
  readonly text: string;
}

function setup(): { logger: AppLogger; capture: LineCapture } {
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  return { logger, capture };
}

/**
 * An error whose stack is fixed text holding only its message, so a check for a digit group
 * cannot pass or fail because of the test runner's own stack frames.
 */
function controlledError(message: string, options?: ErrorOptions): Error {
  const error = new Error(message, options);
  error.stack = `Error: ${message}\n    at handler (lane.ts)`;
  return error;
}

/** The number of lines `logEverywhere` writes. */
const ROUTES = 9;

/**
 * Logs `text` in the message, in an object field, nested, as interpolation arguments, in errors
 * (message, cause and own field) and in a child logger's bindings.
 */
function logEverywhere(logger: AppLogger, text: string): void {
  logger.info(`message carries ${text}`);
  logger.info({ detail: text }, 'object field');
  logger.info({ outer: { list: [{ inner: text }] } }, 'nested field');
  logger.info('interpolated %s and %j', text, { inner: text });
  logger.info('inspected %o', { deep: { inner: text } });
  logger.error(controlledError(`failure: ${text}`));
  logger.error(
    { err: controlledError('wrapped', { cause: controlledError(`cause: ${text}`) }) },
    'error with a cause',
  );
  logger.warn(
    { err: Object.assign(controlledError('with a field'), { detail: text }) },
    'error field',
  );
  logger.child({ binding: text }).info('child binding');
}

/**
 * Checks the captured lines for each fragment. A fragment made only of digits is checked with
 * pino's `time` value removed, because a short digit group may occur inside the timestamp by
 * chance; every other fragment is checked against the lines exactly as written.
 */
function expectAbsent(capture: LineCapture, fragments: readonly string[]): void {
  const raw = capture.lines.join('');
  const withoutTime = capture.textWithoutTime();
  for (const fragment of fragments) {
    expect(withoutTime).not.toContain(fragment);
    if (!/^\d+$/.test(fragment)) expect(raw).not.toContain(fragment);
  }
}

/**
 * The shared digit oracle: with pino's `time` removed, and with JSON punctuation and whitespace
 * between keypad characters taken out (so `["4","8","1","5"]` reads `4815`), no run of four or
 * more digits in any script remains, and neither does `code` when one is given.
 */
function expectNoDigitRun(capture: LineCapture, code?: string): void {
  const joined = joinSeparatedDigits(capture.textWithoutTime());
  expect(joined).not.toMatch(/\p{Nd}{4,}/u);
  if (code !== undefined) expect(joined).not.toContain(code);
}

function recordAt(capture: LineCapture, index: number): Record<string, unknown> {
  const record = capture.records()[index];
  if (record === undefined) throw new Error(`no log line at ${index}`);
  return record;
}

describe('[T15] log redaction: headers', () => {
  const token = ['eyJh', 'bGci', 'OiJI', 'UzI1', 'NiJ9'].join('');
  const basic = Buffer.from('shopper:' + 'quiet' + 'word').toString('base64');
  const cases: Case[] = [
    { label: 'authorization header with a bearer token', text: `authorization: Bearer ${token}` },
    { label: 'authorization header with basic credentials', text: `Authorization: Basic ${basic}` },
    { label: 'bare bearer token', text: `Bearer ${token}` },
  ];

  for (const { label, text } of cases) {
    it(`[T15] a header credential is removed from every route (${label})`, () => {
      const { logger, capture } = setup();
      logEverywhere(logger, text);
      expect(capture.lines).toHaveLength(ROUTES);
      expectAbsent(capture, [token, basic]);
      expectNoDigitRun(capture);
    });
  }

  it('[T15] a headers object is replaced whole, at any depth', () => {
    const { logger, capture } = setup();
    const headers = { authorization: `Bearer ${token}`, 'x-custom': 'harmlessvalue' };
    logger.info({ headers }, 'top level');
    logger.info({ request: { meta: { rawHeaders: ['x-custom', 'harmlessvalue'] } } }, 'nested');
    logger.info('as an argument %j', { headers });
    logger.error(Object.assign(controlledError('failed'), { headers }));
    expectAbsent(capture, [token, 'harmlessvalue']);
    expect(recordAt(capture, 0).headers).toBe(REDACTED);
    expectNoDigitRun(capture);
  });
});

describe('[T15] log redaction: cookies', () => {
  const sessionId = 'Qm9' + 'xY7_'.repeat(10);
  const cases: Case[] = [
    { label: 'cookie header', text: `cookie: hmc_session=${sessionId}` },
    { label: 'set-cookie header', text: `set-cookie: hmc_session=${sessionId}; Path=/; HttpOnly` },
    { label: 'bare cookie pair', text: `hmc_session=${sessionId}` },
  ];

  for (const { label, text } of cases) {
    it(`[T15] a cookie value is removed from every route (${label})`, () => {
      const { logger, capture } = setup();
      logEverywhere(logger, text);
      expect(capture.lines).toHaveLength(ROUTES);
      expectAbsent(capture, [sessionId, sessionId.slice(0, 12)]);
      expectNoDigitRun(capture);
    });
  }

  it('[T15] cookie fields are replaced whole, at any depth', () => {
    const { logger, capture } = setup();
    logger.info({ cookie: 'hmc_session=plaincookie' }, 'cookie');
    logger.info({ reply: { 'set-cookie': ['hmc_session=plaincookie'] } }, 'set-cookie');
    logger.info({ cookies: { hmc_session: 'plaincookie' } }, 'parsed cookies');
    logger.info('argument %o', { nested: { cookie: 'plaincookie' } });
    logger.error(Object.assign(controlledError('failed'), { cookie: 'plaincookie' }));
    expectAbsent(capture, ['plaincookie']);
    expectNoDigitRun(capture);
  });
});

describe('[T15] log redaction: signatures', () => {
  const sha1Signature = ['n4ZK', 'jT4h', 'OoUD', 'Z4tA', '3b8b', 'A1f3', 'hjk='].join('');
  const slashedSignature = ['Rk9v', '+YmF', 'y/Ym', 'F6cX', 'V4MT', 'IzNA', '=='].join('');
  const lettersSignature = 'AbCd'.repeat(6) + 'AbC' + '=';
  const cases: Case[] = [
    { label: 'signature header', text: `x-twilio-signature: ${sha1Signature}` },
    { label: 'signature with slashes after a word', text: `signature ${slashedSignature}` },
    { label: 'bare signature', text: sha1Signature },
    { label: 'bare signature of letters only', text: lettersSignature },
  ];

  for (const { label, text } of cases) {
    it(`[T15] a signature is removed from every route (${label})`, () => {
      const { logger, capture } = setup();
      logEverywhere(logger, text);
      expect(capture.lines).toHaveLength(ROUTES);
      expectAbsent(capture, [
        sha1Signature,
        slashedSignature,
        lettersSignature,
        'jT4hOoUD',
        'y/YmF6cX',
        'AbCdAbCd',
      ]);
      expectNoDigitRun(capture);
    });
  }

  it('[T15] signature fields are replaced whole, at any depth', () => {
    const { logger, capture } = setup();
    logger.info({ 'x-twilio-signature': 'plainsig' }, 'header name');
    logger.info({ handshake: { signature: 'plainsig' } }, 'nested');
    logger.info('argument %j', { xTwilioSignature: 'plainsig' });
    logger.error(Object.assign(controlledError('failed'), { signature: 'plainsig' }));
    expectAbsent(capture, ['plainsig']);
    expectNoDigitRun(capture);
  });
});

describe('[T15] log redaction: query strings', () => {
  const cases: Case[] = [
    { label: 'absolute URL', text: 'https://example.com/voice/relay?token=quietmarker&mode=open' },
    { label: 'path', text: '/register/events?lane=quietmarker&mode=open' },
    { label: 'request line', text: 'GET /voice/status?mode=open&x=quietmarker HTTP/1.1' },
    { label: 'percent-encoded path', text: '%2Fvoice%2Frelay%3Fmode%3Dopen%26x%3Dquietmarker' },
  ];

  for (const { label, text } of cases) {
    it(`[T15] a query string is removed from every route and the path is kept (${label})`, () => {
      const { logger, capture } = setup();
      logEverywhere(logger, text);
      expect(capture.lines).toHaveLength(ROUTES);
      expectAbsent(capture, ['quietmarker', 'mode=open', 'mode%3Dopen']);
      expect(capture.lines.join('')).toMatch(/(?:\/|%2F)(?:voice|register)/);
      expectNoDigitRun(capture);
    });
  }

  it('[T15] query fields and URL objects are cleaned at any depth', () => {
    const { logger, capture } = setup();
    logger.info({ query: { lane: 'quietmarker' } }, 'parsed query');
    logger.info({ request: { querystring: 'lane=quietmarker' } }, 'nested');
    logger.info({ link: { searchParams: 'lane=quietmarker' } }, 'search params');
    logger.info({ target: new URL('https://example.com/a?lane=quietmarker') }, 'URL object');
    logger.info('argument %j', { search: '?lane=quietmarker' });
    logger.error(Object.assign(controlledError('failed'), { query: { lane: 'quietmarker' } }));
    expectAbsent(capture, ['quietmarker']);
    expect(recordAt(capture, 3).target).toBe(`https://example.com/a?${REDACTED}`);
    expectNoDigitRun(capture);
  });

  it('[T15] URL user information is removed from every route', () => {
    const { logger, capture } = setup();
    logEverywhere(logger, 'https://shopper:' + 'quietword' + '@example.com/voice');
    expectAbsent(capture, ['quietword', 'shopper:']);
    expectNoDigitRun(capture);
  });
});

describe('[T15] log redaction: digit runs (pairing-code and keypad digits)', () => {
  const code = '48' + '15' + '23';
  const zeroCode = '0' + '48152';
  const spaced = code.split('').join(' ');
  const dashed = code.split('').join('-');
  const cases: Case[] = [
    { label: 'pairing code', text: `pairing code ${code}` },
    { label: 'code with a leading zero', text: `code ${zeroCode}` },
    { label: 'spaced keys', text: `keys ${spaced}` },
    { label: 'dashed keys', text: `keys ${dashed}` },
    { label: 'keys as a JSON array', text: `keys ${JSON.stringify(code.split(''))}` },
    { label: 'keys with colons', text: `keys ${code.split('').join(':')}` },
    { label: 'keys with stars and hashes', text: `keys ${code.split('').join('*')}#` },
    {
      label: 'keys in another script',
      text: `keys ${code
        .split('')
        .map((digit) => String.fromCodePoint(0x0660 + Number(digit)))
        .join('')}`,
    },
  ];

  for (const { label, text } of cases) {
    it(`[T15] code and keypad digits are removed from every route (${label})`, () => {
      const { logger, capture } = setup();
      logEverywhere(logger, text);
      expect(capture.lines).toHaveLength(ROUTES);
      expectAbsent(capture, [code, zeroCode, spaced, dashed, '4 8 1', '4-8-1']);
      expectNoDigitRun(capture, code);
    });
  }

  it('[T15] digits as numbers, arrays and digit fields are removed', () => {
    const { logger, capture } = setup();
    logger.info({ entered: Number(code) }, 'a number');
    logger.info({ pressed: code.split('').map(Number) }, 'an array of keys');
    logger.info({ pressed: code.split('') }, 'an array of key strings');
    logger.info({ digits: '12' }, 'a digits field');
    logger.info({ call: { dtmf: '7' } }, 'a keypad field');
    logger.info({ pairing: { pairingCode: 'ab' } }, 'a code field');
    logger.info('argument %d and %s', Number(code), code);
    logger.error(Object.assign(controlledError('failed'), { attempt: Number(code) }));
    expectAbsent(capture, [code, '"12"', '"7"', '"ab"']);
    expect(recordAt(capture, 0).entered).toBe(REDACTED);
    expectNoDigitRun(capture, code);
  });

  it('[T15] arrays of keypad characters are removed whole in every shape', () => {
    const { logger, capture } = setup();
    const keys = code.split('');
    const arrays: unknown[][] = [
      [...keys, '#'],
      [4, 8, 1, 5, null],
      [
        [4, 8],
        [1, 5],
      ],
      keys.map((value) => ({ value })),
    ];
    for (const pressed of arrays) {
      logger.info({ pressed }, 'an array field');
      logger.info({ outer: { list: [pressed] } }, 'a nested array');
      logger.info('keys %j', pressed);
      logger.info(pressed, 'an array as the first argument');
    }
    logger.info('keys %j', ['4', '8', '1', '5', '#']);
    logger.child({ pressed: keys }).info('an array binding');
    expect(recordAt(capture, 0).pressed).toBe(REDACTED);
    expectAbsent(capture, [code, '4815']);
    expectNoDigitRun(capture, code);
    expectNoDigitRun(capture, '4815');
  });

  it('[T15] digits split across interpolation arguments are still removed', () => {
    const { logger, capture } = setup();
    logger.info('code %s%s%s', '48', '15', '23');
    logger.info('code %d%d', 48, 15);
    expectAbsent(capture, [code, '4815']);
    expectNoDigitRun(capture, code);
  });
});

describe('[T15] log redaction: phone numbers', () => {
  const area = '415';
  const exchange = '555';
  const line = '01' + '23';
  const cases: Case[] = [
    { label: 'compact with country code', text: '+1' + area + exchange + line },
    { label: 'spaced with country code', text: ['+1', area, exchange, line].join(' ') },
    { label: 'dashed', text: [area, exchange, line].join('-') },
    { label: 'bracketed area code', text: `(${area}) ${exchange}-${line}` },
    { label: 'dotted', text: [area, exchange, line].join('.') },
    { label: 'percent-encoded plus', text: '%2B1' + area + exchange + line },
    { label: 'percent-encoded spaces', text: ['%2B1', area, exchange, line].join('%20') },
    { label: 'groups several spaces apart', text: [area, exchange, line].join('     ') },
    { label: 'underscored', text: [area, exchange, line].join('_') },
  ];

  for (const { label, text } of cases) {
    it(`[T15] no digit group of a phone number survives on any route (${label})`, () => {
      const { logger, capture } = setup();
      logEverywhere(logger, `caller ${text}`);
      expect(capture.lines).toHaveLength(ROUTES);
      expectAbsent(capture, [text, area, exchange, line]);
      expectNoDigitRun(capture);
    });
  }

  it('[T15] phone fields are replaced whole, at any depth', () => {
    const { logger, capture } = setup();
    const number = '+1' + area + exchange + line;
    logger.info({ From: number, To: number, Caller: number }, 'webhook fields');
    logger.info({ body: { Called: 'plainphone', phoneNumber: 'plainphone' } }, 'nested');
    logger.info('argument %j', { from: 'plainphone' });
    logger.error(Object.assign(controlledError('failed'), { to: 'plainphone' }));
    expectAbsent(capture, [number, area, exchange, line, 'plainphone']);
    expectNoDigitRun(capture);
  });
});

describe('[T15] log redaction: SID-shaped values', () => {
  const callSid = 'CA' + 'a1b2c3d4'.repeat(4);
  const accountSid = 'AC' + 'f'.repeat(32);
  const cases: Case[] = [
    { label: 'call SID', text: `call ${callSid}` },
    { label: 'account SID', text: `account ${accountSid}` },
  ];

  for (const { label, text } of cases) {
    it(`[T15] a SID-shaped value is removed from every route (${label})`, () => {
      const { logger, capture } = setup();
      logEverywhere(logger, text);
      expect(capture.lines).toHaveLength(ROUTES);
      expectAbsent(capture, [callSid, accountSid, 'a1b2c3d4', 'ffffffff']);
      expectNoDigitRun(capture);
    });
  }

  it('[T15] SID fields are replaced whole, at any depth', () => {
    const { logger, capture } = setup();
    logger.info({ CallSid: 'plainsid', AccountSid: 'plainsid' }, 'webhook fields');
    logger.info({ call: { parentCallSid: 'plainsid', streamSid: 'plainsid' } }, 'nested');
    logger.error(Object.assign(controlledError('failed'), { callSid: 'plainsid' }));
    expectAbsent(capture, ['plainsid']);
    expectNoDigitRun(capture);
  });
});

describe('[T15] log redaction: secrets by key name', () => {
  it('[T15] a secret named in free text is removed from every route', () => {
    const { logger, capture } = setup();
    const texts = [
      'password=plainword',
      'token: plainword',
      'secret = plainword',
      'auth_token=plainword',
      'AI_API_KEY=plainword',
      'cookies: plainword',
    ];
    for (const text of texts) logEverywhere(logger, text);
    expect(capture.lines).toHaveLength(ROUTES * texts.length);
    expectAbsent(capture, ['plainword']);
    expectNoDigitRun(capture);
  });

  it('[T15] secret fields are replaced whole, at any depth and in every shape', () => {
    const { logger, capture } = setup();
    logger.info(
      {
        password: 'plainword',
        apiKey: 'plainword',
        api_key: 'plainword',
        token: 'plainword',
        authToken: 'plainword',
        sessionSecret: 'plainword',
        credentials: { user: 'plainword' },
      },
      'top level',
    );
    logger.info({ a: { b: { c: { d: { secret: 'plainword' } } } } }, 'deep');
    logger.info({ list: [{ token: 'plainword' }, { auth: 'plainword' }] }, 'in an array');
    logger.info('argument %j', { relayToken: 'plainword' });
    logger.error(
      controlledError('failed', {
        cause: Object.assign(controlledError('inner'), { secret: 'plainword' }),
      }),
    );
    logger.child({ token: 'plainword' }).info('binding');
    expectAbsent(capture, ['plainword']);
    expectNoDigitRun(capture);
  });

  it('[T15] model, speech and content fields are replaced whole', () => {
    const { logger, capture } = setup();
    logger.info(
      {
        prompt: 'plainspeech',
        speechResult: 'plainspeech',
        payload: 'plainspeech',
        completion: 'plainspeech',
        transcript: 'plainspeech',
        utterance: 'plainspeech',
        session: 'plainspeech',
      },
      'fragments',
    );
    logger.info(
      {
        nested: {
          messages: ['plainspeech'],
          content: 'plainspeech',
          body: 'plainspeech',
          text: 'plainspeech',
          host: 'plainspeech',
          hostname: 'plainspeech',
          address: 'plainspeech',
        },
      },
      'whole keys',
    );
    logger.info({ message: 'readable' }, 'a message field stays');
    expectAbsent(capture, ['plainspeech']);
    expect(recordAt(capture, 2).message).toBe('readable');
  });

  it('[T15] a logged configuration shows no secret', () => {
    const { logger, capture } = setup();
    const secrets = {
      SESSION_SECRET: 's'.repeat(48),
      TWILIO_AUTH_TOKEN: 't'.repeat(40),
      AI_API_KEY: 'k'.repeat(40),
      TWILIO_ACCOUNT_SID: 'AC' + 'e'.repeat(32),
      TWILIO_PHONE_NUMBER: '+15005550006',
    };
    const result = loadConfig(secrets);
    if (!result.ok) throw new Error('expected a configuration');
    logger.info({ config: result.config }, 'configuration');
    logger.info('configuration %j', result.config);
    // A plain object with the configuration's key names: only the logger can catch this one.
    logger.info({ env: { ...secrets } }, 'plain environment object');
    logger.info({ ...secrets }, 'plain environment fields');
    logger.info('environment %j', secrets);
    expectAbsent(capture, [
      's'.repeat(48),
      't'.repeat(40),
      'k'.repeat(40),
      'e'.repeat(32),
      '+15005550006',
    ]);
    expectNoDigitRun(capture);
  });
});

describe('[T15] log calls whose first argument is not a plain record', () => {
  const code = '48' + '15' + '23';

  class Lane {
    toJSON(): unknown {
      return { token: 'plainword', lane: 'lane A', entered: Number(code) };
    }
  }

  const cases: { label: string; value: () => unknown; expected: unknown }[] = [
    { label: 'Buffer', value: () => Buffer.from(code), expected: '[binary]' },
    { label: 'typed array', value: () => Uint8Array.from([4, 8, 1, 5]), expected: '[binary]' },
    { label: 'ArrayBuffer', value: () => new ArrayBuffer(8), expected: '[binary]' },
    { label: 'Map', value: () => new Map([['token', 'plainword']]), expected: '[map]' },
    { label: 'Set', value: () => new Set([code]), expected: '[set]' },
    { label: 'Date', value: () => new Date(0), expected: `${REDACTED}T${REDACTED}Z` },
    {
      label: 'URL',
      value: () => new URL('https://example.com/a?token=plainword'),
      expected: `https://example.com/a?${REDACTED}`,
    },
    { label: 'Promise', value: () => Promise.resolve(code), expected: '[promise]' },
    { label: 'EventEmitter', value: () => new EventEmitter(), expected: '[EventEmitter]' },
    {
      label: 'class instance with toJSON',
      value: () => new Lane(),
      expected: { token: REDACTED, lane: 'lane A', entered: REDACTED },
    },
  ];

  for (const { label, value, expected } of cases) {
    it(`[T15] the first argument goes under data with the nested type handling (${label})`, () => {
      const { logger, capture } = setup();
      logger.info(value(), 'first argument');
      logger.info(value());
      const [withMessage, alone] = capture.records();
      expect(withMessage?.data).toEqual(expected);
      expect(withMessage?.msg).toBe('first argument');
      expect(alone?.data).toEqual(expected);
      expectAbsent(capture, ['plainword', code]);
      expectNoDigitRun(capture, code);
    });
  }
});

describe('[T15] loggable identifiers in lines', () => {
  it('[T15] a letters-only identifier at the length limit passes at any depth and in a message', () => {
    const { logger, capture } = setup();
    const identifier = 'abcdefghijklmnopqrstuvwxyzabcde';
    expect(identifier).toHaveLength(LOGGABLE_IDENTIFIER_MAX_LENGTH);
    logger.info({ order: { lines: [{ ref: identifier }] }, sku: 'COF-I', lane: 'lane A' }, 'ok');
    logger.info(`order ${identifier} ready`);
    const [structured, message] = capture.records();
    expect(structured).toMatchObject({
      order: { lines: [{ ref: identifier }] },
      sku: 'COF-I',
      lane: 'lane A',
    });
    expect(message?.msg).toBe(`order ${identifier} ready`);
  });

  it('[T15] a long identifier with digits or with a four-digit run is removed', () => {
    const { logger, capture } = setup();
    const mixed = 'order' + 'a1b2c3d4e5f6g7h8';
    const withRun = 'ord' + '48' + '15' + 'x';
    logger.info({ ref: mixed, other: withRun }, `refs ${mixed} ${withRun}`);
    expectAbsent(capture, [mixed, '4815']);
    expectNoDigitRun(capture);
  });
});

describe('[T15] logger base fields', () => {
  it('[T15] lines carry time, level and message, and no process id or host name', () => {
    const { logger, capture } = setup();
    logger.info('hello');
    const record = recordAt(capture, 0);
    expect(typeof record.time).toBe('number');
    expect(record.level).toBe(30);
    expect(record.msg).toBe('hello');
    expect(record).not.toHaveProperty('pid');
    expect(record).not.toHaveProperty('hostname');
  });

  it('[T15] caller fields named time, level, pid or hostname are dropped from records and bindings', () => {
    const { logger, capture } = setup();
    const own = { time: 12, level: 'quietlevel', pid: 7, hostname: 'quiethost' };
    logger.info({ ...own, kept: 'yes' }, 'record');
    logger.child({ ...own }).info('binding');
    logger.child({}).child({ time: 12 }).warn('nested binding');
    const records = capture.records();
    expect(records).toHaveLength(3);
    for (const record of records) {
      expect(typeof record.time).toBe('number');
      expect(record.time).not.toBe(12);
      expect([30, 40]).toContain(record.level);
      expect(record).not.toHaveProperty('pid');
      expect(record).not.toHaveProperty('hostname');
    }
    expect(records[0]?.kept).toBe('yes');
    expectAbsent(capture, ['quietlevel', 'quiethost']);
  });

  it('[T15] allowlisted top-level numbers pass within their range and others are redacted', () => {
    const { logger, capture } = setup();
    logger.info(
      { durationMs: 12_345, port: 40_000, count: 12_345, nested: { durationMs: 12_345 } },
      'numbers',
    );
    logger.info({ durationMs: 2.5, port: 70_000 }, 'out of range');
    const record = recordAt(capture, 0);
    expect(record.durationMs).toBe(12_345);
    expect(record.port).toBe(40_000);
    expect(record.count).toBe(REDACTED);
    expect(record.nested).toEqual({ durationMs: REDACTED });
    expect(recordAt(capture, 1)).toMatchObject({ durationMs: REDACTED, port: REDACTED });
  });

  it('[T15] the owned-numbers oracle removes only the allowlisted numeric fields', () => {
    const { logger, capture } = setup();
    logger.info({ durationMs: 12_345, port: 40_000 }, 'numbers');
    const text = capture.textWithoutOwnedNumbers();
    expect(text).not.toMatch(/\d{4,}/);
    expect(text).toContain('"msg":"numbers"');
    expect(capture.textWithoutTime()).toContain('12345');
  });

  it("[T15] the strict keypad oracle removes only the logger's own numeric fields", () => {
    const { logger, capture } = setup();
    logger.info({ statusCode: 200, durationMs: 12, port: 40_000 }, 'request completed');
    logger.warn({ event: 'relayError', outcome: 'refused' }, 'no number of its own');
    expect(LOGGER_NUMERIC_FIELDS).toEqual(['level', 'time', 'durationMs', 'statusCode', 'port']);
    const text = capture.textWithoutLoggerNumbers();
    expect(text).not.toMatch(KEYPAD_CHARACTER);
    expect(text).toContain('"msg":"request completed"');
    expect(text).toContain('"event":"relayError"');
    // The level and the time are still on the lines as written.
    expect(capture.textWithoutOwnedNumbers()).toMatch(/"level":\d+/);
  });

  it.each([
    ['one key as a string', { pressed: '4' }],
    ['one key as a number', { pressed: 4 }],
    ['the star key', { pressed: '*' }],
    ['the hash key', { pressed: '#' }],
    ['a digit in another script', { pressed: '٤' }],
    ['a count under another name', { count: 2 }],
    ['a number nested under an owned name', { detail: { statusCode: 5 } }],
    ['a digit inside a word', { stage: 'step2' }],
    ['a digit string under an owned name', { statusCode: '4' }],
  ])('[T15] the strict keypad oracle sees %s on a line of its own', (_label, fields) => {
    const { logger, capture } = setup();
    logger.info({ event: 'probeKey' }, 'a key reached the flow');
    logger.info(fields, 'one more line');
    logger.info({ event: 'probeKey' }, 'a key reached the flow');
    // The four-digit oracle does not see it: this is the gap the strict oracle closes.
    expect(joinSeparatedDigits(capture.textWithoutOwnedNumbers())).not.toMatch(/\p{Nd}{4,}/u);
    expect(capture.textWithoutLoggerNumbers()).toMatch(KEYPAD_CHARACTER);
  });

  it('[T15] the level filter applies', () => {
    const capture = createLineCapture();
    const logger = createLogger({ level: 'warn', destination: capture.destination });
    logger.info('dropped');
    logger.warn('kept');
    expect(capture.records().map((record) => record.msg)).toEqual(['kept']);
  });

  it('[T15] an error logged alone keeps its message, type and stack, scrubbed', () => {
    const { logger, capture } = setup();
    logger.error(new TypeError('lane 12 failed'));
    const record = recordAt(capture, 0);
    expect(record.msg).toBe('lane 12 failed');
    expect(record.err).toMatchObject({ type: 'TypeError', message: 'lane 12 failed' });
    expect(typeof (record.err as { stack?: unknown }).stack).toBe('string');
  });

  it('[T15] two loggers are independent', () => {
    const first = setup();
    const second = setup();
    first.logger.info('one');
    expect(first.capture.lines).toHaveLength(1);
    expect(second.capture.lines).toHaveLength(0);
  });
});
