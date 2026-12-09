import { describe, expect, it } from 'vitest';

import { ackOf, basketOf, errorOf, snapshotOf } from '../state/test-support.js';
import { parseServerMessage } from './messages.js';

describe('[F09] inbound socket messages', () => {
  it('[F09] a text message holding a valid server event is that event', () => {
    const snapshot = snapshotOf(basketOf());
    expect(parseServerMessage(JSON.stringify(snapshot))).toEqual(snapshot);
    const error = errorOf('internal');
    expect(parseServerMessage(JSON.stringify(error))).toEqual(error);
  });

  it('[F09] anything else is no event', () => {
    const messages: unknown[] = [
      new ArrayBuffer(8),
      new TextEncoder().encode(JSON.stringify(errorOf('internal'))),
      null,
      undefined,
      42,
      '',
      'not json',
      'null',
      '[]',
      '{"type":"Snapshot"}',
      '{"type":"Unknown"}',
      JSON.stringify({ ...ackOf('act-1'), extra: true }),
      '{"type":"Error","reason":"internal","__proto__":{"polluted":true}}',
    ];
    for (const message of messages) {
      expect(parseServerMessage(message), String(message)).toBeNull();
    }
    expect(Object.prototype).not.toHaveProperty('polluted');
  });
});
