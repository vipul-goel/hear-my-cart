/**
 * The register as the executor writes to it: one conditional write at a time, applied to the
 * basket of the command's generation as the store holds it at that moment.
 *
 * - The guards are the commands module's, checked against the basket inside the write, so a
 *   write that waited in the serial queue is judged against the basket it would change. A kept
 *   generation's basket is CLOSED, so a write to it is refused.
 * - An applied write is stored with its effects performed (its events and any announcement)
 *   before the port answers, and the answer carries the revision it produced.
 * - Every definite rejection is one of the domain's command rejections. A fault switch's
 *   rejection that is not one is reported as an unknown outcome, never as a rejection.
 * - The lane's commit fault is read once, when the write starts: `delay` waits on the scheduler,
 *   then writes; `reject` writes nothing and reports the rejection; `appliedUnconfirmed` writes,
 *   then reports an unknown outcome; `lost` writes nothing and reports an unknown outcome.
 * - A write whose generation the store no longer holds, because its lane closed, writes nothing
 *   and is refused `basketClosed`. A delayed write of a lane that closes ends at once that way.
 */
import { applyCommand, type RegisterCommand } from '@hear-my-cart/domain/commands';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import type { LedgerRecord, RegisterPort } from '@hear-my-cart/domain/executor';
import type { Scheduler } from '@hear-my-cart/domain/kernel';

import type { CommitFault, FaultSwitch } from '../ports.js';
import type { LaneEntry, StoreCore } from '../store/index.js';
import { isCommandRejection } from './results.js';

export interface RegisterPortDeps {
  readonly store: StoreCore;
  readonly catalog: Catalog;
  readonly scheduler: Scheduler;
  /** Null in production. */
  readonly faults: FaultSwitch | null;
}

const NO_FAULT: CommitFault = Object.freeze({ kind: 'none' });
const UNKNOWN_RECORD: LedgerRecord = Object.freeze({ outcome: 'unknown' });
const NOTHING_WRITTEN: LedgerRecord = Object.freeze({
  outcome: 'rejected',
  rejection: 'basketClosed',
});

export function createRegisterPort(deps: RegisterPortDeps): RegisterPort {
  const { store, catalog, scheduler, faults } = deps;

  /** Applies the command to its generation's basket as it is now. */
  function commit(command: RegisterCommand): LedgerRecord {
    const generation = store.basket(command.basketId);
    if (generation === null) return NOTHING_WRITTEN;
    const result = applyCommand(generation.basket, command, catalog, store.ctx());
    if (!result.ok) return Object.freeze({ outcome: 'rejected', rejection: result.error });
    const { basket, effects } = result.value;
    store.commitBasket(generation, basket, effects);
    return Object.freeze({ outcome: 'applied', revision: basket.revision });
  }

  /** Waits on the scheduler, or until the lane closes. */
  function wait(lane: LaneEntry, delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      let release = (): void => undefined;
      const handle = scheduler.schedule(delayMs, () => {
        release();
        resolve();
      });
      release = store.hold(lane, () => {
        handle.cancel();
        resolve();
      });
    });
  }

  const port: RegisterPort = {
    async write(command: RegisterCommand): Promise<LedgerRecord> {
      const generation = store.basket(command.basketId);
      if (generation === null) return NOTHING_WRITTEN;
      const fault = faults?.commitFault(generation.lane.label) ?? NO_FAULT;
      switch (fault.kind) {
        case 'none':
          return commit(command);
        case 'delay':
          await wait(generation.lane, fault.delayMs);
          return commit(command);
        case 'reject':
          return isCommandRejection(fault.rejection)
            ? Object.freeze({ outcome: 'rejected', rejection: fault.rejection })
            : UNKNOWN_RECORD;
        case 'appliedUnconfirmed':
          commit(command);
          return UNKNOWN_RECORD;
        case 'lost':
          return UNKNOWN_RECORD;
      }
    },
  };
  return Object.freeze(port);
}
