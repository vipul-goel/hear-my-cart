import {
  LineIdSchema,
  RequestIdSchema,
  type BasketId,
  type Event,
  type LaneLabel,
  type RequestCard,
} from '@hear-my-cart/contracts';
import type { BasketScope, EventDraft } from '@hear-my-cart/domain/effects';
import { describe, expect, it } from 'vitest';

import type { CallMessage, LaneMessage } from '../ports.js';
import { createEventBus } from './index.js';
import {
  basketId,
  callHandle,
  countingRandom,
  laneLabel,
  levelsOf,
  serviceDeps,
} from './test-support.js';

const LANE_A = laneLabel('Lane A');
const LANE_B = laneLabel('Lane B');

function started(lane: LaneLabel, id: BasketId, generation = 1): EventDraft {
  return {
    kind: 'basketStarted',
    basketId: id,
    generation,
    revision: 0,
    payload: { mode: 'staffed', lane },
  };
}

function health(scope: BasketScope, sourceHealth: 'live' | 'stale'): EventDraft {
  return {
    kind: 'sourceHealthChanged',
    basketId: scope.basketId,
    generation: scope.generation,
    payload: { sourceHealth },
  };
}

const card: RequestCard = {
  requestId: RequestIdSchema.parse('req-abc'),
  generation: 1,
  requestVersion: 1,
  kind: 'remove',
  itemName: 'Bread',
  size: '400 g',
  unitPricePaise: 10_000,
  existingQuantity: 1,
  requestedQuantity: 0,
  offerDiscountPaise: null,
  lineId: LineIdSchema.parse('line-abc'),
  expectedLineVersion: 1,
  status: 'QUEUED',
  origin: null,
  expiredReason: null,
  failedReason: null,
  actions: ['ApplyRequest', 'Discuss', 'Decline'],
};

function bench() {
  const services = serviceDeps();
  const bus = createEventBus(services.deps);
  const a1: BasketScope = { basketId: basketId('basket-lane-a-one'), generation: 1 };
  const a2: BasketScope = { basketId: basketId('basket-lane-a-two'), generation: 2 };
  const b1: BasketScope = { basketId: basketId('basket-lane-b-one'), generation: 1 };
  const laneMessages = (lane: LaneLabel): LaneMessage[] => {
    const seen: LaneMessage[] = [];
    bus.subscribeLane(lane, (message) => seen.push(message));
    return seen;
  };
  const basketEvents = (scope: BasketScope): Event[] => {
    const seen: Event[] = [];
    bus.subscribeBasket(scope, (event) => seen.push(event));
    return seen;
  };
  const callMessages = (handle: string): CallMessage[] => {
    const seen: CallMessage[] = [];
    bus.subscribeCall(callHandle(handle), (message) => seen.push(message));
    return seen;
  };
  return { ...services, bus, a1, a2, b1, laneMessages, basketEvents, callMessages };
}

const kinds = (messages: readonly LaneMessage[]): string[] =>
  messages.map((message) => (message.kind === 'event' ? message.event.kind : message.kind));

describe('[F01] event bus logs and delivery', () => {
  it('[T01] each basket generation has its own log, numbered from 0 at its basketStarted', () => {
    const { bus, a1, a2, b1 } = bench();
    expect(bus.publish(started(LANE_A, a1.basketId)).sequence).toBe(0);
    expect(bus.publish(health(a1, 'stale')).sequence).toBe(1);
    expect(bus.publish(health(a1, 'live')).sequence).toBe(2);
    expect(bus.publish(started(LANE_A, a2.basketId, 2)).sequence).toBe(0);
    expect(bus.publish(started(LANE_B, b1.basketId)).sequence).toBe(0);
    expect(bus.publish(health(a1, 'stale')).sequence).toBe(3);
    expect(bus.publish(health(a2, 'stale')).sequence).toBe(1);
    const event = bus.publish(health(b1, 'stale'));
    expect(event).toMatchObject({ basketId: b1.basketId, generation: 1, sequence: 1 });
    expect(Object.isFrozen(event)).toBe(true);
  });

  it('[F01] an event before its generation started, and a second basketStarted, throw and reach nobody', () => {
    const { bus, a1, laneMessages, basketEvents } = bench();
    const lane = laneMessages(LANE_A);
    const generation = basketEvents(a1);
    expect(() => bus.publish(health(a1, 'stale'))).toThrow();
    bus.publish(started(LANE_A, a1.basketId));
    expect(() => bus.publish(started(LANE_A, a1.basketId))).toThrow();
    expect(kinds(lane)).toEqual(['basketStarted']);
    expect(generation.map((event) => event.sequence)).toEqual([0]);
    expect(bus.publish(health(a1, 'stale')).sequence).toBe(1);
  });

  it('[T01] events, cards, pairing screens and warnings reach only their own lane and generation', () => {
    const { bus, a1, a2, b1, laneMessages, basketEvents } = bench();
    const laneA = laneMessages(LANE_A);
    const laneB = laneMessages(LANE_B);
    const genA1 = basketEvents(a1);
    const genA2 = basketEvents(a2);
    const genB1 = basketEvents(b1);

    bus.publish(started(LANE_A, a1.basketId));
    bus.publish(started(LANE_B, b1.basketId));
    bus.publish(health(a1, 'stale'));
    bus.publish(started(LANE_A, a2.basketId, 2));
    bus.card(LANE_A, 'new', card);
    bus.pairingScreen(LANE_A, 1, {
      kind: 'state',
      status: 'idle',
      code: null,
      codeExpiresAt: null,
      voidReason: null,
    });
    bus.sessionWarning(LANE_A, 5_000);

    expect(kinds(laneA)).toEqual([
      'basketStarted',
      'sourceHealthChanged',
      'basketStarted',
      'card',
      'pairing',
      'sessionWarning',
    ]);
    expect(kinds(laneB)).toEqual(['basketStarted']);
    expect(genA1.map((event) => event.kind)).toEqual(['basketStarted', 'sourceHealthChanged']);
    expect(genA2.map((event) => event.kind)).toEqual(['basketStarted']);
    expect(genB1.map((event) => event.kind)).toEqual(['basketStarted']);
    for (const message of laneB) {
      expect(message.kind === 'event' && message.event.basketId).toBe(b1.basketId);
    }
  });

  it('[F01] an event reaches its generation subscribers before its lane subscribers', () => {
    const { bus, a1 } = bench();
    const order: string[] = [];
    bus.subscribeLane(LANE_A, () => order.push('lane'));
    bus.subscribeBasket(a1, () => order.push('generation'));
    bus.publish(started(LANE_A, a1.basketId));
    expect(order).toEqual(['generation', 'lane']);
  });

  it('[T01] a basket announcement reaches only the call linked to that generation when it is announced', () => {
    const { bus, a1, b1, callMessages } = bench();
    bus.publish(started(LANE_A, a1.basketId));
    bus.publish(started(LANE_B, b1.basketId));
    const onA = callMessages('call-on-a');
    const onB = callMessages('call-on-b');

    bus.link(callHandle('call-on-a'), { lane: LANE_A, ...a1 });
    bus.link(callHandle('call-on-b'), { lane: LANE_B, ...b1 });
    bus.announce({ kind: 'basket', ...a1 }, { kind: 'basketReady' });
    bus.link(callHandle('call-on-a'), null);
    bus.announce({ kind: 'basket', ...a1 }, { kind: 'checkoutCompleted' });
    bus.announce({ kind: 'call', callHandle: callHandle('call-on-b') }, { kind: 'pairingLinked' });

    expect(onA).toEqual([
      { kind: 'link', link: { lane: LANE_A, ...a1 } },
      { kind: 'announcement', announcement: { kind: 'basketReady' } },
      { kind: 'link', link: null },
    ]);
    expect(onB).toEqual([
      { kind: 'link', link: { lane: LANE_B, ...b1 } },
      { kind: 'announcement', announcement: { kind: 'pairingLinked' } },
    ]);
  });

  it('[F01] nothing is queued for a call that has no subscriber', () => {
    const { bus, a1, callMessages } = bench();
    bus.publish(started(LANE_A, a1.basketId));
    bus.link(callHandle('call-late'), { lane: LANE_A, ...a1 });
    bus.announce({ kind: 'basket', ...a1 }, { kind: 'basketReady' });
    bus.announce({ kind: 'call', callHandle: callHandle('call-late') }, { kind: 'pairingLinked' });
    const late = callMessages('call-late');
    expect(late).toEqual([]);
    bus.announce({ kind: 'basket', ...a1 }, { kind: 'reviewWithdrawn' });
    expect(late).toEqual([{ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } }]);
  });

  it('[T01] a link to a generation that another lane started is refused', () => {
    const { bus, b1 } = bench();
    bus.publish(started(LANE_B, b1.basketId));
    expect(() => bus.link(callHandle('call-on-a'), { lane: LANE_A, ...b1 })).toThrow();
  });

  it('[F08] a listener that throws is logged without its message, and the others still run', () => {
    const { bus, a1, capture } = bench();
    const heard: string[] = [];
    bus.subscribeLane(LANE_A, () => heard.push('first'));
    bus.subscribeLane(LANE_A, () => {
      throw new Error('code 482915 for caller +15005550006');
    });
    bus.subscribeLane(LANE_A, () => heard.push('third'));

    expect(() => bus.publish(started(LANE_A, a1.basketId))).not.toThrow();
    expect(heard).toEqual(['first', 'third']);
    expect(levelsOf(capture)).toEqual([50]);
    const text = capture.textWithoutOwnedNumbers();
    expect(text).not.toContain('482915');
    expect(text).not.toContain('5550006');
  });

  it('[F01] subscribing or unsubscribing during a delivery takes effect from the next delivery', () => {
    const { bus, a1 } = bench();
    const heard: string[] = [];
    let unsubscribeLast = (): void => undefined;
    bus.subscribeLane(LANE_A, (message) => {
      heard.push(`first:${kinds([message]).join('')}`);
      bus.subscribeLane(LANE_A, () => heard.push('added'));
      unsubscribeLast();
    });
    unsubscribeLast = bus.subscribeLane(LANE_A, () => heard.push('last'));

    bus.publish(started(LANE_A, a1.basketId));
    expect(heard).toEqual(['first:basketStarted', 'last']);
    heard.length = 0;
    bus.sessionWarning(LANE_A, null);
    expect(heard).toEqual(['first:sessionWarning', 'added']);
  });

  it('[F01] an unsubscribe called twice does nothing, and never removes a later subscription', () => {
    const { bus } = bench();
    const heard: string[] = [];
    const unsubscribe = bus.subscribeLane(LANE_A, () => heard.push('old'));
    unsubscribe();
    bus.closeLane(LANE_A);
    bus.subscribeLane(LANE_A, () => heard.push('new'));
    unsubscribe();
    bus.sessionWarning(LANE_A, null);
    expect(heard).toEqual(['new']);
  });

  it('[T01] closeLane delivers laneClosed, then forgets the subscribers, logs and links; again it does nothing', () => {
    const { bus, a1, a2, b1, laneMessages, basketEvents, callMessages } = bench();
    const laneA = laneMessages(LANE_A);
    const laneB = laneMessages(LANE_B);
    const genA1 = basketEvents(a1);
    const onA = callMessages('call-on-a');
    bus.publish(started(LANE_A, a1.basketId));
    bus.publish(started(LANE_A, a2.basketId, 2));
    bus.publish(started(LANE_B, b1.basketId));
    bus.link(callHandle('call-on-a'), { lane: LANE_A, ...a2 });

    bus.closeLane(LANE_A);
    bus.closeLane(LANE_A);

    expect(kinds(laneA)).toEqual(['basketStarted', 'basketStarted', 'laneClosed']);
    expect(() => bus.publish(health(a1, 'stale'))).toThrow();
    expect(() => bus.publish(health(a2, 'stale'))).toThrow();
    bus.announce({ kind: 'basket', ...a2 }, { kind: 'basketReady' });
    bus.card(LANE_A, 'update', card);
    expect(genA1).toHaveLength(1);
    expect(onA).toEqual([{ kind: 'link', link: { lane: LANE_A, ...a2 } }]);
    expect(kinds(laneA)).toEqual(['basketStarted', 'basketStarted', 'laneClosed']);

    // The other lane is untouched.
    expect(bus.publish(health(b1, 'stale')).sequence).toBe(1);
    expect(kinds(laneB)).toEqual(['basketStarted', 'sourceHealthChanged']);
  });

  it('[F10] building the bus draws no random value and writes no log line', () => {
    const random = countingRandom(3);
    const services = serviceDeps({ random });
    createEventBus(services.deps);
    expect(random.draws()).toBe(0);
    expect(services.capture.records()).toEqual([]);
  });
});
