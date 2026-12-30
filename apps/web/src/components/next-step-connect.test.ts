import type { BasketState, ServerEvent } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  COFFEE,
  CONNECTING,
  LOST,
  ackOf,
  after,
  basketOf,
  cardEvent,
  cardOf,
  lineOf,
  liveOnBasket,
  pairingOfferOf,
  pairingStateOf,
  received,
  snapshotOf,
} from '../state/test-support.js';
import { nextStep, type NextStep } from './next-step.js';

/*
 * The next step while the page connects again. The server sends the snapshot, the pairing state, a
 * pending caller and each open card one after another, and the page can be drawn after each of them.
 */

const basketIn = (state: BasketState) =>
  basketOf({ revision: 3, state, lines: [lineOf(COFFEE, 'line-coffee', 2, 2)] });

const OPEN_CARD = cardOf('req-a', 2, { status: 'DELIVERED' });
const CARD_STEP: NextStep = {
  control: 'card',
  requestId: OPEN_CARD.requestId,
  action: 'ApplyRequest',
};

/** What stands on the lane before the loss and is sent again after it, and the step it leads to. */
const STANDING: readonly (readonly [string, readonly ServerEvent[], NextStep])[] = [
  [
    'an open request while a call is linked',
    [pairingStateOf(0, 'linked'), cardEvent(OPEN_CARD)],
    CARD_STEP,
  ],
  [
    'an open request after the call ended',
    [pairingStateOf(0, 'idle'), cardEvent(OPEN_CARD)],
    CARD_STEP,
  ],
  [
    'a pending caller',
    [pairingStateOf(0, 'confirmed'), pairingOfferOf(0)],
    { control: 'acceptCaller' },
  ],
];

describe.each(['READY', 'SCANNING'] as const)('the next step on a %s basket', (state) => {
  it.each(STANDING)(
    '[F09] %s: after a reconnect there is none until the first Ack',
    (_name, events, step) => {
      const snapshot = snapshotOf(basketIn(state));
      const sentAgain = events.map((event) => received(event));
      const before = after(
        liveOnBasket(basketIn(state)),
        ...sentAgain,
        received(ackOf('heartbeat-1')),
      );
      expect(nextStep(before.view), 'before the loss').toEqual(step);

      let now = after(before, LOST, CONNECTING);
      for (const event of [snapshot, ...events]) {
        now = after(now, received(event));
        expect(now.view.phase).toBe('live');
        expect(nextStep(now.view), event.type).toBeNull();
      }
      expect(nextStep(after(now, received(ackOf('heartbeat-2'))).view)).toEqual(step);
    },
  );
});
