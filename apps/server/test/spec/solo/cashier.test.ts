/*
 * What the simulated cashier does in a solo demo: nothing but the receipt before 9, a decision that
 * is never a decline after it, and Ready on 8 only with no request open (docs/FEATURES.md, F06 and
 * its acceptance criteria 19 to 21; "Solo simulated cashier never declines" in docs/TEST_PLAN.md).
 */
import type { RequestStatus, Sku } from '@hear-my-cart/contracts';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import basketFixture from '../../../../../fixtures/basket.json' with { type: 'json' };
import {
  BREAD,
  CALL_A,
  COFFEE,
  DONE,
  ONE_COFFEE,
  ONE_COFFEE_PAISE,
  RECEIPT_MS,
  RICE,
  SAMPLE_PAISE,
  TEA,
  consentToWithdraw,
  createSoloWorld,
  refusedAs,
  type SoloWorld,
  type WatchedDemo,
} from './demo.js';

const DISCOUNT_REVIEW: Proposal = { kind: 'discountReview' };
const PRICE_REVIEW: Proposal = { kind: 'priceReview' };
const REMOVAL: Proposal = { kind: 'remove' };
const quantity = (value: number): Proposal => ({ kind: 'setQuantity', quantity: value });

/** A confirmed request, received, then 9, and all that follows from it. */
async function decide(
  world: SoloWorld,
  demo: WatchedDemo,
  sku: Sku,
  proposal: Proposal,
): Promise<void> {
  demo.send(sku, proposal);
  await world.receive();
  expect(demo.open().status).toBe('DELIVERED');
  expect(demo.nine()).toEqual(DONE);
  await world.settle();
}

/** The shopper's own withdrawal of the open request. */
async function withdraw(demo: WatchedDemo): Promise<void> {
  const withdrawn = await demo.demo.request.withdraw(consentToWithdraw(CALL_A, demo.open()));
  expect(withdrawn).toMatchObject({ ok: true, value: { status: 'WITHDRAWN' } });
}

describe('[F06] 9 before a confirmed submission', () => {
  const CASES: readonly (readonly [string, (demo: WatchedDemo, world: SoloWorld) => unknown])[] = [
    ['with no draft', () => undefined],
    ['with a draft that was only read back', (demo) => demo.draft(COFFEE, ONE_COFFEE)],
    [
      'with a draft that was discarded',
      (demo) => {
        const { draft } = demo.draft(COFFEE, ONE_COFFEE);
        demo.demo.draft.discard(draft.draftId, 'cancelled');
        expect(demo.demo.draft.current()).toBeNull();
      },
    ],
    [
      'after a withdrawal, before the request was received,',
      async (demo) => {
        demo.send(COFFEE, ONE_COFFEE);
        expect(demo.open().status).toBe('QUEUED');
        await withdraw(demo);
      },
    ],
    [
      'after a withdrawal of a request that waited for it',
      async (demo, world) => {
        demo.send(COFFEE, ONE_COFFEE);
        await world.receive();
        expect(demo.open().status).toBe('DELIVERED');
        await withdraw(demo);
      },
    ],
    ...(['reading', 'armed', 'cancelled', 'expired'] as const).map(
      (state) =>
        [
          `after a submit refused because its consent was ${state}`,
          (demo: WatchedDemo) => {
            const draft = demo.draft(COFFEE, ONE_COFFEE);
            expect(demo.confirm(draft, state)).toEqual(refusedAs('notConsented'));
          },
        ] as const,
    ),
  ];

  it.each(CASES)(
    '[F06] %s it finds nothing waiting: the same bill, no card and no announcement, then or later',
    async (_, prepare) => {
      const world = createSoloWorld();
      const demo = await world.open();
      await prepare(demo, world);
      await world.receive();
      const before = demo.seen();

      expect(demo.nine()).toEqual(refusedAs('nothingWaiting'));
      await world.settle();
      await world.advance(10_000);
      expect(demo.seen()).toEqual(before);
      expect(demo.total()).toBe(SAMPLE_PAISE);

      // It is not kept for a later request either, which waits for a 9 of its own.
      demo.send(COFFEE, ONE_COFFEE);
      await world.receive();
      expect(demo.cards.length).toBeGreaterThan(before.cards.length);
      expect(demo.messages.length).toBeGreaterThan(before.messages.length);
      expect([demo.open().status, demo.total()]).toEqual(['DELIVERED', SAMPLE_PAISE]);
      expect(demo.nine()).toEqual(DONE);
      await world.settle();
      expect(demo.total()).toBe(ONE_COFFEE_PAISE);
    },
  );
});

describe('[F06] a confirmed request that waits for 9', () => {
  it('[F06] is acknowledged, announced once, and nothing else: no decision comes by itself, and it expires at 120 seconds', async () => {
    const world = createSoloWorld();
    const demo = await world.open();
    demo.send(COFFEE, ONE_COFFEE);
    await world.receive();
    expect(demo.open()).toMatchObject({ status: 'DELIVERED', decision: null });
    expect(demo.told()).toEqual(['QUEUED', 'DELIVERED']);
    expect(demo.statuses()).toEqual(['QUEUED', 'DELIVERED']);

    const received = demo.seen();
    for (const ms of [30_000, 30_000, 30_000, 29_999 - RECEIPT_MS]) {
      await world.advance(ms);
      expect(demo.seen()).toEqual(received);
    }

    await world.advance(1);
    expect(demo.seen()).not.toEqual(received);
    expect(demo.demo.request.open()).toBeNull();
    expect(demo.demo.request.latest()).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
      decision: null,
    });
    expect(demo.told()).toEqual(['QUEUED', 'DELIVERED', 'EXPIRED']);
    expect([demo.total(), demo.writes()]).toEqual([SAMPLE_PAISE, 0]);

    expect(demo.nine()).toEqual(refusedAs('nothingWaiting'));
    await world.settle();
    expect(demo.statuses()).toEqual(['QUEUED', 'DELIVERED', 'EXPIRED']);
  });
});

/** The statuses a request goes through, as its card shows them, for each of the two decisions. */
const VERIFIED_PATH = ['QUEUED', 'DELIVERED', 'APPROVED_PENDING', 'VERIFIED'] as const;
const REVIEWED_PATH = ['QUEUED', 'DELIVERED', 'REVIEWED_NO_CHANGE'] as const;

describe('[F06] the simulated cashier never declines', () => {
  it.each([
    ['coffee to 1', COFFEE, quantity(1), 90_000],
    ['coffee to 5', COFFEE, quantity(5), 186_000],
    ['coffee to 99', COFFEE, quantity(99), 2_442_000],
    ['the removal of the bread', BREAD, REMOVAL, 104_000],
    ['a discount review of the rice, which has an offer', RICE, DISCOUNT_REVIEW, 110_000],
  ] as const)(
    '[F06] 9 approves %s: VERIFIED by one register write, with the right total',
    async (_, sku, proposal, total) => {
      const world = createSoloWorld();
      const demo = await world.open();
      await decide(world, demo, sku, proposal);
      expect(demo.demo.request.latest()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
      expect(demo.statuses()).toEqual(VERIFIED_PATH);
      expect(demo.told()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
      expect([demo.total(), demo.writes()]).toEqual([total, 1]);
      expect(demo.bill().lines.some(({ item }) => item.sku === sku)).toBe(
        proposal.kind !== 'remove',
      );
    },
  );

  it.each([
    ['a price review of the bread', BREAD, PRICE_REVIEW],
    ['a price review of the rice, which has an offer', RICE, PRICE_REVIEW],
    ['a discount review of the tea, which has no offer', TEA, DISCOUNT_REVIEW],
  ] as const)(
    '[F06] 9 closes %s as reviewed with no change, and the bill stays as it was',
    async (_, sku, proposal) => {
      const world = createSoloWorld();
      const demo = await world.open();
      const { lines } = demo.bill();
      await decide(world, demo, sku, proposal);
      expect(demo.demo.request.latest()?.status).toBe('REVIEWED_NO_CHANGE');
      expect(demo.statuses()).toEqual(REVIEWED_PATH);
      expect(demo.told()).toEqual(REVIEWED_PATH);
      expect([demo.total(), demo.writes()]).toEqual([SAMPLE_PAISE, 0]);
      expect(demo.bill().lines).toEqual(lines);
    },
  );

  it('[F06] 9 closes a discount review whose offer is already applied as reviewed, and the offer stays on once', async () => {
    const world = createSoloWorld();
    const demo = await world.open();
    await decide(world, demo, RICE, DISCOUNT_REVIEW);
    expect([demo.total(), demo.writes()]).toEqual([110_000, 1]);
    await decide(world, demo, RICE, DISCOUNT_REVIEW);
    expect(demo.statuses()).toEqual([...VERIFIED_PATH, ...REVIEWED_PATH]);
    expect([demo.total(), demo.writes()]).toEqual([110_000, 1]);
    expect(demo.line(RICE).discountPaise).toBe(4_000);
  });

  it('[F06] a whole sequence of requests on one demo ends each as approved or reviewed, with the right total after each', async () => {
    const world = createSoloWorld();
    const demo = await world.open();
    const steps: readonly (readonly [Sku, Proposal, RequestStatus, number])[] = [
      [COFFEE, quantity(1), 'VERIFIED', 90_000],
      [COFFEE, quantity(5), 'VERIFIED', 186_000],
      [BREAD, PRICE_REVIEW, 'REVIEWED_NO_CHANGE', 186_000],
      [COFFEE, quantity(99), 'VERIFIED', 2_442_000],
      [RICE, DISCOUNT_REVIEW, 'VERIFIED', 2_438_000],
      [RICE, DISCOUNT_REVIEW, 'REVIEWED_NO_CHANGE', 2_438_000],
      [COFFEE, quantity(2), 'VERIFIED', 110_000],
      [TEA, DISCOUNT_REVIEW, 'REVIEWED_NO_CHANGE', 110_000],
      [BREAD, REMOVAL, 'VERIFIED', 100_000],
      [TEA, quantity(3), 'VERIFIED', 132_000],
      // The rice goes with its discount.
      [RICE, REMOVAL, 'VERIFIED', 96_000],
    ];
    for (const [sku, proposal, status, total] of steps) {
      await decide(world, demo, sku, proposal);
      expect([demo.demo.request.latest()?.status, demo.total()]).toEqual([status, total]);
    }
    expect(demo.statuses()).toEqual(
      steps.flatMap(([, , status]) =>
        status === 'VERIFIED' ? [...VERIFIED_PATH] : [...REVIEWED_PATH],
      ),
    );
    expect(demo.told()).toEqual(steps.flatMap(([, , status]) => ['QUEUED', 'DELIVERED', status]));
  });
});

describe('[F06] the shopper’s own cancel and withdrawal in a solo demo', () => {
  it('[F06] a draft cancelled before it is sent makes no request and no card, and the simulated cashier does nothing', async () => {
    const world = createSoloWorld();
    const demo = await world.open();
    const { draft } = demo.draft(COFFEE, ONE_COFFEE);
    demo.demo.draft.discard(draft.draftId, 'cancelled');
    await world.settle();
    expect(demo.demo.draft.current()).toBeNull();
    expect([demo.demo.request.open(), demo.demo.request.latest()]).toEqual([null, null]);
    expect([demo.cards, demo.told(), demo.acted]).toEqual([[], [], []]);
    expect([demo.total(), demo.writes()]).toEqual([SAMPLE_PAISE, 0]);
  });

  it.each([
    ['before it was received', false, ['QUEUED'], []],
    ['while it waits for 9', true, ['QUEUED', 'DELIVERED'], ['CardRendered']],
  ] as const)(
    '[F06] a request withdrawn %s ends WITHDRAWN, never DECLINED, with no decision of the simulated cashier',
    async (_, received, until, acted) => {
      const world = createSoloWorld();
      const demo = await world.open();
      demo.send(COFFEE, ONE_COFFEE);
      if (received) await world.receive();
      expect(demo.statuses()).toEqual(until);
      await withdraw(demo);
      await world.receive();
      expect(demo.demo.request.open()).toBeNull();
      expect(demo.demo.request.latest()).toMatchObject({ status: 'WITHDRAWN', decision: null });
      expect(demo.statuses()).toEqual([...until, 'WITHDRAWN']);
      // At most the receipt is the simulated cashier's.
      expect(demo.acted).toEqual(acted);
      expect([demo.total(), demo.writes()]).toEqual([SAMPLE_PAISE, 0]);

      // A decision it does take is seen by the same means.
      await decide(world, demo, COFFEE, ONE_COFFEE);
      expect(demo.acted).toEqual([...acted, 'CardRendered', 'ApplyRequest']);
      expect(demo.statuses()).not.toContain('DECLINED');
    },
  );
});

describe('[F06] 8 in a solo demo', () => {
  it('[F06] does not mark the checkout ready while a request is open: queued, received or approved and being written', async () => {
    const world = createSoloWorld();
    const demo = await world.open();
    const openIn = new Set<string>();
    const refusedWhileOpen = (): void => {
      const before = demo.seen();
      expect(demo.eight()).toEqual(refusedAs('requestOpen'));
      expect(demo.seen()).toEqual(before);
      openIn.add(demo.open().status);
    };

    demo.send(COFFEE, ONE_COFFEE);
    refusedWhileOpen();
    await world.receive();
    refusedWhileOpen();
    await world.settle();
    expect(demo.bill().state).toBe('SCANNING');

    // After 9, at every moment until the request is closed.
    expect(demo.nine()).toEqual(DONE);
    for (let turn = 0; turn < 200 && demo.demo.request.open() !== null; turn += 1) {
      refusedWhileOpen();
      world.scheduler.advanceBy(0);
      await Promise.resolve();
    }
    expect([...openIn]).toEqual(['QUEUED', 'DELIVERED', 'APPROVED_PENDING']);

    // None of them is kept for later, and none was announced.
    await world.settle();
    expect(demo.demo.request.latest()?.status).toBe('VERIFIED');
    expect(demo.bill()).toMatchObject({ state: 'SCANNING', totalPaise: ONE_COFFEE_PAISE });
    expect(demo.told()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
    expect(demo.eight()).toEqual(DONE);
    await world.settle();
    expect(demo.bill().state).toBe('READY');
  });

  it('[F06] marks the checkout ready once with no request open; pressed again it is refused as already ready, and nothing changes or is announced', async () => {
    const world = createSoloWorld();
    const demo = await world.open();
    expect(demo.eight()).toEqual(DONE);
    await world.settle();
    expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: SAMPLE_PAISE });
    expect(demo.told()).toEqual(['basketReady']);

    const ready = demo.seen();
    expect(demo.eight()).toEqual(refusedAs('alreadyReady'));
    await world.settle();
    expect(demo.seen()).toEqual(ready);
  });

  it('[F06] a request sent on the ready checkout leaves it ready, and approved takes it back to scanning', async () => {
    const world = createSoloWorld();
    const demo = await world.open();
    expect(demo.eight()).toEqual(DONE);
    await world.settle();
    demo.send(COFFEE, ONE_COFFEE);
    await world.receive();
    expect([demo.open().status, demo.bill().state]).toEqual(['DELIVERED', 'READY']);
    expect(demo.eight()).toEqual(refusedAs('requestOpen'));

    expect(demo.nine()).toEqual(DONE);
    await world.settle();
    expect(demo.demo.request.latest()?.status).toBe('VERIFIED');
    expect(demo.bill()).toMatchObject({ state: 'SCANNING', totalPaise: ONE_COFFEE_PAISE });
    expect(demo.told().filter((said) => said === 'reviewWithdrawn')).toHaveLength(1);

    // The changed bill can be marked ready again.
    expect(demo.eight()).toEqual(DONE);
    await world.settle();
    expect(demo.bill().state).toBe('READY');
    expect(demo.told().filter((said) => said === 'basketReady')).toHaveLength(2);
  });
});

describe('[F06] before the last scan of a solo demo', () => {
  it('[F06] the bill is empty and stays so until the call asks for the next item; each signal then scans one, to the fixture’s sample', async () => {
    const world = createSoloWorld();
    const demo = world.start(CALL_A);
    await world.advance(600_000);
    expect([demo.total(), demo.acted]).toEqual([0, []]);

    const items: string[] = [];
    while (demo.scan().ok) {
      await world.settle();
      expect(demo.writes()).toBe(items.length + 1);
      items.push(demo.bill().changes.at(-1)?.after.item.sku ?? '');
      await world.advance(60_000);
      expect(demo.writes(), 'one item for each signal').toBe(items.length);
    }
    expect(items).toEqual([COFFEE, RICE, COFFEE, BREAD, TEA]);
    expect(demo.bill().lines.map(({ item, quantity: count }) => [item.sku, count])).toEqual(
      basketFixture.sampleLines.map(({ sku, quantity: count }) => [sku, count]),
    );
    expect(demo.total()).toBe(SAMPLE_PAISE);
    expect(demo.scan()).toEqual(refusedAs('allScanned'));
    expect(demo.told(), 'a scan announces nothing').toEqual([]);
  });

  it.each([0, 1, 4])(
    '[F06] with %i items scanned, 8 is refused as still scanning and 9 finds nothing waiting; neither changes or announces anything',
    async (count) => {
      const world = createSoloWorld();
      const demo = world.start(CALL_A);
      for (let scanned = 0; scanned < count; scanned += 1) {
        expect(demo.scan()).toEqual(DONE);
        await world.settle();
      }
      const before = demo.seen();
      expect(demo.eight()).toEqual(refusedAs('stillScanning'));
      expect(demo.nine()).toEqual(refusedAs('nothingWaiting'));
      await world.settle();
      expect(demo.seen()).toEqual(before);
      // Once all is scanned, the same 8 marks the checkout ready.
      await world.scanAll(demo);
      expect(demo.eight()).toEqual(DONE);
      await world.settle();
      expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: SAMPLE_PAISE });
    },
  );

  it('[F06] an open request holds the next scan back, and is named before the scans when 8 is pressed; a removal changes nothing of the list', async () => {
    const world = createSoloWorld();
    const demo = world.start(CALL_A);
    demo.scan();
    await world.settle();
    demo.send(COFFEE, REMOVAL);
    for (const step of [demo.scan, demo.eight]) expect(step()).toEqual(refusedAs('requestOpen'));
    await world.receive();
    for (const step of [demo.scan, demo.eight]) expect(step()).toEqual(refusedAs('requestOpen'));
    expect(demo.nine()).toEqual(DONE);
    await world.settle();
    expect(demo.total()).toBe(0);
    await world.scanAll(demo);
    // The second packet of coffee was still to be scanned; the first one stays off the bill.
    expect([demo.line(COFFEE).quantity, demo.total()]).toEqual([1, ONE_COFFEE_PAISE]);
  });
});

describe('[F06] keys pressed twice in quick succession', () => {
  it.each([
    ['coffee to 1', COFFEE, quantity(1), 90_000],
    ['the rice offer', RICE, DISCOUNT_REVIEW, 110_000],
  ] as const)(
    '[F06] 9 twice on %s gives one approval and one register write',
    async (_, sku, proposal, total) => {
      const world = createSoloWorld();
      const demo = await world.open();
      demo.send(sku, proposal);
      await world.receive();
      expect(demo.nine()).toEqual(DONE);
      demo.nine();
      await world.settle();
      expect(demo.statuses()).toEqual(VERIFIED_PATH);
      expect(demo.told()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
      expect([demo.total(), demo.writes()]).toEqual([total, 1]);

      // The second 9 is not kept for the next request, and the count sees a second write.
      demo.send(TEA, quantity(2));
      await world.receive();
      expect([demo.open().status, demo.writes()]).toEqual(['DELIVERED', 1]);
      expect(demo.nine()).toEqual(DONE);
      await world.settle();
      expect([demo.total(), demo.writes()]).toEqual([total + 16_000, 2]);
    },
  );

  it('[F06] 8 twice gives one announcement', async () => {
    const world = createSoloWorld();
    const demo = await world.open();
    expect(demo.eight()).toEqual(DONE);
    demo.eight();
    await world.settle();
    expect(demo.bill().state).toBe('READY');
    expect(demo.told()).toEqual(['basketReady']);
  });
});

describe('[F06] the sample path', () => {
  const { coffeeFirst, riceFirst } = basketFixture.checkpoints;
  const coffee = [COFFEE, ONE_COFFEE] as const;
  const rice = [RICE, DISCOUNT_REVIEW] as const;

  it.each([
    ['coffee, then rice', coffeeFirst, [coffee, rice], [114_000, 90_000, 86_000]],
    ['rice, then coffee', riceFirst, [rice, coffee], [114_000, 110_000, 86_000]],
  ] as const)(
    '[F06] %s: the bill is at each checkpoint of the fixture, then 8 marks the checkout ready at the last total and announces it',
    async (_, checkpoints, requests, totals) => {
      expect(checkpoints.map(({ totalPaise }) => totalPaise)).toEqual(totals);
      const world = createSoloWorld();
      const demo = await world.open();
      const stands = () => ({
        instantCoffeeQuantity: demo.line(COFFEE).quantity,
        riceDiscountPaise: demo.line(RICE).discountPaise,
        totalPaise: demo.total(),
      });
      const reached = [stands()];
      for (const [sku, proposal] of requests) {
        await decide(world, demo, sku, proposal);
        reached.push(stands());
      }
      expect(reached).toEqual(
        checkpoints.map(({ instantCoffeeQuantity, riceDiscountPaise, totalPaise }) => ({
          instantCoffeeQuantity,
          riceDiscountPaise,
          totalPaise,
        })),
      );
      expect(demo.told()).not.toContain('basketReady');
      const told = demo.told().length;
      expect(demo.eight()).toEqual(DONE);
      await world.settle();
      expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: 86_000 });
      expect(demo.told().slice(told)).toEqual(['basketReady']);
    },
  );
});
