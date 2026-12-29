import {
  OUTBOUND_MESSAGE_TYPES,
  RELAY_TURN_STATES,
  type ObservedShape,
  type OutboundRelayMessage,
  type RelayInbound,
  type RelayTurnState,
} from '../types.js';
import {
  EMPTY_SHAPE,
  isRecordableType,
  observedShapeOf,
  ownValue,
  recordableFieldNames,
} from './observed.js';
import { speakingWordOf, type SpeakingWord } from './speech-events.js';

/*
 * The only forms in which a relay message may be put into a log line. They are built from names:
 * the message's type and field names and, in the trace view of an `info` message only, the name
 * the event gives itself. That name is the one value ever copied, and only when it is a string of
 * 1 to MAX_INFO_NAME_LENGTH ASCII letters; any other name is left out. The trace view of a speaking
 * event also says whether its value is `on`, `off` or something else, in one of three fixed words of
 * this program: the value itself is not copied. In the same way the trace view of a prompt says in
 * two fixed words whether it was final and where in the caller's turn it stands. Beyond that, no
 * digit, text, token, language tag, identifier, URL, hint, count or length is ever copied. The key
 * names are ones the logger's redaction leaves alone and that the logger does not write itself.
 */

/** The longest `info` event name a trace view carries. */
export const MAX_INFO_NAME_LENGTH = 32;

/** An `info` event name a trace view may carry: 1 to MAX_INFO_NAME_LENGTH ASCII letters. */
const INFO_NAME = new RegExp(`^[A-Za-z]{1,${MAX_INFO_NAME_LENGTH}}$`);

/** A relay message as it may be logged. It never carries an `info` event's name. */
export interface RelayLogView {
  /** The application type of an inbound message, or the wire type of an outbound one. */
  readonly relayType: string;
  /** For an observed message: its reported type, by the rules of `observedShapeOf`. */
  readonly reportedType?: string | null;
  /** For an observed or info message: its field names, by the rules of `observedShapeOf`. */
  readonly fieldNames?: readonly string[];
}

/** The type names a view may carry. Any other value is logged as `unknown`. */
const LOGGABLE_TYPES: ReadonlySet<string> = new Set([
  'setup',
  'prompt',
  'dtmf',
  'interrupt',
  'info',
  'error',
  'observed',
  ...OUTBOUND_MESSAGE_TYPES,
]);

/**
 * An observed shape checked again by the same rules, so that a shape made by hand cannot carry
 * a value into a log line.
 */
function cleanShape(shape: unknown): ObservedShape {
  const names = ownValue(shape, 'fieldNames');
  const type = ownValue(shape, 'reportedType');
  if (!Array.isArray(names)) return EMPTY_SHAPE;
  return {
    reportedType: isRecordableType(type) ? type : null,
    fieldNames: recordableFieldNames(names),
  };
}

/** The log view of an inbound or outbound relay message, frozen. Never throws. */
export function logViewOf(message: RelayInbound | OutboundRelayMessage): RelayLogView {
  try {
    const type = ownValue(message, 'type');
    if (typeof type !== 'string' || !LOGGABLE_TYPES.has(type)) {
      return Object.freeze({ relayType: 'unknown' });
    }
    if (type === 'observed') {
      const shape = cleanShape(ownValue(message, 'shape'));
      return Object.freeze({
        relayType: type,
        reportedType: shape.reportedType,
        fieldNames: shape.fieldNames,
      });
    }
    if (type === 'info') {
      const fields = observedShapeOf(ownValue(message, 'fields'));
      return Object.freeze({ relayType: type, fieldNames: fields.fieldNames });
    }
    return Object.freeze({ relayType: type });
  } catch {
    return Object.freeze({ relayType: 'unknown' });
  }
}

/** The word a trace view holds for whether a prompt was the last of its utterance. */
export type PromptPart = 'final' | 'unfinished';

/** The word a trace view holds for where in the caller's turn a prompt stands. */
export type TurnStateWord = RelayTurnState | 'none';

/**
 * An inbound relay frame as it may be logged when it arrives: the application type of its parsed
 * message and the field names of the frame as received, so that a record of a call shows which
 * wire fields each message had, for an `info` message the event's own name, so that two events
 * with the same fields can be told apart, for a speaking event whether speech began or stopped,
 * and for a prompt whether it was final and where in the turn it stands. Names only, like
 * RelayLogView, plus that name and those fixed words.
 */
export interface RelayTraceView {
  /** The application type of the parsed message, by the rules of `logViewOf`. */
  readonly relayType: string;
  /**
   * For an `info` message only, and the one value a view carries: the name the event gives
   * itself, read as an own data property of the parsed message's own `fields`, when it is a
   * string of 1 to MAX_INFO_NAME_LENGTH (32) ASCII letters. For any other name, a name that is
   * not a string, or none, the key is absent. A `name` inside `value` is never read. The logger
   * writes a token longer than its loggable identifier length (31) as its redaction marker, so a
   * 32-letter name reaches a log line only as that marker.
   */
  readonly name?: string;
  /**
   * For an `info` message named `agentSpeaking` or `clientSpeaking` only: what its value says, in
   * one of three fixed words. `on` and `off` stand for exactly those two strings, `other` for any
   * other value and for none. The value is read as an own data property of the parsed message's
   * own `fields`, and never copied. For any other message the key is absent.
   */
  readonly speaking?: SpeakingWord;
  /**
   * For a `prompt` message only: `final` when the parsed message's own `final` is exactly true,
   * `unfinished` for anything else. For any other message the key is absent.
   */
  readonly part?: PromptPart;
  /**
   * For a `prompt` message only: where in the caller's turn it stands, when the parsed message's own
   * `turnState` is exactly one of the states the platform documents. `none` for any other value and
   * for none, and never that value. For any other message the key is absent.
   */
  readonly turnState?: TurnStateWord;
  /** For an observed message only: its reported type, by the rules of `logViewOf`. */
  readonly reportedType?: string | null;
  /**
   * The frame's own top-level field names, by the rules of `observedShapeOf`: the wire names
   * (`voicePrompt`, `digit`, ...), not the application's. Empty for a frame that is not a JSON
   * object.
   */
  readonly fieldNames: readonly string[];
  /**
   * For an info message only: the field names one level inside the frame's `value`, by the same
   * rules. Empty when `value` is absent or not a plain object.
   */
  readonly valueFieldNames?: readonly string[];
}

const NO_NAMES: readonly string[] = Object.freeze([]);

/** The frame text read as JSON, or undefined when it is not text or does not parse. */
function readFrame(frame: unknown): unknown {
  if (typeof frame !== 'string') return undefined;
  try {
    return JSON.parse(frame) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The name an `info` message gives itself, when a trace view may carry it: the message's own
 * `fields.name`, read from property descriptors so that no getter or proxy trap runs, when it is
 * a string of 1 to MAX_INFO_NAME_LENGTH ASCII letters. Undefined otherwise. Never throws.
 */
function infoNameOf(message: unknown): string | undefined {
  try {
    const name = ownValue(ownValue(message, 'fields'), 'name');
    return typeof name === 'string' && INFO_NAME.test(name) ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The word for the value of a speaking event, or undefined for any other message. Never throws. */
function speakingOf(message: RelayInbound): SpeakingWord | undefined {
  try {
    return speakingWordOf(message) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * The two words for a prompt. They are this program's own words, chosen by comparing the message's
 * own data properties with them, so nothing else a message holds there can be given back.
 */
function promptWordsOf(message: RelayInbound): {
  readonly part: PromptPart;
  readonly turnState: TurnStateWord;
} {
  const state = ownValue(message, 'turnState');
  return {
    part: ownValue(message, 'final') === true ? 'final' : 'unfinished',
    turnState: RELAY_TURN_STATES.find((known) => known === state) ?? 'none',
  };
}

/**
 * The trace view of one inbound frame and the message it was parsed into, frozen. The frame is
 * read again here, for its names only: no value of any of its fields is copied, `type` included
 * (the application type comes from the message). The one value a view may hold, an `info`
 * event's name, is read from the parsed message, by the rule of `RelayTraceView.name`, and so are
 * the word for a speaking event, by the rule of `RelayTraceView.speaking`, and the two for a
 * prompt, by those of `RelayTraceView.part` and `RelayTraceView.turnState`. Runs no getter or
 * proxy trap. Never throws.
 */
export function traceViewOf(frame: string, message: RelayInbound): RelayTraceView {
  let relayType = 'unknown';
  let reportedType: string | null = null;
  try {
    const view = logViewOf(message);
    relayType = view.relayType;
    reportedType = view.reportedType ?? null;
  } catch {
    // The defaults above stand.
  }
  let fieldNames = NO_NAMES;
  let valueFieldNames = NO_NAMES;
  try {
    const parsed = readFrame(frame);
    fieldNames = observedShapeOf(parsed).fieldNames;
    if (relayType === 'info') {
      valueFieldNames = observedShapeOf(ownValue(parsed, 'value')).fieldNames;
    }
  } catch {
    fieldNames = NO_NAMES;
    valueFieldNames = NO_NAMES;
  }
  if (relayType === 'observed') {
    return Object.freeze({ relayType, reportedType, fieldNames });
  }
  if (relayType === 'info') {
    const name = infoNameOf(message);
    const speaking = speakingOf(message);
    return Object.freeze({
      relayType,
      ...(name === undefined ? {} : { name }),
      ...(speaking === undefined ? {} : { speaking }),
      fieldNames,
      valueFieldNames,
    });
  }
  if (relayType === 'prompt') {
    return Object.freeze({ relayType, ...promptWordsOf(message), fieldNames });
  }
  return Object.freeze({ relayType, fieldNames });
}
