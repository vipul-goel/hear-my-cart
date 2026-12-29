import { describe, expect, it } from 'vitest';

import { DTMF_KEYS, RELAY_TOKEN_PARAMETER, type RelayInbound } from '../types.js';
import { relayMessages, setupMismatchOf, type SetupMismatch } from './index.js';

/*
 * Identifiers and tokens are built at run time; the only phone number used is the reserved test
 * number. Every value that must not survive parsing is a marker string that the tests look for.
 */

const CALL = 'CA' + 'a'.repeat(32);
const ACCOUNT = 'AC' + 'f'.repeat(32);
const RELAY_TOKEN = 'r'.repeat(43);
const TEST_NUMBER = '+15005550006';
const CALLER_NAME = 'Markercaller Name';

const parse = (value: unknown): RelayInbound => relayMessages.parseInbound(JSON.stringify(value));

/** True when `value` and every object inside it are frozen. */
function isDeepFrozen(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(isDeepFrozen);
}

function expectObserved(result: RelayInbound, label?: string): void {
  expect(result.type, label).toBe('observed');
  expect(isDeepFrozen(result), label).toBe(true);
}

const SETUP_DOCUMENTED = {
  type: 'setup',
  sessionId: 'VX' + '0'.repeat(32),
  accountSid: ACCOUNT,
  parentCallSid: '',
  callSid: CALL,
  from: TEST_NUMBER,
  to: TEST_NUMBER,
  forwardedFrom: TEST_NUMBER,
  callType: 'PSTN',
  callerName: CALLER_NAME,
  direction: 'inbound',
  callStatus: 'RINGING',
  customParameters: { [RELAY_TOKEN_PARAMETER]: RELAY_TOKEN, other: 'markerparam' },
};

const SETUP_MINIMAL = { type: 'setup', callSid: CALL, accountSid: ACCOUNT };

const SETUP_OPTIONAL: Readonly<Record<string, unknown>> = {
  sessionId: 'VX' + '0'.repeat(32),
  parentCallSid: '',
  from: TEST_NUMBER,
  to: '',
  forwardedFrom: TEST_NUMBER,
  callType: 'PSTN',
  callerName: '',
  direction: 'inbound',
  callStatus: 'RINGING',
  connectionType: 'reconnect',
  reconnectAttempt: 1,
  customParameters: {},
};

describe('[F08] the setup message', () => {
  it('[F08] reads the documented form into the call, the account and the relay token', () => {
    const result = parse(SETUP_DOCUMENTED);
    expect(result).toEqual({
      type: 'setup',
      callSid: CALL,
      accountSid: ACCOUNT,
      relayToken: RELAY_TOKEN,
    });
    expect(isDeepFrozen(result)).toBe(true);
  });

  it('[F08] reads the minimal form with no relay token as null', () => {
    expect(parse(SETUP_MINIMAL)).toEqual({
      type: 'setup',
      callSid: CALL,
      accountSid: ACCOUNT,
      relayToken: null,
    });
  });

  it('[F08] accepts each optional field alone, with an empty string where a string may be empty', () => {
    for (const [name, value] of Object.entries(SETUP_OPTIONAL)) {
      const result = parse({ ...SETUP_MINIMAL, [name]: value });
      expect(result.type, name).toBe('setup');
    }
    const reconnect = parse({
      ...SETUP_MINIMAL,
      connectionType: 'reconnect',
      reconnectAttempt: 3,
    });
    expect(reconnect.type).toBe('setup');
  });

  it('[F08] makes the whole message observed when an optional field has the wrong type', () => {
    const wrong: Readonly<Record<string, readonly unknown[]>> = {
      sessionId: [5, null, true, {}],
      parentCallSid: [5, null],
      from: [5, null, []],
      to: [false, null],
      forwardedFrom: [{}, null],
      callType: [1, null],
      callerName: [[], null],
      direction: [0, null],
      callStatus: [true, null],
      connectionType: [1, null],
      reconnectAttempt: [0, -1, 1.5, '1', true, null],
      customParameters: [null, [], 'x', 5, { [RELAY_TOKEN_PARAMETER]: 5 }, { other: {} }],
    };
    for (const [name, values] of Object.entries(wrong)) {
      for (const value of values) {
        expectObserved(
          parse({ ...SETUP_MINIMAL, [name]: value }),
          `${name} ${JSON.stringify(value)}`,
        );
      }
    }
  });

  it('[F08] refuses a missing, malformed or empty call or account', () => {
    const cases: unknown[] = [
      { type: 'setup', accountSid: ACCOUNT },
      { type: 'setup', callSid: CALL },
      { ...SETUP_MINIMAL, callSid: 'CA' + 'g'.repeat(32) },
      { ...SETUP_MINIMAL, callSid: 'ca' + 'a'.repeat(32) },
      { ...SETUP_MINIMAL, callSid: CALL.slice(0, -1) },
      { ...SETUP_MINIMAL, callSid: `${CALL} ` },
      { ...SETUP_MINIMAL, callSid: null },
      { ...SETUP_MINIMAL, callSid: 5 },
      { ...SETUP_MINIMAL, accountSid: '' },
      { ...SETUP_MINIMAL, accountSid: null },
      { ...SETUP_MINIMAL, accountSid: 5 },
    ];
    for (const value of cases) expectObserved(parse(value), JSON.stringify(value));
  });

  it('[F08] makes the whole message observed when it has one unlisted field', () => {
    const result = parse({ ...SETUP_DOCUMENTED, unlisted: 'markerextra' });
    expect(result).toEqual({
      type: 'observed',
      shape: {
        reportedType: 'setup',
        fieldNames: [
          'accountSid',
          'callSid',
          'callStatus',
          'callType',
          'callerName',
          'customParameters',
          'direction',
          'forwardedFrom',
          'from',
          'parentCallSid',
          'sessionId',
          'to',
          'type',
          'unlisted',
        ],
      },
    });
  });

  it('[F08] takes the relay token only from an own custom parameter of that exact name', () => {
    const token = (parameters: unknown): unknown => {
      const result = parse({ ...SETUP_MINIMAL, customParameters: parameters });
      return result.type === 'setup' ? result.relayToken : result.type;
    };
    expect(token({})).toBeNull();
    expect(token({ other: 'x' })).toBeNull();
    expect(token({ [RELAY_TOKEN_PARAMETER]: '' })).toBe('');
    expect(token({ [RELAY_TOKEN_PARAMETER.toLowerCase()]: RELAY_TOKEN })).toBeNull();
    expect(token({ [RELAY_TOKEN_PARAMETER]: RELAY_TOKEN })).toBe(RELAY_TOKEN);
    // A parameter named __proto__ is an own field like any other and changes nothing.
    const frame = `{"type":"setup","callSid":"${CALL}","accountSid":"${ACCOUNT}","customParameters":{"__proto__":"x"}}`;
    const result = relayMessages.parseInbound(frame);
    expect(result).toEqual({ type: 'setup', callSid: CALL, accountSid: ACCOUNT, relayToken: null });
    const nested = `{"type":"setup","callSid":"${CALL}","accountSid":"${ACCOUNT}","customParameters":{"__proto__":{"${RELAY_TOKEN_PARAMETER}":"x"}}}`;
    expectObserved(relayMessages.parseInbound(nested));
    expect(({} as Record<string, unknown>)[RELAY_TOKEN_PARAMETER]).toBeUndefined();
  });
});

describe('[T15] the setup message keeps no number, name or other call detail', () => {
  it('[T15] keeps only the type, the call, the account and the relay token', () => {
    const result = parse({ ...SETUP_DOCUMENTED, connectionType: 'initial' });
    expect(Object.keys(result)).toEqual(['type', 'callSid', 'accountSid', 'relayToken']);
    const text = JSON.stringify(result);
    for (const dropped of [
      TEST_NUMBER,
      '5005550006',
      CALLER_NAME,
      'Markercaller',
      'markerparam',
      SETUP_DOCUMENTED.sessionId,
      'PSTN',
      'RINGING',
      'inbound',
      'initial',
    ]) {
      expect(text).not.toContain(dropped);
    }
  });

  it('[T15] an observed setup keeps field names only, never the numbers or the name', () => {
    const result = parse({ ...SETUP_DOCUMENTED, extra: 'x' });
    const text = JSON.stringify(result);
    expect(result.type).toBe('observed');
    for (const dropped of [TEST_NUMBER, '5005550006', CALLER_NAME, CALL, ACCOUNT, RELAY_TOKEN]) {
      expect(text).not.toContain(dropped);
    }
  });
});

describe('[F08] the prompt message', () => {
  it('[F08] reads the documented form', () => {
    const result = parse({
      type: 'prompt',
      voicePrompt: 'Markerspeech',
      lang: 'en-US',
      last: true,
    });
    expect(result).toEqual({
      type: 'prompt',
      text: 'Markerspeech',
      final: true,
      language: 'en-US',
    });
    expect(isDeepFrozen(result)).toBe(true);
  });

  it('[F08] reads a partial prompt, an empty prompt and a prompt with no language', () => {
    expect(parse({ type: 'prompt', voicePrompt: '', last: false })).toEqual({
      type: 'prompt',
      text: '',
      final: false,
      language: null,
    });
    expect(parse({ type: 'prompt', voicePrompt: 'a', last: true, lang: '' })).toEqual({
      type: 'prompt',
      text: 'a',
      final: true,
      language: '',
    });
  });

  it('[F08] reads each documented turn state, on a prompt that is final and on one that is not', () => {
    for (const turnState of ['start', 'interim', 'end']) {
      for (const last of [true, false]) {
        const result = parse({ type: 'prompt', voicePrompt: 'a', last, turnState });
        expect(result).toEqual({
          type: 'prompt',
          text: 'a',
          final: last,
          language: null,
          turnState,
        });
        expect(isDeepFrozen(result)).toBe(true);
      }
    }
  });

  it('[F08] reads a prompt with any other turn state as the same prompt without one', () => {
    const values: unknown[] = [
      'END',
      'Start',
      ' start',
      'started',
      'other',
      '',
      1,
      0,
      true,
      false,
      null,
      [],
      ['start'],
      {},
      { turnState: 'start' },
    ];
    for (const turnState of values) {
      for (const last of [true, false]) {
        const base = { type: 'prompt', voicePrompt: 'a', lang: 'en-US', last };
        const result = parse({ ...base, turnState });
        const label = JSON.stringify(turnState);
        expect(result, label).toEqual(parse(base));
        expect(result.type, label).toBe('prompt');
        expect(Object.keys(result), label).toEqual(['type', 'text', 'final', 'language']);
        expect(isDeepFrozen(result), label).toBe(true);
      }
    }
  });

  it('[F08] a turn state makes no other field of the prompt less strict', () => {
    const base = { type: 'prompt', voicePrompt: 'a', last: false };
    for (const turnState of ['start', 'other', 1]) {
      for (const wrong of [{ voicePrompt: 5 }, { last: 'false' }, { lang: null }, { extra: 1 }]) {
        const value = { ...base, turnState, ...wrong };
        expectObserved(parse(value), JSON.stringify(value));
      }
      expectObserved(parse({ type: 'prompt', last: false, turnState }));
      expectObserved(parse({ type: 'prompt', voicePrompt: 'a', turnState }));
    }
  });

  it('[F08] makes the message observed for a wrong type, a missing field or an unlisted field', () => {
    const base = { type: 'prompt', voicePrompt: 'a', last: true };
    const cases: unknown[] = [
      { ...base, voicePrompt: 5 },
      { ...base, voicePrompt: null },
      { ...base, last: 'true' },
      { ...base, last: 1 },
      { ...base, last: null },
      { ...base, lang: 5 },
      { ...base, lang: null },
      { type: 'prompt', last: true },
      { type: 'prompt', voicePrompt: 'a' },
      { ...base, confidence: 1 },
    ];
    for (const value of cases) expectObserved(parse(value), JSON.stringify(value));
  });
});

describe('[F08] the dtmf message', () => {
  it('[F08] reads each of the twelve keys', () => {
    for (const digit of DTMF_KEYS) {
      const result = parse({ type: 'dtmf', digit });
      expect(result).toEqual({ type: 'dtmf', digit });
      expect(Object.isFrozen(result)).toBe(true);
    }
  });

  it('[F08] makes the message observed for any other digit value or type', () => {
    const values: unknown[] = [
      5,
      '55',
      '12',
      'A',
      'a',
      'w',
      ' 5',
      '5 ',
      '',
      '５',
      '٥',
      null,
      true,
      ['5'],
      { digit: '5' },
    ];
    for (const digit of values) {
      expectObserved(parse({ type: 'dtmf', digit }), JSON.stringify(digit));
    }
  });

  it('[F08] makes the message observed for a missing digit or an unlisted field', () => {
    expectObserved(parse({ type: 'dtmf' }));
    expectObserved(parse({ type: 'dtmf', Digit: '5' }));
    expectObserved(parse({ type: 'dtmf', digit: '5', duration: 1 }));
  });
});

describe('[F08] the interrupt message', () => {
  it('[F08] reads the documented form', () => {
    const result = parse({
      type: 'interrupt',
      utteranceUntilInterrupt: 'Markerspoken',
      durationUntilInterruptMs: 460,
    });
    expect(result).toEqual({
      type: 'interrupt',
      utteranceUntilInterrupt: 'Markerspoken',
      durationUntilInterruptMs: 460,
    });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('[F08] reads each field as null when it is absent', () => {
    expect(parse({ type: 'interrupt' })).toEqual({
      type: 'interrupt',
      utteranceUntilInterrupt: null,
      durationUntilInterruptMs: null,
    });
    expect(parse({ type: 'interrupt', utteranceUntilInterrupt: '' })).toEqual({
      type: 'interrupt',
      utteranceUntilInterrupt: '',
      durationUntilInterruptMs: null,
    });
    expect(parse({ type: 'interrupt', durationUntilInterruptMs: 0 })).toEqual({
      type: 'interrupt',
      utteranceUntilInterrupt: null,
      durationUntilInterruptMs: 0,
    });
    expect(parse({ type: 'interrupt', durationUntilInterruptMs: 12.5 })).toEqual({
      type: 'interrupt',
      utteranceUntilInterrupt: null,
      durationUntilInterruptMs: 12.5,
    });
  });

  it('[F08] makes the message observed for a wrong type or an unlisted field', () => {
    const cases: string[] = [
      '{"type":"interrupt","utteranceUntilInterrupt":5}',
      '{"type":"interrupt","utteranceUntilInterrupt":null}',
      '{"type":"interrupt","durationUntilInterruptMs":"460"}',
      '{"type":"interrupt","durationUntilInterruptMs":-1}',
      '{"type":"interrupt","durationUntilInterruptMs":null}',
      '{"type":"interrupt","durationUntilInterruptMs":1e400}',
      '{"type":"interrupt","durationUntilInterruptMs":true}',
      '{"type":"interrupt","reason":"x"}',
    ];
    for (const frame of cases) expectObserved(relayMessages.parseInbound(frame), frame);
  });
});

describe('[F08] the info message', () => {
  it('[F08] keeps the documented name and value as received', () => {
    const value = { session: { ttsLanguage: 'es-ES' } };
    const result = parse({ type: 'info', name: 'configUpdated', value });
    expect(result.type).toBe('info');
    if (result.type !== 'info') return;
    expect(result.fields).toEqual({ name: 'configUpdated', value });
    expect(Object.keys(result.fields)).toEqual(['name', 'value']);
    expect(isDeepFrozen(result)).toBe(true);
  });

  it('[F08] keeps any other fields, and none when only the type is given', () => {
    const only = parse({ type: 'info' });
    expect(only.type === 'info' && Object.keys(only.fields)).toEqual([]);
    const other = parse({
      type: 'info',
      name: 'clientSpeaking',
      value: 'on',
      extra: [1, { a: null }],
    });
    expect(other.type === 'info' && other.fields).toEqual({
      name: 'clientSpeaking',
      value: 'on',
      extra: [1, { a: null }],
    });
    expect(isDeepFrozen(other)).toBe(true);
  });

  it('[F08] keeps a field named __proto__ as a plain own field and changes no prototype', () => {
    const frame = '{"type":"info","__proto__":{"polluted":"yes"},"constructor":"c","toString":"t"}';
    const result = relayMessages.parseInbound(frame);
    expect(result.type).toBe('info');
    if (result.type !== 'info') return;
    expect(Object.getPrototypeOf(result.fields)).toBeNull();
    expect(Object.keys(result.fields)).toEqual(['__proto__', 'constructor', 'toString']);
    const descriptor = Object.getOwnPropertyDescriptor(result.fields, '__proto__');
    expect(descriptor?.value).toEqual({ polluted: 'yes' });
    expect(descriptor && 'get' in descriptor).toBe(false);
    expect(result.fields.polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.isFrozen(result.fields)).toBe(true);
  });

  it('[F08] never keeps the type among the fields', () => {
    const result = parse({ type: 'info', name: 'n' });
    expect(result.type === 'info' && Object.hasOwn(result.fields, 'type')).toBe(false);
  });
});

describe('[F08] the error message', () => {
  it('[F08] reads the documented form and a form with no description', () => {
    expect(parse({ type: 'error', description: 'Markerdescription' })).toEqual({ type: 'error' });
    expect(parse({ type: 'error' })).toEqual({ type: 'error' });
    expect(Object.isFrozen(parse({ type: 'error' }))).toBe(true);
  });

  it('[F08] makes the message observed for a wrong type or an unlisted field', () => {
    expectObserved(parse({ type: 'error', description: 5 }));
    expectObserved(parse({ type: 'error', description: null }));
    expectObserved(parse({ type: 'error', description: 'x', code: 1 }));
  });
});

describe('[T15] the error message keeps no description', () => {
  it('[T15] drops the description, which can echo text the server sent', () => {
    const result = parse({ type: 'error', description: 'Markerdescription echoing a token' });
    expect(Object.keys(result)).toEqual(['type']);
    expect(JSON.stringify(result)).not.toContain('Markerdescription');
  });
});

describe('[F08] unknown types', () => {
  it('[F08] reads an unknown, outbound or missing type as observed, with names only', () => {
    expect(parse({ type: 'observed', shape: 'x' })).toEqual({
      type: 'observed',
      shape: { reportedType: 'observed', fieldNames: ['shape', 'type'] },
    });
    expect(parse({ type: 'text', token: 'x', last: true })).toEqual({
      type: 'observed',
      shape: { reportedType: 'text', fieldNames: ['last', 'token', 'type'] },
    });
    expect(parse({ name: 'x' })).toEqual({
      type: 'observed',
      shape: { reportedType: null, fieldNames: ['name'] },
    });
    expect(parse({ type: 5 })).toEqual({
      type: 'observed',
      shape: { reportedType: null, fieldNames: ['type'] },
    });
    expect(parse({ type: 'DTMF', digit: '5' })).toEqual({
      type: 'observed',
      shape: { reportedType: 'DTMF', fieldNames: ['digit', 'type'] },
    });
  });
});

interface HostileFrame {
  readonly label: string;
  readonly frame: string;
  /** Values in the frame that must not appear in the result. */
  readonly values: readonly string[];
}

const DEPTH = 100_000;

const HOSTILE_FRAMES: readonly HostileFrame[] = [
  { label: 'empty', frame: '', values: [] },
  { label: 'blank', frame: '   ', values: [] },
  { label: 'not JSON', frame: 'markerplain text', values: ['markerplain'] },
  { label: 'cut JSON', frame: '{"type":"dtmf","digit":"5"', values: ['dtmf'] },
  { label: 'null', frame: 'null', values: [] },
  { label: 'number', frame: '5', values: [] },
  { label: 'string', frame: '"markerstring"', values: ['markerstring'] },
  { label: 'boolean', frame: 'true', values: [] },
  { label: 'empty array', frame: '[]', values: [] },
  {
    label: 'array of a message',
    frame: '[{"type":"dtmf","digit":"5"}]',
    values: ['dtmf', 'digit'],
  },
  { label: 'byte order mark', frame: '﻿{"type":"dtmf","digit":"5"}', values: ['dtmf'] },
  { label: 'deep arrays', frame: '['.repeat(DEPTH) + ']'.repeat(DEPTH), values: [] },
  {
    label: 'deep objects under an unknown type',
    frame: '{"type":"deep","a":' + '{"a":'.repeat(DEPTH) + '"markerdeep"' + '}'.repeat(DEPTH + 1),
    values: ['markerdeep'],
  },
  {
    label: 'a very long value',
    frame: JSON.stringify({ type: 'unknownthing', value: 'markerlong'.repeat(200_000) }),
    values: ['markerlong'],
  },
  {
    label: 'many fields',
    frame: JSON.stringify(
      Object.fromEntries(Array.from({ length: 5000 }, (_, index) => [`f${index}`, 'markermany'])),
    ),
    values: ['markermany'],
  },
  {
    label: 'a __proto__ field',
    frame: '{"type":"dtmf","digit":"5","__proto__":{"digit":"6","polluted":"markerproto"}}',
    values: ['markerproto', '__proto__'],
  },
  {
    label: 'constructor and toString fields',
    frame:
      '{"type":"prompt","voicePrompt":"markerctor","last":true,"constructor":{},"toString":"x"}',
    values: ['markerctor'],
  },
  {
    label: 'a lone surrogate, escaped',
    frame: '{"type":"\\ud800","markersur":"\\udc00"}',
    values: ['\ud800', '\udc00'],
  },
  {
    label: 'a lone surrogate, raw',
    frame: '{"type":"dtmf","digit":"\ud800"}',
    values: ['\ud800'],
  },
  {
    label: 'a type of digits',
    frame: '{"type":"5","digit":"5"}',
    values: [],
  },
  {
    label: 'a long type',
    frame: JSON.stringify({ type: 'a'.repeat(33) }),
    values: ['a'.repeat(33)],
  },
  {
    label: 'a type with markup',
    frame: '{"type":"<b>markermarkup</b>"}',
    values: ['markermarkup', '<b>'],
  },
  {
    label: 'keypad keys as field names',
    frame: '{"type":"dtmf","5":"5","*":"*","#":"#","digit5":"5"}',
    values: [],
  },
  {
    label: 'a field name of digits in another script',
    frame: '{"type":"dtmf","５":"٥"}',
    values: ['５', '٥'],
  },
];

describe('[T15] any other frame is observed and never throws', () => {
  it('[T15] reads every hostile frame as a frozen observed event holding no value', () => {
    for (const { label, frame, values } of HOSTILE_FRAMES) {
      let result: RelayInbound | undefined;
      expect(() => {
        result = relayMessages.parseInbound(frame);
      }, label).not.toThrow();
      if (result === undefined) throw new Error(label);
      expectObserved(result, label);
      const text = JSON.stringify(result);
      for (const value of values) expect(text, label).not.toContain(value);
      expect(text, label).not.toMatch(/[\p{Nd}*#]/u);
      expect(text.length, label).toBeLessThan(2000);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('[F08] never throws for a value that is not a string at all', () => {
    const parseUnknown = (frame: unknown): RelayInbound =>
      relayMessages.parseInbound(frame as string);
    for (const value of [undefined, null, 5, {}, [], Symbol('x')]) {
      expect(parseUnknown(value)).toEqual({
        type: 'observed',
        shape: { reportedType: null, fieldNames: [] },
      });
    }
  });

  it('[F08] reads deeply nested info values without overflowing and freezes them', () => {
    const frame = '{"type":"info","value":' + '['.repeat(DEPTH) + ']'.repeat(DEPTH) + '}';
    const result = relayMessages.parseInbound(frame);
    expect(result.type).toBe('info');
    if (result.type !== 'info') return;
    let level: unknown = result.fields.value;
    let depth = 0;
    while (Array.isArray(level) && level.length > 0) {
      expect(Object.isFrozen(level)).toBe(true);
      level = (level as unknown[])[0];
      depth += 1;
    }
    expect(depth).toBe(DEPTH - 1);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Why a setup was not read as setup
 * ------------------------------------------------------------------------------------------ */

const mismatchOf = (value: unknown): SetupMismatch | null => setupMismatchOf(JSON.stringify(value));

function mismatch(
  lists: Partial<Record<keyof SetupMismatch, readonly string[]>> = {},
): SetupMismatch {
  return { unlistedFields: [], mistypedFields: [], missingFields: [], ...lists };
}

function isFrozenMismatch(result: SetupMismatch | null): boolean {
  return (
    result !== null &&
    Object.isFrozen(result) &&
    Object.isFrozen(result.unlistedFields) &&
    Object.isFrozen(result.mistypedFields) &&
    Object.isFrozen(result.missingFields)
  );
}

describe('[F08] the field names that kept a setup from being read', () => {
  it('[F08] names unlisted, mistyped and missing fields, each list sorted, and agrees with the parser', () => {
    const cases: [string, unknown, SetupMismatch][] = [
      ['the documented form', SETUP_DOCUMENTED, mismatch()],
      ['the minimal form', SETUP_MINIMAL, mismatch()],
      [
        'one unlisted field',
        { ...SETUP_DOCUMENTED, surprise: 'markerextra' },
        mismatch({ unlistedFields: ['surprise'] }),
      ],
      [
        'two unlisted fields',
        { ...SETUP_MINIMAL, zeta: 1, alpha: { a: 1 } },
        mismatch({ unlistedFields: ['alpha', 'zeta'] }),
      ],
      ['no call', { type: 'setup', accountSid: ACCOUNT }, mismatch({ missingFields: ['callSid'] })],
      [
        'neither call nor account',
        { type: 'setup' },
        mismatch({ missingFields: ['accountSid', 'callSid'] }),
      ],
      [
        'a malformed call',
        { ...SETUP_MINIMAL, callSid: 'CA123' },
        mismatch({ mistypedFields: ['callSid'] }),
      ],
      [
        'a call that is a number',
        { ...SETUP_MINIMAL, callSid: 5 },
        mismatch({ mistypedFields: ['callSid'] }),
      ],
      [
        'an empty account',
        { ...SETUP_MINIMAL, accountSid: '' },
        mismatch({ mistypedFields: ['accountSid'] }),
      ],
      [
        'a number where a string is listed',
        { ...SETUP_DOCUMENTED, from: 5, callerName: null },
        mismatch({ mistypedFields: ['callerName', 'from'] }),
      ],
      [
        'a non-string custom parameter',
        { ...SETUP_MINIMAL, customParameters: { [RELAY_TOKEN_PARAMETER]: 5 } },
        mismatch({ mistypedFields: ['customParameters'] }),
      ],
      [
        'a reconnect attempt as text',
        { ...SETUP_MINIMAL, reconnectAttempt: '1' },
        mismatch({ mistypedFields: ['reconnectAttempt'] }),
      ],
      [
        'all three at once',
        { type: 'setup', callSid: 'CA1', direction: 5, extra: 'x' },
        mismatch({
          unlistedFields: ['extra'],
          mistypedFields: ['callSid', 'direction'],
          missingFields: ['accountSid'],
        }),
      ],
    ];
    for (const [label, value, expected] of cases) {
      const result = mismatchOf(value);
      expect(result, label).toEqual(expected);
      expect(isFrozenMismatch(result), label).toBe(true);
      // Every name here is recordable, so no names means the parser read a setup.
      const clean =
        expected.unlistedFields.length +
          expected.mistypedFields.length +
          expected.missingFields.length ===
        0;
      expect(parse(value).type, label).toBe(clean ? 'setup' : 'observed');
    }
  });

  it('[F08] is null for anything that is not a JSON object whose own type is setup', () => {
    const frames = [
      JSON.stringify({ type: 'prompt', voicePrompt: 'a', last: true }),
      JSON.stringify({ type: 'dtmf', digit: '1' }),
      JSON.stringify({ type: 'SETUP', callSid: CALL, accountSid: ACCOUNT }),
      JSON.stringify({ type: ['setup'], callSid: CALL }),
      JSON.stringify({ callSid: CALL, accountSid: ACCOUNT }),
      JSON.stringify([SETUP_MINIMAL]),
      '[]',
      'not json',
      '',
      'null',
      '"setup"',
      '{"type":"setup"',
    ];
    for (const frame of frames) expect(setupMismatchOf(frame), frame).toBeNull();
    const notText: unknown[] = [undefined, null, 5, {}, SETUP_MINIMAL, Symbol('x')];
    for (const value of notText) expect(setupMismatchOf(value as string)).toBeNull();
  });
});

describe('[T15] the setup mismatch holds names only and never throws', () => {
  it('[T15] leaves out names that are not 1 to 40 ASCII letters and keeps at most 32', () => {
    const odd = {
      ...SETUP_MINIMAL,
      f5: 1,
      'two words': 2,
      field_name: 3,
      ['a'.repeat(40)]: 4,
      ['b'.repeat(41)]: 5,
      '5': '5',
      '#': '#',
    };
    expect(mismatchOf(odd)).toEqual(mismatch({ unlistedFields: ['a'.repeat(40)] }));
    const many = Object.fromEntries(
      Array.from({ length: 40 }, (_, index) => [`extra${'x'.repeat(index)}`, index]),
    );
    const result = mismatchOf({ ...SETUP_MINIMAL, ...many });
    expect(result?.unlistedFields).toHaveLength(32);
    expect(result?.unlistedFields).toEqual([...(result?.unlistedFields ?? [])].sort());
  });

  it('[T15] leaves out a field named __proto__ and changes no prototype', () => {
    const frame = `{"type":"setup","callSid":"${CALL}","accountSid":"${ACCOUNT}","__proto__":{"polluted":"yes"}}`;
    expect(setupMismatchOf(frame)).toEqual(mismatch());
    // The parser refuses it all the same: the name is unlisted, only too odd to be recorded.
    expect(relayMessages.parseInbound(frame).type).toBe('observed');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('[T15] copies no value of the frame, and no keypad character', () => {
    const value = {
      ...SETUP_DOCUMENTED,
      callSid: 'CA4815',
      from: 4815162342,
      callerName: { first: CALLER_NAME },
      customParameters: { [RELAY_TOKEN_PARAMETER]: RELAY_TOKEN, digits: 4815 },
      markerfield: TEST_NUMBER,
    };
    const result = mismatchOf(value);
    expect(result).toEqual(
      mismatch({
        unlistedFields: ['markerfield'],
        mistypedFields: ['callSid', 'callerName', 'customParameters', 'from'],
      }),
    );
    const text = JSON.stringify(result);
    expect(text).not.toMatch(/[\p{Nd}*#]/u);
    for (const dropped of [
      CALL,
      ACCOUNT,
      RELAY_TOKEN,
      TEST_NUMBER,
      CALLER_NAME,
      'Markercaller',
      'PSTN',
    ]) {
      expect(text).not.toContain(dropped);
    }
  });

  it('[T15] reads deep and very large frames without throwing', () => {
    const deep =
      `{"type":"setup","callSid":"${CALL}","accountSid":"${ACCOUNT}","deep":` +
      '['.repeat(DEPTH) +
      ']'.repeat(DEPTH) +
      '}';
    expect(setupMismatchOf(deep)).toEqual(mismatch({ unlistedFields: ['deep'] }));
    const long = JSON.stringify({ ...SETUP_MINIMAL, callerName: 'markerlong'.repeat(200_000) });
    expect(setupMismatchOf(long)).toEqual(mismatch());
  });
});
