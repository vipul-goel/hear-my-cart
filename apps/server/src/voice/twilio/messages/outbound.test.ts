import { describe, expect, it } from 'vitest';

import {
  CALLER_INPUT_KINDS,
  OUTBOUND_MESSAGE_TYPES,
  type OutboundMessageType,
  type OutboundRelayMessage,
} from '../types.js';
import { relayMessages } from './index.js';

/*
 * The builders are driven here with values their types forbid, so they are called through a
 * loosely typed view. A value that must never appear in a refusal is the marker `zzvaluezz`.
 */

type LooseBuilder = (fields?: unknown) => OutboundRelayMessage;
const build = relayMessages.outbound as unknown as Readonly<
  Record<OutboundMessageType, LooseBuilder>
>;
const serialize = (message: unknown): string =>
  relayMessages.serializeOutbound(message as OutboundRelayMessage);

const MARKER = 'zzvaluezz';
const SOURCE = 'https://example.com/audio/tone.mp3';

/** Calls `action`, expects a TypeError and checks that its message and stack hold no value. */
function refusal(action: () => unknown, ...forbidden: readonly string[]): TypeError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TypeError);
  const error = caught as TypeError;
  // Letters, spaces, commas and full stops only: no digit, URL, quote, bracket or other value.
  expect(error.message).toMatch(/^[A-Za-z ,.]+$/);
  expect(error.stack).toBe(`TypeError: ${error.message}`);
  for (const value of [MARKER, ...forbidden]) expect(error.message).not.toContain(value);
  return error;
}

interface BuilderCase {
  readonly type: OutboundMessageType;
  /** Every field, in the order the message writes them. */
  readonly full: Readonly<Record<string, unknown>>;
  readonly required: readonly string[];
  /** Wrong values per field. */
  readonly wrong: Readonly<Record<string, readonly unknown[]>>;
}

const LANGUAGE_SETTINGS = {
  code: 'en-IN',
  ttsProvider: 'ProviderA',
  voice: 'VoiceA',
  transcriptionProvider: 'ProviderB',
  speechModel: 'ModelB',
  hints: 'rupees,paise',
};

const SESSION_SETTINGS = {
  interruptible: 'dtmf',
  reportInputDuringAgentSpeech: 'any',
  dtmfDetection: true,
};

const CASES: readonly BuilderCase[] = [
  {
    type: 'text',
    full: { token: 'Hello', last: false, lang: 'en-IN', interruptible: true, preemptible: false },
    required: ['token', 'last'],
    wrong: {
      token: [5, true, {}, [], MARKER.length],
      last: ['true', 1, 0, MARKER],
      lang: ['', 5, true],
      interruptible: ['true', 1, 'any', MARKER],
      preemptible: ['false', 0, MARKER],
    },
  },
  {
    type: 'play',
    full: { source: SOURCE, loop: 2, interruptible: true, preemptible: false },
    required: ['source'],
    wrong: {
      source: [
        'http://example.com/audio/tone.mp3',
        'wss://example.com/audio/tone.mp3',
        'example.com/audio/tone.mp3',
        '/audio/tone.mp3',
        '',
        `${MARKER}`,
        5,
      ],
      loop: [0, -1, 1001, 1.5, '1', Number.NaN, Number.POSITIVE_INFINITY],
      interruptible: ['true', 1],
      preemptible: ['false', 0],
    },
  },
  {
    type: 'sendDigits',
    full: { digits: '12w#*' },
    required: ['digits'],
    wrong: { digits: ['', '12a', ' 1', '1 2', 'W', '１', '1-2', 12, MARKER] },
  },
  {
    type: 'language',
    full: { ttsLanguage: 'en-IN', transcriptionLanguage: 'hi-IN' },
    required: [],
    wrong: { ttsLanguage: ['', 5, true], transcriptionLanguage: ['', 5, {}] },
  },
  {
    type: 'config',
    full: { language: LANGUAGE_SETTINGS, session: SESSION_SETTINGS },
    required: [],
    wrong: {
      language: ['x', 5, true, [], [LANGUAGE_SETTINGS], { code: 'en-IN' }, {}],
      session: ['x', 5, [], {}, { interruptible: true }, { dtmfDetection: 'true' }],
    },
  },
  {
    type: 'hints',
    full: { hints: 'rupees,paise' },
    required: ['hints'],
    wrong: { hints: [5, true, [], ['rupees']] },
  },
  {
    type: 'end',
    full: { handoffData: '{"reason":"done"}' },
    required: [],
    wrong: { handoffData: [5, true, {}, []] },
  },
];

describe('[F08] every outbound message type has a builder', () => {
  it('[F08] the builders are exactly the outbound message types', () => {
    expect(Object.keys(relayMessages.outbound).sort()).toEqual([...OUTBOUND_MESSAGE_TYPES].sort());
    expect(CASES.map((entry) => entry.type)).toEqual([...OUTBOUND_MESSAGE_TYPES]);
    expect(Object.isFrozen(relayMessages)).toBe(true);
    expect(Object.isFrozen(relayMessages.outbound)).toBe(true);
  });
});

describe('[F08] each builder makes exactly the fields it was given', () => {
  it('[F08] builds the full form: type first, the listed order, a new frozen object', () => {
    for (const { type, full } of CASES) {
      const input = { ...full };
      const message = build[type](input);
      expect(message, type).toEqual({ type, ...full });
      expect(Object.keys(message), type).toEqual(['type', ...Object.keys(full)]);
      expect(Object.isFrozen(message), type).toBe(true);
      expect(message, type).not.toBe(input);
      expect(input, type).toEqual(full);
    }
  });

  it('[F08] writes the listed order whatever order the fields were given in', () => {
    for (const { type, full } of CASES) {
      const reversed = Object.fromEntries(Object.entries(full).reverse());
      expect(Object.keys(build[type](reversed)), type).toEqual(['type', ...Object.keys(full)]);
    }
  });

  it('[F08] leaves out each optional field that is absent or undefined', () => {
    for (const { type, full, required } of CASES) {
      for (const name of Object.keys(full)) {
        if (required.includes(name)) continue;
        const rest = Object.fromEntries(Object.entries(full).filter(([key]) => key !== name));
        if (Object.keys(rest).length === 0 && type !== 'end') continue;
        for (const fields of [rest, { ...rest, [name]: undefined }]) {
          const message = build[type](fields);
          expect(Object.hasOwn(message, name), `${type} ${name}`).toBe(false);
          expect(message, `${type} ${name}`).toEqual({ type, ...rest });
        }
      }
    }
  });

  it('[F08] refuses each missing required field', () => {
    for (const { type, full, required } of CASES) {
      for (const name of required) {
        const rest = Object.fromEntries(Object.entries(full).filter(([key]) => key !== name));
        const error = refusal(() => build[type](rest));
        expect(error.message, `${type} ${name}`).toContain(type);
        expect(error.message, `${type} ${name}`).toContain(`missing the field ${name}`);
        refusal(() => build[type]({ ...rest, [name]: undefined }));
      }
    }
  });

  it('[F08] refuses a wrong value and a null for every field, naming the field only', () => {
    for (const { type, full, wrong } of CASES) {
      for (const [name, values] of Object.entries(wrong)) {
        for (const value of [...values, null]) {
          const error = refusal(
            () => build[type]({ ...full, [name]: value }),
            ...(typeof value === 'string' && value.length > 0 ? [value] : []),
          );
          expect(error.message, `${type} ${name}`).toContain(name);
        }
      }
    }
  });

  it('[F08] refuses an unknown field, naming it only when it is made of ASCII letters', () => {
    for (const { type, full } of CASES) {
      const named = refusal(() => build[type]({ ...full, extra: MARKER }));
      expect(named.message).toContain('an unknown field named extra');
      expect(named.message).toContain(type);
      for (const key of [
        'x-1',
        'field5',
        '5',
        '*',
        '#',
        '',
        'https://example.com',
        'a'.repeat(41),
      ]) {
        const unnamed = refusal(() => build[type]({ ...full, [key]: MARKER }), key || MARKER);
        expect(unnamed.message).toContain('an unknown field.');
      }
      refusal(() => build[type]({ ...full, [Symbol('extra')]: MARKER }));
      // The type is not a field a builder takes.
      expect(refusal(() => build[type]({ ...full, type })).message).toContain('named type');
    }
  });

  it('[F08] refuses an argument that is not a plain object', () => {
    for (const { type, full } of CASES) {
      const values: unknown[] = [
        null,
        5,
        'x',
        true,
        [],
        [full],
        new Map(Object.entries(full)),
        Object.create(full) as object,
        new Proxy({ ...full }, {}),
      ];
      if (type !== 'end') values.push(undefined);
      for (const value of values) refusal(() => build[type](value));
    }
  });

  it('[F08] accepts an object with no prototype', () => {
    const fields = Object.assign(Object.create(null) as object, { hints: 'a' });
    expect(build.hints(fields)).toEqual({ type: 'hints', hints: 'a' });
  });

  it('[F08] refuses an accessor or hidden field without running it', () => {
    let calls = 0;
    for (const { type, full } of CASES) {
      const [name] = Object.keys(full);
      if (name === undefined) throw new Error(type);
      const accessor = { ...full };
      Object.defineProperty(accessor, name, {
        enumerable: true,
        get() {
          calls += 1;
          return full[name];
        },
      });
      refusal(() => build[type](accessor));
      const hidden = { ...full };
      Object.defineProperty(hidden, name, { enumerable: false, value: full[name] });
      refusal(() => build[type](hidden));
    }
    expect(calls).toBe(0);
  });
});

describe('[F08] message-specific rules', () => {
  it('[F08] text: a token may be empty', () => {
    expect(build.text({ token: '', last: true })).toEqual({ type: 'text', token: '', last: true });
  });

  it('[F08] play: loop runs from 1 to 1000 and the source must be an https URL', () => {
    expect(build.play({ source: SOURCE, loop: 1 })).toEqual({
      type: 'play',
      source: SOURCE,
      loop: 1,
    });
    expect(build.play({ source: SOURCE, loop: 1000 })).toEqual({
      type: 'play',
      source: SOURCE,
      loop: 1000,
    });
    expect(build.play({ source: 'HTTPS://example.com/a.mp3' }).type).toBe('play');
  });

  it('[F08] sendDigits: every keypad key and the wait character are accepted', () => {
    for (const digits of ['0', '9', '*', '#', 'w', '0123456789w#*']) {
      expect(build.sendDigits({ digits })).toEqual({ type: 'sendDigits', digits });
    }
  });

  it('[F08] language: either language alone is enough, neither is refused', () => {
    expect(build.language({ ttsLanguage: 'en-IN' })).toEqual({
      type: 'language',
      ttsLanguage: 'en-IN',
    });
    expect(build.language({ transcriptionLanguage: 'en-IN' })).toEqual({
      type: 'language',
      transcriptionLanguage: 'en-IN',
    });
    for (const fields of [{}, { ttsLanguage: undefined }]) {
      expect(refusal(() => build.language(fields)).message).toContain('at least one');
    }
    // The platform accepts hints and provider settings here; this server sends none of them.
    refusal(() => build.language({ transcriptionLanguage: 'en-IN', hints: 'a' }));
    refusal(() => build.language({ ttsLanguage: 'en-IN', voice: 'v' }));
  });

  it('[F08] config: either part alone is enough, and each part needs a setting', () => {
    expect(build.config({ session: { dtmfDetection: false } })).toEqual({
      type: 'config',
      session: { dtmfDetection: false },
    });
    expect(build.config({ language: { hints: '' } })).toEqual({
      type: 'config',
      language: { hints: '' },
    });
    for (const kind of CALLER_INPUT_KINDS) {
      expect(
        build.config({ session: { interruptible: kind, reportInputDuringAgentSpeech: kind } }),
      ).toEqual({
        type: 'config',
        session: { interruptible: kind, reportInputDuringAgentSpeech: kind },
      });
    }
    for (const fields of [
      {},
      { language: undefined, session: undefined },
      { language: {} },
      { language: { code: 'en-IN' } },
      { language: { code: 'en-IN', voice: undefined } },
      { session: {} },
      { session: { dtmfDetection: undefined } },
    ]) {
      expect(refusal(() => build.config(fields)).message).toContain('at least one');
    }
    for (const value of ['', 5]) {
      for (const name of Object.keys(LANGUAGE_SETTINGS)) {
        if (name === 'hints' && value === '') continue;
        refusal(() => build.config({ language: { hints: 'a', [name]: value } }));
      }
    }
    refusal(() => build.config({ session: { interruptible: 'all' } }));
    refusal(() => build.config({ session: { interruptible: 'ANY' } }));
  });

  it('[F08] config: unknown settings inside language or session are refused like top-level ones', () => {
    const language = refusal(() =>
      build.config({ language: { ...LANGUAGE_SETTINGS, speechTimeout: MARKER } }),
    );
    expect(language.message).toContain('an unknown field named speechTimeout');
    expect(language.message).toContain('language entry of the config message');
    const session = refusal(() =>
      build.config({ session: { ...SESSION_SETTINGS, ttsLanguage: MARKER } }),
    );
    expect(session.message).toContain('an unknown field named ttsLanguage');
    expect(session.message).toContain('session entry of the config message');
    refusal(() => build.config({ session: { ...SESSION_SETTINGS, partialPrompts: true } }));
    refusal(() => build.config({ session: { ...SESSION_SETTINGS, 'x-1': true } }));
    refusal(() => build.config({ language: { ...LANGUAGE_SETTINGS, [Symbol('x')]: 'a' } }));
    refusal(() => build.config({ session: null }));
    refusal(() => build.config({ language: Object.create(LANGUAGE_SETTINGS) as object }));
  });

  it('[F08] config: nested settings are new frozen objects in the listed order', () => {
    const language = Object.fromEntries(Object.entries(LANGUAGE_SETTINGS).reverse());
    const session = Object.fromEntries(Object.entries(SESSION_SETTINGS).reverse());
    const message = build.config({ session, language });
    expect(Object.keys(message)).toEqual(['type', 'language', 'session']);
    if (message.type !== 'config' || !message.language || !message.session) throw new Error();
    expect(Object.keys(message.language)).toEqual(Object.keys(LANGUAGE_SETTINGS));
    expect(Object.keys(message.session)).toEqual(Object.keys(SESSION_SETTINGS));
    expect(message.language).not.toBe(language);
    expect(message.session).not.toBe(session);
    expect(Object.isFrozen(message.language)).toBe(true);
    expect(Object.isFrozen(message.session)).toBe(true);
  });

  it('[F08] hints: an empty string clears the hints', () => {
    expect(build.hints({ hints: '' })).toEqual({ type: 'hints', hints: '' });
  });

  it('[F08] end: the fields may be omitted, empty or carry the handoff data', () => {
    expect(relayMessages.outbound.end()).toEqual({ type: 'end' });
    expect(Object.isFrozen(relayMessages.outbound.end())).toBe(true);
    expect(relayMessages.outbound.end({})).toEqual({ type: 'end' });
    expect(relayMessages.outbound.end({ handoffData: '' })).toEqual({
      type: 'end',
      handoffData: '',
    });
  });
});

describe('[F08] the serialiser checks every message again', () => {
  it('[F08] writes each built message so that it parses back to the same message', () => {
    for (const { type, full } of CASES) {
      const message = build[type](full);
      const frame = relayMessages.serializeOutbound(message);
      expect(JSON.parse(frame), type).toEqual(message);
      expect(frame, type).toBe(JSON.stringify(message));
    }
    const end = relayMessages.outbound.end();
    expect(JSON.parse(relayMessages.serializeOutbound(end))).toEqual(end);
  });

  it('[F08] writes a valid hand-made message in the listed order', () => {
    expect(serialize({ last: true, token: 'a', type: 'text' })).toBe(
      '{"type":"text","token":"a","last":true}',
    );
  });

  it('[F08] refuses a hand-made message with an extra, inherited, accessor or hidden field', () => {
    let calls = 0;
    for (const { type, full } of CASES) {
      const message = { type, ...full };
      refusal(() => serialize({ ...message, extra: MARKER }));
      refusal(() => serialize(Object.create(message) as object));
      const [name] = Object.keys(full);
      if (name === undefined) throw new Error(type);
      const accessor = { ...message };
      Object.defineProperty(accessor, name, {
        enumerable: true,
        get() {
          calls += 1;
          return full[name];
        },
      });
      refusal(() => serialize(accessor));
      const hidden = { ...message };
      Object.defineProperty(hidden, name, { enumerable: false, value: full[name] });
      refusal(() => serialize(hidden));
    }
    expect(calls).toBe(0);
  });

  it('[F08] refuses a hand-made message with a wrong value, by the same rules as the builders', () => {
    for (const { type, full, wrong } of CASES) {
      for (const [name, values] of Object.entries(wrong)) {
        for (const value of [...values, null]) {
          refusal(() => serialize({ type, ...full, [name]: value }));
        }
      }
    }
    refusal(() => serialize({ type: 'config', session: { dtmfDetection: true, extra: true } }));
    refusal(() => serialize({ type: 'language' }));
  });

  it('[F08] refuses a missing, unknown, inbound or hidden type and anything not a plain object', () => {
    const cases: unknown[] = [
      { hints: 'a' },
      { type: 'observed', hints: 'a' },
      { type: 'dtmf', digit: '5' },
      { type: 'Hints', hints: 'a' },
      { type: MARKER },
      { type: 5 },
      { type: null },
      null,
      undefined,
      'x',
      [],
      new Proxy({ type: 'hints', hints: 'a' }, {}),
    ];
    for (const value of cases) refusal(() => serialize(value));
    const hiddenType = { hints: 'a' };
    Object.defineProperty(hiddenType, 'type', { enumerable: false, value: 'hints' });
    refusal(() => serialize(hiddenType));
    let calls = 0;
    const accessorType = { hints: 'a' };
    Object.defineProperty(accessorType, 'type', {
      enumerable: true,
      get() {
        calls += 1;
        return 'hints';
      },
    });
    refusal(() => serialize(accessorType));
    expect(calls).toBe(0);
  });

  it('[F08] refuses a toJSON field, so a frame is never the given object rendering itself', () => {
    const given = { type: 'hints', hints: 'a', toJSON: () => ({ type: 'hints', hints: MARKER }) };
    refusal(() => serialize(given));
    const plain = { type: 'hints', hints: 'a' };
    expect(serialize(plain)).toBe('{"type":"hints","hints":"a"}');
  });
});
