import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import {
  LOGGABLE_IDENTIFIER_MAX_LENGTH,
  MAX_KEY_LENGTH,
  MAX_TEXT_LENGTH,
  REDACTED,
  TRUNCATED,
  UNMATCHED_ROUTE,
  WITHHELD_LINE,
  isSensitiveKey,
  prepareLogCall,
  redactLogRecord,
  redactValue,
  sanitizeLogLine,
  scrubNumber,
  scrubText,
  serializeError,
  serializeRequest,
  serializeResponse,
  stripQuery,
} from './index.js';

const ANY_DIGIT = /\p{Nd}/u;

describe('[T15] scrubText patterns', () => {
  it('[T15] removes a query string and keeps the path', () => {
    expect(scrubText('/voice/status?lane=quiet')).toBe(`/voice/status?${REDACTED}`);
    expect(scrubText('see https://example.com/a/b?x=y#frag now')).toBe(
      `see https://example.com/a/b?${REDACTED} now`,
    );
  });

  it('[T15] leaves a plain question mark at the end of a sentence', () => {
    expect(scrubText('Is the total right?')).toBe('Is the total right?');
  });

  it('[T15] removes runs of four or more digits and keeps shorter numbers', () => {
    expect(scrubText('code ' + '48' + '15' + '23')).toBe(`code ${REDACTED}`);
    expect(scrubText('lane 12 has 3 items')).toBe('lane 12 has 3 items');
    expect(scrubText('status 404')).toBe('status 404');
  });

  it('[T15] removes spaced and dashed digit groups whole', () => {
    const groups = ['4', '8', '1', '5', '2', '3'];
    expect(scrubText(`keys ${groups.join(' ')}`)).toBe(`keys ${REDACTED}`);
    expect(scrubText(`keys ${groups.join('-')}`)).toBe(`keys ${REDACTED}`);
    expect(scrubText(`keys ${groups.join(', ')}`)).toBe(`keys ${REDACTED}`);
  });

  it('[T15] removes phone numbers in compact, spaced, dashed, bracketed and encoded forms', () => {
    const parts = ['415', '555', '01' + '23'];
    const forms = [
      '+1' + parts.join(''),
      ['+1', ...parts].join(' '),
      parts.join('-'),
      `(${parts[0] ?? ''}) ${parts[1] ?? ''}-${parts[2] ?? ''}`,
      parts.join('.'),
      ['%2B1', ...parts].join('%20'),
    ];
    for (const form of forms) {
      const scrubbed = scrubText(`call from ${form} now`);
      expect(scrubbed).not.toMatch(/\d/);
      expect(scrubbed).toContain(REDACTED);
    }
  });

  it('[T15] removes SID-shaped values', () => {
    expect(scrubText('call ' + 'CA' + 'a1b2c3d4'.repeat(4))).toBe(`call ${REDACTED}`);
    expect(scrubText('account ' + 'AC' + 'f'.repeat(32) + '.')).toBe(`account ${REDACTED}.`);
  });

  it('[T15] removes padded base64 signatures and long opaque tokens', () => {
    const signature = ['n4ZK', 'jT4h', 'OoUD', 'Z4tA', '3b8b', 'A1f3', 'hjk='].join('');
    expect(scrubText(`sig ${signature}`)).toBe(`sig ${REDACTED}`);
    expect(scrubText('id ' + 'Ab3'.repeat(8))).toBe(`id ${REDACTED}`);
    expect(scrubText('id ' + 'q'.repeat(40))).toBe(`id ${REDACTED}`);
  });

  it('[T15] keeps ordinary words, names and short pairs', () => {
    const text = 'playbackTracker=event voiceFlow=full processTicksAndRejections';
    expect(scrubText(text)).toBe(text);
  });

  it('[T15] removes credentials after header names and auth schemes', () => {
    expect(scrubText('authorization: Basic abc')).toBe(`authorization: ${REDACTED}`);
    expect(scrubText('cookie: a=b; c=d')).toBe(`cookie: ${REDACTED}`);
    expect(scrubText('send Bearer abc.def now')).toBe(`send Bearer ${REDACTED} now`);
    expect(scrubText('password=hunter\nnext line')).toBe(`password=${REDACTED}\nnext line`);
  });

  it('[T15] is idempotent', () => {
    const inputs = [
      '/a?b=c',
      'cookie: x=y',
      'Bearer abc',
      '+1 415 555 ' + '01' + '23',
      'CA' + 'a1b2c3d4'.repeat(4),
    ];
    for (const input of inputs) {
      const once = scrubText(input);
      expect(scrubText(once)).toBe(once);
    }
  });
});

describe('[T15] sensitive keys', () => {
  it('[T15] names every sensitive field category', () => {
    const keys = [
      'headers',
      'rawHeaders',
      'cookie',
      'set-cookie',
      'Authorization',
      'x-twilio-signature',
      'token',
      'relayToken',
      'secret',
      'sessionSecret',
      'password',
      'apiKey',
      'api_key',
      'query',
      'querystring',
      'searchParams',
      'pairingCode',
      'code',
      'digits',
      'Digits',
      'dtmf',
      'keypad',
      'phone',
      'phoneNumber',
      'From',
      'To',
      'Caller',
      'Called',
      'CallSid',
      'AccountSid',
      'remoteAddress',
      'ip',
      'x-forwarded-for',
    ];
    for (const key of keys) expect(isSensitiveKey(key), key).toBe(true);
  });

  it('[T15] leaves the logger and request fields alone', () => {
    const keys = [
      'statusCode',
      'method',
      'route',
      'path',
      'durationMs',
      'msg',
      'level',
      'time',
      'reqId',
      'mode',
      'voiceFlow',
      'playbackTracker',
      'aiProvider',
      'webBuild',
      'port',
      'type',
      'message',
      'stack',
      'kind',
      'total',
    ];
    for (const key of keys) expect(isSensitiveKey(key), key).toBe(false);
  });
});

describe('[T15] structured redaction', () => {
  it('[T15] numbers of four or more digits are redacted, shorter ones kept', () => {
    expect(scrubNumber(999)).toBe(999);
    expect(scrubNumber(1000)).toBe(REDACTED);
    expect(scrubNumber(-48_152)).toBe(REDACTED);
    expect(scrubNumber(1.5)).toBe(1.5);
    expect(scrubNumber(12n)).toBe('12');
    expect(scrubNumber(12_345n)).toBe(REDACTED);
  });

  it('[T15] arrays that spell four or more digits are redacted', () => {
    expect(redactValue([4, 8, 1, 5])).toBe(REDACTED);
    expect(redactValue(['4', '8', '1', '5'])).toBe(REDACTED);
    expect(redactValue([1, 2])).toEqual([1, 2]);
    expect(redactValue(['a', 1, 2, 3, 4])).toBe(REDACTED);
  });

  it('[T15] arrays of keypad characters are redacted whole at any nesting', () => {
    const keys = ['4', '8', '1', '5', '2', '3'];
    const inputs: unknown[] = [
      [...keys, '#'],
      [4, 8, 1, 5, null],
      [
        [4, 8],
        [1, 5],
      ],
      keys.map((value) => ({ value })),
      ['*', '4', '8', '#'],
      [{ list: [[4], [8]] }, { list: ['1', '5'] }],
    ];
    for (const input of inputs) {
      expect(redactValue(input)).toBe(REDACTED);
      expect(redactValue({ nested: { pressed: input } })).toEqual({
        nested: { pressed: REDACTED },
      });
    }
    expect(redactValue(['*', '#', 'a'])).toEqual(['*', '#', 'a']);
    expect(redactValue([{ value: 'a' }, { value: 'b' }])).toEqual([{ value: 'a' }, { value: 'b' }]);
  });

  it('[T15] returns a copy and never the input object', () => {
    const input = { a: { b: 'x' } };
    const output = redactValue(input) as { a: unknown };
    expect(output).toEqual(input);
    expect(output).not.toBe(input);
    expect(output.a).not.toBe(input.a);
  });

  it('[T15] survives cycles, depth, odd types and throwing getters', () => {
    const cyclic: Record<string, unknown> = { name: 'x' };
    cyclic.self = cyclic;
    expect(redactValue(cyclic)).toEqual({ name: 'x', self: '[circular]' });

    let deep: Record<string, unknown> = { leaf: 'end' };
    for (let i = 0; i < 20; i += 1) deep = { next: deep };
    expect(JSON.stringify(redactValue(deep))).toContain('[truncated]');

    const odd = {
      buffer: Buffer.from('4815'),
      map: new Map([['a', 1]]),
      set: new Set([1]),
      date: new Date(0),
      fn: () => 1,
      emitter: new EventEmitter(),
      get broken(): string {
        throw new Error('no');
      },
    };
    expect(redactValue(odd)).toEqual({
      buffer: '[binary]',
      map: '[map]',
      set: '[set]',
      date: `${REDACTED}T${REDACTED}Z`,
      emitter: '[EventEmitter]',
      broken: '[unreadable]',
    });
  });

  it('[T15] a shared object referenced twice is written twice, not marked circular', () => {
    const shared = { v: 1 };
    expect(redactValue({ a: shared, b: shared })).toEqual({ a: { v: 1 }, b: { v: 1 } });
  });

  it('[T15] keys that carry digits are scrubbed too', () => {
    const phone = '+1' + '415' + '555' + '01' + '23';
    expect(JSON.stringify(redactValue({ [phone]: 'x' }))).not.toContain('415');
  });

  it('[T15] a __proto__ key is written as data and changes no prototype', () => {
    const input = JSON.parse('{"__proto__":{"polluted":true}}') as object;
    const output = redactValue(input) as Record<string, unknown>;
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('[T15] serialisers', () => {
  it('[T15] a request with no matched route is its method and the unmatched label only', () => {
    const request = {
      method: 'POST',
      url: '/voice/incoming?From=x',
      headers: { 'x-twilio-signature': 'sig', cookie: 'a=b' },
      socket: {},
      ip: '127.0.0.1',
      host: 'example.com',
    };
    expect(serializeRequest(request)).toEqual({ method: 'POST', path: UNMATCHED_ROUTE });
    expect(JSON.stringify(serializeRequest(request))).not.toContain('incoming');
  });

  it('[T15] a request prefers the matched route pattern', () => {
    const request = {
      method: 'GET',
      url: '/lanes/7?x=1',
      raw: {},
      routeOptions: { url: '/lanes/:id' },
    };
    expect(serializeRequest(request)).toEqual({ method: 'GET', path: '/lanes/:id' });
  });

  it('[T15] serialising a serialised request changes nothing', () => {
    const once = serializeRequest({ method: 'GET', url: '/a?b', headers: {} });
    expect(serializeRequest(once)).toEqual(once);
  });

  it('[T15] a response is its status code only', () => {
    expect(serializeResponse({ statusCode: 404, headers: { 'set-cookie': 'x' } })).toEqual({
      statusCode: 404,
    });
  });

  it('[T15] an error keeps type, message, stack, code as kind and cause, all scrubbed', () => {
    const error = Object.assign(new RangeError('lane ' + '48' + '15' + ' failed?x=y'), {
      code: 'E_LANE',
      statusCode: 409,
      cause: new Error('inner'),
    });
    const output = serializeError(error) as Record<string, unknown>;
    expect(output.type).toBe('RangeError');
    expect(output.message).toBe(`lane ${REDACTED} failed?${REDACTED}`);
    expect(output.kind).toBe('E_LANE');
    expect(output.statusCode).toBe(409);
    expect(output.cause).toMatchObject({ type: 'Error', message: 'inner' });
    expect(String(output.stack)).not.toContain('4815');
  });

  it('[T15] stripQuery cuts at the query or fragment', () => {
    expect(stripQuery('/a/b?c=d')).toBe('/a/b');
    expect(stripQuery('/a#b')).toBe('/a');
    expect(stripQuery('/a')).toBe('/a');
  });
});

describe('[T15] log records and lines', () => {
  it('[T15] the record pass applies serialisers and the numeric allowlist', () => {
    const record = redactLogRecord({
      req: { method: 'GET', url: '/x?y=1', headers: {} },
      res: { statusCode: 200, setHeader: () => undefined },
      err: new Error('boom'),
      durationMs: 12_000,
      other: 12_000,
    });
    expect(record.req).toEqual({ method: 'GET', path: UNMATCHED_ROUTE });
    expect(record.res).toEqual({ statusCode: 200 });
    expect(record.err).toMatchObject({ type: 'Error', message: 'boom' });
    expect(record.durationMs).toBe(12_000);
    expect(record.other).toBe(REDACTED);
  });

  it('[T15] the line pass redacts bindings and keeps time', () => {
    const time = 2 ** 40;
    const line = JSON.stringify({ level: 30, time, token: 'abc', msg: 'a?b=c' });
    const parsed = JSON.parse(sanitizeLogLine(`${line}\n`)) as Record<string, unknown>;
    expect(parsed).toEqual({
      level: 30,
      time,
      token: REDACTED,
      msg: `a?${REDACTED}`,
    });
  });

  it('[T15] a line that is not a JSON object is withheld', () => {
    expect(sanitizeLogLine('not json')).toBe(WITHHELD_LINE);
    expect(sanitizeLogLine('[1,2]')).toBe(WITHHELD_LINE);
    expect(sanitizeLogLine('"text"')).toBe(WITHHELD_LINE);
  });

  it('[T15] prepareLogCall handles every call shape', () => {
    expect(prepareLogCall(['plain'])).toEqual({ record: {}, message: 'plain' });
    expect(prepareLogCall(['a %s', 'b'])).toEqual({ record: {}, message: 'a b' });
    expect(prepareLogCall([{ a: 1 }])).toEqual({ record: { a: 1 }, message: undefined });
    expect(prepareLogCall([{ a: 1 }, 'm %d', 2])).toEqual({ record: { a: 1 }, message: 'm 2' });
    expect(prepareLogCall([undefined, 'm'])).toEqual({ record: {}, message: 'm' });
    expect(prepareLogCall([[1, 2]])).toEqual({ record: { data: [1, 2] }, message: undefined });
    const fromError = prepareLogCall([new Error('e')]);
    expect(fromError.message).toBe('e');
    expect(fromError.record.err).toMatchObject({ type: 'Error', message: 'e' });
    const withErrField = prepareLogCall([{ err: new Error('f') }]);
    expect(withErrField.message).toBe('f');
  });

  it('[T15] prepareLogCall puts a first argument that is not a plain record under data', () => {
    expect(prepareLogCall([new Map([['a', 1]])]).record).toEqual({ data: '[map]' });
    expect(prepareLogCall([new Date(Number.NaN)]).record).toEqual({ data: 'Invalid Date' });
    expect(prepareLogCall([Object.create(null) as object]).record).toEqual({});
  });

  it('[T15] caller fields named time, level, pid or hostname are dropped', () => {
    const record = redactLogRecord({
      time: 2 ** 40,
      level: 99,
      pid: 2 ** 20,
      hostname: 'quiethost',
      kept: 'yes',
    });
    expect(record).toEqual({ kept: 'yes' });
  });

  it('[T15] port passes only as an integer from 0 to 65535', () => {
    const port = (value: unknown): unknown => redactLogRecord({ port: value }).port;
    expect(port(0)).toBe(0);
    expect(port(40_000)).toBe(40_000);
    expect(port(65_535)).toBe(65_535);
    expect(port(65_536)).toBe(REDACTED);
    expect(port(-1)).toBe(REDACTED);
    expect(port(80.5)).toBe(REDACTED);
    expect(port(2 ** 40)).toBe(REDACTED);
  });

  it('[T15] durationMs passes only as a non-negative integer', () => {
    const duration = (value: unknown): unknown => redactLogRecord({ durationMs: value }).durationMs;
    expect(duration(0)).toBe(0);
    expect(duration(12_000)).toBe(12_000);
    expect(duration(-5)).toBe(REDACTED);
    expect(duration(1.5)).toBe(REDACTED);
    expect(duration(Number.NaN)).toBe(REDACTED);
  });
});

describe('[T15] credential names and encoded secrets', () => {
  it('[T15] a name containing a credential word loses its value', () => {
    const inputs = [
      'auth_token=short',
      'access_token=short',
      'AI_API_KEY=short',
      'cookies: a=b',
      'refreshTokens=short',
      'x-session-id: short',
      '"authorization":"short"',
      'client-secret = short',
    ];
    for (const input of inputs) {
      const scrubbed = scrubText(input);
      expect(scrubbed, input).not.toContain('short');
      expect(scrubbed, input).not.toContain('a=b');
      expect(scrubbed, input).toContain(REDACTED);
    }
  });

  it('[T15] a name that is not a credential keeps its value', () => {
    expect(scrubText('mode=open lane: north')).toBe('mode=open lane: north');
    expect(scrubText('message: hello')).toBe('message: hello');
  });

  it('[T15] padded base64 of signature length is removed whatever its characters', () => {
    const letters = 'AbCd'.repeat(6) + 'AbC';
    expect(letters).toHaveLength(27);
    expect(scrubText(`sig ${letters}=`)).toBe(`sig ${REDACTED}`);
    expect(scrubText(`sig ${letters.slice(0, 22)}==`)).toBe(`sig ${REDACTED}`);
    expect(scrubText(`v=${letters}=`)).not.toContain(letters);
  });

  it('[T15] URL user information is removed', () => {
    const url = 'https://shopper:' + 'quietword' + '@example.com/a';
    expect(scrubText(`fetch ${url} now`)).toBe(`fetch https://${REDACTED}@example.com/a now`);
  });

  it('[T15] a percent-encoded question mark starts a query string', () => {
    const input = '%2Fvoice%2Frelay%3Ftoken%3D' + 'quietmarker';
    const scrubbed = scrubText(input);
    expect(scrubbed).not.toContain('quietmarker');
    expect(scrubbed).toContain('relay');
  });
});

describe('[T15] digits in any script and with any separator', () => {
  const digits = ['4', '8', '1', '5', '2', '3'];

  it('[T15] decimal digits of other scripts are removed', () => {
    const scripts = [0x0660, 0x0966, 0xff10];
    for (const zero of scripts) {
      const local = digits.map((digit) => String.fromCodePoint(zero + Number(digit))).join('');
      const scrubbed = scrubText(`code ${local}`);
      expect(scrubbed).toBe(`code ${REDACTED}`);
      expect(scrubbed).not.toMatch(ANY_DIGIT);
    }
  });

  it('[T15] zero-width and format characters do not split a number', () => {
    for (const mark of ['​', '‌', '‍', '⁠', '﻿', '­']) {
      const scrubbed = scrubText(`code ${digits.join(mark)}`);
      expect(scrubbed).toBe(`code ${REDACTED}`);
    }
  });

  it('[T15] digits joined by any listed separator are removed whole', () => {
    const separators = [
      ':',
      '_',
      '+',
      '*',
      '#',
      'x',
      '%2E',
      '%2D',
      '%3A',
      '%20',
      '",  "',
      '], [',
      ' '.repeat(6),
      ' -- ',
    ];
    for (const separator of separators) {
      const scrubbed = scrubText(`keys ${digits.join(separator)} end`);
      expect(scrubbed, JSON.stringify(separator)).not.toMatch(ANY_DIGIT);
      expect(scrubbed).toContain(REDACTED);
    }
  });

  it('[T15] digits in JSON written into a string are removed', () => {
    const inputs = [
      JSON.stringify(digits),
      JSON.stringify(digits.map(Number)),
      JSON.stringify(digits.map((value) => ({ value }))),
      JSON.stringify([
        [4, 8],
        [1, 5],
      ]),
    ];
    for (const input of inputs) expect(scrubText(`keys ${input}`)).not.toMatch(ANY_DIGIT);
  });
});

describe('[T15] loggable identifiers', () => {
  const identifier = 'abcdefghijklmnopqrstuvwxyzabcde';

  it('[T15] a letters-only identifier at the length limit passes at any depth and in a message', () => {
    expect(identifier).toHaveLength(LOGGABLE_IDENTIFIER_MAX_LENGTH);
    expect(scrubText(`order ${identifier} ready`)).toBe(`order ${identifier} ready`);
    expect(redactValue({ a: { b: [{ c: identifier }] } })).toEqual({
      a: { b: [{ c: identifier }] },
    });
  });

  it('[T15] a SKU and a short lane label pass', () => {
    expect(scrubText('item COF-I on lane A')).toBe('item COF-I on lane A');
    expect(redactValue({ sku: 'COF-I', lane: 'lane B' })).toEqual({ sku: 'COF-I', lane: 'lane B' });
  });

  it('[T15] a longer identifier, a long mixed identifier or a four-digit run does not pass', () => {
    expect(scrubText(`order ${identifier}f`)).toBe(`order ${REDACTED}`);
    const mixed = 'lane' + 'a1b2c3d4e5f6g7h8';
    expect(mixed.length).toBeGreaterThanOrEqual(20);
    expect(scrubText(`id ${mixed}`)).toBe(`id ${REDACTED}`);
    expect(scrubText('id ord' + '48' + '15' + 'x')).not.toContain('48' + '15');
  });
});

describe('[T15] sensitive key additions', () => {
  it('[T15] model and speech fields are sensitive by fragment', () => {
    const keys = [
      'prompt',
      'systemPrompt',
      'speech',
      'speechResult',
      'payload',
      'requestPayload',
      'completion',
      'completionText',
      'transcript',
      'utterance',
      'lastUtterance',
      'session',
      'sessionId',
    ];
    for (const key of keys) expect(isSensitiveKey(key), key).toBe(true);
  });

  it('[T15] content-bearing names are sensitive as whole keys', () => {
    for (const key of ['messages', 'content', 'body', 'text', 'host', 'hostname', 'address']) {
      expect(isSensitiveKey(key), key).toBe(true);
      expect(redactValue({ [key]: 'quietvalue' })).toEqual({ [key]: REDACTED });
    }
  });

  it('[T15] message and msg stay readable', () => {
    expect(isSensitiveKey('message')).toBe(false);
    expect(isSensitiveKey('msg')).toBe(false);
  });
});

describe('[T15] length caps and linear scrubbing', () => {
  it('[T15] a long string is cut with a visible marker and no part of a number at the cut', () => {
    const filler = 'ab '.repeat(Math.ceil(MAX_TEXT_LENGTH / 3));
    const input = filler.slice(0, MAX_TEXT_LENGTH - 2) + '48' + '15' + '23';
    const scrubbed = scrubText(input);
    expect(scrubbed.endsWith(TRUNCATED)).toBe(true);
    expect(scrubbed.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH + TRUNCATED.length);
    expect(scrubbed).not.toMatch(ANY_DIGIT);
    expect(scrubText(scrubbed)).toBe(scrubbed);
  });

  it('[T15] a long key is cut and its value removed', () => {
    const key = 'k'.repeat(MAX_KEY_LENGTH + 100);
    const output = redactValue({ [key]: 'quietvalue' }) as Record<string, unknown>;
    const [writtenKey] = Object.keys(output);
    expect(writtenKey?.endsWith(TRUNCATED)).toBe(true);
    expect((writtenKey ?? '').length).toBeLessThanOrEqual(MAX_KEY_LENGTH + TRUNCATED.length);
    expect(Object.values(output)).toEqual([REDACTED]);
  });

  // The work takes a few milliseconds: a scrub that became far slower on long input fails here.
  it('[T15] a string of a hundred thousand token characters is scrubbed', () => {
    const scrubbed = scrubText('a'.repeat(100_000));
    expect(scrubbed).toBe(`${REDACTED}${TRUNCATED}`);
    const slashed = scrubText('a/'.repeat(50_000));
    expect(slashed.endsWith(TRUNCATED)).toBe(true);
  }, 5_000);

  // As above: a scrub that became far slower on long input fails here; it takes a few milliseconds.
  it('[T15] mixed pathological input is scrubbed to a safe result', () => {
    const parts = [
      'token='.repeat(5_000),
      '%2B1 '.repeat(5_000),
      'https://'.repeat(5_000),
      '٤ '.repeat(5_000),
      'Bearer '.repeat(5_000),
      '?'.repeat(5_000),
      'a='.repeat(5_000) + '==',
    ];
    for (const part of parts) {
      const scrubbed = scrubText(part);
      expect(scrubbed.length).toBeLessThanOrEqual(MAX_TEXT_LENGTH * 3);
      expect(scrubbed.replace(/[\s,]/g, '')).not.toMatch(/\p{Nd}{4,}/u);
    }
    const mixed = parts.join('').slice(0, 120_000);
    expect(scrubText(mixed).endsWith(TRUNCATED)).toBe(true);
  }, 5_000);
});
