import { createHmac, createSecretKey, hkdfSync } from 'node:crypto';

import type { Secret } from '../../config/index.js';
import type { CallerKey } from '../ports.js';

/**
 * Names this one use of the session secret. The hashing key is derived from the secret with this
 * label (HKDF with SHA-256), so it serves nothing else, and no other use of the secret can make or
 * check a caller key.
 */
const CALLER_KEY_LABEL = 'pairing rate limit: caller number key, version 1';

/** The length of the derived hashing key, in bytes. */
const HASHING_KEY_BYTES = 32;

/** One letter for each hexadecimal digit, so that a caller key holds letters only. */
const HEX_LETTERS = 'abcdefghijklmnop';

/** Turns a caller's number into its rate-limit key. */
export type CallerKeyer = (callerNumber: string) => CallerKey;

/**
 * The rate-limit key of a caller's number: a keyed hash (HMAC-SHA-256) of the number exactly as
 * given, under a key derived from the session secret for this use alone (docs/TRD.md section 6.7).
 *
 * The key is 64 lower-case letters. The same number gives the same key for as long as the secret
 * stays the same; the number cannot be read back from the key; and the key holds no digit, so it
 * never contains the number. Neither the number nor the key is ever logged.
 */
export function createCallerKeyer(sessionSecret: Secret): CallerKeyer {
  const hashingKey = createSecretKey(
    new Uint8Array(
      hkdfSync('sha256', sessionSecret.reveal(), '', CALLER_KEY_LABEL, HASHING_KEY_BYTES),
    ),
  );
  return (callerNumber) => {
    const digest = createHmac('sha256', hashingKey).update(callerNumber, 'utf8').digest();
    let key = '';
    for (const byte of digest) {
      key += HEX_LETTERS.charAt(byte >> 4) + HEX_LETTERS.charAt(byte & 0x0f);
    }
    return key as CallerKey;
  };
}
