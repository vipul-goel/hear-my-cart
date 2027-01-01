import { LINE_TOPICS, type Request, type RequestCard } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { APPLIED, ITEMS, openWorld, type Cashier, type World } from './helpers/index.js';
import {
  ADDED,
  ADDED_PAISE,
  ONE_MORE_ITEM,
  ONE_OF_EACH,
  SAMPLE_PAISE,
  activeLines,
  addition,
  billHeld,
  cardOf,
  expectCardDead,
  expectNothingTrapped,
  laneWithSample,
  requestOf,
  scopeOf,
  send,
  statusesShown,
  submitAsked,
  topicAbout,
  topicAlone,
  trapSecondWrite,
  type Asked,
  type Refusable,
} from './more-requests-support.js';

/*
 * Races and stale targets for an item to be added and for a topic (docs/TEST_PLAN.md, T09): the
 * cashier's own hands before and after an approval, two actions at once, and a second request.
 */

interface OpenCard {
  readonly world: World;
  readonly cashier: Cashier;
  readonly card: RequestCard;
  /** Changes of the bill before the test did anything to the open request. */
  readonly writes: number;
}

async function openWithCard(asked: Asked): Promise<OpenCard> {
  const world = await openWorld();
  const cashier = await laneWithSample(world);
  const card = await send(world, cashier, asked);
  return { world, cashier, card, writes: cashier.writes().length };
}

const quantities = (world: World, cashier: Cashier): number[] =>
  activeLines(world, cashier).map(({ quantity }) => quantity);

describe('[T09] the cashier scans the item that is to be added', () => {
  it('[T09] to the quantity asked for, before approving: the request is done by hand with no write of its own, and an approval after that is refused', async () => {
    const { world, cashier, card, writes } = await openWithCard(ONE_MORE_ITEM);
    expect(await cashier.scan(ADDED)).toEqual(APPLIED);
    expect(cardOf(cashier, card.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'MANUAL',
      actions: [],
    });
    expect(requestOf(world, cashier, card.requestId).commandId).toBeNull();

    await expectCardDead(cashier, card);
    await world.pass(60_000);
    expect(quantities(world, cashier)).toEqual([1]);
    expect(billHeld(world, cashier).totalPaise).toBe(SAMPLE_PAISE + ADDED_PAISE);
    expect(cashier.writes().length - writes, 'the scan alone').toBe(1);

    expect(await cashier.scan(ADDED)).toEqual(APPLIED);
    expect(cashier.card(), 'what comes later does not change it').toMatchObject({
      status: 'VERIFIED',
      origin: 'MANUAL',
    });
  });

  it.each([2, 3])(
    '[T09] one of %i asked for, before approving: the request is stale, an approval is refused, and the bill keeps what was scanned',
    async (asked) => {
      const { world, cashier, card, writes } = await openWithCard(addition(asked));
      expect(await cashier.scan(ADDED)).toEqual(APPLIED);
      expect(cardOf(cashier, card.requestId)).toMatchObject({
        status: 'STALE',
        origin: null,
        actions: [],
      });
      await expectCardDead(cashier, card);
      await world.pass(60_000);
      expect(quantities(world, cashier)).toEqual([1]);
      expect(cashier.writes().length - writes, 'the scan alone').toBe(1);
      expect(cashier.card().status).toBe('STALE');
    },
  );

  it('[T09] another item scanned while the request is open leaves it valid, and the approval on the card as it was still adds the item', async () => {
    const { world, cashier, card, writes } = await openWithCard(ONE_MORE_ITEM);
    expect(await cashier.scan(ITEMS.tea)).toEqual(APPLIED);
    expect(cashier.card()).toEqual(card);
    expect(await cashier.approve(card)).toEqual(APPLIED);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(quantities(world, cashier)).toEqual([1]);
    expect(cashier.quantityOf(ITEMS.tea)).toBe(2);
    expect(cashier.writes().length - writes).toBe(2);
  });

  it.each([
    { asked: 1, status: 'VERIFIED', origin: 'MANUAL' },
    { asked: 2, status: 'STALE', origin: null },
  ])(
    '[T09] one scanned while the approved addition of $asked still waits for a slow register: the approved write does nothing, and the request ends as $status',
    async ({ asked, status, origin }) => {
      const { world, cashier, card, writes } = await openWithCard(addition(asked));
      // Three things wait in turn: tea, the approval, whose own write comes last, and the scan.
      world.setCommitFault(cashier, { kind: 'delay', delayMs: 1_500 });
      const tea = cashier.post(cashier.commands.scan(ITEMS.tea));
      const approval = cashier.post(cashier.commands.applyRequest(card));
      const scan = cashier.post(cashier.commands.scan(ADDED));
      await world.pass(1_500);
      expect([tea.result(), approval.result(), scan.result()]).toEqual([APPLIED, APPLIED, null]);
      expect(cashier.card().status).toBe('APPROVED_PENDING');
      await world.pass(1_500);
      expect(scan.result()).toEqual(APPLIED);
      await world.pass(1_500);
      world.clearFaults(cashier);

      expect(cashier.card()).toMatchObject({ requestId: card.requestId, status, origin });
      expect(quantities(world, cashier), 'what was scanned, and nothing more').toEqual([1]);
      expect(cashier.writes().length - writes, 'the tea and the scan').toBe(2);
      await expectCardDead(cashier, card);
    },
  );
});

/**
 * A scan of tea that the register takes a second to make: what is sent meanwhile waits behind it in
 * the lane's one queue, in the order it came. Gives the function that lets it through.
 */
async function holdQueue(world: World, cashier: Cashier): Promise<() => Promise<void>> {
  world.setCommitFault(cashier, { kind: 'delay', delayMs: 1_000 });
  const tea = cashier.post(cashier.commands.scan(ITEMS.tea));
  await world.settle();
  world.clearFaults(cashier);
  return async () => {
    expect(tea.result(), 'the queue was held until now').toBeNull();
    await world.pass(1_000);
    expect(tea.result()).toEqual(APPLIED);
  };
}

/** The shopper withdraws the request, and the answer once there is one. */
function withdraw(world: World, cashier: Cashier, card: RequestCard) {
  let answer: Refusable<Request> | null = null;
  const { requestId, requestVersion } = card;
  void world.services.requests
    .withdraw(scopeOf(cashier), requestId, requestVersion)
    .then((result) => {
      answer = result;
    });
  return { result: (): Refusable<Request> | null => answer };
}

describe('[T09] two actions at once on an item to be added', () => {
  it.each(['approval first', 'withdrawal first', 'with nothing in front of them'] as const)(
    '[T09] the approval and the withdrawal, %s: exactly one succeeds, and the bill agrees with it',
    async (order) => {
      const { world, cashier, card } = await openWithCard(addition(2));
      const held = order !== 'with nothing in front of them';
      const letThrough = held ? await holdQueue(world, cashier) : () => world.settle();
      const click = cashier.commands.applyRequest(card);
      let withdrawal;
      let approval;
      if (order === 'withdrawal first') {
        withdrawal = withdraw(world, cashier, card);
        approval = cashier.post(click);
      } else {
        approval = cashier.post(click);
        // The approval has reached the queue of the lane, or is on its way to it.
        if (held) await cashier.sync();
        withdrawal = withdraw(world, cashier, card);
      }
      if (held) {
        await world.settle();
        expect([approval.result(), withdrawal.result()], 'both still wait').toEqual([null, null]);
      }
      await letThrough();
      await world.settle();

      const approved = (await approval.done()).outcome === 'applied';
      const withdrawn = withdrawal.result();
      expect(withdrawn, 'the withdrawal was answered').not.toBeNull();
      expect(withdrawn?.ok, 'one of them, and not both').toBe(!approved);
      if (order === 'approval first') expect(approved).toBe(true);
      if (order === 'withdrawal first') expect(approved).toBe(false);

      await world.pass(60_000);
      expect(cashier.card()).toMatchObject(
        approved
          ? { requestId: card.requestId, status: 'VERIFIED', origin: 'COMMAND' }
          : { requestId: card.requestId, status: 'WITHDRAWN', origin: null },
      );
      expect(quantities(world, cashier)).toEqual(approved ? [2] : []);
      const tea = held ? ITEMS.tea.unitPricePaise : 0;
      expect(billHeld(world, cashier).totalPaise).toBe(
        SAMPLE_PAISE + tea + (approved ? 2 * ADDED_PAISE : 0),
      );
      await expectCardDead(cashier, card);
    },
  );

  it('[T09] a double click on Add: the first is taken and the second refused, with one write and the item once', async () => {
    const { world, cashier, card, writes } = await openWithCard(ONE_MORE_ITEM);
    trapSecondWrite(world, cashier);
    const click = cashier.commands.applyRequest(card);
    const first = cashier.post(click);
    const second = cashier.post(click);
    expect(first.actionId).not.toBe(second.actionId);
    expect(await first.done()).toEqual(APPLIED);
    expect((await second.done()).outcome).toBe('rejected');
    await world.pass(60_000);
    await expectNothingTrapped(world, cashier);
    expect(cashier.writes().length - writes).toBe(1);
    expect(quantities(world, cashier)).toEqual([1]);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
  });

  it('[T09] the same click sent again while the register is slow, after a reconnect, and once more when the item is there: one write and the item once', async () => {
    const { world, cashier, card, writes } = await openWithCard(ONE_MORE_ITEM);
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 1_500 });
    const click = cashier.commands.applyRequest(card);
    const first = cashier.post(click);
    const { actionId } = first;
    const again = (): Promise<unknown> => cashier.post(click, { actionId }).done();
    expect(await first.done()).toEqual(APPLIED);
    expect(await again()).toEqual(APPLIED);
    await cashier.disconnect();
    await cashier.connect();
    expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'APPROVED_PENDING' });
    expect(await again()).toEqual(APPLIED);
    expect(cashier.writes().length - writes, 'nothing written yet').toBe(0);
    await world.pass(1_500);
    expect(await again()).toEqual(APPLIED);
    await world.pass(60_000);
    expect(cashier.writes().length - writes).toBe(1);
    expect(quantities(world, cashier)).toEqual([1]);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
  });
});

describe('[T09] the line that a topic is about changes', () => {
  it.each(LINE_TOPICS)(
    '[T09] %s about rice: another quantity, the offer, the removal of the rice and a new scan of it neither end nor change the request, whose card still names the rice',
    async (topic) => {
      const { world, cashier, card, writes } = await openWithCard(topicAbout(topic, ITEMS.rice));
      const { lineId } = cashier.line(ITEMS.rice);
      expect(card).toMatchObject({ itemName: 'Rice', size: '5 kg', lineId });
      const request = requestOf(world, cashier, card.requestId);
      const changes = [
        () => cashier.setQuantity(ITEMS.rice, 2),
        () => cashier.applyRiceOffer(),
        () => cashier.setQuantity(ITEMS.rice, 0),
        () => cashier.scan(ITEMS.rice),
      ];
      for (const [index, change] of changes.entries()) {
        expect(await change()).toEqual(APPLIED);
        expect(cashier.writes().length - writes, 'changes of the bill').toBe(index + 1);
        expect(cashier.card(), 'the card').toEqual(card);
        expect(requestOf(world, cashier, card.requestId), 'the request').toEqual(request);
      }
      await world.pass(30_000);
      await cashier.disconnect();
      await cashier.connect();
      expect(cashier.cards(), 'after a reconnect').toEqual([card]);
      expect(statusesShown(cashier, card.requestId)).toEqual(['QUEUED', 'DELIVERED', 'DELIVERED']);

      expect(await cashier.closeReview(card)).toEqual(APPLIED);
      expect(cashier.card()).toMatchObject({
        status: 'REVIEWED_NO_CHANGE',
        itemName: 'Rice',
        size: '5 kg',
        lineId,
      });
      expect(cashier.writes().length - writes, 'the changes by hand alone').toBe(changes.length);
    },
  );
});

/** A request of one of the four kinds that change or review a line. */
function aboutCoffee(
  named: string,
  proposal: Parameters<World['services']['requests']['draft']>[2],
): Asked {
  return {
    named,
    draft: (world, cashier) =>
      world.services.requests.draft(scopeOf(cashier), cashier.line(ITEMS.coffee).lineId, proposal),
  };
}

const LINE_KINDS: readonly Asked[] = [
  aboutCoffee('one coffee', { kind: 'setQuantity', quantity: 1 }),
  aboutCoffee('no coffee', { kind: 'remove' }),
  aboutCoffee('a price review', { kind: 'priceReview' }),
  aboutCoffee('a discount review', { kind: 'discountReview' }),
];
const EVERY_KIND: readonly Asked[] = [
  ...LINE_KINDS,
  ONE_MORE_ITEM,
  topicAbout('itemReplacement', ITEMS.bread),
  topicAlone('itemReplacement'),
  topicAlone('bag'),
];

/** The request is refused for this reason, and neither a card nor a request comes of it. */
function expectRefused(world: World, cashier: Cashier, asked: Asked, reason: string): void {
  const open = world.services.requests.openCards(cashier.lane);
  const refused = submitAsked(world, cashier, asked);
  expect(refused, asked.named).toEqual({ ok: false, error: reason });
  expect(world.services.requests.openCards(cashier.lane)).toEqual(open);
}

describe('[T09] one open request', () => {
  it.each(ONE_OF_EACH)(
    '[T09] while $named is open a second request of any kind is refused, also while the cashier checks with the shopper; once it has closed the next one is taken',
    async (asked) => {
      const { world, cashier, card } = await openWithCard(asked);
      for (const second of EVERY_KIND) expectRefused(world, cashier, second, 'requestOpen');
      expect(await cashier.discuss()).toEqual(APPLIED);
      for (const second of EVERY_KIND) expectRefused(world, cashier, second, 'requestOpen');
      expect(cashier.cards()).toHaveLength(1);
      expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'DISCUSS' });

      expect(await cashier.decline()).toEqual(APPLIED);
      const next = await send(world, cashier, topicAlone('bag'));
      expect(next.requestId).not.toBe(card.requestId);
    },
  );

  it('[T09] while an approved addition waits for the register a second request of any kind is refused', async () => {
    const { world, cashier, card } = await openWithCard(ONE_MORE_ITEM);
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 20_000 });
    expect(await cashier.approve(card)).toEqual(APPLIED);
    for (const status of ['APPROVED_PENDING', 'UNCERTAIN']) {
      expect(cashier.card().status).toBe(status);
      for (const second of EVERY_KIND) expectRefused(world, cashier, second, 'requestOpen');
      await world.pass(10_000);
    }
    expect(cashier.card().status).toBe('VERIFIED');
  });

  it.each(LINE_KINDS)(
    '[T09] while a request for $named is open neither an addition nor a topic is taken',
    async (first) => {
      const { world, cashier, card } = await openWithCard(first);
      for (const second of ONE_OF_EACH) expectRefused(world, cashier, second, 'requestOpen');
      expect(cashier.cards()).toEqual([card]);
    },
  );
});

describe('[T09] the bill already has the item, or gets it in time', () => {
  it('[T09] an item with an active line is no addition and is refused; one that was taken off the bill is', async () => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    for (const item of [ITEMS.coffee, ITEMS.rice, ITEMS.bread, ITEMS.tea]) {
      expectRefused(world, cashier, addition(1, item), 'itemOnBill');
    }
    expect(await cashier.scan(ADDED)).toEqual(APPLIED);
    expectRefused(world, cashier, ONE_MORE_ITEM, 'itemOnBill');
    expect(cashier.cards()).toEqual([]);

    expect(await cashier.setQuantity(ADDED, 0)).toEqual(APPLIED);
    expect(await send(world, cashier, ONE_MORE_ITEM)).toMatchObject({ kind: 'addItem' });
  });

  it.each([
    {
      what: 'the item to be added is scanned',
      asked: ONE_MORE_ITEM,
      change: (cashier: Cashier) => cashier.scan(ADDED),
    },
    {
      what: 'the line that a topic is about changes',
      asked: topicAbout('itemQuestion', ITEMS.tea),
      change: (cashier: Cashier) => cashier.setQuantity(ITEMS.tea, 2),
    },
  ])('[T09] $what between the question and the yes: nothing is sent', async ({ asked, change }) => {
    const world = await openWorld();
    const cashier = await laneWithSample(world);
    const drafted = asked.draft(world, cashier);
    if (!drafted.ok) throw new Error(drafted.error);
    expect(await change(cashier)).toEqual(APPLIED);
    expect(world.services.requests.submit(scopeOf(cashier), drafted.value.draftId)).toEqual({
      ok: false,
      error: 'targetChanged',
    });
    await world.settle();
    expect(cashier.cards()).toEqual([]);
    expect(world.services.requests.openRequest(scopeOf(cashier))).toBeNull();
  });
});
