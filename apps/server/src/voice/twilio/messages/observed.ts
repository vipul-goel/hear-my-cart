import { types } from 'node:util';

import type { ObservedShape } from '../types.js';

/*
 * The shape of a message with its values removed. It is the only form in which a message that is
 * not one of the documented shapes is ever recorded, so it keeps names only, and only names that
 * are short runs of ASCII letters. A digit, `*` or `#` can therefore never appear in a shape.
 */

/** The longest `type` kept as the reported type. */
export const MAX_REPORTED_TYPE_LENGTH = 32;
/** The longest field name kept. */
export const MAX_FIELD_NAME_LENGTH = 40;
/** The most field names kept, after sorting. */
export const MAX_FIELD_NAMES = 32;

const REPORTED_TYPE = new RegExp(`^[A-Za-z]{1,${MAX_REPORTED_TYPE_LENGTH}}$`);
const FIELD_NAME = new RegExp(`^[A-Za-z]{1,${MAX_FIELD_NAME_LENGTH}}$`);

/** The shape of anything that is not a plain object. */
export const EMPTY_SHAPE: ObservedShape = Object.freeze({
  reportedType: null,
  fieldNames: Object.freeze([]),
});

/**
 * True for an object whose prototype is `Object.prototype` or null, that is not an array and not
 * a proxy. Runs no code of the value's own: no getter, no trap.
 */
export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  if (types.isProxy(value) || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The value of an own data property of a plain object, or undefined. Runs no getter. */
export function ownValue(value: unknown, name: string): unknown {
  return isPlainObject(value) ? Object.getOwnPropertyDescriptor(value, name)?.value : undefined;
}

/** True when `name` may be recorded as a field name: 1 to 40 ASCII letters. */
export function isRecordableFieldName(name: unknown): name is string {
  return typeof name === 'string' && FIELD_NAME.test(name);
}

/** True when `value` may be recorded as a reported type: 1 to 32 ASCII letters. */
export function isRecordableType(value: unknown): value is string {
  return typeof value === 'string' && REPORTED_TYPE.test(value);
}

/** Plain code-unit order, the same on every platform and in every locale. */
function byCodeUnit(left: string, right: string): number {
  if (left < right) return -1;
  return left > right ? 1 : 0;
}

/** The recordable names among `names`, sorted, at most MAX_FIELD_NAMES of them, frozen. */
export function recordableFieldNames(names: readonly unknown[]): readonly string[] {
  return Object.freeze(
    names.filter(isRecordableFieldName).sort(byCodeUnit).slice(0, MAX_FIELD_NAMES),
  );
}

/**
 * The shape of any value, frozen: its own `type` when that is a short plain word, and its own
 * top-level field names that are short plain words, sorted. A value that is not a plain object
 * has an empty shape. No field's value is read except `type`, which is read from its property
 * descriptor so that no getter runs. Never throws.
 */
export function observedShapeOf(value: unknown): ObservedShape {
  try {
    if (!isPlainObject(value)) return EMPTY_SHAPE;
    // An accessor's descriptor has no `value`, so a getter named `type` reads as absent.
    const type: unknown = Object.getOwnPropertyDescriptor(value, 'type')?.value;
    const reportedType = isRecordableType(type) ? type : null;
    return Object.freeze({ reportedType, fieldNames: recordableFieldNames(Object.keys(value)) });
  } catch {
    return EMPTY_SHAPE;
  }
}
