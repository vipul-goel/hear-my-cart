import { describe, expect, it } from 'vitest';

import { NOT_A_FORM, readFormFields, readSignatureHeader } from './signed-request.js';

function request(rawHeaders: string[]) {
  const headers: Record<string, string | string[] | undefined> = {};
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = (rawHeaders[index] ?? '').toLowerCase();
    const value = rawHeaders[index + 1] ?? '';
    const previous = headers[name];
    headers[name] = typeof previous === 'string' ? `${previous}, ${value}` : value;
  }
  return { headers, raw: { rawHeaders } };
}

describe('[T15] reading the signature header', () => {
  it('[T15] returns the single header, or undefined when there is none', () => {
    expect(readSignatureHeader(request(['X-Twilio-Signature', 'abc=']))).toBe('abc=');
    expect(readSignatureHeader(request(['x-twilio-signature', '']))).toBe('');
    expect(readSignatureHeader(request(['host', 'example.com']))).toBeUndefined();
  });

  it('[T15] reports a repeated header, in any letter case, as repeated', () => {
    expect(
      readSignatureHeader(request(['X-Twilio-Signature', 'abc=', 'x-twilio-signature', 'abc='])),
    ).toBeNull();
    expect(
      readSignatureHeader(
        request(['x-twilio-signature', 'a', 'host', 'h', 'X-TWILIO-SIGNATURE', 'b']),
      ),
    ).toBeNull();
    expect(
      readSignatureHeader({
        headers: { 'x-twilio-signature': ['a', 'b'] },
        raw: { rawHeaders: [] },
      }),
    ).toBeNull();
  });
});

describe('[T15] reading the form fields', () => {
  it('[T15] copies a parsed form into a new frozen record of strings', () => {
    // The form parser returns an object without the usual prototype.
    const parsed: unknown = Object.setPrototypeOf({ AccountSid: 'a', CallSid: 'b' }, null);
    const fields = readFormFields(parsed);
    expect(fields).toEqual({ AccountSid: 'a', CallSid: 'b' });
    expect(fields).not.toBe(parsed);
    expect(Object.isFrozen(fields)).toBe(true);
  });

  it('[T15] keeps a field named like an object property as an ordinary field', () => {
    const parsed: unknown = Object.setPrototypeOf(
      Object.fromEntries([
        ['__proto__', 'x'],
        ['constructor', 'y'],
      ]),
      null,
    );
    const fields = readFormFields(parsed);
    expect(fields === null ? [] : Object.keys(fields).sort()).toEqual(['__proto__', 'constructor']);
    expect(fields === null ? null : Object.getPrototypeOf(fields)).toBe(Object.prototype);
  });

  it('[T15] treats a request without a body as a form with no fields', () => {
    expect(readFormFields(undefined)).toEqual({});
    expect(readFormFields(null)).toEqual({});
  });

  it('[T15] refuses a repeated field, a nested value and anything that is not a parsed form', () => {
    for (const body of [
      { CallSid: ['a', 'b'] },
      { CallSid: { nested: 'a' } },
      { CallSid: 1 },
      { CallSid: undefined },
      ['CallSid', 'a'],
      'CallSid=a',
      NOT_A_FORM,
      42,
    ]) {
      expect(readFormFields(body)).toBeNull();
    }
  });
});
