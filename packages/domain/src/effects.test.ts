import {
  BasketIdSchema,
  DraftIdSchema,
  LaneLabelSchema,
  PairingOfferIdSchema,
  RequestIdSchema,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { PAIRING_DEADLINES, REQUEST_DEADLINES, timerKey, type DomainTimer } from './effects.js';

const basketId = BasketIdSchema.parse('basket-one');
const otherBasketId = BasketIdSchema.parse('basket-two');
const requestId = RequestIdSchema.parse('req-one');
const otherRequestId = RequestIdSchema.parse('req-two');
const draftId = DraftIdSchema.parse('draft-one');
const offerId = PairingOfferIdSchema.parse('offer-one');
const otherOfferId = PairingOfferIdSchema.parse('offer-two');
const lane = LaneLabelSchema.parse('Lane A');
const otherLane = LaneLabelSchema.parse('Lane B');

function allTimers(): DomainTimer[] {
  const timers: DomainTimer[] = [];
  for (const scope of [
    { basketId, generation: 1 },
    { basketId, generation: 2 },
    { basketId: otherBasketId, generation: 1 },
  ]) {
    for (const id of [requestId, otherRequestId]) {
      for (const deadline of REQUEST_DEADLINES) {
        timers.push({ kind: 'request', deadline, requestId: id, ...scope });
      }
    }
    timers.push({ kind: 'draft', draftId, ...scope });
  }
  for (const label of [lane, otherLane]) {
    for (const id of [offerId, otherOfferId]) {
      for (const deadline of PAIRING_DEADLINES) {
        timers.push({ kind: 'pairing', deadline, lane: label, offerId: id });
      }
    }
    timers.push({ kind: 'source', lane: label });
  }
  return timers;
}

describe('timer keys', () => {
  it('[F06] equal timers give equal keys, whatever the property order', () => {
    const a: DomainTimer = {
      kind: 'request',
      deadline: 'uncertain',
      requestId,
      basketId,
      generation: 3,
    };
    const b: DomainTimer = {
      generation: 3,
      basketId,
      requestId,
      deadline: 'uncertain',
      kind: 'request',
    };
    expect(timerKey(a)).toBe(timerKey(b));
  });

  it('[F06] different timers give different keys', () => {
    const timers = allTimers();
    const keys = new Set(timers.map(timerKey));
    expect(keys.size).toBe(timers.length);
  });
});
