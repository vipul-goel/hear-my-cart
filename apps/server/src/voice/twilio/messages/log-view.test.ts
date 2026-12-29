import { describe, expect, it } from 'vitest';

import {
  PINO_OWNED_KEYS,
  createLineCapture,
  createLogger,
  isSensitiveKey,
  type LineCapture,
} from '../../../logging/index.js';
import {
  DTMF_KEYS,
  OUTBOUND_MESSAGE_TYPES,
  type DtmfKey,
  type OutboundRelayMessage,
  type RelayInbound,
} from '../types.js';
import {
  MAX_INFO_NAME_LENGTH,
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
        {
          relayType: 'prompt',
          part: 'final',
          turnState: 'none',
          fieldNames: ['lang', 'last', 'type', 'voicePrompt'],
        },
      ],
      [
        { type: 'prompt', voicePrompt: 'Markerspeech', last: false },
        {
          relayType: 'prompt',
          part: 'unfinished',
          turnState: 'none',
          fieldNames: ['last', 'type', 'voicePrompt'],
        },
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
        {
          relayType: 'info',
          name: 'Markername',
          fieldNames: ['name', 'type', 'value'],
          valueFieldNames: ['session'],
        },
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
        name: 'agentSpeaking',
        speaking: 'other',
        fieldNames: ['name', 'type', 'value'],
        valueFieldNames: names,
      });
      expect(isFrozenView(view)).toBe(true);
    }
    // An info message with no value at all.
    expect(traceOfValue({ type: 'info', name: 'agentSpeaking' })).toEqual({
      relayType: 'info',
      name: 'agentSpeaking',
      speaking: 'other',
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

  it('[T15] holds no value but the name of an info event, no type that is not a plain word and no keypad character', () => {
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
      const view = traceOfValue(frame);
      const text = JSON.stringify(view);
      expect(text).not.toMatch(KEYPAD_CHARACTER);
      for (const value of [marker, 'Markerspoken', 'en-US', CALL, ACCOUNT]) {
        expect(text, JSON.stringify(frame)).not.toContain(value);
      }
      // The name of an info event is the one value a view holds, and only under `name`.
      const { name, ...rest } = view;
      const isInfo = view.relayType === 'info';
      expect(Object.keys(view).includes('name'), JSON.stringify(frame)).toBe(isInfo);
      expect(name, JSON.stringify(frame)).toBe(isInfo ? 'agentSpeaking' : undefined);
      expect(JSON.stringify(rest), JSON.stringify(frame)).not.toContain('agentSpeaking');
    }
  });
});

describe('[T15] the trace and refusal fields pass through the real logger unchanged', () => {
  const KEYS = [
    'event',
    'relayType',
    'name',
    'speaking',
    'part',
    'turnState',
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
      name: 'agentSpeaking',
      speaking: 'other',
      fieldNames: ['name', 'type', 'value'],
      valueFieldNames: ['digit', 'utteranceId'],
    });
    expect(second).toMatchObject({
      relayType: 'prompt',
      part: 'final',
      turnState: 'none',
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
    // The event's name is the one value written, once, as the info line's `name`.
    expect(text.split('agentSpeaking')).toHaveLength(2);
    expect(text).toContain('"name":"agentSpeaking"');
    expect(text).not.toContain('Markerspeech');
    expect(text).not.toContain('r'.repeat(43));
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The name of an info event
 * ------------------------------------------------------------------------------------------ */

/** The trace view an info frame with this name gives, when the name is left out. */
const INFO_VIEW_WITHOUT_NAME = {
  relayType: 'info',
  fieldNames: ['name', 'type', 'value'],
  valueFieldNames: ['utteranceId'],
};

/** An info frame with this name and a value whose own value must never be logged. */
const infoFrame = (name: unknown): Record<string, unknown> => ({
  type: 'info',
  name,
  value: { utteranceId: '4815162342' },
});

/** Characters by code point, so that the source holds no invisible or look-alike character. */
const chars = (...codePoints: number[]): string => String.fromCodePoint(...codePoints);

/** Every captured record without the logger's own level and time, which must be there. */
function recordsOf(capture: LineCapture): Record<string, unknown>[] {
  return capture.records().map((record) => {
    expect(typeof record.level).toBe('number');
    expect(typeof record.time).toBe('number');
    return Object.fromEntries(
      Object.entries(record).filter(([key]) => key !== 'level' && key !== 'time'),
    );
  });
}

describe('[T15] the name of an info event in its trace view and on its line', () => {
  it('[T15] a name of 1 to 32 ASCII letters is carried as sent, and the view is otherwise unchanged but for the word of a speaking event', () => {
    expect(MAX_INFO_NAME_LENGTH).toBe(32);
    const names = [
      'a',
      'Z',
      'agentSpeaking',
      'TokensPlayed',
      'n'.repeat(31),
      'N'.repeat(32),
      'aB'.repeat(16),
    ];
    for (const name of names) {
      const view = traceOfValue(infoFrame(name));
      expect(view, name).toStrictEqual({
        ...INFO_VIEW_WITHOUT_NAME,
        name,
        ...(name === 'agentSpeaking' ? { speaking: 'other' } : {}),
      });
      expect(isFrozenView(view)).toBe(true);
      // The log view, which every other line about a message uses, carries no name.
      expect(logViewOf(parse(infoFrame(name))), name).toStrictEqual({
        relayType: 'info',
        fieldNames: ['name', 'value'],
      });
    }
  });

  it('[T15] any other name, or a name that is not a string, leaves no name key and the view otherwise unchanged', () => {
    const refused: unknown[] = [
      // Not letters only.
      'agent5peaking',
      '5',
      'agent speaking',
      ' agentSpeaking',
      'agent_speaking',
      'agent-speaking',
      'agent.speaking',
      'agentSpeaking!',
      // Letters that are not ASCII, and letters that only look like ASCII.
      `agentSp${chars(0xe9)}aking`,
      `caf${chars(0xe9)}`,
      chars(0xff41, 0xff47, 0xff45, 0xff4e, 0xff54),
      `${chars(0x430)}gentSpeaking`,
      '\u{1d41a}gentSpeaking',
      // Zero-width, format and control characters, a trailing newline included.
      `agent${chars(0x200b)}Speaking`,
      `agentSpeaking${chars(0x200d)}`,
      `${chars(0xfeff)}agentSpeaking`,
      `agent${chars(0xad)}Speaking`,
      'agentSpeaking\n',
      'agentSpeaking\r\n',
      'agent\tSpeaking',
      'agent\u0000Speaking',
      '\u0007',
      // Empty, and too long.
      '',
      'n'.repeat(33),
      'n'.repeat(4096),
      // Not a string.
      4815,
      0,
      1.5,
      -1,
      true,
      false,
      null,
      {},
      { name: 'agentSpeaking' },
      [],
      ['agentSpeaking'],
    ];
    for (const name of refused) {
      const label = JSON.stringify(name);
      const view = traceOfValue(infoFrame(name));
      expect(view, label).not.toHaveProperty('name');
      expect(view, label).toStrictEqual(INFO_VIEW_WITHOUT_NAME);
      expect(isFrozenView(view)).toBe(true);
    }
  });

  it('[T15] the name comes only from the own fields of the info message: never from value, another type, a getter or a proxy', () => {
    // A name inside the value is not the event's name, at any depth.
    const nested = traceOfValue({
      type: 'info',
      value: { name: 'nestedName', inner: { name: 'deeperName' } },
    });
    expect(nested).toStrictEqual({
      relayType: 'info',
      fieldNames: ['type', 'value'],
      valueFieldNames: ['inner', 'name'],
    });
    const both = traceOfValue({ type: 'info', name: 'outerName', value: { name: 'innerName' } });
    expect(both).toStrictEqual({
      relayType: 'info',
      name: 'outerName',
      fieldNames: ['name', 'type', 'value'],
      valueFieldNames: ['name'],
    });
    expect(JSON.stringify(both)).not.toContain('innerName');

    // A message of any other type carries no name, whatever its frame holds.
    for (const frame of [
      { type: 'speakerChanged', name: 'agentSpeaking' },
      { type: 'Info', name: 'agentSpeaking' },
      { type: 'dtmf', digit: '5', name: 'agentSpeaking' },
      { type: 'prompt', voicePrompt: 'Markerspeech', last: true, name: 'agentSpeaking' },
      { type: 'interrupt', name: 'agentSpeaking' },
      { type: 'error', description: 'Markerdescription', name: 'agentSpeaking' },
      { type: 'setup', callSid: CALL, accountSid: ACCOUNT, name: 'agentSpeaking' },
    ]) {
      const view = traceOfValue(frame);
      expect(view, JSON.stringify(frame)).not.toHaveProperty('name');
      expect(JSON.stringify(view), JSON.stringify(frame)).not.toContain('agentSpeaking');
    }
    const otherType = {
      type: 'error',
      fields: { name: 'agentSpeaking' },
    } as unknown as RelayInbound;
    expect(traceViewOf('{"type":"error"}', otherType)).toStrictEqual({
      relayType: 'error',
      fieldNames: ['type'],
    });

    // The name is read from the parsed message, not from the frame.
    expect(
      traceViewOf(JSON.stringify(infoFrame('frameName')), parse(infoFrame('messageName'))),
    ).toStrictEqual({ ...INFO_VIEW_WITHOUT_NAME, name: 'messageName' });
    expect(traceViewOf('not json', parse(infoFrame('messageName')))).toStrictEqual({
      relayType: 'info',
      name: 'messageName',
      fieldNames: [],
      valueFieldNames: [],
    });

    // A getter, a proxy or an inherited name is never read, and no code of the message runs.
    let calls = 0;
    const trap = (): never => {
      calls += 1;
      throw new Error('trap');
    };
    const getterFields = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(getterFields, 'name', {
      enumerable: true,
      get() {
        calls += 1;
        return 'agentSpeaking';
      },
    });
    const fieldsGetter = { type: 'info' };
    Object.defineProperty(fieldsGetter, 'fields', {
      enumerable: true,
      get() {
        calls += 1;
        return { name: 'agentSpeaking' };
      },
    });
    const proxyFields = new Proxy(
      { name: 'agentSpeaking' },
      { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, ownKeys: trap, has: trap },
    );
    const messages: unknown[] = [
      { type: 'info', fields: getterFields },
      fieldsGetter,
      { type: 'info', fields: proxyFields },
      { type: 'info', fields: Object.create({ name: 'agentSpeaking' }) as unknown },
      { type: 'info', fields: ['agentSpeaking'] },
      { type: 'info', fields: 'agentSpeaking' },
      { type: 'info' },
    ];
    const frame = JSON.stringify({ type: 'info', name: 'agentSpeaking' });
    for (const message of messages) {
      let view: RelayTraceView | undefined;
      expect(() => {
        view = traceViewOf(frame, message as RelayInbound);
      }).not.toThrow();
      expect(view).toStrictEqual({
        relayType: 'info',
        fieldNames: ['name', 'type'],
        valueFieldNames: [],
      });
    }
    expect(calls).toBe(0);
  });

  it('[T15] through the real logger a name of 1 or 31 letters is written as sent, and one of 32 only as the redaction marker', () => {
    const capture = createLineCapture();
    const logger = createLogger({ destination: capture.destination });
    const one = 'a';
    const thirtyOne = 'Thirty' + 'o'.repeat(25);
    const thirtyTwo = 'Thirty' + 't'.repeat(26);
    expect([one.length, thirtyOne.length, thirtyTwo.length]).toEqual([1, 31, 32]);
    for (const name of [one, thirtyOne, thirtyTwo]) {
      const view = traceOfValue(infoFrame(name));
      // The view carries each of the three as sent; the logger decides how it is written.
      expect(view.name).toBe(name);
      logger.info({ call: 'callhandle', event: 'relayMessage', ...view }, 'relay message received');
    }
    const line = (name: string): Record<string, unknown> => ({
      call: 'callhandle',
      event: 'relayMessage',
      ...INFO_VIEW_WITHOUT_NAME,
      name,
      msg: 'relay message received',
    });
    expect(recordsOf(capture)).toStrictEqual([line(one), line(thirtyOne), line('[redacted]')]);
    const text = capture.textWithoutLoggerNumbers();
    expect(text).not.toContain(thirtyTwo);
    expect(text).not.toContain('t'.repeat(26));
    expect(text.split(thirtyOne)).toHaveLength(2);
    expect(text).not.toContain('4815162342');
    expect(text).not.toMatch(KEYPAD_CHARACTER);
  });

  it('[T15] through the real logger a name of 33 letters, or one with any other character, gives a line with no name', () => {
    const capture = createLineCapture();
    const logger = createLogger({ destination: capture.destination });
    const refused = ['N'.repeat(33), 'agent5peaking', 'agent speaking', 'agentSpeaking\n', ''];
    for (const name of refused) {
      logger.info(
        { call: 'callhandle', event: 'relayMessage', ...traceOfValue(infoFrame(name)) },
        'relay message received',
      );
    }
    const records = recordsOf(capture);
    expect(records).toHaveLength(refused.length);
    for (const record of records) {
      expect(record).not.toHaveProperty('name');
      expect(record).toStrictEqual({
        call: 'callhandle',
        event: 'relayMessage',
        ...INFO_VIEW_WITHOUT_NAME,
        msg: 'relay message received',
      });
    }
    const text = capture.textWithoutLoggerNumbers();
    for (const value of ['N'.repeat(33), 'agent', 'Speaking', '[redacted]', '4815162342']) {
      expect(text, value).not.toContain(value);
    }
    expect(text).not.toMatch(KEYPAD_CHARACTER);
  });

  it('[T15] through the real logger no other value of an info frame, or of any other message, reaches a line', () => {
    const capture = createLineCapture();
    const logger = createLogger({ destination: capture.destination });
    const frames: unknown[] = [
      {
        type: 'info',
        name: 'agentSpeaking',
        value: { utteranceId: '4815162342', note: 'Markervalue words', name: 'Markerinner' },
        extra: 'Markerextra',
        count: 4815,
        list: ['Markerlist'],
      },
      { type: 'info', name: 'tokensPlayed', value: 'Markerplain', other: { name: 'Markernested' } },
      { type: 'prompt', voicePrompt: 'Markerspeech 4815', lang: 'en-US', last: true },
      { type: 'dtmf', digit: '7' },
      {
        type: 'interrupt',
        utteranceUntilInterrupt: 'Markerspoken',
        durationUntilInterruptMs: 4815,
      },
      { type: 'error', description: 'Markerdescription' },
      { type: 'speakerChanged', name: 'Markerobserved', speaker: 'Markerspeaker' },
      { type: 'setup', callSid: CALL, accountSid: ACCOUNT, name: 'Markersetup' },
    ];
    for (const frame of frames) {
      logger.info(
        { call: 'callhandle', event: 'relayMessage', ...traceOfValue(frame) },
        'relay message received',
      );
    }
    const records = recordsOf(capture);
    expect(records.map((record) => Object.hasOwn(record, 'name'))).toEqual([
      true,
      true,
      false,
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(records[0]).toStrictEqual({
      call: 'callhandle',
      event: 'relayMessage',
      relayType: 'info',
      name: 'agentSpeaking',
      speaking: 'other',
      fieldNames: ['count', 'extra', 'list', 'name', 'type', 'value'],
      valueFieldNames: ['name', 'note', 'utteranceId'],
      msg: 'relay message received',
    });
    expect(records[1]).toStrictEqual({
      call: 'callhandle',
      event: 'relayMessage',
      relayType: 'info',
      name: 'tokensPlayed',
      fieldNames: ['name', 'other', 'type', 'value'],
      valueFieldNames: [],
      msg: 'relay message received',
    });
    const text = capture.textWithoutLoggerNumbers();
    for (const value of [
      'Markervalue',
      'Markerinner',
      'Markerextra',
      'Markerlist',
      'Markerplain',
      'Markernested',
      'Markerspeech',
      'en-US',
      'Markerspoken',
      'Markerdescription',
      'Markerobserved',
      'Markerspeaker',
      'Markersetup',
      CALL,
      ACCOUNT,
      '4815',
      '[redacted]',
    ]) {
      expect(text, value).not.toContain(value);
    }
    // Each name is written once, on its own line.
    expect(text.split('agentSpeaking')).toHaveLength(2);
    expect(text.split('tokensPlayed')).toHaveLength(2);
    expect(text).not.toMatch(KEYPAD_CHARACTER);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Whether speech begins or stops
 * ------------------------------------------------------------------------------------------ */

const SPEAKING_EVENTS = ['agentSpeaking', 'clientSpeaking'] as const;

/** Every value that is not exactly one of the two words, most of them close to one. */
const OTHER_VALUES: readonly unknown[] = [
  'ON',
  'Off',
  ' on',
  'on ',
  'off\n',
  'onoff',
  'on off',
  `o${chars(0x200b)}n`,
  `${chars(0x43e)}n`,
  '',
  'true',
  'other',
  'Markervalue words',
  `${'Markerlong'.repeat(5_000)}`,
  '4815',
  4815,
  0,
  true,
  false,
  null,
  [],
  ['on'],
  {},
  { on: true },
  { value: 'off' },
];

describe('[T15] whether speech begins or stops, in the trace view and on its line', () => {
  it.each(SPEAKING_EVENTS)(
    '[T15] %s: exactly the two words are given back as fixed words, and anything else as other',
    (name) => {
      const wordOf = (rest: Record<string, unknown>): unknown => {
        const view = traceOfValue({ type: 'info', name, ...rest });
        expect(isFrozenView(view)).toBe(true);
        // The log view, which every other line about a message uses, has no such word.
        expect(logViewOf(parse({ type: 'info', name, ...rest }))).not.toHaveProperty('speaking');
        return view.speaking;
      };
      expect(wordOf({ value: 'on' })).toBe('on');
      expect(wordOf({ value: 'off' })).toBe('off');
      for (const value of OTHER_VALUES) {
        expect(wordOf({ value }), String(JSON.stringify(value)).slice(0, 40)).toBe('other');
      }
      // No value at all, and a value under another name.
      expect(wordOf({})).toBe('other');
      expect(wordOf({ Value: 'on', state: 'on' })).toBe('other');
      // The rest of the event does not change what its value says.
      expect(wordOf({ value: 'on', more: 'off' })).toBe('on');
    },
  );

  it('[T15] no other event and no other message has the key, whatever its value says', () => {
    for (const name of [
      'tokensPlayed',
      'configUpdated',
      'speaking',
      'agentspeaking',
      'AgentSpeaking',
      'agentSpeaking ',
      'agentSpeakings',
      'agent',
      '',
      5,
      null,
      ['agentSpeaking'],
      { name: 'agentSpeaking' },
    ]) {
      for (const value of ['on', 'off', 'Markervalue']) {
        const view = traceOfValue({ type: 'info', name, value });
        expect(view.relayType).toBe('info');
        expect(view, JSON.stringify(name)).not.toHaveProperty('speaking');
      }
    }
    expect(traceOfValue({ type: 'info', value: 'on' })).not.toHaveProperty('speaking');
    for (const frame of [
      { type: 'agentSpeaking', name: 'agentSpeaking', value: 'on' },
      { type: 'dtmf', digit: '5', name: 'agentSpeaking', value: 'on' },
      { type: 'dtmf', digit: '5' },
      { type: 'prompt', voicePrompt: 'on', last: true, name: 'agentSpeaking', value: 'on' },
      { type: 'interrupt', name: 'agentSpeaking', value: 'off' },
      { type: 'error', description: 'off', name: 'agentSpeaking', value: 'off' },
      { type: 'setup', callSid: CALL, accountSid: ACCOUNT, name: 'agentSpeaking', value: 'on' },
    ]) {
      expect(traceOfValue(frame), JSON.stringify(frame)).not.toHaveProperty('speaking');
    }
  });

  it('[T15] the value is read from the message’s own field alone: no getter, proxy or inherited value, and nothing of it runs', () => {
    let calls = 0;
    const trap = (): never => {
      calls += 1;
      throw new Error('trap');
    };
    const withValue = (descriptor: PropertyDescriptor): unknown =>
      Object.defineProperty({ name: 'agentSpeaking' }, 'value', {
        enumerable: true,
        ...descriptor,
      });
    const speaksLikeText = { toString: () => ((calls += 1), 'on'), valueOf: trap, toJSON: trap };
    const inherited = Object.assign(Object.create({ value: 'on' }) as object, {
      name: 'agentSpeaking',
    });
    const proxied = new Proxy(
      { on: 'on' },
      { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, ownKeys: trap, has: trap },
    );
    for (const fields of [
      withValue({ get: () => ((calls += 1), 'on') }),
      withValue({ get: trap }),
      withValue({ value: speaksLikeText }),
      withValue({ value: Object('on') as unknown }),
      withValue({ value: proxied }),
      withValue({ value: Symbol('on') }),
      withValue({ value: undefined }),
    ]) {
      const message = { type: 'info', fields } as unknown as RelayInbound;
      // The frame says otherwise, and is not what counts.
      const frame = JSON.stringify({ type: 'info', name: 'agentSpeaking', value: 'on' });
      expect(traceViewOf(frame, message)).toStrictEqual({
        relayType: 'info',
        name: 'agentSpeaking',
        speaking: 'other',
        fieldNames: ['name', 'type', 'value'],
        valueFieldNames: [],
      });
    }
    expect(calls).toBe(0);
    // Without fields that can be read there is no name, and so no word either.
    for (const fields of [
      new Proxy({ name: 'agentSpeaking', value: 'on' }, { get: trap, ownKeys: trap, has: trap }),
      inherited,
      null,
    ]) {
      const view = traceViewOf('{}', { type: 'info', fields } as unknown as RelayInbound);
      expect(view).toStrictEqual({ relayType: 'info', fieldNames: [], valueFieldNames: [] });
    }
    expect(calls).toBe(0);
  });

  it('[T15] through the real logger a line holds one of the three words and never the value', () => {
    const capture = createLineCapture();
    const logger = createLogger({ destination: capture.destination });
    const words: string[] = [];
    for (const name of SPEAKING_EVENTS) {
      for (const value of ['on', 'off', ...OTHER_VALUES]) {
        const view = traceOfValue({ type: 'info', name, value });
        logger.info(
          { call: 'callhandle', event: 'relayMessage', ...view },
          'relay message received',
        );
        words.push(value === 'on' || value === 'off' ? value : 'other');
      }
    }
    const records = recordsOf(capture);
    expect(records.map((record) => record.speaking)).toEqual(words);
    for (const record of records) {
      // Beyond the word, a line about a value is the same whatever the value says.
      expect(record).toStrictEqual({
        call: 'callhandle',
        event: 'relayMessage',
        relayType: 'info',
        name: record.name,
        speaking: record.speaking,
        fieldNames: ['name', 'type', 'value'],
        valueFieldNames: expect.any(Array) as unknown,
        msg: 'relay message received',
      });
      expect(['on', 'off', 'other']).toContain(record.speaking);
    }
    const text = capture.textWithoutLoggerNumbers();
    for (const value of ['Marker', 'ON', 'Off', 'onoff', 'true', '4815', '[redacted]']) {
      expect(text, value).not.toContain(value);
    }
    expect(text).not.toMatch(KEYPAD_CHARACTER);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What a prompt was
 * ------------------------------------------------------------------------------------------ */

/** The words of the prompts below: none of them, nor any part of them, may reach a line. */
const PROMPT_WORDS = 'Markerspeech my code is 4815';

/** A frame of a prompt as the platform sends it. */
const promptFrame = (last: unknown, turnState?: unknown): string =>
  JSON.stringify({ type: 'prompt', voicePrompt: PROMPT_WORDS, lang: 'en-IN', last, turnState });

/** A parsed prompt made by hand, with whatever the test puts in it. */
const promptMessage = (fields: Record<string, unknown>): RelayInbound =>
  ({ type: 'prompt', text: PROMPT_WORDS, language: 'en-IN', ...fields }) as unknown as RelayInbound;

/** A prompt made by hand that has a getter under this name. */
function promptWithGetter(name: string, get: () => unknown): RelayInbound {
  const message = { type: 'prompt', text: PROMPT_WORDS, language: null };
  return Object.defineProperty(message, name, { enumerable: true, get }) as unknown as RelayInbound;
}

describe('[F08][T15] what a prompt was, in the trace view and on its line', () => {
  it('[F08] says in two fixed words whether it was final and where in the turn it stands', () => {
    const cases: [final: boolean, state: string | undefined, part: string, word: string][] = [
      [false, 'start', 'unfinished', 'start'],
      [false, 'interim', 'unfinished', 'interim'],
      [true, 'end', 'final', 'end'],
      [true, 'start', 'final', 'start'],
      [false, 'end', 'unfinished', 'end'],
      [false, undefined, 'unfinished', 'none'],
      [true, undefined, 'final', 'none'],
    ];
    for (const [final, state, part, turnState] of cases) {
      const message = promptMessage({
        final,
        ...(state === undefined ? {} : { turnState: state }),
      });
      const view = traceViewOf(promptFrame(final, state), message);
      expect(view).toStrictEqual({
        relayType: 'prompt',
        part,
        turnState,
        fieldNames:
          state === undefined
            ? ['lang', 'last', 'type', 'voicePrompt']
            : ['lang', 'last', 'turnState', 'type', 'voicePrompt'],
      });
      expect(isFrozenView(view)).toBe(true);
      // The log view, which every other line about a message uses, says neither.
      expect(logViewOf(message)).toStrictEqual({ relayType: 'prompt' });
    }
  });

  it('[F08] every type of message has exactly its own keys, whatever else it holds', () => {
    const extra = { final: true, turnState: 'start', part: 'final' };
    const observed = { shape: { reportedType: 'prompt', fieldNames: ['last'] } };
    const speaking = { fields: { name: 'clientSpeaking', value: 'on', turnState: 'start' } };
    const cases: [message: Record<string, unknown>, keys: string[]][] = [
      [{ type: 'setup' }, ['relayType', 'fieldNames']],
      [{ type: 'prompt' }, ['relayType', 'part', 'turnState', 'fieldNames']],
      [{ type: 'dtmf', digit: '5' }, ['relayType', 'fieldNames']],
      [{ type: 'interrupt' }, ['relayType', 'fieldNames']],
      [{ type: 'error' }, ['relayType', 'fieldNames']],
      [{ type: 'observed', ...observed }, ['relayType', 'reportedType', 'fieldNames']],
      [{ type: 'info', fields: {} }, ['relayType', 'fieldNames', 'valueFieldNames']],
      [
        { type: 'info', ...speaking },
        ['relayType', 'name', 'speaking', 'fieldNames', 'valueFieldNames'],
      ],
      [{ type: 'Markertype' }, ['relayType', 'fieldNames']],
    ];
    for (const [message, keys] of cases) {
      const held = { ...message, ...extra } as unknown as RelayInbound;
      const view = traceViewOf(promptFrame(true, 'start'), held);
      expect(Object.keys(view), String(message.type)).toEqual(keys);
    }
  });

  it('[T15] any other value of a message made by hand gives a fixed word, runs nothing of it and never throws', () => {
    let calls = 0;
    const trap = (): never => {
      calls += 1;
      throw new Error('trap');
    };
    const speaksLikeText = { toString: trap, valueOf: trap, toJSON: trap };
    const proxied = new Proxy(
      {},
      { get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, ownKeys: trap, has: trap },
    );
    const others: unknown[] = [
      '4815',
      4815,
      'Markervalue',
      'START',
      ' start',
      'start\n',
      `st${chars(0x200b)}art`,
      'true',
      'final',
      'none',
      '',
      1,
      null,
      undefined,
      ['start'],
      { start: true },
      Object('start') as unknown,
      Object(true) as unknown,
      Symbol('start'),
      speaksLikeText,
      proxied,
    ];
    const frame = promptFrame(true, 'start');
    const wordsFor = (message: RelayInbound): unknown[] => {
      let view: RelayTraceView | undefined;
      expect(() => {
        view = traceViewOf(frame, message);
      }).not.toThrow();
      expect(view?.fieldNames).toEqual(['lang', 'last', 'turnState', 'type', 'voicePrompt']);
      return [view?.part, view?.turnState];
    };
    for (const value of others) {
      expect(wordsFor(promptMessage({ final: value, turnState: 'start' }))).toEqual([
        'unfinished',
        'start',
      ]);
      expect(wordsFor(promptMessage({ final: true, turnState: value }))).toEqual(['final', 'none']);
    }
    // A getter is never run, whether it throws or gives one of the words.
    for (const get of [trap, () => ((calls += 1), true), () => ((calls += 1), 'start')]) {
      for (const name of ['final', 'turnState']) {
        expect(wordsFor(promptWithGetter(name, get)), name).toEqual(['unfinished', 'none']);
      }
    }
    expect(calls).toBe(0);
  });

  it('[F08][T15] through the real logger the two words are written as they are, and nothing else of a prompt: not its words, their number, their length or its language', () => {
    const capture = createLineCapture();
    const logger = createLogger({ destination: capture.destination });
    const expected: string[][] = [];
    const write = (fields: Record<string, unknown>, part: string, turnState: string): void => {
      const view = traceViewOf(promptFrame(true), promptMessage(fields));
      logger.info({ call: 'callhandle', event: 'relayMessage', ...view }, 'relay message received');
      expected.push([part, turnState]);
    };
    for (const part of ['final', 'unfinished']) {
      for (const turnState of ['start', 'interim', 'end']) {
        write({ final: part === 'final', turnState }, part, turnState);
      }
      write({ final: part === 'final' }, part, 'none');
    }
    // Words of any number and length, and values that are none of the known ones.
    for (const text of ['', 'yes', 'yes '.repeat(300), '4815162342']) {
      write({ text, final: true, turnState: 'end' }, 'final', 'end');
    }
    for (const value of ['4815', 4815, { code: '4815' }, 'Markervalue']) {
      write({ final: value, turnState: value }, 'unfinished', 'none');
    }
    expect(recordsOf(capture)).toStrictEqual(
      expected.map(([part, turnState]) => ({
        call: 'callhandle',
        event: 'relayMessage',
        relayType: 'prompt',
        part,
        turnState,
        fieldNames: ['lang', 'last', 'type', 'voicePrompt'],
        msg: 'relay message received',
      })),
    );
    const text = capture.textWithoutLoggerNumbers();
    for (const value of ['Marker', 'my code', 'yes', 'en-IN', '4815', '[redacted]']) {
      expect(text, value).not.toContain(value);
    }
    expect(text).not.toMatch(KEYPAD_CHARACTER);
  });
});
