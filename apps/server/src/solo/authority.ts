import type { CommandResult, LaneLabel } from '@hear-my-cart/contracts';
import type { Snapshot } from '@hear-my-cart/domain/events';

import type { CashierCapability, RegisterCore } from '../services/ports.js';
import { SOLO_SCANS } from './scan-list.js';
import {
  SOLO_ACTION_TYPES,
  type SoloAction,
  type SoloAuthority,
  type SoloCapability,
} from './types.js';

const REFUSED: CommandResult = Object.freeze({ outcome: 'rejected', reason: 'notAllowed' });

const ACTION_TYPES: ReadonlySet<string> = new Set(SOLO_ACTION_TYPES);
const MAY_SCAN: ReadonlySet<string> = new Set(SOLO_SCANS);

/** One of the simulated cashier's actions, and for a scan one of its items. */
function isAllowed(asked: SoloAction): boolean {
  return ACTION_TYPES.has(asked.type) && (asked.type !== 'Scan' || MAY_SCAN.has(asked.sku));
}

/** The basket of a solo demo: of the solo mode, and of no lane. */
function isSolo({ basket }: Snapshot): boolean {
  return basket.mode === 'solo' && basket.lane === null;
}

/**
 * Issues the one capability of a demo, with the only way to use it (`SoloAuthority`). Every action
 * is checked again as it is asked: the capability must be the very object issued here, the action
 * one of `SOLO_ACTION_TYPES`, the item of a scan one of `SOLO_SCANS`, and the register's basket still
 * the solo basket it was issued for.
 *
 * `core` is the demo's own register, whole: the basket that is checked and the adapter that acts are
 * of one register. `key` is the name under which it holds the demo's one basket, which has no lane.
 * @throws Error when the register holds no solo basket: a staffed basket never gets one.
 */
export function grantSoloAuthority(core: RegisterCore, key: LaneLabel): SoloAuthority {
  const { store, cashier } = core;
  const first = store.current(key);
  if (first === null || !isSolo(first)) {
    throw new Error('Only the basket of a solo demo can have a simulated cashier.');
  }
  const { id: basketId, generation } = first.basket;

  // The one place a capability is made: its type names a key that nothing outside types.ts has.
  const capability = Object.freeze({
    kind: 'solo',
    scope: Object.freeze({ basketId, generation }),
  }) as SoloCapability;
  const atRegister: CashierCapability = Object.freeze({ kind: 'lane', lane: key });

  const standsNow = (): boolean => {
    const now = store.current(key);
    return (
      now !== null &&
      isSolo(now) &&
      now.basket.id === basketId &&
      now.basket.generation === generation
    );
  };

  return Object.freeze({
    capability,
    act(presented: SoloCapability, action: SoloAction): Promise<CommandResult> {
      // The adapter takes the action in its turn, so it gets a copy: what is done is what was checked.
      const asked: SoloAction = Object.freeze({ ...action });
      if (presented !== capability || !isAllowed(asked) || !standsNow()) {
        return Promise.resolve(REFUSED);
      }
      return cashier.act(atRegister, asked);
    },
  });
}
