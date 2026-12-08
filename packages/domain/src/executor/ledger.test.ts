import { CommandIdSchema, type CommandId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { COMMAND_REJECTIONS } from '../commands/index.js';
import { createLedger, type LedgerRecord } from './index.js';

const id = (name: string): CommandId => CommandIdSchema.parse(`cmd-${name}`);

/** One record of each outcome. */
const OUTCOMES: readonly LedgerRecord[] = [
  { outcome: 'applied', revision: 7 },
  { outcome: 'rejected', rejection: 'lineChanged' },
  { outcome: 'unknown' },
];

describe('command ledger', () => {
  it('[T08] [T09] records each command ID once: applied with a revision, rejected with a reason, or unknown', () => {
    const ledger = createLedger();
    expect(ledger.get(id('applied'))).toBeNull();

    expect(ledger.record(id('applied'), { outcome: 'applied', revision: 3 })).toEqual({
      outcome: 'applied',
      revision: 3,
    });
    expect(
      ledger.record(id('rejected'), { outcome: 'rejected', rejection: 'lineRemoved' }),
    ).toEqual({ outcome: 'rejected', rejection: 'lineRemoved' });
    expect(ledger.record(id('unknown'), { outcome: 'unknown' })).toEqual({ outcome: 'unknown' });

    expect(ledger.get(id('applied'))).toEqual({ outcome: 'applied', revision: 3 });
    expect(ledger.get(id('rejected'))).toEqual({ outcome: 'rejected', rejection: 'lineRemoved' });
    expect(ledger.get(id('unknown'))).toEqual({ outcome: 'unknown' });
    expect(ledger.get(id('never'))).toBeNull();
  });

  it('[T08] [T09] a record is never overwritten: a later result for the ID returns the first unchanged', () => {
    for (const first of OUTCOMES) {
      for (const later of OUTCOMES) {
        const ledger = createLedger();
        const commandId = id('repeat');
        const recorded = ledger.record(commandId, first);
        expect(ledger.record(commandId, later)).toBe(recorded);
        expect(ledger.record(commandId, { outcome: 'applied', revision: 99 })).toBe(recorded);
        expect(ledger.get(commandId)).toBe(recorded);
        expect(ledger.get(commandId)).toEqual(first);
      }
    }
  });

  it('[T08] an unknown outcome stays unknown: no later applied or rejected result replaces it', () => {
    const ledger = createLedger();
    const lost = id('lost');
    ledger.record(lost, { outcome: 'unknown' });
    ledger.record(lost, { outcome: 'applied', revision: 4 });
    ledger.record(lost, { outcome: 'rejected', rejection: 'lineChanged' });
    expect(ledger.get(lost)).toEqual({ outcome: 'unknown' });
  });

  it('[T08] every command rejection can be recorded', () => {
    const ledger = createLedger();
    for (const rejection of COMMAND_REJECTIONS) {
      expect(ledger.record(id(rejection), { outcome: 'rejected', rejection })).toEqual({
        outcome: 'rejected',
        rejection,
      });
    }
  });

  it('[T08] a record is a frozen copy holding only the fields of its outcome', () => {
    const ledger = createLedger();
    const input = { outcome: 'applied', revision: 5, rejection: 'lineChanged', note: 'extra' };
    const recorded = ledger.record(id('copy'), input as unknown as LedgerRecord);
    expect(recorded).toStrictEqual({ outcome: 'applied', revision: 5 });
    expect(Object.isFrozen(recorded)).toBe(true);
    input.revision = 6;
    expect(ledger.get(id('copy'))).toStrictEqual({ outcome: 'applied', revision: 5 });

    const rejected = ledger.record(id('rejected'), {
      outcome: 'rejected',
      rejection: 'basketClosed',
      revision: 2,
    } as unknown as LedgerRecord);
    expect(rejected).toStrictEqual({ outcome: 'rejected', rejection: 'basketClosed' });
    const unknown = { outcome: 'unknown', revision: 1 } as unknown as LedgerRecord;
    expect(ledger.record(id('unknown'), unknown)).toStrictEqual({ outcome: 'unknown' });
  });

  it('[T08] anything but the three outcomes is refused with a TypeError and nothing is recorded', () => {
    const ledger = createLedger();
    const commandId = id('malformed');
    const malformed: unknown[] = [
      null,
      undefined,
      'applied',
      7,
      {},
      { outcome: 'applied' },
      { outcome: 'applied', revision: -1 },
      { outcome: 'applied', revision: 1.5 },
      { outcome: 'applied', revision: '3' },
      { outcome: 'applied', revision: Number.NaN },
      { outcome: 'applied', revision: Number.MAX_SAFE_INTEGER + 1 },
      { outcome: 'rejected' },
      { outcome: 'rejected', rejection: 'notScanning' },
      { outcome: 'rejected', rejection: 'notReady' },
      { outcome: 'rejected', rejection: 'registerRejected' },
      { outcome: 'rejected', rejection: 'staleVersion' },
      { outcome: 'pending' },
      { outcome: 'failed', reason: 'registerRejected' },
      { outcome: 'verified' },
    ];
    for (const value of malformed) {
      expect(() => ledger.record(commandId, value as LedgerRecord), JSON.stringify(value)).toThrow(
        TypeError,
      );
      expect(ledger.get(commandId)).toBeNull();
    }
    expect(ledger.record(commandId, { outcome: 'unknown' })).toEqual({ outcome: 'unknown' });
  });

  it('[T09] ledgers are independent of each other', () => {
    const first = createLedger();
    const second = createLedger();
    first.record(id('shared'), { outcome: 'applied', revision: 2 });
    expect(second.get(id('shared'))).toBeNull();
    second.record(id('shared'), { outcome: 'unknown' });
    expect(first.get(id('shared'))).toEqual({ outcome: 'applied', revision: 2 });
    expect(Object.isFrozen(first)).toBe(true);
  });
});
