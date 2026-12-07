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
import { logViewOf, relayMessages, type RelayLogView } from './index.js';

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
