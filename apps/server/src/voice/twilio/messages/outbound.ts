import {
  CALLER_INPUT_KINDS,
  OUTBOUND_MESSAGE_TYPES,
  type ConfigMessage,
  type EndMessage,
  type HintsMessage,
  type LanguageMessage,
  type OutboundBuilders,
  type OutboundMessageType,
  type OutboundRelayMessage,
  type PlayMessage,
  type SendDigitsMessage,
  type TextMessage,
} from '../types.js';
import { isPlainObject } from './observed.js';

/*
 * Strict builders for every message the server sends on the relay socket. The platform rejects a
 * message with an unknown field, so each builder takes only the fields listed for its type, in
 * the order listed, and refuses everything else with a TypeError. The lists are the same as, or
 * narrower than, what the platform's message reference accepts.
 *
 * A refusal is a programming mistake, never caller input. Its message names the message type and
 * at most a field name made of ASCII letters: never a value. Its stack is cut to its name and
 * message, because stack frames carry file paths and line numbers, and an error that reaches a
 * log line must carry no digit.
 */

type Check = (value: unknown) => boolean;

interface ValueField {
  readonly name: string;
  readonly required: boolean;
  readonly check: Check;
}

interface ObjectField {
  readonly name: string;
  readonly required: false;
  readonly settings: ObjectSpec;
}

type FieldSpec = ValueField | ObjectField;

/** The fields of one message or nested settings object, in the order they are written. */
interface ObjectSpec {
  /** How a refusal names the object, such as `The text message`. */
  readonly label: string;
  readonly fields: readonly FieldSpec[];
  /** When given, at least one of these fields must be present. */
  readonly atLeastOne?: readonly string[];
}

const isString: Check = (value) => typeof value === 'string';
const isNonEmptyString: Check = (value) => typeof value === 'string' && value.length > 0;
const isBoolean: Check = (value) => typeof value === 'boolean';

const isLoopCount: Check = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1000;

/** An absolute `https:` URL. */
const isHttpsUrl: Check = (value) => {
  if (typeof value !== 'string') return false;
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

/** Keypad tones and waits: `0` to `9`, `w`, `#` and `*`, at least one. */
const DIGIT_SEQUENCE = /^[0-9w#*]+$/;
const isDigitSequence: Check = (value) => typeof value === 'string' && DIGIT_SEQUENCE.test(value);

const isCallerInputKind: Check = (value) =>
  typeof value === 'string' && (CALLER_INPUT_KINDS as readonly string[]).includes(value);

const required = (name: string, check: Check): ValueField => ({ name, required: true, check });
const optional = (name: string, check: Check): ValueField => ({ name, required: false, check });

const CONFIG_LANGUAGE: ObjectSpec = {
  label: 'The language entry of the config message',
  fields: [
    optional('code', isNonEmptyString),
    optional('ttsProvider', isNonEmptyString),
    optional('voice', isNonEmptyString),
    optional('transcriptionProvider', isNonEmptyString),
    optional('speechModel', isNonEmptyString),
    optional('hints', isString),
  ],
  atLeastOne: ['ttsProvider', 'voice', 'transcriptionProvider', 'speechModel', 'hints'],
};

const CONFIG_SESSION: ObjectSpec = {
  label: 'The session entry of the config message',
  fields: [
    optional('interruptible', isCallerInputKind),
    optional('reportInputDuringAgentSpeech', isCallerInputKind),
    optional('dtmfDetection', isBoolean),
  ],
  atLeastOne: ['interruptible', 'reportInputDuringAgentSpeech', 'dtmfDetection'],
};

const MESSAGES: Readonly<Record<OutboundMessageType, ObjectSpec>> = {
  text: {
    label: 'The text message',
    fields: [
      required('token', isString),
      required('last', isBoolean),
      optional('lang', isNonEmptyString),
      optional('interruptible', isBoolean),
      optional('preemptible', isBoolean),
    ],
  },
  play: {
    label: 'The play message',
    fields: [
      required('source', isHttpsUrl),
      optional('loop', isLoopCount),
      optional('interruptible', isBoolean),
      optional('preemptible', isBoolean),
    ],
  },
  sendDigits: {
    label: 'The sendDigits message',
    fields: [required('digits', isDigitSequence)],
  },
  language: {
    label: 'The language message',
    fields: [
      optional('ttsLanguage', isNonEmptyString),
      optional('transcriptionLanguage', isNonEmptyString),
    ],
    atLeastOne: ['ttsLanguage', 'transcriptionLanguage'],
  },
  config: {
    label: 'The config message',
    fields: [
      { name: 'language', required: false, settings: CONFIG_LANGUAGE },
      { name: 'session', required: false, settings: CONFIG_SESSION },
    ],
    atLeastOne: ['language', 'session'],
  },
  hints: {
    label: 'The hints message',
    fields: [required('hints', isString)],
  },
  end: {
    label: 'The end message',
    fields: [optional('handoffData', isString)],
  },
};

const NAMEABLE_FIELD = /^[A-Za-z]{1,40}$/;

/** Throws a TypeError whose stack holds only its name and message. */
function refuse(message: string): never {
  const error = new TypeError(message);
  Object.defineProperty(error, 'stack', {
    value: `TypeError: ${message}`,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  throw error;
}

/** How a refusal may name a key: by name when it is ASCII letters, otherwise not at all. */
function describeKey(key: string | symbol): string {
  return typeof key === 'string' && NAMEABLE_FIELD.test(key)
    ? `an unknown field named ${key}`
    : 'an unknown field';
}

/**
 * Reads `source` against `spec` into a new frozen object holding exactly the given fields, in the
 * order of the spec, after `leading` (the message type, for a whole message). `skip` names an own
 * field that the caller has already checked. Only own, enumerable data properties are read, so no
 * getter runs and nothing inherited is taken.
 */
function readObject(
  spec: ObjectSpec,
  source: unknown,
  leading: Readonly<Record<string, unknown>> = {},
  skip?: string,
): Readonly<Record<string, unknown>> {
  if (!isPlainObject(source)) refuse(`${spec.label} must be given as a plain object.`);
  const byName = new Map(spec.fields.map((field) => [field.name, field]));
  const values = new Map<string, unknown>();
  for (const key of Reflect.ownKeys(source)) {
    if (key === skip) continue;
    const field = typeof key === 'string' ? byName.get(key) : undefined;
    if (field === undefined) refuse(`${spec.label} has ${describeKey(key)}.`);
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    if (descriptor === undefined || !('value' in descriptor) || descriptor.enumerable !== true) {
      refuse(`${spec.label} must give the field ${field.name} as a plain value.`);
    }
    values.set(field.name, descriptor.value);
  }

  const out: Record<string, unknown> = { ...leading };
  for (const field of spec.fields) {
    const value = values.get(field.name);
    if (value === undefined) {
      if (field.required) refuse(`${spec.label} is missing the field ${field.name}.`);
      continue;
    }
    if ('settings' in field) {
      out[field.name] = readObject(field.settings, value);
    } else if (field.check(value)) {
      out[field.name] = value;
    } else {
      refuse(`${spec.label} has an invalid value for the field ${field.name}.`);
    }
  }
  if (spec.atLeastOne !== undefined && !spec.atLeastOne.some((name) => Object.hasOwn(out, name))) {
    refuse(`${spec.label} must give at least one of the fields ${spec.atLeastOne.join(', ')}.`);
  }
  return Object.freeze(out);
}

function isOutboundType(value: unknown): value is OutboundMessageType {
  return typeof value === 'string' && (OUTBOUND_MESSAGE_TYPES as readonly string[]).includes(value);
}

function buildMessage(type: OutboundMessageType, fields: unknown): OutboundRelayMessage {
  return readObject(MESSAGES[type], fields, { type }) as unknown as OutboundRelayMessage;
}

const builders: OutboundBuilders = {
  text: (fields) => buildMessage('text', fields) as TextMessage,
  play: (fields) => buildMessage('play', fields) as PlayMessage,
  sendDigits: (fields) => buildMessage('sendDigits', fields) as SendDigitsMessage,
  language: (fields) => buildMessage('language', fields) as LanguageMessage,
  config: (fields) => buildMessage('config', fields) as ConfigMessage,
  hints: (fields) => buildMessage('hints', fields) as HintsMessage,
  end: (fields) =>
    (fields === undefined
      ? Object.freeze({ type: 'end' })
      : buildMessage('end', fields)) as EndMessage,
};

/** One builder per outbound message type. Each returns a new frozen message. */
export const outboundBuilders: OutboundBuilders = Object.freeze(builders);

/**
 * The text frame for a message. The message is checked again by its `type` with the builder's
 * rules and rebuilt, and the rebuilt copy is what is written: a hand-made object with an extra,
 * inherited or accessor field never gets through.
 */
export function serializeOutbound(message: OutboundRelayMessage): string {
  if (!isPlainObject(message)) refuse('An outbound message must be a plain object.');
  const type = Object.getOwnPropertyDescriptor(message, 'type');
  if (type === undefined || type.enumerable !== true || !isOutboundType(type.value)) {
    refuse('An outbound message must have a known type.');
  }
  return JSON.stringify(readObject(MESSAGES[type.value], message, { type: type.value }, 'type'));
}
