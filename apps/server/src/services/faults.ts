import type { LaneLabel } from '@hear-my-cart/contracts';
import { assertValidDelayMs } from '@hear-my-cart/domain/kernel';

import type { CommitFault, FaultSwitch, ReceiptFault } from './ports.js';

const NO_COMMIT_FAULT: CommitFault = Object.freeze({ kind: 'none' });
const NO_RECEIPT_FAULT: ReceiptFault = Object.freeze({ kind: 'none' });

/**
 * A fault switch for tests: one commit fault and one receipt fault per lane, `none` until set.
 * The register plugin creates one only outside production. All state lives in the returned object.
 */
export function createFaultSwitch(): FaultSwitch {
  const commits = new Map<LaneLabel, CommitFault>();
  const receipts = new Map<LaneLabel, ReceiptFault>();
  return Object.freeze({
    commitFault: (lane: LaneLabel) => commits.get(lane) ?? NO_COMMIT_FAULT,
    receiptFault: (lane: LaneLabel) => receipts.get(lane) ?? NO_RECEIPT_FAULT,
    setCommitFault(lane: LaneLabel, fault: CommitFault) {
      if (fault.kind === 'delay') assertValidDelayMs(fault.delayMs);
      commits.set(lane, Object.freeze({ ...fault }));
    },
    setReceiptFault(lane: LaneLabel, fault: ReceiptFault) {
      if (fault.kind === 'delay') assertValidDelayMs(fault.delayMs);
      receipts.set(lane, Object.freeze({ ...fault }));
    },
    clear(lane: LaneLabel) {
      commits.delete(lane);
      receipts.delete(lane);
    },
  });
}
