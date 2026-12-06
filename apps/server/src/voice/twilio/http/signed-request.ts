import { SIGNATURE_HEADER } from '../types.js';

/*
 * The two parts of a webhook request that the signature check reads: the signature header and the
 * form fields. Anything unusual about either makes the request one that cannot validate.
 */

/** A request body that the form parser did not produce. */
export const NOT_A_FORM: unique symbol = Symbol('not a form');

/** The parts of a request the signature header is read from. A framework request has both. */
export interface RequestHeaders {
  /** The parsed headers, names in lower case. */
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** The underlying request, with its header list as received: name, value, name, value. */
  readonly raw: { readonly rawHeaders: readonly string[] };
}

/**
 * The signature header: its value, undefined when the request has none, or null when the request
 * repeats it. The raw header list is counted, because a repeated header is otherwise joined into
 * one value.
 */
export function readSignatureHeader(request: RequestHeaders): string | undefined | null {
  const raw = request.raw.rawHeaders;
  let occurrences = 0;
  for (let index = 0; index < raw.length; index += 2) {
    if (raw[index]?.toLowerCase() === SIGNATURE_HEADER) occurrences += 1;
  }
  if (occurrences > 1) return null;
  const value = request.headers[SIGNATURE_HEADER];
  if (Array.isArray(value)) return null;
  return value;
}

/**
 * The form fields of a webhook body, as a new frozen record: each field once, each value a
 * string. A request without a body has no fields. Null when the body is anything else: not a
 * parsed form, or a form that repeats a field.
 */
export function readFormFields(body: unknown): Readonly<Record<string, string>> | null {
  if (body === undefined || body === null) return Object.freeze({});
  if (typeof body !== 'object' || Array.isArray(body)) return null;
  const entries: [string, string][] = [];
  for (const [name, value] of Object.entries(body)) {
    if (typeof value !== 'string') return null;
    entries.push([name, value]);
  }
  // fromEntries defines each field as an own property, whatever its name.
  return Object.freeze(Object.fromEntries(entries));
}
