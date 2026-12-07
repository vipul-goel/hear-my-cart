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
 * The only form in which a relay message may be put into a log line. It is built from names
 * only: the message's type and, for an observed or info message, field names. No digit, text,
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
