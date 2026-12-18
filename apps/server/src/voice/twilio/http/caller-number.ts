import type { CallerNumber } from '../types.js';

/*
 * The caller's number, as the incoming-call route reads it from the signed form fields. The
 * number is carried with the call for the pairing attempt limit and for nothing else: it is never
 * logged, spoken or sent on.
 */

/** The form field of the incoming-call webhook that names the caller. */
export const CALLER_FIELD = 'From';

/** A phone number in E.164 form: a plus sign, then 7 to 15 digits, the first not 0. */
const E164_NUMBER = /^\+[1-9][0-9]{6,14}$/;

/**
 * The caller's number from the signed form fields of an incoming-call webhook: the `From` field,
 * exactly as given, when it holds a phone number in E.164 form. A `From` field that holds no
 * phone number in E.164 form, or no `From` field at all, gives null: no number. Nothing is trimmed
 * or rewritten, so a value with a space or any other character in it is not a number. A call with
 * no number shares the pairing attempt limit for withheld numbers.
 */
export function callerNumberOf(fields: Readonly<Record<string, string>>): CallerNumber | null {
  const value = Object.hasOwn(fields, CALLER_FIELD) ? fields[CALLER_FIELD] : undefined;
  return value !== undefined && E164_NUMBER.test(value) ? (value as CallerNumber) : null;
}
