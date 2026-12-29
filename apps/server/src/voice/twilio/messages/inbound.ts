import { CallSidSchema } from '@hear-my-cart/contracts';

import {
  DTMF_KEYS,
  RELAY_TOKEN_PARAMETER,
  RELAY_TURN_STATES,
  type DtmfKey,
  type RelayDtmf,
  type RelayInbound,
  type RelayInfo,
  type RelayInterrupt,
  type RelayObserved,
  type RelayPlatformError,
  type RelayPrompt,
  type RelaySetup,
  type RelayTurnState,
} from '../types.js';
import { EMPTY_SHAPE, isPlainObject, observedShapeOf, recordableFieldNames } from './observed.js';

/*
 * Strict reading of the platform's inbound relay messages. A message is one of the documented
 * types only when it has exactly the documented fields with exactly the documented value types.
 * Any other field, a missing field or a value of another type makes the whole message an
 * observed event, which keeps field names only. One field alone is read more loosely, the turn
 * state of a prompt (`readPrompt`). Nothing is coerced. The wire field names stay in this file; the
 * application sees its own shapes from `types.ts`.
 */

type Check = (value: unknown) => boolean;

/** The fields one wire message may carry, and which of them it must carry. */
interface WireShape {
  readonly checks: ReadonlyMap<string, Check>;
  readonly required: readonly string[];
}

function wireShape(
  type: string,
  required: Readonly<Record<string, Check>>,
  optional: Readonly<Record<string, Check>>,
): WireShape {
  const isType: Check = (value) => value === type;
  return {
    checks: new Map([['type', isType], ...Object.entries(required), ...Object.entries(optional)]),
    required: ['type', ...Object.keys(required)],
  };
}

const isString: Check = (value) => typeof value === 'string';
const isNonEmptyString: Check = (value) => typeof value === 'string' && value.length > 0;
const isBoolean: Check = (value) => typeof value === 'boolean';

function isDtmfKey(value: unknown): value is DtmfKey {
  return typeof value === 'string' && (DTMF_KEYS as readonly string[]).includes(value);
}

const isCallSid: Check = (value) => CallSidSchema.safeParse(value).success;

const isReconnectAttempt: Check = (value) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 1;

const isDuration: Check = (value) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

function isTurnState(value: unknown): value is RelayTurnState {
  return typeof value === 'string' && (RELAY_TURN_STATES as readonly string[]).includes(value);
}

/** The one listed field whose value never makes a message observed: it is read apart from it. */
const isAnything: Check = () => true;

/** A plain object whose own values are all strings: the TwiML `<Parameter>` values. */
const isCustomParameters: Check = (value) =>
  isPlainObject(value) && Object.values(value).every((entry) => typeof entry === 'string');

const SETUP = wireShape(
  'setup',
  { callSid: isCallSid, accountSid: isNonEmptyString },
  {
    sessionId: isString,
    parentCallSid: isString,
    from: isString,
    to: isString,
    forwardedFrom: isString,
    callType: isString,
    callerName: isString,
    direction: isString,
    callStatus: isString,
    connectionType: isString,
    reconnectAttempt: isReconnectAttempt,
    customParameters: isCustomParameters,
  },
);

/**
 * Why a `setup` frame was not read as `setup`, by field name only. Each list holds names of 1 to
 * 40 ASCII letters, sorted, at most 32, frozen; a name of any other form is left out.
 */
export interface SetupMismatch {
  /** Top-level fields the setup message does not list. */
  readonly unlistedFields: readonly string[];
  /** Listed fields that are present with a value that fails their check. */
  readonly mistypedFields: readonly string[];
  /** Required fields that are absent. */
  readonly missingFields: readonly string[];
}

/** The value of an own data property. Runs no getter: an accessor reads as undefined. */
function ownData(value: object, name: string): unknown {
  return Object.getOwnPropertyDescriptor(value, name)?.value;
}

/**
 * The field names that kept a frame from being read as `setup`, or null when the frame is not a
 * JSON object whose own `type` is `setup`. It reads the same checks the parser uses, and returns
 * names only: never a value. Never throws.
 */
export function setupMismatchOf(frame: string): SetupMismatch | null {
  try {
    if (typeof frame !== 'string') return null;
    const message: unknown = JSON.parse(frame);
    if (!isPlainObject(message) || ownData(message, 'type') !== 'setup') return null;
    const unlisted: string[] = [];
    const mistyped: string[] = [];
    for (const name of Object.keys(message)) {
      const check = SETUP.checks.get(name);
      if (check === undefined) unlisted.push(name);
      else if (!check(ownData(message, name))) mistyped.push(name);
    }
    const missing = SETUP.required.filter((name) => !Object.hasOwn(message, name));
    return Object.freeze({
      unlistedFields: recordableFieldNames(unlisted),
      mistypedFields: recordableFieldNames(mistyped),
      missingFields: recordableFieldNames(missing),
    });
  } catch {
    return null;
  }
}

const PROMPT = wireShape(
  'prompt',
  { voicePrompt: isString, last: isBoolean },
  { lang: isString, turnState: isAnything },
);

const DTMF = wireShape('dtmf', { digit: isDtmfKey }, {});

const INTERRUPT = wireShape(
  'interrupt',
  {},
  { utteranceUntilInterrupt: isString, durationUntilInterruptMs: isDuration },
);

const ERROR = wireShape('error', {}, { description: isString });

/** True when `message` has exactly the fields of `shape`, each with a value of its type. */
function hasExactShape(message: Readonly<Record<string, unknown>>, shape: WireShape): boolean {
  for (const key of Object.keys(message)) {
    const check = shape.checks.get(key);
    if (check === undefined || !check(message[key])) return false;
  }
  return shape.required.every((name) => Object.hasOwn(message, name));
}

/** The value of an own field, or undefined. Never reads an inherited one. */
function own(message: Readonly<Record<string, unknown>>, name: string): unknown {
  return Object.hasOwn(message, name) ? message[name] : undefined;
}

function observed(value: unknown): RelayObserved {
  return Object.freeze({ type: 'observed', shape: observedShapeOf(value) });
}

function readSetup(message: Readonly<Record<string, unknown>>): RelaySetup | RelayObserved {
  if (!hasExactShape(message, SETUP)) return observed(message);
  const callSid = CallSidSchema.safeParse(own(message, 'callSid'));
  const accountSid = own(message, 'accountSid');
  if (!callSid.success || typeof accountSid !== 'string') return observed(message);
  // Only the relay token is kept from the custom parameters. The caller's number (`from`), the
  // dialled number, the forwarding number and the caller's name are not kept from this message:
  // the server takes the caller's number only from the signed incoming-call webhook
  // (`http/webhooks.ts`, `callerNumberOf`).
  const parameters = own(message, 'customParameters');
  const token = isPlainObject(parameters) ? own(parameters, RELAY_TOKEN_PARAMETER) : undefined;
  return Object.freeze({
    type: 'setup',
    callSid: callSid.data,
    accountSid,
    relayToken: typeof token === 'string' ? token : null,
  });
}

/**
 * The caller's words come with a turn state only when the platform is asked for one, and the words
 * count without it. So a state that is not one of the documented three, of whatever type, refuses no
 * message: the prompt is read as one without a state.
 */
function readPrompt(message: Readonly<Record<string, unknown>>): RelayPrompt | RelayObserved {
  if (!hasExactShape(message, PROMPT)) return observed(message);
  const text = own(message, 'voicePrompt');
  const final = own(message, 'last');
  const language = own(message, 'lang');
  const turnState = own(message, 'turnState');
  if (typeof text !== 'string' || typeof final !== 'boolean') return observed(message);
  return Object.freeze({
    type: 'prompt',
    text,
    final,
    language: typeof language === 'string' ? language : null,
    ...(isTurnState(turnState) ? { turnState } : {}),
  });
}

function readDtmf(message: Readonly<Record<string, unknown>>): RelayDtmf | RelayObserved {
  if (!hasExactShape(message, DTMF)) return observed(message);
  const digit = own(message, 'digit');
  if (!isDtmfKey(digit)) return observed(message);
  return Object.freeze({ type: 'dtmf', digit });
}

function readInterrupt(message: Readonly<Record<string, unknown>>): RelayInterrupt | RelayObserved {
  if (!hasExactShape(message, INTERRUPT)) return observed(message);
  const utterance = own(message, 'utteranceUntilInterrupt');
  const duration = own(message, 'durationUntilInterruptMs');
  return Object.freeze({
    type: 'interrupt',
    utteranceUntilInterrupt: typeof utterance === 'string' ? utterance : null,
    durationUntilInterruptMs: typeof duration === 'number' ? duration : null,
  });
}

/** Freezes a parsed JSON value and everything inside it. Iterative, so depth cannot overflow. */
function deepFreeze<Value>(root: Value): Value {
  const pending: unknown[] = [root];
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item !== 'object' || item === null || Object.isFrozen(item)) continue;
    Object.freeze(item);
    for (const child of Object.values(item)) pending.push(child);
  }
  return root;
}

/**
 * An info message keeps every field but `type`, values as received, in an object with no
 * prototype. Each field is defined as an own data property, so a field named `__proto__` stays a
 * field and changes no prototype.
 */
function readInfo(message: Readonly<Record<string, unknown>>): RelayInfo {
  const fields = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(message)) {
    if (key === 'type') continue;
    Object.defineProperty(fields, key, {
      value: deepFreeze(message[key]),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze({ type: 'info', fields: Object.freeze(fields) });
}

/** The platform's description is dropped: it can echo text the server sent. */
function readError(message: Readonly<Record<string, unknown>>): RelayPlatformError | RelayObserved {
  if (!hasExactShape(message, ERROR)) return observed(message);
  return Object.freeze({ type: 'error' });
}

function readMessage(frame: unknown): RelayInbound {
  if (typeof frame !== 'string') return observed(undefined);
  let message: unknown;
  try {
    message = JSON.parse(frame);
  } catch {
    return observed(undefined);
  }
  if (!isPlainObject(message)) return observed(message);
  // `observed` is the application's name for an unknown shape; on the wire it is just another
  // unknown type.
  switch (own(message, 'type')) {
    case 'setup':
      return readSetup(message);
    case 'prompt':
      return readPrompt(message);
    case 'dtmf':
      return readDtmf(message);
    case 'interrupt':
      return readInterrupt(message);
    case 'info':
      return readInfo(message);
    case 'error':
      return readError(message);
    default:
      return observed(message);
  }
}

/**
 * Reads one text frame into the application's shapes. Never throws: anything that is not a
 * documented message in its exact shape, including text that is not a JSON object, comes back as
 * `observed`, with field names only. Every result is frozen.
 */
export function parseInbound(frame: string): RelayInbound {
  try {
    return readMessage(frame);
  } catch {
    return Object.freeze({ type: 'observed', shape: EMPTY_SHAPE });
  }
}
