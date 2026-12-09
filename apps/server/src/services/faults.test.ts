import { LaneLabelSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { createFaultSwitch } from './faults.js';

const laneA = LaneLabelSchema.parse('Lane 7Q');
const laneB = LaneLabelSchema.parse('Lane 3K');

describe('[T08] fault switch', () => {
  it('[T08] every lane starts with no commit fault and no receipt fault', () => {
    const faults = createFaultSwitch();
    expect(faults.commitFault(laneA)).toEqual({ kind: 'none' });
    expect(faults.receiptFault(laneA)).toEqual({ kind: 'none' });
  });

  it('[T08] a fault stays set for its lane until it is changed, and no other lane sees it', () => {
    const faults = createFaultSwitch();
    faults.setCommitFault(laneA, { kind: 'delay', delayMs: 12_000 });
    faults.setReceiptFault(laneA, { kind: 'drop' });
    expect(faults.commitFault(laneA)).toEqual({ kind: 'delay', delayMs: 12_000 });
    expect(faults.commitFault(laneA)).toEqual({ kind: 'delay', delayMs: 12_000 });
    expect(faults.receiptFault(laneA)).toEqual({ kind: 'drop' });
    expect(faults.commitFault(laneB)).toEqual({ kind: 'none' });
    expect(faults.receiptFault(laneB)).toEqual({ kind: 'none' });

    faults.setCommitFault(laneA, { kind: 'reject', rejection: 'lineChanged' });
    expect(faults.commitFault(laneA)).toEqual({ kind: 'reject', rejection: 'lineChanged' });
  });

  it('[T08] clearing a lane sets both of its faults back to none', () => {
    const faults = createFaultSwitch();
    faults.setCommitFault(laneA, { kind: 'appliedUnconfirmed' });
    faults.setReceiptFault(laneA, { kind: 'delay', delayMs: 6000 });
    faults.setCommitFault(laneB, { kind: 'lost' });
    faults.clear(laneA);
    expect(faults.commitFault(laneA)).toEqual({ kind: 'none' });
    expect(faults.receiptFault(laneA)).toEqual({ kind: 'none' });
    expect(faults.commitFault(laneB)).toEqual({ kind: 'lost' });
  });

  it('[T08] a delay must be a whole number of milliseconds, zero or more', () => {
    const faults = createFaultSwitch();
    for (const delayMs of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => faults.setCommitFault(laneA, { kind: 'delay', delayMs })).toThrow(RangeError);
      expect(() => faults.setReceiptFault(laneA, { kind: 'delay', delayMs })).toThrow(RangeError);
    }
    expect(faults.commitFault(laneA)).toEqual({ kind: 'none' });
    expect(faults.receiptFault(laneA)).toEqual({ kind: 'none' });
    faults.setReceiptFault(laneA, { kind: 'delay', delayMs: 0 });
    expect(faults.receiptFault(laneA)).toEqual({ kind: 'delay', delayMs: 0 });
  });

  it('[T08] a fault is copied when set, so changing the object passed in changes nothing', () => {
    const faults = createFaultSwitch();
    const fault: { kind: 'delay'; delayMs: number } = { kind: 'delay', delayMs: 100 };
    faults.setCommitFault(laneA, fault);
    fault.delayMs = 5;
    expect(faults.commitFault(laneA)).toEqual({ kind: 'delay', delayMs: 100 });
    expect(Object.isFrozen(faults.commitFault(laneA))).toBe(true);
  });

  it('[T08] two switches share nothing', () => {
    const first = createFaultSwitch();
    const second = createFaultSwitch();
    first.setCommitFault(laneA, { kind: 'lost' });
    expect(second.commitFault(laneA)).toEqual({ kind: 'none' });
  });
});
