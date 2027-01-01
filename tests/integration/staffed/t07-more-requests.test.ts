import {
  LINE_TOPICS,
  REQUEST_TOPICS,
  RequestIdSchema,
  isAddition,
  type RequestCard,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { APPLIED, ITEMS, NUMBER_A, ON_SCREEN, openParty, openWorld } from './helpers/index.js';
import {
  BOTH_KINDS,
  NO_STEP,
  ONE_OF_EACH,
  UNDECIDED,
  addition,
  billHeld,
  cardOf,
  laneWithSample,
  requestOf,
  send,
  statusesShown,
  submitAsked,
  topicAbout,
  topicAlone,
} from './more-requests-support.js';

/*
 * Delivery and receipts of an item to be added and of a topic for the cashier (docs/TEST_PLAN.md,
 * T07): on the screen only once the register has said so, one card however often it is sent, and
 * nothing approved by looking at it.
 */

/** Longer than the notice for a missing receipt, and shorter than the life of a request. */
const A_WHILE_MS = 20_000;

describe('[T07] the receipt and the one card', () => {
  it.each(BOTH_KINDS)(
    '[T07] $named: QUEUED until the register has reported this very card, DELIVERED from then on, and a repeated receipt changes nothing',
    async (asked) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      cashier.receipts = 'manual';
      const card = await send(world, cashier, asked);
      const { requestId } = card;

      await world.pass(A_WHILE_MS);
      const other = RequestIdSchema.parse('another-request');
      expect((await cashier.rendered({ ...card, requestId: other })).outcome).toBe('rejected');
      expect(cashier.card(), 'without a receipt of its own').toEqual(card);
      expect(requestOf(world, cashier, requestId).status).toBe('QUEUED');

      expect(await cashier.rendered(card)).toEqual(APPLIED);
      const delivered = cashier.card();
      expect(delivered).toMatchObject({ requestId, status: 'DELIVERED' });
      const held = requestOf(world, cashier, requestId);
      expect(held.status).toBe('DELIVERED');

      for (const again of [card, delivered]) {
        expect(await cashier.rendered(again)).toEqual(NO_STEP);
      }
      const tab = await cashier.openTab();
      expect(await tab.rendered(delivered), 'from a second tab').toEqual(NO_STEP);
      expect(cashier.card()).toEqual(delivered);
      expect(requestOf(world, cashier, requestId)).toEqual(held);
      expect(cashier.cardFrames(requestId), 'one transition').toEqual({ cards: 1, updates: 1 });
    },
  );

  it.each(BOTH_KINDS)(
    '[T07] $named: one card under one ID from the sending to the end, sent once to a register that connects again, and not at all once the request has closed',
    async (asked) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const sentTo = (connection: number): RequestCard[] =>
        cashier
          .received()
          .filter((entry) => entry.connection === connection)
          .flatMap(({ frame }) =>
            frame.type === 'Card' || frame.type === 'CardUpdate' ? [frame.card] : [],
          );

      const { requestId } = await send(world, cashier, asked);
      const delivered = cashier.card();
      await cashier.disconnect();
      await cashier.connect();
      expect(sentTo(2), 'the same card, once').toEqual([delivered]);
      const [first] = cashier.received().filter(({ connection }) => connection === 2);
      expect(first?.frame.type, 'after the bill').toBe('Snapshot');
      expect(cashier.cards()).toEqual([delivered]);

      expect(await cashier.discuss()).toEqual(APPLIED);
      const addsAnItem = isAddition(cashier.card());
      expect(await (addsAnItem ? cashier.approve() : cashier.closeReview())).toEqual(APPLIED);
      await world.settle();
      const end = addsAnItem ? 'VERIFIED' : 'REVIEWED_NO_CHANGE';
      expect(cashier.card()).toMatchObject({ requestId, status: end, actions: [] });
      expect(cashier.cards()).toHaveLength(1);
      const shown = cashier
        .received()
        .flatMap(({ frame }) =>
          frame.type === 'Card' || frame.type === 'CardUpdate' ? [frame.card.requestId] : [],
        );
      expect(new Set(shown)).toEqual(new Set([requestId]));
      expect(cashier.framesOf('Card'), 'a new card once for each connection').toHaveLength(2);

      await cashier.disconnect();
      await cashier.connect();
      expect(sentTo(3)).toEqual([]);
      expect(cashier.cards()).toEqual([]);
    },
  );

  it.each(ONE_OF_EACH)(
    '[T07] $named, sent while no register is connected: still QUEUED, and the register that comes back gets its one card and can report it',
    async (asked) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      cashier.receipts = 'manual';
      await cashier.disconnect();
      const sent = submitAsked(world, cashier, asked);
      if (!sent.ok) throw new Error(sent.error);
      const { requestId } = sent.value;
      await world.pass(A_WHILE_MS);
      expect(requestOf(world, cashier, requestId).status).toBe('QUEUED');

      await cashier.connect();
      expect(cashier.cards()).toHaveLength(1);
      expect(cashier.card()).toMatchObject({ requestId, status: 'QUEUED' });
      expect(await cashier.rendered()).toEqual(APPLIED);
      expect(statusesShown(cashier, requestId)).toEqual(['QUEUED', 'DELIVERED']);
    },
  );

  it.each(ONE_OF_EACH)(
    '[T07] $named, declined before the register has reported its card: the late receipt changes nothing',
    async (asked) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      cashier.receipts = 'manual';
      const card = await send(world, cashier, asked);
      expect(await cashier.decline()).toEqual(APPLIED);
      const closed = cashier.card();
      expect(closed).toMatchObject({ status: 'DECLINED', actions: [] });
      for (const shown of [card, closed]) {
        expect(await cashier.rendered(shown)).toEqual(NO_STEP);
      }
      expect(cashier.card()).toEqual(closed);
      expect(requestOf(world, cashier, card.requestId).status).toBe('DECLINED');
    },
  );

  it.each(ONE_OF_EACH)(
    '[T07] $named, with a call on the lane: nothing is said of the cashier’s screen before the receipt, and it is said once after it',
    async (asked) => {
      const world = await openWorld();
      const { cashier, caller } = await openParty(world, NUMBER_A);
      cashier.receipts = 'manual';
      const card = await send(world, cashier, asked);
      await world.pass(4_999);
      await caller.hearOut();
      caller.heard();
      const onScreen = (): number => caller.lines().filter((line) => line === ON_SCREEN).length;
      expect(onScreen(), 'before the receipt').toBe(0);

      expect(await cashier.rendered(card)).toEqual(APPLIED);
      expect(caller.heard()).toEqual([ON_SCREEN]);
      expect(await cashier.rendered(card)).toEqual(NO_STEP);
      await caller.hearEverythingOut();
      await world.pass(A_WHILE_MS);
      expect(caller.heard()).toEqual([]);
      expect(onScreen()).toBe(1);
    },
  );
});

describe('[T07] Check with shopper', () => {
  it.each(BOTH_KINDS)(
    '[T07] $named: the request stays open and keeps its controls, a second one adds nothing, and nothing is approved or written',
    async (asked) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      const card = await send(world, cashier, asked);
      const bill = billHeld(world, cashier);
      const writes = cashier.writes();

      expect(await cashier.discuss(card)).toEqual(APPLIED);
      const discussed = cashier.card();
      expect(discussed).toMatchObject({
        requestId: card.requestId,
        status: 'DISCUSS',
        actions: card.actions,
      });
      expect(await cashier.discuss(discussed)).toEqual(NO_STEP);
      await world.pass(A_WHILE_MS);
      expect(cashier.card()).toEqual(discussed);
      expect(world.services.requests.openCards(cashier.lane)).toEqual([discussed]);
      expect(requestOf(world, cashier, card.requestId).commandId).toBeNull();
      expect(billHeld(world, cashier)).toEqual(bill);
      expect(cashier.writes()).toEqual(writes);
    },
  );
});

describe('[T07] what a card shows', () => {
  /** What every card has, whatever it is about, while nothing has come of it. */
  const withoutOutcome = ({ requestId, generation, requestVersion, status }: RequestCard) => ({
    requestId,
    generation,
    requestVersion,
    status,
    origin: null,
    expiredReason: null,
    failedReason: null,
  });

  /** The card with its controls in alphabetical order: no rule says in which order they come. */
  const inOrder = (card: RequestCard) => ({ ...card, actions: [...card.actions].sort() });

  it.each([1, 3, 99])(
    '[T07] %i filter coffee to be added: the name, the size, the price of the store and the number asked for, with Add, Check with shopper and Decline in every state before a decision, and no line of the bill',
    async (quantity) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      cashier.receipts = 'manual';
      const { requestId } = await send(world, cashier, addition(quantity));
      const seen: string[] = [];
      const look = (): void => {
        const card = cardOf(cashier, requestId);
        seen.push(card.status);
        expect(inOrder(card)).toEqual({
          ...withoutOutcome(card),
          kind: 'addItem',
          itemName: 'Filter coffee',
          size: '200 g',
          unitPricePaise: 26_000,
          requestedQuantity: quantity,
          actions: ['ApplyRequest', 'Decline', 'Discuss'],
        });
      };
      look();
      expect(await cashier.rendered()).toEqual(APPLIED);
      look();
      expect(await cashier.discuss()).toEqual(APPLIED);
      look();
      expect(seen).toEqual([...UNDECIDED]);
    },
  );

  it.each([
    ...REQUEST_TOPICS.map((topic) => ({ topic, item: null, asked: topicAlone(topic) })),
    ...LINE_TOPICS.map((topic) => ({
      topic,
      item: ITEMS.tea,
      asked: topicAbout(topic, ITEMS.tea),
    })),
  ])(
    '[T07] $asked.named: the topic, the item only where the topic is about one, no price and no number, with Done, Check with shopper and Decline in every state before a decision',
    async ({ topic, item, asked }) => {
      const world = await openWorld();
      const cashier = await laneWithSample(world);
      cashier.receipts = 'manual';
      const about =
        item === null ? {} : { itemName: 'Tea', size: '250 g', lineId: cashier.line(item).lineId };
      const { requestId } = await send(world, cashier, asked);
      const seen: string[] = [];
      const look = (): void => {
        const card = cardOf(cashier, requestId);
        seen.push(card.status);
        expect(inOrder(card)).toEqual({
          ...withoutOutcome(card),
          ...about,
          kind: 'topic',
          topic,
          actions: ['CloseReview', 'Decline', 'Discuss'],
        });
      };
      look();
      expect(await cashier.rendered()).toEqual(APPLIED);
      look();
      expect(await cashier.discuss()).toEqual(APPLIED);
      look();
      expect(seen).toEqual([...UNDECIDED]);
    },
  );
});
