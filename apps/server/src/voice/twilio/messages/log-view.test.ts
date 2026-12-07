import { describe, expect, it } from 'vitest';

import {
  PINO_OWNED_KEYS,
  createLineCapture,
  createLogger,
  isSensitiveKey,
} from '../../../logging/index.js';
import {
  DTMF_KEYS,
  OUTBOUND_MESSAGE_TYPES,
  type DtmfKey,
  type OutboundRelayMessage,
  type RelayInbound,
} from '../types.js';
import {
  logViewOf,
  relayMessages,
  setupMismatchOf,
  traceViewOf,
  type RelayLogView,
  type RelayTraceView,
} from './index.js';

const CALL = 'CA' + 'a'.repeat(32);
const ACCOUNT = 'AC' + 'f'.repeat(32);
const KEYPAD_CHARACTER = /[\p{Nd}*#]/u;

const parse = (value: unknown): RelayInbound => relayMessages.parseInbound(JSON.stringify(value));
const { outbound } = relayMessages;

describe('[F08] the log view of each message', () => {
  it('[F08] carries the type of every inbound message and nothing else', () => {
    const messages: [RelayInbound, RelayLogView][] = [
      [
        parse({
          type: 'setup',
          callSid: CALL,
          accountSid: ACCOUNT,
          customParameters: { relayToken: 'x' },
        }),
        { relayType: 'setup' },
      ],
      [
        parse({ type: 'prompt', voicePrompt: 'Markerspeech', lang: 'en-US', last: true }),
        { relayType: 'prompt' },
      ],
      [parse({ type: 'dtmf', digit: '5' }), { relayType: 'dtmf' }],
      [
        parse({
          type: 'interrupt',
          utteranceUntilInterrupt: 'Markerspoken',
          durationUntilInterruptMs: 460,
        }),
        { relayType: 'interrupt' },
      ],
      [parse({ type: 'error', description: 'Markerdescription' }), { relayType: 'error' }],
    ];
    for (const [message, view] of messages) {
      expect(logViewOf(message)).toEqual(view);
      expect(Object.isFrozen(logViewOf(message))).toBe(true);
    }
  });

  it('[F08] carries the reported type and field names of an observed message', () => {
    const view = logViewOf(parse({ type: 'dtmf', digit: 5, extra: 'Markerextra' }));
    expect(view).toEqual({
      relayType: 'observed',
      reportedType: 'dtmf',
      fieldNames: ['digit', 'extra', 'type'],
    });
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.fieldNames)).toBe(true);
    expect(logViewOf(relayMessages.parseInbound('not json'))).toEqual({
      relayType: 'observed',
      reportedType: null,
      fieldNames: [],
    });
  });

  it('[F08] carries the field names of an info message, by the observed-shape rules', () => {
    const view = logViewOf(
      parse({ type: 'info', name: 'configUpdated', value: { secretish: 'Markervalue' }, f5: 1 }),
    );
    expect(view).toEqual({ relayType: 'info', fieldNames: ['name', 'value'] });
    expect(JSON.stringify(view)).not.toContain('Markervalue');
    expect(JSON.stringify(view)).not.toContain('configUpdated');
  });

  it('[F08] carries the wire type of every outbound message and nothing else', () => {
    const messages: OutboundRelayMessage[] = [
      outbound.text({ token: 'Markertoken', last: true, lang: 'en-IN' }),
      outbound.play({ source: 'https://example.com/markerpath.mp3', loop: 3 }),
      outbound.sendDigits({ digits: '5' }),
      outbound.language({ ttsLanguage: 'en-IN' }),
      outbound.config({ language: { hints: 'Markerhint' }, session: { dtmfDetection: true } }),
      outbound.hints({ hints: 'Markerhint' }),
      outbound.end({ handoffData: 'Markerhandoff' }),
    ];
    expect(messages.map((message) => logViewOf(message))).toEqual(
      OUTBOUND_MESSAGE_TYPES.map((relayType) => ({ relayType })),
    );
  });

  it('[F08] cleans a hand-made observed shape and names an unknown type only as unknown', () => {
    const dirty = {
      type: 'observed',
      shape: { reportedType: 'dtmf5', fieldNames: ['digit', '5', 'Markervalue here', 'type'] },
    } as unknown as RelayInbound;
    expect(logViewOf(dirty)).toEqual({
      relayType: 'observed',
      reportedType: null,
      fieldNames: ['digit', 'type'],
    });
    const strange = { type: 'Markertype5' } as unknown as RelayInbound;
    expect(logViewOf(strange)).toEqual({ relayType: 'unknown' });
    expect(logViewOf(null as unknown as RelayInbound)).toEqual({ relayType: 'unknown' });
  });

  it('[F08] uses key names the logger neither redacts nor writes itself', () => {
    for (const key of ['relayType', 'reportedType', 'fieldNames']) {
      expect(isSensitiveKey(key), key).toBe(false);
      expect(PINO_OWNED_KEYS.has(key), key).toBe(false);
      expect(['msg', 'err', 'req', 'res'], key).not.toContain(key);
    }
    const capture = createLineCapture();
    const logger = createLogger({ destination: capture.destination });
    const view = logViewOf(parse({ type: 'dtmf', digit: 5, extra: 'x' }));
    logger.info(view, 'relay message');
    const [record] = capture.records();
    expect(record).toMatchObject({ ...view, msg: 'relay message' });
  });
});

/** Malformed dtmf frames that carry `key`, each of which must parse as observed. */
function malformedDtmfFrames(key: DtmfKey): string[] {
  const asNumber = /^[0-9]$/.test(key)
    ? `{"type":"dtmf","digit":${key}}`
    : `{"type":"dtmf","digit":["${key}"]}`;
  return [
    // The digit as a number (or, for * and #, in an array).
    asNumber,
    // Two keys in one string.
    JSON.stringify({ type: 'dtmf', digit: `${key}${key}` }),
    JSON.stringify({ type: 'dtmf', digit: `${key}1` }),
    // The digit under a differently spelled name.
    JSON.stringify({ type: 'dtmf', Digit: key }),
    JSON.stringify({ type: 'dtmf', digits: key }),
    JSON.stringify({ type: 'dtmf', dtmf: key }),
    // The digit plus an extra field.
    JSON.stringify({ type: 'dtmf', digit: key, extra: key }),
    JSON.stringify({ type: 'dtmf', digit: key, duration: Number.parseInt(key, 10) || 1 }),
    // A key used as a field name, and as part of one.
    JSON.stringify({ type: 'dtmf', [key]: key }),
    JSON.stringify({ type: 'dtmf', digit: key, [key]: true }),
    JSON.stringify({ type: 'dtmf', [`digit${key}`]: key }),
    // A key used as the type.
    JSON.stringify({ type: key, digit: key }),
    JSON.stringify({ type: `dtmf${key}`, digit: key }),
  ];
}

/** Builder calls that carry `key` and must be refused. */
function refusedWithKey(key: DtmfKey): (() => unknown)[] {
  const loose = outbound as unknown as Record<string, (fields: unknown) => unknown>;
  const send = (fields: unknown) => () => loose.sendDigits?.(fields);
  const text = (fields: unknown) => () => loose.text?.(fields);
  return [
    send({ digits: `${key}x` }),
    send({ digits: ` ${key}` }),
    send({ digits: Number.parseInt(key, 10) || 0 }),
    send({ digits: [key] }),
    send({ digits: key, [key]: key }),
    send({ [key]: key }),
    send({ digit: key }),
    text({ token: key, last: key }),
    text({ token: key, last: true, [key]: key }),
  ];
}

describe('[T12][T15] a keypad digit never reaches a log', () => {
  it('[T12][T15] no line written by the real logger holds a keypad character, for every key', () => {
    const capture = createLineCapture();
    const logger = createLogger({ destination: capture.destination });
    const expectedTypes: string[] = [];
    let refusals = 0;

    for (const key of DTMF_KEYS) {
      const valid = relayMessages.parseInbound(JSON.stringify({ type: 'dtmf', digit: key }));
      expect(valid).toEqual({ type: 'dtmf', digit: key });
      logger.info(logViewOf(valid), 'relay message received');
      expectedTypes.push('dtmf');

      for (const frame of malformedDtmfFrames(key)) {
        const observed = relayMessages.parseInbound(frame);
        expect(observed.type, frame).toBe('observed');
        logger.info(logViewOf(observed), 'relay message received');
        expectedTypes.push('observed');
      }

      for (const message of [
        outbound.sendDigits({ digits: key }),
        outbound.sendDigits({ digits: `${key}w${key}` }),
        outbound.text({ token: `Press ${key}`, last: true }),
        outbound.text({ token: key, last: false }),
      ]) {
        logger.info(logViewOf(message), 'relay message sent');
        expectedTypes.push(message.type);
      }

      for (const attempt of refusedWithKey(key)) {
        let caught: unknown;
        try {
          attempt();
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(TypeError);
        logger.warn({ err: caught }, 'relay message refused');
        refusals += 1;
      }
    }

    const records = capture.records();
    expect(records).toHaveLength(expectedTypes.length + refusals);
    const seenTypes: string[] = [];
    let seenRefusals = 0;
    for (const record of records) {
      // pino writes the numeric level and time itself; everything else is checked.
      expect(typeof record.level).toBe('number');
      expect(typeof record.time).toBe('number');
      const rest = Object.fromEntries(
        Object.entries(record).filter(([name]) => name !== 'level' && name !== 'time'),
      );
      expect(Object.keys(rest)).toHaveLength(Object.keys(record).length - 2);
      const text = JSON.stringify(rest);
      expect(text).not.toMatch(KEYPAD_CHARACTER);
      // The line is not empty of content: it names the message type or the refusal.
      if (typeof rest.relayType === 'string') {
        seenTypes.push(rest.relayType);
      } else {
        expect(rest.err).toMatchObject({ type: 'TypeError' });
        expect((rest.err as { message?: unknown }).message).toMatch(/^The [A-Za-z]+ message /);
        seenRefusals += 1;
      }
    }
    expect(seenTypes).toEqual(expectedTypes);
    expect(seenRefusals).toBe(refusals);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The trace view of an arriving frame
 * ------------------------------------------------------------------------------------------ */

/** The trace view of a frame, parsed by the real codec as the socket does. */
function traceOf(frame: string): RelayTraceView {
  return traceViewOf(frame, relayMessages.parseInbound(frame));
}

const traceOfValue = (value: unknown): RelayTraceView => traceOf(JSON.stringify(value));

/** True when `view` and every list in it are frozen. */
function isFrozenView(view: RelayTraceView): boolean {
  return (
    Object.isFrozen(view) &&
    Object.isFrozen(view.fieldNames) &&
    (view.valueFieldNames === undefined || Object.isFrozen(view.valueFieldNames))
  );
}

describe('[F08] the trace view of each arriving frame', () => {
  it('[F08] carries the type and the wire field names of every documented message', () => {
    const cases: [unknown, RelayTraceView][] = [
      [
        {
          type: 'setup',
          callSid: CALL,
          accountSid: ACCOUNT,
          customParameters: { relayToken: 'x' },
        },
        { relayType: 'setup', fieldNames: ['accountSid', 'callSid', 'customParameters', 'type'] },
      ],
      [
        { type: 'prompt', voicePrompt: 'Markerspeech', lang: 'en-US', last: true },
        { relayType: 'prompt', fieldNames: ['lang', 'last', 'type', 'voicePrompt'] },
      ],
      [
        { type: 'prompt', voicePrompt: 'Markerspeech', last: false, turnState: 'interim' },
        { relayType: 'prompt', fieldNames: ['last', 'turnState', 'type', 'voicePrompt'] },
      ],
      [
        { type: 'dtmf', digit: '5' },
        { relayType: 'dtmf', fieldNames: ['digit', 'type'] },
      ],
      [
        {
          type: 'interrupt',
          utteranceUntilInterrupt: 'Markerspoken',
          durationUntilInterruptMs: 460,
        },
        {
          relayType: 'interrupt',
          fieldNames: ['durationUntilInterruptMs', 'type', 'utteranceUntilInterrupt'],
        },
      ],
      [{ type: 'interrupt' }, { relayType: 'interrupt', fieldNames: ['type'] }],
      [
        { type: 'info', name: 'Markername', value: { session: { ttsLanguage: 'es-ES' } } },
        { relayType: 'info', fieldNames: ['name', 'type', 'value'], valueFieldNames: ['session'] },
      ],
      [
        { type: 'error', description: 'Markerdescription' },
        { relayType: 'error', fieldNames: ['description', 'type'] },
      ],
      [{ type: 'error' }, { relayType: 'error', fieldNames: ['type'] }],
    ];
    for (const [value, expected] of cases) {
      const view = traceOfValue(value);
      expect(view, JSON.stringify(expected)).toEqual(expected);
      expect(isFrozenView(view)).toBe(true);
    }
  });

  it('[F08] carries the reported type and field names of an observed frame', () => {
    expect(traceOfValue({ type: 'dtmf', digit: 5, extra: 'Markerextra' })).toEqual({
      relayType: 'observed',
      reportedType: 'dtmf',
      fieldNames: ['digit', 'extra', 'type'],
    });
    expect(traceOfValue({ type: 'speakerChanged', state: 'off' })).toEqual({
      relayType: 'observed',
      reportedType: 'speakerChanged',
      fieldNames: ['state', 'type'],
    });
    // A setup the parser refused is an observed setup.
    expect(traceOfValue({ type: 'setup', callSid: 'CA5', accountSid: ACCOUNT })).toEqual({
      relayType: 'observed',
      reportedType: 'setup',
      fieldNames: ['accountSid', 'callSid', 'type'],
    });
    expect(traceOfValue({ type: 'dtmf5', other: 1 })).toEqual({
      relayType: 'observed',
      reportedType: null,
      fieldNames: ['other', 'type'],
    });
  });

  it('[F08] has empty field names for text that is not a JSON object', () => {
    const empty = { relayType: 'observed', reportedType: null, fieldNames: [] };
    for (const frame of [
      'not json',
      '',
      '[]',
      '[{"type":"dtmf","digit":"5"}]',
      'null',
      '5',
      '"Markerstring"',
      'true',
      '{"type":"dtmf"',
    ]) {
      const view = traceOf(frame);
      expect(view, frame).toEqual(empty);
      expect(isFrozenView(view)).toBe(true);
    }
  });

  it('[F08] names the fields inside the value of an info message only when it is a plain object', () => {
    const cases: [unknown, readonly string[]][] = [
      ['Markervalue', []],
      [4815, []],
      [['Markeritem', { inner: 1 }], []],
      [null, []],
      [true, []],
      [{}, []],
      [{ utteranceId: '4815162342', played: true }, ['played', 'utteranceId']],
      [{ outer: { inner: 'Markerdeep' }, list: [1, 2] }, ['list', 'outer']],
    ];
    for (const [value, names] of cases) {
      const view = traceOfValue({ type: 'info', name: 'agentSpeaking', value });
      expect(view, JSON.stringify(value)).toEqual({
        relayType: 'info',
        fieldNames: ['name', 'type', 'value'],
        valueFieldNames: names,
      });
      expect(isFrozenView(view)).toBe(true);
    }
    // An info message with no value at all.
    expect(traceOfValue({ type: 'info', name: 'agentSpeaking' })).toEqual({
      relayType: 'info',
      fieldNames: ['name', 'type'],
      valueFieldNames: [],
    });
    // Only an info message has value field names.
    expect(traceOfValue({ type: 'other', value: { inner: 1 } })).toEqual({
      relayType: 'observed',
      reportedType: 'other',
      fieldNames: ['type', 'value'],
    });
  });

  it('[F08] keeps names of 1 to 40 ASCII letters, sorted, at most 32, at both levels', () => {
    const many = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [
        String.fromCharCode(97 + (index % 26)).repeat(1 + Math.floor(index / 26)),
        index,
      ]),
    );
    const odd = {
      digit5: 1,
      'two words': 2,
      field_name: 3,
      ['a'.repeat(40)]: 4,
      ['b'.repeat(41)]: 5,
      café: 6,
    };
    const top = traceOfValue({ type: 'unknownThing', ...many });
    expect(top.fieldNames).toHaveLength(32);
    expect(top.fieldNames).toEqual([...top.fieldNames].sort());
    expect(traceOfValue({ type: 'unknownThing', ...odd }).fieldNames).toEqual([
      'a'.repeat(40),
      'type',
    ]);
    const info = traceOfValue({ type: 'info', value: { ...odd, ...many } });
    expect(info.valueFieldNames).toHaveLength(32);
    expect(info.valueFieldNames).not.toContain('digit5');
    expect(info.valueFieldNames).not.toContain('b'.repeat(41));
    expect(traceOfValue({ type: 'info', value: odd }).valueFieldNames).toEqual(['a'.repeat(40)]);
  });
});

describe('[T15] the trace view reads names only and never throws', () => {
  it('[T15] leaves out a field named __proto__ at both levels and changes no prototype', () => {
    const frame =
      '{"type":"info","__proto__":{"polluted":"yes"},"value":{"__proto__":{"polluted":"yes"},"ok":1}}';
    expect(traceOf(frame)).toEqual({
      relayType: 'info',
      fieldNames: ['type', 'value'],
      valueFieldNames: ['ok'],
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('[T15] runs no getter or proxy trap of a hand-made message, and never throws', () => {
    let calls = 0;
    const getter = {};
    Object.defineProperty(getter, 'type', {
      enumerable: true,
      get() {
        calls += 1;
        return 'info';
      },
    });
    const trap = new Proxy(
      { type: 'info' },
      {
        get() {
          calls += 1;
          throw new Error('trap');
        },
        getOwnPropertyDescriptor() {
          calls += 1;
          throw new Error('trap');
        },
        ownKeys() {
          calls += 1;
          throw new Error('trap');
        },
      },
    );
    const frame = JSON.stringify({ type: 'info', value: { inner: 1 } });
    const messages: unknown[] = [
      getter,
      trap,
      null,
      undefined,
      5,
      'info',
      [],
      { type: 'Markertype5' },
    ];
    for (const message of messages) {
      let view: RelayTraceView | undefined;
      expect(() => {
        view = traceViewOf(frame, message as RelayInbound);
      }).not.toThrow();
      // The type comes from the message only: without a readable one it is unknown.
      expect(view).toEqual({ relayType: 'unknown', fieldNames: ['type', 'value'] });
      expect(view === undefined ? false : isFrozenView(view)).toBe(true);
    }
    expect(calls).toBe(0);
  });

  it('[T15] has empty field names for a frame that is not text, and never throws', () => {
    const message = relayMessages.parseInbound('{"type":"error"}');
    for (const frame of [undefined, null, 5, {}, { type: 'error' }, ['{}'], Symbol('x')]) {
      let view: RelayTraceView | undefined;
      expect(() => {
        view = traceViewOf(frame as unknown as string, message);
      }).not.toThrow();
      expect(view).toEqual({ relayType: 'error', fieldNames: [] });
    }
    // A message that says info with a frame that has no value object.
    const info = relayMessages.parseInbound('{"type":"info"}');
    expect(traceViewOf('not json', info)).toEqual({
      relayType: 'info',
      fieldNames: [],
      valueFieldNames: [],
    });
  });

  it('[T15] holds no value, no type that is not a plain word and no keypad character', () => {
    const marker = 'Markerspoken words';
    const frames: unknown[] = [
      ...DTMF_KEYS.map((digit) => ({ type: 'dtmf', digit })),
      { type: 'prompt', voicePrompt: `${marker} 4815`, lang: 'en-US', last: true },
      { type: 'interrupt', utteranceUntilInterrupt: marker, durationUntilInterruptMs: 4815 },
      { type: 'info', name: 'agentSpeaking', value: { utteranceId: '4815162342' } },
      { type: 'info', name: 'agentSpeaking', value: { nested: { id: '4815162342' } } },
      { type: 'error', description: marker },
      { type: 'dtmf5', digit: '5', '5': '5', '#': '#' },
      { type: 'setup', callSid: CALL, accountSid: ACCOUNT, from: '+15005550006' },
    ];
    for (const frame of frames) {
      const text = JSON.stringify(traceOfValue(frame));
      expect(text).not.toMatch(KEYPAD_CHARACTER);
      for (const value of [marker, 'Markerspoken', 'agentSpeaking', 'en-US', CALL, ACCOUNT]) {
        expect(text, JSON.stringify(frame)).not.toContain(value);
      }
    }
  });
});

describe('[T15] the trace and refusal fields pass through the real logger unchanged', () => {
  const KEYS = [
    'event',
    'relayType',
    'reportedType',
    'fieldNames',
    'valueFieldNames',
    'frameKind',
    'unlistedFields',
    'mistypedFields',
    'missingFields',
  ];

  it('[T15] uses key names the logger neither redacts nor writes itself', () => {
    for (const key of KEYS) {
      expect(isSensitiveKey(key), key).toBe(false);
      expect(PINO_OWNED_KEYS.has(key), key).toBe(false);
      expect(['msg', 'err', 'req', 'res'], key).not.toContain(key);
    }
  });

  it('[T15] a line built from both views is written as built, holding wire field names', () => {
    const capture = createLineCapture();
    const logger = createLogger({ destination: capture.destination });
    const traced = traceOfValue({
      type: 'info',
      name: 'agentSpeaking',
      value: { utteranceId: '4815162342', digit: '5' },
    });
    const prompt = traceOfValue({ type: 'prompt', voicePrompt: 'Markerspeech', last: true });
    const refusedFrame = JSON.stringify({
      type: 'setup',
      callSid: 'CA5',
      relayToken: 'r'.repeat(43),
      from: 5,
    });
    const refused = traceViewOf(refusedFrame, relayMessages.parseInbound(refusedFrame));
    const mismatch = setupMismatchOf(refusedFrame);
    expect(mismatch).not.toBeNull();
    logger.info({ call: 'callhandle', event: 'relayMessage', ...traced }, 'relay message received');
    logger.info({ call: 'callhandle', event: 'relayMessage', ...prompt }, 'relay message received');
    logger.warn(
      { outcome: 'refused', reason: 'not-setup', frameKind: 'text', ...refused, ...mismatch },
      'relay socket refused',
    );
    const [first, second, third] = capture.records();
    expect(first).toMatchObject({
      call: 'callhandle',
      event: 'relayMessage',
      relayType: 'info',
      fieldNames: ['name', 'type', 'value'],
      valueFieldNames: ['digit', 'utteranceId'],
    });
    expect(second).toMatchObject({
      relayType: 'prompt',
      fieldNames: ['last', 'type', 'voicePrompt'],
    });
    expect(third).toMatchObject({
      frameKind: 'text',
      relayType: 'observed',
      reportedType: 'setup',
      fieldNames: ['callSid', 'from', 'relayToken', 'type'],
      unlistedFields: ['relayToken'],
      mistypedFields: ['callSid', 'from'],
      missingFields: ['accountSid'],
    });
    const text = capture.lines.join('');
    expect(text).not.toContain('[redacted]');
    expect(text).not.toContain('agentSpeaking');
    expect(text).not.toContain('Markerspeech');
    expect(text).not.toContain('r'.repeat(43));
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  });
});
