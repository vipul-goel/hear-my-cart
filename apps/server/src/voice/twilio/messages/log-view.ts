import {
  OUTBOUND_MESSAGE_TYPES,
  type ObservedShape,
  type OutboundRelayMessage,
  type RelayInbound,
} from '../types.js';
import {
  EMPTY_SHAPE,
  isPlainObject,
  isRecordableType,
  observedShapeOf,
  recordableFieldNames,
} from './observed.js';

/*
 * The only forms in which a relay message may be put into a log line. They are built from names
 * only: the message's type and field names. No digit, text,
 * token, language tag, identifier, URL, hint, count or length is ever copied. The key names are
 * ones the logger's redaction leaves alone and that the logger does not write itself.
 */

/** A relay message as it may be logged. */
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

/** The value of an own data property, or undefined. Runs no getter. */
function ownValue(value: unknown, name: string): unknown {
  return isPlainObject(value) ? Object.getOwnPropertyDescriptor(value, name)?.value : undefined;
}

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

/**
 * An inbound relay frame as it may be logged when it arrives: the application type of its parsed
 * message and the field names of the frame as received, so that a record of a call shows which
 * wire fields each message had. Names only, like RelayLogView.
 */
export interface RelayTraceView {
  /** The application type of the parsed message, by the rules of `logViewOf`. */
  readonly relayType: string;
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
 * The trace view of one inbound frame and the message it was parsed into, frozen. The frame is
 * read again here, for its names only: no value of any field is copied, `type` included (the
 * application type comes from the message). Runs no getter or proxy trap. Never throws.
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
    return Object.freeze({ relayType, fieldNames, valueFieldNames });
  }
  return Object.freeze({ relayType, fieldNames });
}
