import { createHash, createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { Secret } from '../../config/index.js';
import { createCallerKeyer } from './caller-key.js';
import { CALLER_NUMBER, OTHER_CALLER_NUMBER, PairingRig, SESSION_SECRET } from './test-support.js';

const HEX_LETTERS = 'abcdefghijklmnop';

/** Bytes written the way a caller key writes them: one letter for each hexadecimal digit. */
function asLetters(bytes: Uint8Array): string {
  let text = '';
  for (const byte of bytes) text += HEX_LETTERS.charAt(byte >> 4) + HEX_LETTERS.charAt(byte & 0x0f);
  return text;
}

describe('[T01] caller keys for the per-caller limit (EC-PAIR-26)', () => {
  const keyOf = createCallerKeyer(new Secret(SESSION_SECRET));

  it('[T01] the same number always gives the same key, and another number another key', () => {
    expect(keyOf(CALLER_NUMBER)).toBe(keyOf(CALLER_NUMBER));
    expect(createCallerKeyer(new Secret(SESSION_SECRET))(CALLER_NUMBER)).toBe(keyOf(CALLER_NUMBER));
    expect(keyOf(OTHER_CALLER_NUMBER)).not.toBe(keyOf(CALLER_NUMBER));
  });

  it('[T01] a key is 64 letters and no digit, so it never contains the number', () => {
    for (const number of [CALLER_NUMBER, OTHER_CALLER_NUMBER, '']) {
      const key = keyOf(number);
      expect(key).toMatch(/^[a-p]{64}$/);
      expect(key).not.toMatch(/[0-9]/);
      if (number !== '') expect(key).not.toContain(number);
    }
  });

  it('[T01] the key depends on the session secret', () => {
    const otherSecret = createCallerKeyer(new Secret('t'.repeat(48)));
    expect(otherSecret(CALLER_NUMBER)).not.toBe(keyOf(CALLER_NUMBER));
  });

  it('[T01] the key is kept apart from other uses of the secret: neither a plain hash of the number nor a keyed hash under the secret itself', () => {
    const key = keyOf(CALLER_NUMBER);
    const plain = createHash('sha256').update(CALLER_NUMBER).digest();
    const underSecret = createHmac('sha256', SESSION_SECRET).update(CALLER_NUMBER).digest();
    for (const other of [plain, underSecret]) {
      expect(key).not.toBe(asLetters(other));
      expect(key).not.toBe(other.toString('hex'));
      expect(key).not.toBe(other.toString('base64url'));
    }
  });

  it('[T01] the service keys a number under its own session secret, drawing nothing and logging nothing', () => {
    const rig = new PairingRig();
    expect(rig.pairing.callerKey(CALLER_NUMBER)).toBe(keyOf(CALLER_NUMBER));
    const otherRig = new PairingRig({ sessionSecret: 't'.repeat(48) });
    expect(otherRig.pairing.callerKey(CALLER_NUMBER)).not.toBe(keyOf(CALLER_NUMBER));
    expect(rig.random.draws()).toBe(0);
    expect(rig.capture.lines).toEqual([]);
  });
});
