import {
  SkuSchema,
  VariantSchema,
  type Basket,
  type Draft,
  type Line,
  type LineTopic,
  type Request,
  type RequestCard,
  type RequestId,
  type RequestStatus,
  type RequestTopic,
} from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import type { Result } from '@hear-my-cart/domain/kernel';
import type { RequestServiceRefusal } from '@hear-my-cart/server/services';
import { expect } from 'vitest';

import { APPLIED, ITEMS, type Cashier, type DemoItem, type World } from './helpers/index.js';

/*
 * Two kinds of request that no call leads to yet: an item of the store to be added to the bill, and a
 * topic for the cashier. The tests create them where a confirmed request begins, in the request
 * service of the started application, and everything after that is the application's own: the serial
 * queue, the register socket with its cards and receipts, the cashier's commands and the writes.
 *
 * The item that is added is filter coffee: the store sells it, and the sample bill does not have it.
 */

/** Filter coffee: 26000 paise a packet, as the store's list has it. */
export const ADDED = ITEMS.filterCoffee;
export const ADDED_PAISE = 26_000;
/** The sample bill, in paise. */
export const SAMPLE_PAISE = 114_000;

/** The time limits of a request, from when it was sent and from when it was approved. */
export const REQUEST_LIFE_MS = 120_000;
export const GIVE_UP_MS = 10_000;

/* The answers of the register to a command that it does not carry out. */
export const REQUEST_OPEN = { outcome: 'rejected', reason: 'requestOpen' } as const;
export const NOT_ALLOWED = { outcome: 'rejected', reason: 'notAllowed' } as const;
export const NO_STEP = { outcome: 'rejected', reason: 'alreadyApplied' } as const;
const STALE_VERSION = { outcome: 'rejected', reason: 'staleVersion' } as const;

export type Refusable<T> = Result<T, RequestServiceRefusal>;

/** A request as a test asks for it. `named` is for the title of the test. */
export interface Asked {
  readonly named: string;
  readonly draft: (world: World, cashier: Cashier) => Refusable<Draft>;
}

export function scopeOf(cashier: Cashier): BasketScope {
  const { id, generation } = cashier.bill();
  return { basketId: id, generation };
}

/** So many of an item of the store, to be added. */
export function addition(quantity: number, item: DemoItem = ADDED): Asked {
  return {
    named: `${String(quantity)} ${item.name.toLowerCase()} to be added`,
    draft: (world, cashier) =>
      world.services.requests.draftItem(scopeOf(cashier), {
        kind: 'addItem',
        sku: SkuSchema.parse(item.sku),
        variant: VariantSchema.parse(item.variant),
        quantity,
      }),
  };
}

/** A topic about an item that is on the bill. */
export function topicAbout(topic: LineTopic, item: DemoItem): Asked {
  return {
    named: `the topic ${topic} about ${item.name.toLowerCase()}`,
    draft: (world, cashier) =>
      world.services.requests.draft(scopeOf(cashier), cashier.line(item).lineId, {
        kind: 'topic',
        topic,
      }),
  };
}

/** A topic that names nothing on the bill. */
export function topicAlone(topic: RequestTopic): Asked {
  return {
    named: `the topic ${topic} alone`,
    draft: (world, cashier) =>
      world.services.requests.draftTopic(scopeOf(cashier), { kind: 'topic', topic }),
  };
}

export const ONE_MORE_ITEM = addition(1);
export const TOPIC_WITH_LINE = topicAbout('itemQuestion', ITEMS.tea);
/** About a line, the same without one, and two that never name one. */
export const SOME_TOPICS: readonly Asked[] = [
  TOPIC_WITH_LINE,
  topicAlone('itemQuestion'),
  topicAlone('payment'),
  topicAlone('talk'),
];
export const BOTH_KINDS: readonly Asked[] = [ONE_MORE_ITEM, ...SOME_TOPICS];
/** One of each thing a request can be bound to: an item of the store, a line, and nothing. */
export const ONE_OF_EACH: readonly Asked[] = [
  ONE_MORE_ITEM,
  TOPIC_WITH_LINE,
  topicAlone('packingHelp'),
];

/** Drafts the request and sends that draft at once. Nothing has settled yet. */
export function submitAsked(world: World, cashier: Cashier, asked: Asked): Refusable<Request> {
  const drafted = asked.draft(world, cashier);
  if (!drafted.ok) return drafted;
  return world.services.requests.submit(scopeOf(cashier), drafted.value.draftId);
}

/**
 * Sends the request and settles: its one card is on the screen. With automatic receipts it is
 * DELIVERED by then, and with receipts by hand QUEUED.
 */
export async function send(world: World, cashier: Cashier, asked: Asked): Promise<RequestCard> {
  const before = cashier.cards().length;
  const sent = submitAsked(world, cashier, asked);
  if (!sent.ok) throw new Error(`The request was refused: ${sent.error}.`);
  expect(sent.value.status, 'a request as it is sent').toBe('QUEUED');
  await world.settle();
  expect(cashier.cards(), 'one request, one card').toHaveLength(before + 1);
  const card = cashier.card();
  expect(card.requestId).toBe(sent.value.requestId);
  expect(card.status).toBe(cashier.receipts === 'auto' ? 'DELIVERED' : 'QUEUED');
  return card;
}

/** The states in which nobody has decided a request yet. */
export const UNDECIDED = ['QUEUED', 'DELIVERED', 'DISCUSS'] as const;
export type Undecided = (typeof UNDECIDED)[number];

/** Sends the request and takes it to the state. Gives its card as the screen shows it there. */
export async function sendUntil(
  world: World,
  cashier: Cashier,
  asked: Asked,
  state: Undecided,
): Promise<RequestCard> {
  cashier.receipts = state === 'QUEUED' ? 'manual' : 'auto';
  await send(world, cashier, asked);
  if (state === 'DISCUSS') expect(await cashier.discuss()).toEqual(APPLIED);
  expect(cashier.card().status).toBe(state);
  return cashier.card();
}

/** A server with one lane, the sample bill on it, and no call. */
export async function laneWithSample(world: World): Promise<Cashier> {
  const cashier = await world.openLane();
  expect(cashier.bill().totalPaise).toBe(SAMPLE_PAISE);
  return cashier;
}

/** The request as the service holds it. Throws when it holds none under this ID. */
export function requestOf(world: World, cashier: Cashier, requestId: RequestId): Request {
  const request = world.services.requests.request(scopeOf(cashier), requestId);
  if (request === null) throw new Error('The service does not hold this request.');
  return request;
}

/** The bill as the register holds it, not as a screen shows it. */
export function billHeld(world: World, cashier: Cashier): Basket {
  const current = world.services.store.current(cashier.lane);
  if (current === null) throw new Error('The lane is not open.');
  return current.basket;
}

/** Every line of the item that is on the bill now, as the register holds it. */
export function activeLines(world: World, cashier: Cashier, item: DemoItem = ADDED): Line[] {
  return billHeld(world, cashier).lines.filter(
    ({ sku, quantity }) => sku === item.sku && quantity > 0,
  );
}

/** The card of a request on the screen now. */
export function cardOf(cashier: Cashier, requestId: RequestId): RequestCard {
  const card = cashier.cards().find((shown) => shown.requestId === requestId);
  if (card === undefined) throw new Error('The screen does not show this request.');
  return card;
}

/** Every status the register was sent for a request, in order. */
export function statusesShown(cashier: Cashier, requestId: RequestId): RequestStatus[] {
  return cashier
    .received()
    .flatMap(({ frame }) =>
      (frame.type === 'Card' || frame.type === 'CardUpdate') && frame.card.requestId === requestId
        ? [frame.card.status]
        : [],
    );
}

/** The register was sent the added line before any card that says the request is done. */
export function expectShownBeforeClaimed(cashier: Cashier, requestId: RequestId): void {
  const frames = cashier.received().map(({ frame }) => frame);
  const shown = frames.findIndex(
    (frame) =>
      frame.type === 'Delta' &&
      frame.lines.some(({ sku, quantity }) => sku === ADDED.sku && quantity > 0),
  );
  const claimed = frames.findIndex(
    (frame) =>
      (frame.type === 'Card' || frame.type === 'CardUpdate') &&
      frame.card.requestId === requestId &&
      frame.card.status === 'VERIFIED',
  );
  expect(shown, 'the added line was shown').toBeGreaterThanOrEqual(0);
  expect(claimed, 'the card says so only after that').toBeGreaterThan(shown);
}

/** Longer than any test: a write that takes this long is never done while one runs. */
const ONE_HOUR_MS = 3_600_000;

/** From now on a write that reaches the register holds its queue for an hour. */
export function trapWrites(world: World, cashier: Cashier): void {
  world.setCommitFault(cashier, { kind: 'delay', delayMs: ONE_HOUR_MS });
}

/** As `trapWrites`, set by the next change of the bill itself: it catches a second write. */
export function trapSecondWrite(world: World, cashier: Cashier): void {
  const stop = world.services.bus.subscribeLane(cashier.lane, (message) => {
    if (message.kind !== 'event' || message.event.kind !== 'lineChanged') return;
    stop();
    trapWrites(world, cashier);
  });
}

/**
 * Lifts the trap and checks that nothing was caught in it: a command for a version of a line that
 * never was is refused at once, and not after the hour that a caught write would take. It sees also a
 * write that the register would have refused, which leaves no mark on the bill.
 */
export async function expectNothingTrapped(world: World, cashier: Cashier): Promise<void> {
  world.clearFaults(cashier);
  const { lineId, version } = cashier.line(ITEMS.bread);
  const probe = cashier.post({
    type: 'SetQuantity',
    generation: cashier.bill().generation,
    lineId,
    expectedLineVersion: version + 1,
    absoluteQuantity: 5,
  });
  await world.settle();
  expect(probe.result(), 'the register is free, so no write was sent to it').toEqual(STALE_VERSION);
}

/** Every control of a card that is closed, as it was and as it is now, is refused. */
export async function expectCardDead(cashier: Cashier, ...shown: RequestCard[]): Promise<void> {
  const [first] = shown;
  if (first === undefined) throw new Error('Name a card.');
  const closed = cardOf(cashier, first.requestId);
  expect(closed.actions, 'controls on the closed card').toEqual([]);
  const writes = cashier.writes().length;
  for (const card of [...shown, closed]) {
    for (const command of ['applyRequest', 'discuss', 'decline', 'closeReview'] as const) {
      const { outcome } = await cashier.act(cashier.commands[command](card));
      expect(outcome, `${command} on a closed card`).toBe('rejected');
    }
  }
  expect(cardOf(cashier, first.requestId), 'the closed card').toEqual(closed);
  expect(cashier.writes(), 'changes of the bill').toHaveLength(writes);
}
