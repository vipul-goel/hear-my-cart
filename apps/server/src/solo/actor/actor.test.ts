/*
 * The simulated cashier over the register of a real demo: what it does by itself, what 9, 8 and the
 * signal for the next scan make it do, and what each is answered. Every action it asks for is
 * recorded on its way to the register, and a test can hold one back, refuse it or let it fail there.
 * Unless a test says otherwise, it begins with every item of the list scanned.
 */
import { readFileSync } from 'node:fs';

import {
  CASHIER_COMMAND_TYPES,
  OPEN_REQUEST_STATUSES,
  type CallHandle,
  type CommandResult,
  type Request,
} from '@hear-my-cart/contracts';
import type { Announcement } from '@hear-my-cart/domain/effects';
import type { Snapshot } from '@hear-my-cart/domain/events';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import { callHandle, levelsOf, serviceDeps, testCatalog } from '../../services/bus/test-support.js';
import { openSoloRegister } from '../register.js';
import { SOLO_SCANS } from '../scan-list.js';
import { SOLO_ACTION_TYPES, type SoloAction, type SoloCard } from '../types.js';
import { createSimulatedCashier, RECEIPT_DELAY_MS as RECEIPT_MS, SCAN_TRIES } from './index.js';

const COFFEE = 'COF-I';
const RICE = 'RIC';
const BREAD = 'BRD';
const TEA = 'TEA';
const SAMPLE_PAISE = 114_000;
const ONE_COFFEE: Proposal = { kind: 'setQuantity', quantity: 1 };
const EXPIRY_MS = 120_000;
/** More turns of the promise queue than a scan needs to settle. */
const SCAN_TURNS = 30;

const APPLIED: CommandResult = { outcome: 'applied' };
const REFUSED: CommandResult = { outcome: 'rejected', reason: 'notAllowed' };
const OK = { ok: true, value: null };
const refusal = (error: string) => ({ ok: false, error });

/** What a test puts between the cashier and its register: `take` hands the action on. */
type Between = (
  action: SoloAction,
  take: () => Promise<CommandResult>,
) => CommandResult | Promise<CommandResult>;

/** Holds every action back until it is let go, with the register's own answer or a given one. */
function holding() {
  type Answer = CommandResult | Promise<CommandResult>;
  const held: ((answer?: Answer) => void)[] = [];
  const between: Between = (_, take) =>
    new Promise((resolve) => {
      held.push((answer) => {
        resolve(answer ?? take());
      });
    });
  return {
    between,
    letGo(answer?: Answer): void {
      const next = held.shift();
      if (next === undefined) throw new Error('expected an action that is held back');
      next(answer);
    },
  };
}

type Bench = ReturnType<typeof serviceDeps>;

async function openDemo(
  bench: Bench = serviceDeps(),
  call: CallHandle = callHandle('callera'),
  { holdsCards = true, scans = SOLO_SCANS.length } = {},
) {
  const register = openSoloRegister({ ...bench.deps, catalog: testCatalog(), call });
  const { scope, requests, authority } = register;

  const announcements: Announcement[] = [];
  register.onAnnouncement((announcement) => announcements.push(announcement));
  const cards: SoloCard[] = [];
  register.onCard((card) => cards.push(card));

  const asked: SoloAction[] = [];
  const control = {
    between: null as Between | null,
    basket: (real: Snapshot | null): Snapshot | null => real,
    open: (real: Request | null): Request | null => real,
  };
  const inbox = { deliver: (() => undefined) as (card: SoloCard) => void, ended: 0 };
  const openRequest = (): Request | null => requests.openRequest(scope);

  const cashier = createSimulatedCashier({
    authority: {
      capability: authority.capability,
      act(capability, action) {
        expect(capability).toBe(authority.capability);
        asked.push(action);
        const take = (): Promise<CommandResult> => authority.act(capability, action);
        return control.between === null
          ? take()
          : (control.between(action, take) as Promise<CommandResult>);
      },
    },
    onCard(listener) {
      inbox.deliver = listener;
      const end = holdsCards ? register.onCard(listener) : (): void => undefined;
      return () => {
        inbox.ended += 1;
        end();
      };
    },
    basket: () => control.basket(register.snapshot()),
    openRequest: () => control.open(openRequest()),
    scheduler: bench.deps.scheduler,
    logger: bench.deps.logger,
  });

  // The items that are on the bill as the test begins, scanned as the cashier scans them.
  for (let count = 0; count < scans; count += 1) {
    expect(cashier.signal('scanNext')).toEqual(OK);
    await turns(SCAN_TURNS);
  }
  expect(asked.splice(0)).toHaveLength(scans);
  if (scans === SOLO_SCANS.length) {
    expect(register.snapshot()?.basket.totalPaise).toBe(SAMPLE_PAISE);
  }

  const settle = (): Promise<void> => bench.scheduler.advanceByAsync(0);
  /** Lets the delay of a card that has just come pass. */
  const receive = (): Promise<void> => bench.scheduler.advanceByAsync(RECEIPT_MS);
  return {
    bench,
    register,
    cashier,
    control,
    inbox,
    cards,
    asked,
    /** The types of all that was asked of the register so far. */
    types: () => asked.map((action) => action.type),
    openRequest,
    settle,
    receive,
    nine: () => cashier.signal('advance'),
    eight: () => cashier.signal('reviewTotal'),
    scan: () => cashier.signal('scanNext'),
    basket() {
      const basket = register.snapshot()?.basket;
      if (basket === undefined) throw new Error('expected a basket');
      return basket;
    },
    quantityOf: (sku: string) =>
      register.snapshot()?.basket.lines.find((line) => line.sku === sku)?.quantity,
    /** The shopper's request on an item's line, confirmed. */
    send(sku: string, proposal: Proposal): Request {
      const line = register.snapshot()?.basket.lines.find((entry) => entry.sku === sku);
      if (line === undefined) throw new Error(`expected a ${sku} line`);
      const drafted = requests.draft(scope, line.lineId, proposal);
      if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
      const submitted = requests.submit(scope, drafted.value.draftId);
      if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
      return submitted.value;
    },
    /** A request that its cashier has acknowledged: it waits for 9. */
    async sendAndReceive(sku: string, proposal: Proposal): Promise<Request> {
      const { requestId } = this.send(sku, proposal);
      await receive();
      const now = requests.request(scope, requestId);
      if (now?.status !== 'DELIVERED') throw new Error('expected an acknowledged request');
      return now;
    },
    /** The shopper's withdrawal of the open request. */
    withdraw() {
      const open = openRequest();
      if (open === null) throw new Error('expected an open request');
      return requests.withdraw(scope, open.requestId, open.version);
    },
    statusOf: ({ requestId }: Request) => requests.request(scope, requestId)?.status,
    /** The statuses of the request outcomes the call heard, and the kind of anything else. */
    heard: () =>
      announcements.map((said) =>
        said.kind === 'requestStatus' ? said.request.status : said.kind,
      ),
  };
}

type Demo = Awaited<ReturnType<typeof openDemo>>;

/** Lets this many promise callbacks run, with no timer and no time. */
async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await Promise.resolve();
}

/** What was rejected while the work ran, with nobody to handle it. */
async function unhandledDuring(work: () => Promise<void>): Promise<unknown[]> {
  const unhandled: unknown[] = [];
  const hear = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', hear);
  try {
    await work();
    // One is reported only once all promise callbacks have run.
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  } finally {
    process.off('unhandledRejection', hear);
  }
  return unhandled;
}

describe('[F06] the inbox of the simulated cashier', () => {
  it('[F06] it acknowledges a new card once, at the card’s version, 500 ms after the delivery', async () => {
    const demo = await openDemo();
    const request = demo.send(COFFEE, ONE_COFFEE);
    await turns(50);
    expect(demo.asked).toEqual([]);
    expect(demo.statusOf(request)).toBe('QUEUED');
    expect(demo.bench.scheduler.nextDeadline()).toBe(demo.bench.scheduler.now() + RECEIPT_MS);

    await demo.receive();
    const { generation, requestId, version } = request;
    expect(demo.asked).toEqual([
      { type: 'CardRendered', generation, requestId, requestVersion: version },
    ]);
    expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED']);
    expect(demo.basket().totalPaise).toBe(SAMPLE_PAISE);
  });

  it('[F06] it decides nothing because time has passed: without 9 the request expires', async () => {
    const demo = await openDemo();
    const request = demo.send(COFFEE, ONE_COFFEE);
    await demo.bench.scheduler.advanceByAsync(EXPIRY_MS - 1);
    expect(demo.statusOf(request)).toBe('DELIVERED');
    await demo.bench.scheduler.advanceByAsync(1);
    expect(demo.statusOf(request)).toBe('EXPIRED');
    expect(demo.types()).toEqual(['CardRendered']);
    expect(demo.basket()).toMatchObject({ state: 'SCANNING', totalPaise: SAMPLE_PAISE });
  });

  const GONE: readonly (readonly [string, (demo: Demo, request: Request) => unknown])[] = [
    ['was withdrawn', (demo) => demo.withdraw()],
    [
      'has expired',
      (demo) => {
        demo.register.requests.callEnded(demo.register.scope);
      },
    ],
    [
      'was acknowledged',
      (demo, { generation, requestId, version }) => {
        const { authority } = demo.register;
        return authority.act(authority.capability, {
          type: 'CardRendered',
          generation,
          requestId,
          requestVersion: version,
        });
      },
    ],
  ];
  it.each(GONE)(
    '[F06] it does nothing for a card whose request %s before its turn',
    async (_, end) => {
      const demo = await openDemo();
      const request = demo.send(COFFEE, ONE_COFFEE);
      await end(demo, request);
      expect(demo.statusOf(request)).not.toBe('QUEUED');
      await demo.receive();
      expect(demo.asked).toEqual([]);
    },
  );

  it('[F06] of two requests sent before its turn, the first one withdrawn, it acknowledges the second alone', async () => {
    const demo = await openDemo();
    demo.send(COFFEE, ONE_COFFEE);
    await demo.withdraw();
    const second = demo.send(BREAD, { kind: 'remove' });
    await demo.receive();
    expect(demo.asked).toMatchObject([{ type: 'CardRendered', requestId: second.requestId }]);
    expect(demo.statusOf(second)).toBe('DELIVERED');
  });

  it('[F06] the same card shown again gets no second acknowledgement, while the first is under way or once it was taken', async () => {
    const demo = await openDemo();
    const register = holding();
    demo.control.between = register.between;
    demo.send(COFFEE, ONE_COFFEE);
    const [card] = demo.cards;
    if (card === undefined) throw new Error('expected a card');
    await demo.receive();
    const showAgain = async (): Promise<void> => {
      demo.inbox.deliver(card);
      await demo.receive();
      expect(demo.openRequest()?.status).toBe('QUEUED');
      expect(demo.types()).toEqual(['CardRendered']);
    };
    await showAgain();
    // Answered as taken, though the request still shows as it was.
    register.letGo(APPLIED);
    await showAgain();
  });

  it('[F06] an acknowledgement that failed is not made again by itself; the next 9 makes it, then decides', async () => {
    const demo = await openDemo();
    demo.control.between = () => Promise.reject(new Error('the register failed'));
    const request = demo.send(COFFEE, ONE_COFFEE);
    await demo.bench.scheduler.advanceByAsync(EXPIRY_MS / 2);
    expect(demo.types()).toEqual(['CardRendered']);
    expect(demo.statusOf(request)).toBe('QUEUED');

    demo.control.between = null;
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.types()).toEqual(['CardRendered', 'CardRendered', 'ApplyRequest']);
    expect(demo.statusOf(request)).toBe('VERIFIED');
  });
});

describe('[F06] the delay before the receipt', () => {
  /** The register's own timers for a request just sent: the notice of a late receipt, and the expiry. */
  const OF_THE_REGISTER = 2;
  /** A moment within the delay. */
  const PART_MS = RECEIPT_MS / 2;
  const pending = (demo: Demo): number => demo.bench.scheduler.pendingCount();
  const pass = (demo: Demo, ms: number): Promise<void> => demo.bench.scheduler.advanceByAsync(ms);

  /** A request sent this long ago, whose receipt is still due. */
  async function waiting(ms: number): Promise<{ demo: Demo; request: Request }> {
    const demo = await openDemo();
    const request = demo.send(COFFEE, ONE_COFFEE);
    await pass(demo, ms);
    expect(demo.asked).toEqual([]);
    expect(pending(demo)).toBe(OF_THE_REGISTER + 1);
    return { demo, request };
  }

  it('[F06] a new card is not acknowledged 499 ms after its delivery, and is at 500 ms, at its version', async () => {
    const { demo, request } = await waiting(499);
    expect(demo.statusOf(request)).toBe('QUEUED');
    expect(demo.heard()).toEqual(['QUEUED']);

    await pass(demo, 1);
    const { generation, requestId, version } = request;
    expect(demo.asked).toEqual([
      { type: 'CardRendered', generation, requestId, requestVersion: version },
    ]);
    expect(demo.statusOf(request)).toBe('DELIVERED');
    expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED']);
  });

  it('[F06] 9 within the delay acknowledges first and then decides, once, and leaves no timer: nothing is acknowledged when the delay is over', async () => {
    const { demo, request } = await waiting(PART_MS);
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    const expectDecidedOnce = (): void => {
      expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
      expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
      expect(demo.statusOf(request)).toBe('VERIFIED');
      expect(pending(demo)).toBe(0);
    };
    expectDecidedOnce();
    await pass(demo, 10_000);
    expectDecidedOnce();
  });

  it('[F06] 9 within the delay, with the register slower than the rest of it: one acknowledgement, then the decision', async () => {
    const { demo, request } = await waiting(PART_MS);
    const register = holding();
    demo.control.between = register.between;
    expect(demo.nine()).toEqual(OK);
    await pass(demo, 2 * RECEIPT_MS);
    expect(demo.types()).toEqual(['CardRendered']);

    demo.control.between = null;
    register.letGo();
    await demo.settle();
    expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
    expect(demo.statusOf(request)).toBe('VERIFIED');
  });

  it('[F06] 9 within the delay, its acknowledgement refused only after the delay is over: nothing is asked again by itself, and the next 9 acknowledges and then decides, once', async () => {
    const { demo, request } = await waiting(PART_MS);
    const register = holding();
    demo.control.between = register.between;
    expect(demo.nine()).toEqual(OK);
    await pass(demo, RECEIPT_MS);
    expect(demo.types()).toEqual(['CardRendered']);
    // The delay is over: only the register's own timers are left.
    expect(pending(demo)).toBe(OF_THE_REGISTER);

    demo.control.between = null;
    register.letGo(REFUSED);
    await pass(demo, 2 * RECEIPT_MS);
    expect(demo.types()).toEqual(['CardRendered']);
    expect(demo.statusOf(request)).toBe('QUEUED');

    expect(demo.nine()).toEqual(OK);
    await pass(demo, 2 * RECEIPT_MS);
    expect(demo.types()).toEqual(['CardRendered', 'CardRendered', 'ApplyRequest']);
    expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
    expect(demo.statusOf(request)).toBe('VERIFIED');
  });

  it('[F06] a request withdrawn within the delay leaves no timer and gets no receipt', async () => {
    const { demo, request } = await waiting(PART_MS);
    await demo.withdraw();
    expect(pending(demo)).toBe(0);
    await pass(demo, 10_000);
    expect(demo.asked).toEqual([]);
    expect(demo.heard()).toEqual(['QUEUED', 'WITHDRAWN']);
    expect(demo.statusOf(request)).toBe('WITHDRAWN');
  });

  it('[F06] a request that expires within the delay of a card shown once more leaves no timer and gets no receipt', async () => {
    const demo = await openDemo();
    demo.control.between = () => REFUSED;
    const request = demo.send(COFFEE, ONE_COFFEE);
    await pass(demo, EXPIRY_MS - PART_MS);
    demo.control.between = null;
    demo.asked.length = 0;
    const [card] = demo.cards;
    if (card === undefined) throw new Error('expected a card');
    // Only the expiry is left of the register's own.
    expect(pending(demo)).toBe(1);
    demo.inbox.deliver(card);
    expect(pending(demo)).toBe(2);

    await pass(demo, PART_MS);
    expect(demo.statusOf(request)).toBe('EXPIRED');
    expect(pending(demo)).toBe(0);
    await pass(demo, 10_000);
    expect(demo.asked).toEqual([]);
  });

  it('[F06] a simulated cashier closed within the delay leaves no timer of its own and makes no receipt', async () => {
    const { demo, request } = await waiting(PART_MS);
    demo.cashier.close();
    expect(pending(demo)).toBe(OF_THE_REGISTER);
    await pass(demo, 2 * RECEIPT_MS);
    expect(demo.asked).toEqual([]);
    expect(demo.statusOf(request)).toBe('QUEUED');
  });

  const CALL_ENDS: readonly (readonly [string, (demo: Demo) => void])[] = [
    [
      'the request book hears of it',
      ({ register }) => {
        register.requests.callEnded(register.scope);
      },
    ],
    [
      'the demo is closed, its simulated cashier first',
      ({ cashier, register }) => {
        cashier.close();
        register.close();
      },
    ],
  ];
  it.each(CALL_ENDS)(
    '[F06] a call that ends within the delay leaves no timer and gets no receipt: %s',
    async (_, end) => {
      const { demo } = await waiting(PART_MS);
      end(demo);
      expect(pending(demo)).toBe(0);
      await pass(demo, 10_000);
      expect(demo.asked).toEqual([]);
      expect(demo.heard()).not.toContain('DELIVERED');
    },
  );

  it('[F06] a second request sent within the delay of one that was withdrawn is acknowledged once, a full delay after its own card', async () => {
    const { demo } = await waiting(PART_MS);
    await demo.withdraw();
    const second = demo.send(BREAD, { kind: 'remove' });
    expect(pending(demo)).toBe(OF_THE_REGISTER + 1);
    await pass(demo, RECEIPT_MS - 1);
    expect(demo.asked).toEqual([]);
    expect(demo.statusOf(second)).toBe('QUEUED');

    await pass(demo, 1);
    expect(demo.statusOf(second)).toBe('DELIVERED');
    await pass(demo, 2 * RECEIPT_MS);
    expect(demo.asked).toMatchObject([{ type: 'CardRendered', requestId: second.requestId }]);
  });

  it.each(['new', 'update'] as const)(
    '[F06] the card of the same request, changed and shown again within the delay (%s), is acknowledged once, a full delay after it was shown again',
    async (delivery) => {
      const { demo, request } = await waiting(PART_MS);
      const [shown] = demo.cards;
      if (shown === undefined) throw new Error('expected a card');
      demo.inbox.deliver({ ...shown, delivery, card: { ...shown.card, itemName: 'Coffee' } });
      expect(pending(demo)).toBe(OF_THE_REGISTER + 1);
      await pass(demo, RECEIPT_MS - 1);
      expect(demo.asked).toEqual([]);

      await pass(demo, 1);
      expect(demo.statusOf(request)).toBe('DELIVERED');
      await pass(demo, 2 * RECEIPT_MS);
      expect(demo.types()).toEqual(['CardRendered']);
      expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED']);
    },
  );
});

describe('[F06] 9 in a solo demo', () => {
  const OUTCOMES = [
    ['coffee set to 1', COFFEE, ONE_COFFEE, 'ApplyRequest', 'VERIFIED', 90_000, 1],
    [
      'coffee set to 5',
      COFFEE,
      { kind: 'setQuantity', quantity: 5 },
      'ApplyRequest',
      'VERIFIED',
      186_000,
      5,
    ],
    ['bread removed', BREAD, { kind: 'remove' }, 'ApplyRequest', 'VERIFIED', 104_000, 0],
    [
      'a rice discount review',
      RICE,
      { kind: 'discountReview' },
      'ApplyRequest',
      'VERIFIED',
      110_000,
      1,
    ],
    [
      'a tea discount review',
      TEA,
      { kind: 'discountReview' },
      'CloseReview',
      'REVIEWED_NO_CHANGE',
      SAMPLE_PAISE,
      1,
    ],
    [
      'a bread price review',
      BREAD,
      { kind: 'priceReview' },
      'CloseReview',
      'REVIEWED_NO_CHANGE',
      SAMPLE_PAISE,
      1,
    ],
  ] as const satisfies readonly (readonly [string, string, Proposal, ...unknown[]])[];

  it.each(OUTCOMES)(
    '[F06] %s: it decides as the card offers, through the register, after one acknowledgement',
    async (_, sku, proposal, decision, status, totalPaise, quantity) => {
      // Once with the card acknowledged before 9, and once with 9 pressed first.
      for (const received of [true, false]) {
        const demo = await openDemo();
        const request = demo.send(sku, proposal);
        if (received) await demo.receive();
        expect(demo.statusOf(request)).toBe(received ? 'DELIVERED' : 'QUEUED');
        expect(demo.nine()).toEqual(OK);
        await demo.settle();

        const { generation, requestId, version } = request;
        expect(demo.asked).toEqual([
          { type: 'CardRendered', generation, requestId, requestVersion: version },
          { type: decision, generation, requestId, requestVersion: version + 1 },
        ]);
        expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED', status]);
        expect(demo.basket()).toMatchObject({ state: 'SCANNING', totalPaise });
        expect(demo.quantityOf(sku)).toBe(quantity);
        expect(demo.bench.capture.records()).toEqual([]);
      }
    },
  );

  it('[F06] the rice offer goes on once: a second review is closed with no change', async () => {
    const demo = await openDemo();
    for (const status of ['VERIFIED', 'REVIEWED_NO_CHANGE']) {
      const review = await demo.sendAndReceive(RICE, { kind: 'discountReview' });
      expect(demo.nine()).toEqual(OK);
      await demo.settle();
      expect(demo.statusOf(review)).toBe(status);
      expect(demo.basket().totalPaise).toBe(110_000);
    }
  });

  it('[F06] with no request, a draft that was not sent or a request that has closed, nothing waits for it', async () => {
    const demo = await openDemo();
    const expectNothing = async (): Promise<void> => {
      const before = demo.types();
      expect(demo.nine()).toEqual(refusal('nothingWaiting'));
      await demo.settle();
      expect(demo.types()).toEqual(before);
    };
    await expectNothing();
    const { requests, scope } = demo.register;
    const [line] = demo.basket().lines;
    if (line === undefined) throw new Error('expected a line');
    expect(requests.draft(scope, line.lineId, { kind: 'remove' }).ok).toBe(true);
    await expectNothing();

    await demo.sendAndReceive(COFFEE, ONE_COFFEE);
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    await expectNothing();
    expect(demo.basket().totalPaise).toBe(90_000);
  });

  it.each(OPEN_REQUEST_STATUSES)(
    '[F06] it looks at the request as the register shows it now: %s',
    async (status) => {
      const demo = await openDemo();
      await demo.sendAndReceive(COFFEE, ONE_COFFEE);
      demo.asked.length = 0;
      demo.control.open = (real) => (real === null ? null : { ...real, status });
      const decided = status === 'APPROVED_PENDING' || status === 'UNCERTAIN';
      expect(demo.nine()).toEqual(decided ? refusal('nothingWaiting') : OK);
      await demo.settle();
      expect(demo.types()).toEqual(decided ? [] : ['ApplyRequest']);
    },
  );

  it('[F06] a request whose card its inbox does not hold is not waiting for it', async () => {
    const demo = await openDemo(undefined, undefined, { holdsCards: false });
    const request = demo.send(COFFEE, ONE_COFFEE);
    await demo.receive();
    const expectNothing = async (): Promise<void> => {
      expect(demo.nine()).toEqual(refusal('nothingWaiting'));
      await demo.settle();
      expect(demo.asked).toEqual([]);
    };
    await expectNothing();

    const [shown] = demo.cards;
    if (shown === undefined) throw new Error('expected a card');
    const requestId = 'another-request' as Request['requestId'];
    demo.inbox.deliver({ ...shown, card: { ...shown.card, requestId } });
    await demo.receive();
    await expectNothing();
    // An update is no new card to acknowledge, but with its own card there the request waits for 9.
    demo.inbox.deliver({ ...shown, delivery: 'update' });
    await demo.receive();
    expect(demo.asked).toEqual([]);
    // From here on the register's cards come to the inbox, as the acknowledged one does.
    demo.register.onCard(demo.inbox.deliver);
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
    expect(demo.statusOf(request)).toBe('VERIFIED');
    expect(demo.basket().totalPaise).toBe(90_000);
  });

  it('[F06] what the card offers decides, and a card that offers neither decision waits for none', async () => {
    const offers = [
      [['CloseReview', 'ApplyRequest'], ['ApplyRequest']],
      [['Decline', 'Discuss', 'CloseReview'], ['CloseReview']],
      [['Decline', 'Discuss'], []],
      [[], []],
    ] as const;
    for (const [actions, expected] of offers) {
      const demo = await openDemo();
      await demo.sendAndReceive(RICE, { kind: 'discountReview' });
      demo.asked.length = 0;
      const shown = demo.cards.at(-1);
      if (shown === undefined) throw new Error('expected a card');
      demo.inbox.deliver({ ...shown, card: { ...shown.card, actions: [...actions] } });
      expect(demo.nine()).toEqual(expected.length === 0 ? refusal('nothingWaiting') : OK);
      await demo.settle();
      expect(demo.types()).toEqual(expected);
    }
  });

  it('[F06] pressed while the acknowledgement is under way, it decides only once the register took that', async () => {
    const demo = await openDemo();
    const register = holding();
    demo.control.between = register.between;
    const request = demo.send(COFFEE, ONE_COFFEE);
    await demo.receive();
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.types()).toEqual(['CardRendered']);

    register.letGo();
    await demo.settle();
    expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
    register.letGo();
    await demo.settle();
    expect(demo.statusOf(request)).toBe('VERIFIED');
  });

  it.each([
    ['refused', REFUSED],
    ['not confirmed', { outcome: 'unknown' }],
  ] as const satisfies readonly (readonly [string, CommandResult])[])(
    '[F06] when the acknowledgement is %s it decides nothing, and the next 9 begins again',
    async (_, answer) => {
      const demo = await openDemo();
      demo.control.between = () => answer;
      const request = demo.send(COFFEE, ONE_COFFEE);
      expect(demo.nine()).toEqual(OK);
      await turns(50);
      expect(demo.types()).toEqual(['CardRendered']);

      demo.control.between = null;
      demo.asked.length = 0;
      expect(demo.nine()).toEqual(OK);
      await demo.settle();
      expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
      expect(demo.statusOf(request)).toBe('VERIFIED');
      expect(demo.bench.capture.records()).toEqual([]);
    },
  );

  it('[F06] a request withdrawn while its acknowledgement is under way is not decided, and neither is the next one for it', async () => {
    const demo = await openDemo();
    const register = holding();
    demo.control.between = register.between;
    const first = demo.send(COFFEE, ONE_COFFEE);
    expect(demo.nine()).toEqual(OK);
    await demo.withdraw();
    const second = demo.send(BREAD, { kind: 'remove' });
    register.letGo(APPLIED);
    await turns(50);
    expect(demo.types()).toEqual(['CardRendered']);
    expect([demo.statusOf(first), demo.statusOf(second)]).toEqual(['WITHDRAWN', 'QUEUED']);
  });

  it('[F06] a late refusal of one request’s acknowledgement has the next request acknowledged no second time', async () => {
    const demo = await openDemo();
    const register = holding();
    demo.control.between = register.between;
    demo.send(COFFEE, ONE_COFFEE);
    await demo.receive();
    await demo.withdraw();
    const second = demo.send(BREAD, { kind: 'remove' });
    await demo.receive();
    register.letGo(REFUSED);
    await demo.settle();
    expect(demo.nine()).toEqual(OK);
    expect(demo.types()).toEqual(['CardRendered', 'CardRendered']);
    register.letGo();
    await demo.settle();
    register.letGo();
    await demo.settle();
    expect(demo.types()).toEqual(['CardRendered', 'CardRendered', 'ApplyRequest']);
    expect(demo.statusOf(second)).toBe('VERIFIED');
  });

  it('[F06] pressed twice in quick succession, before or after the acknowledgement: one approval, announced once', async () => {
    for (const received of [true, false]) {
      const demo = await openDemo();
      demo.send(COFFEE, ONE_COFFEE);
      if (received) await demo.receive();
      expect([demo.nine(), demo.nine()]).toEqual([OK, OK]);
      await demo.settle();
      expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
      expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
      expect(demo.basket().totalPaise).toBe(90_000);
    }
  });

  it('[F06] a second 9 at any moment of the first adds nothing to it', async () => {
    const answers = new Set<string>();
    for (let count = 0; count <= 30; count += 1) {
      const demo = await openDemo();
      demo.send(COFFEE, ONE_COFFEE);
      expect(demo.nine()).toEqual(OK);
      await turns(count);
      const second = demo.nine();
      answers.add(second.ok ? 'ok' : second.error);
      await demo.settle();
      expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
      expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
    }
    // While it waits for the decision, and once it is decided.
    expect([...answers]).toEqual(['ok', 'nothingWaiting']);
  });

  it('[F06] while a decision is under way a further 9 asks for nothing more; after its refusal the next one is judged afresh', async () => {
    const demo = await openDemo();
    const request = await demo.sendAndReceive(COFFEE, ONE_COFFEE);
    demo.asked.length = 0;
    const register = holding();
    demo.control.between = register.between;
    for (let press = 0; press < 3; press += 1) {
      expect(demo.nine()).toEqual(OK);
      await demo.settle();
    }
    expect(demo.types()).toEqual(['ApplyRequest']);

    register.letGo(REFUSED);
    await demo.settle();
    expect(demo.types()).toEqual(['ApplyRequest']);
    expect(demo.nine()).toEqual(OK);
    expect(demo.types()).toEqual(['ApplyRequest', 'ApplyRequest']);
    register.letGo();
    await demo.settle();
    expect(demo.statusOf(request)).toBe('VERIFIED');
  });

  it('[F06] a decision still under way for a request that has closed holds up no later request', async () => {
    const demo = await openDemo();
    await demo.sendAndReceive(COFFEE, ONE_COFFEE);
    const register = holding();
    demo.control.between = register.between;
    expect(demo.nine()).toEqual(OK);
    await demo.withdraw();
    demo.control.between = null;
    const second = await demo.sendAndReceive(BREAD, { kind: 'remove' });

    const later = holding();
    demo.control.between = later.between;
    demo.asked.length = 0;
    expect(demo.nine()).toEqual(OK);
    // The late answer to the first one ends nothing of the second.
    register.letGo();
    await demo.settle();
    expect(demo.nine()).toEqual(OK);
    expect(demo.asked).toMatchObject([{ type: 'ApplyRequest', requestId: second.requestId }]);
    later.letGo();
    await demo.settle();
    expect(demo.statusOf(second)).toBe('VERIFIED');
    expect([demo.quantityOf(COFFEE), demo.quantityOf(BREAD)]).toEqual([2, 0]);
  });

  it('[F06] a withdrawal that came first wins: the register refuses the decision, which is no error', async () => {
    const demo = await openDemo();
    const request = await demo.sendAndReceive(COFFEE, ONE_COFFEE);
    const withdrawal = demo.withdraw();
    expect(demo.nine()).toEqual(OK);
    expect((await withdrawal).ok).toBe(true);
    await demo.settle();
    expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
    expect(demo.statusOf(request)).toBe('WITHDRAWN');
    expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED', 'WITHDRAWN']);
    expect(demo.basket().totalPaise).toBe(SAMPLE_PAISE);
    expect(demo.bench.capture.records()).toEqual([]);
    expect(demo.nine()).toEqual(refusal('nothingWaiting'));
  });

  /** The request expired once and changed nothing on the bill, and the next one is decided. */
  async function expectExpired(demo: Demo, request: Request, heard: string[]): Promise<void> {
    expect(demo.statusOf(request)).toBe('EXPIRED');
    expect(demo.heard()).toEqual(heard);
    expect(demo.basket()).toMatchObject({ state: 'SCANNING', totalPaise: SAMPLE_PAISE });
    expect(demo.quantityOf(COFFEE)).toBe(2);

    const next = await demo.sendAndReceive(BREAD, { kind: 'remove' });
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.statusOf(next)).toBe('VERIFIED');
    expect(demo.basket().totalPaise).toBe(104_000);
    expect(demo.heard()).toEqual([...heard, 'QUEUED', 'DELIVERED', 'VERIFIED']);
    expect(demo.bench.capture.records()).toEqual([]);
  }

  it.each([
    ['reaches the register after that', undefined],
    ['is answered as taken after that', APPLIED],
  ] as const)(
    '[F06] a request that expires while its acknowledgement is held back is not decided, when that %s; the next one is',
    async (_, answer) => {
      const demo = await openDemo();
      const register = holding();
      demo.control.between = register.between;
      const request = demo.send(COFFEE, ONE_COFFEE);
      expect(demo.nine()).toEqual(OK);
      await demo.bench.scheduler.advanceByAsync(EXPIRY_MS);
      expect(demo.statusOf(request)).toBe('EXPIRED');
      expect(demo.nine()).toEqual(refusal('nothingWaiting'));

      demo.control.between = null;
      register.letGo(answer);
      await demo.settle();
      expect(demo.types()).toEqual(['CardRendered']);
      await expectExpired(demo, request, ['QUEUED', 'receiptOutstanding', 'EXPIRED']);
    },
  );

  it('[F06] a request that expires while its decision is held back stays expired: the register refuses the decision, and the next request is decided', async () => {
    const demo = await openDemo();
    const request = await demo.sendAndReceive(COFFEE, ONE_COFFEE);
    const register = holding();
    demo.control.between = register.between;
    expect(demo.nine()).toEqual(OK);
    await demo.bench.scheduler.advanceByAsync(EXPIRY_MS);
    expect(demo.statusOf(request)).toBe('EXPIRED');
    expect(demo.nine()).toEqual(refusal('nothingWaiting'));

    demo.control.between = null;
    register.letGo();
    await demo.settle();
    expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
    await expectExpired(demo, request, ['QUEUED', 'DELIVERED', 'EXPIRED']);
  });
});

describe('[F06] 9 and 8 in one turn', () => {
  it.each([
    ['9, then 8', ['nine', 'eight']],
    ['8, then 9', ['eight', 'nine']],
  ] as const)(
    '[F06] %s, with a request open: one approval, and no Ready from that 8',
    async (_, keys) => {
      for (const received of [true, false]) {
        const demo = await openDemo();
        const request = demo.send(COFFEE, ONE_COFFEE);
        if (received) await demo.receive();
        expect(keys.map((key) => demo[key]())).toEqual(
          keys.map((key) => (key === 'nine' ? OK : refusal('requestOpen'))),
        );
        await demo.settle();
        expect(demo.types()).toEqual(['CardRendered', 'ApplyRequest']);
        expect(demo.statusOf(request)).toBe('VERIFIED');
        expect(demo.heard()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
        expect(demo.basket()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
      }
    },
  );
});

describe('[F06] 8 in a solo demo', () => {
  it('[F06] it marks the checkout ready once, and says so when it already is', async () => {
    const demo = await openDemo();
    expect([demo.eight(), demo.eight()]).toEqual([OK, OK]);
    await demo.settle();
    const { generation } = demo.register.scope;
    expect(demo.asked).toEqual([{ type: 'Ready', generation }]);
    expect(demo.basket()).toMatchObject({ state: 'READY', totalPaise: SAMPLE_PAISE });
    expect(demo.eight()).toEqual(refusal('alreadyReady'));
    await demo.settle();
    expect(demo.heard()).toEqual(['basketReady']);
    expect(demo.asked).toHaveLength(1);
  });

  it.each(OPEN_REQUEST_STATUSES)(
    '[F06] while a request is open it does nothing, also on a checkout that is ready: %s',
    async (status) => {
      for (const ready of [false, true]) {
        const demo = await openDemo();
        if (ready) demo.eight();
        await demo.settle();
        await demo.sendAndReceive(COFFEE, ONE_COFFEE);
        const before = demo.types();
        demo.control.open = (real) => (real === null ? null : { ...real, status });
        expect(demo.eight()).toEqual(refusal('requestOpen'));
        await demo.settle();
        expect(demo.types()).toEqual(before);
        expect(demo.basket().state).toBe(ready ? 'READY' : 'SCANNING');
      }
    },
  );

  it('[F06] a request approved on a ready checkout returns it to scanning, and 8 marks it ready again', async () => {
    const demo = await openDemo();
    demo.eight();
    await demo.settle();
    await demo.sendAndReceive(COFFEE, ONE_COFFEE);
    expect(demo.basket().state).toBe('READY');
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.basket()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
    expect(demo.eight()).toEqual(OK);
    await demo.settle();
    expect(demo.basket()).toMatchObject({ state: 'READY', totalPaise: 90_000 });
  });

  it('[F06] a review closed with no change leaves a ready checkout ready', async () => {
    const demo = await openDemo();
    demo.eight();
    await demo.settle();
    await demo.sendAndReceive(BREAD, { kind: 'priceReview' });
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.eight()).toEqual(refusal('alreadyReady'));
    expect(demo.basket().state).toBe('READY');
  });

  it('[F06] while Ready is under way a further 8 asks for nothing more; after its refusal the next one is judged afresh', async () => {
    const demo = await openDemo();
    const register = holding();
    demo.control.between = register.between;
    for (let press = 0; press < 3; press += 1) {
      expect(demo.eight()).toEqual(OK);
      await demo.settle();
    }
    expect(demo.types()).toEqual(['Ready']);
    register.letGo(REFUSED);
    await demo.settle();
    expect(demo.eight()).toEqual(OK);
    expect(demo.types()).toEqual(['Ready', 'Ready']);
    register.letGo();
    await demo.settle();
    expect(demo.heard()).toEqual(['basketReady']);
  });

  it('[F06] a request sent at any moment of a Ready: the register takes that Ready or refuses it for the request, and the next keys are judged afresh', async () => {
    const states = new Set<string>();
    for (let count = 0; count <= 10; count += 1) {
      const demo = await openDemo();
      const answers: CommandResult[] = [];
      demo.control.between = async (_, take) => {
        const answer = await take();
        answers.push(answer);
        return answer;
      };
      expect(demo.eight()).toEqual(OK);
      // Waiting for no turn at all would already let one pass.
      if (count > 0) await turns(count);
      const request = demo.send(COFFEE, ONE_COFFEE);
      await demo.receive();

      // Ready exactly when the register took it as such and said so.
      const { state } = demo.basket();
      states.add(state);
      const taken = state === 'READY';
      expect(answers[0]).toEqual(taken ? APPLIED : { outcome: 'rejected', reason: 'requestOpen' });
      expect(demo.heard()).toEqual(
        taken ? ['basketReady', 'QUEUED', 'DELIVERED'] : ['QUEUED', 'closeBlocked', 'DELIVERED'],
      );

      expect(demo.eight()).toEqual(refusal('requestOpen'));
      expect(demo.nine()).toEqual(OK);
      await demo.settle();
      expect(demo.statusOf(request)).toBe('VERIFIED');
      expect(demo.basket()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
      expect(demo.eight()).toEqual(OK);
      await demo.settle();
      expect(demo.basket()).toMatchObject({ state: 'READY', totalPaise: 90_000 });
      expect(demo.types()).toEqual(['Ready', 'CardRendered', 'ApplyRequest', 'Ready']);
    }
    // The request came before the register's turn for Ready, and after it.
    expect([...states]).toEqual(['SCANNING', 'READY']);
  });

  it('[F06] a Ready held back while a request is sent: refused if it reaches the register before the decision, taken with the new total if after it', async () => {
    for (const decided of [false, true]) {
      const demo = await openDemo();
      const register = holding();
      demo.control.between = register.between;
      expect(demo.eight()).toEqual(OK);
      demo.control.between = null;
      const request = await demo.sendAndReceive(COFFEE, ONE_COFFEE);
      expect(demo.eight()).toEqual(refusal('requestOpen'));
      const decide = async (): Promise<void> => {
        expect(demo.nine()).toEqual(OK);
        await demo.settle();
        expect(demo.statusOf(request)).toBe('VERIFIED');
        expect(demo.basket()).toMatchObject({ state: 'SCANNING', totalPaise: 90_000 });
      };

      if (decided) await decide();
      expect(demo.basket().state).toBe('SCANNING');
      register.letGo();
      await demo.settle();
      expect(demo.basket().state).toBe(decided ? 'READY' : 'SCANNING');
      expect(demo.heard().at(-1)).toBe(decided ? 'basketReady' : 'closeBlocked');
      if (!decided) {
        await decide();
        expect(demo.eight()).toEqual(OK);
        await demo.settle();
      }
      expect(demo.basket()).toMatchObject({ state: 'READY', totalPaise: 90_000 });
      expect(demo.heard().filter((said) => said === 'basketReady')).toHaveLength(1);
      expect(demo.eight()).toEqual(refusal('alreadyReady'));
    }
  });
});

describe('[F06] the scans of a solo demo', () => {
  const demoAt = (scans: number): Promise<Demo> =>
    openDemo(serviceDeps(), callHandle('callera'), { scans });
  const linesOf = (demo: Demo) =>
    demo.basket().lines.map(({ sku, quantity }) => [sku, quantity] as const);
  const skusAsked = (demo: Demo) =>
    demo.asked.map((action) => (action.type === 'Scan' ? action.sku : action.type));

  it('[F06] each signal scans the next item of the list, one unit, and nothing is scanned without one', async () => {
    const demo = await demoAt(0);
    await demo.bench.scheduler.advanceByAsync(EXPIRY_MS);
    expect(demo.asked).toEqual([]);
    expect(demo.basket()).toMatchObject({ lines: [], totalPaise: 0 });

    const totals: number[] = [];
    for (let nth = 0; nth < SOLO_SCANS.length; nth += 1) {
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
      totals.push(demo.basket().totalPaise);
      await demo.bench.scheduler.advanceByAsync(EXPIRY_MS);
    }
    const { generation } = demo.register.scope;
    expect(demo.asked).toEqual(SOLO_SCANS.map((sku) => ({ type: 'Scan', generation, sku })));
    expect(totals).toEqual([24_000, 64_000, 88_000, 98_000, SAMPLE_PAISE]);
    expect(linesOf(demo)).toEqual([
      [COFFEE, 2],
      [RICE, 1],
      [BREAD, 1],
      [TEA, 1],
    ]);
    // A scan is a change of the bill, which the call follows itself: nothing is announced.
    expect(demo.heard()).toEqual([]);
    expect(demo.bench.capture.lines).toEqual([]);
  });

  it('[F06] after the last item, and on a checkout that is ready, nothing is left to scan', async () => {
    const demo = await demoAt(SOLO_SCANS.length);
    expect(demo.scan()).toEqual(refusal('allScanned'));
    expect(demo.eight()).toEqual(OK);
    await demo.settle();
    expect(demo.scan()).toEqual(refusal('allScanned'));
    expect(demo.types()).toEqual(['Ready']);
    expect(demo.basket()).toMatchObject({ state: 'READY', totalPaise: SAMPLE_PAISE });
  });

  it('[F06] a checkout that is ready before the last scan, which no key of the call can bring about, gets no more', async () => {
    const demo = await demoAt(2);
    demo.control.basket = (real) =>
      real && { ...real, basket: { ...real.basket, state: 'READY' as const } };
    expect(demo.scan()).toEqual(refusal('allScanned'));
    await demo.settle();
    expect(demo.asked).toEqual([]);
  });

  it('[F06] a signal while a scan is under way asks for nothing more, and the next one scans the next item', async () => {
    const demo = await demoAt(0);
    const register = holding();
    demo.control.between = register.between;
    for (let count = 0; count < 3; count += 1) {
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
    }
    expect(skusAsked(demo)).toEqual([COFFEE]);
    register.letGo();
    await demo.settle();
    expect(demo.scan()).toEqual(OK);
    expect(skusAsked(demo)).toEqual([COFFEE, RICE]);
    register.letGo();
    await demo.settle();
    expect(linesOf(demo)).toEqual([
      [COFFEE, 1],
      [RICE, 1],
    ]);
  });

  it.each([0, 1, 2, 3, 4])(
    '[F06] with %i scanned, 8 and “I’m finished” are told that it still scans, also while the last scan is under way',
    async (scans) => {
      const demo = await demoAt(scans);
      expect(demo.eight()).toEqual(refusal('stillScanning'));
      const register = holding();
      demo.control.between = register.between;
      expect(demo.scan()).toEqual(OK);
      expect(demo.eight()).toEqual(refusal('stillScanning'));
      expect(demo.nine()).toEqual(refusal('nothingWaiting'));
      register.letGo();
      await demo.settle();
      demo.control.between = null;
      expect(demo.eight()).toEqual(scans === 4 ? OK : refusal('stillScanning'));
      await demo.settle();
      expect(demo.basket().state).toBe(scans === 4 ? 'READY' : 'SCANNING');
    },
  );

  it.each(OPEN_REQUEST_STATUSES)(
    '[F06] while a request is %s nothing is scanned, and 8 names the request first; the scans go on once it is closed',
    async (status) => {
      const demo = await demoAt(3);
      await demo.sendAndReceive(COFFEE, ONE_COFFEE);
      demo.asked.length = 0;
      demo.control.open = (real) => (real === null ? null : { ...real, status });
      expect(demo.scan()).toEqual(refusal('requestOpen'));
      expect(demo.eight()).toEqual(refusal('requestOpen'));
      await demo.settle();
      expect(demo.asked).toEqual([]);

      demo.control.open = (real) => real;
      expect(demo.nine()).toEqual(OK);
      await demo.settle();
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
      expect(linesOf(demo)).toEqual([
        [COFFEE, 1],
        [RICE, 1],
        [BREAD, 1],
      ]);
    },
  );

  it('[F06] a removal changes nothing of the list: an item still to come is scanned again, and one that has been is not', async () => {
    const demo = await demoAt(2);
    for (const sku of [COFFEE, RICE]) {
      await demo.sendAndReceive(sku, { kind: 'remove' });
      expect(demo.nine()).toEqual(OK);
      await demo.settle();
    }
    expect(demo.basket().totalPaise).toBe(0);
    demo.asked.length = 0;
    for (let count = 2; count < SOLO_SCANS.length; count += 1) {
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
    }
    expect(skusAsked(demo)).toEqual([COFFEE, BREAD, TEA]);
    expect(demo.scan()).toEqual(refusal('allScanned'));
    expect(demo.basket().totalPaise).toBe(50_000);
  });

  /** The shopper's request for items that are not on the bill, confirmed. */
  function sendAddition({ register: { requests, scope } }: Demo, sku: string, quantity: number) {
    const drafted = requests.draftItem(scope, { kind: 'addItem', sku, variant: 'std', quantity });
    if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
    const submitted = requests.submit(scope, drafted.value.draftId);
    if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
    return submitted.value;
  }

  it('[T02] an addition leaves out the next scan of its item only once it is on the bill, not for an approval that was refused or is under way', async () => {
    const demo = await demoAt(4);
    const request = sendAddition(demo, TEA, 1);
    await demo.receive();
    demo.control.between = () => REFUSED;
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.statusOf(request)).toBe('DELIVERED');
    demo.control.between = null;
    await demo.withdraw();
    expect(demo.eight()).toEqual(refusal('stillScanning'));

    const again = sendAddition(demo, TEA, 1);
    await demo.receive();
    const register = holding();
    demo.control.between = register.between;
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.scan()).toEqual(refusal('requestOpen'));
    register.letGo();
    await demo.settle();
    demo.control.between = null;
    expect(demo.statusOf(again)).toBe('VERIFIED');
    demo.asked.length = 0;
    expect(demo.scan()).toEqual(refusal('allScanned'));
    expect(demo.asked).toEqual([]);
    expect(demo.basket().totalPaise).toBe(SAMPLE_PAISE);
  });

  it('[T02] an item whose scan has failed, and that a request then added, is not tried again; the item after it has its own three tries', async () => {
    const demo = await demoAt(3);
    demo.control.between = () => REFUSED;
    for (let count = 1; count < SCAN_TRIES; count += 1) {
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
    }
    demo.control.between = null;
    sendAddition(demo, BREAD, 1);
    await demo.receive();
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    demo.asked.length = 0;
    demo.control.between = () => REFUSED;
    for (let count = 1; count <= SCAN_TRIES; count += 1) {
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
    }
    expect(skusAsked(demo)).toEqual([TEA, TEA, TEA]);
    expect(demo.scan()).toEqual(refusal('allScanned'));
  });

  it('[T02] an addition that a scan under way settles before the approval reaches the register leaves out nothing: the unit came with the scan', async () => {
    const demo = await demoAt(0);
    const register = holding();
    demo.control.between = register.between;
    expect(demo.scan()).toEqual(OK);
    demo.control.between = null;
    const request = sendAddition(demo, COFFEE, 1);
    await demo.receive();
    const approval = holding();
    demo.control.between = approval.between;
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    register.letGo();
    await demo.settle();
    expect(demo.register.requests.request(demo.register.scope, request.requestId)).toMatchObject({
      status: 'VERIFIED',
      origin: 'MANUAL',
    });
    approval.letGo();
    await demo.settle();
    demo.control.between = null;
    demo.asked.length = 0;
    for (let count = 1; count < SOLO_SCANS.length; count += 1) {
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
    }
    expect(skusAsked(demo)).toEqual(SOLO_SCANS.slice(1));
    expect(demo.basket().totalPaise).toBe(SAMPLE_PAISE);
  });

  it('[T02] an addition that is verified while a scan is still unanswered: that scan keeps its place, and nothing after it is lost', async () => {
    const demo = await demoAt(3);
    const register = holding();
    demo.control.between = register.between;
    expect(demo.scan()).toEqual(OK);
    demo.control.between = null;
    sendAddition(demo, BREAD, 1);
    await demo.receive();
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.scan()).toEqual(OK);
    expect(demo.eight()).toEqual(refusal('stillScanning'));
    register.letGo(REFUSED);
    await demo.settle();
    demo.asked.length = 0;
    expect(demo.scan()).toEqual(OK);
    await demo.settle();
    expect(skusAsked(demo)).toEqual([TEA]);
    expect(demo.basket().totalPaise).toBe(SAMPLE_PAISE);
    expect(demo.eight()).toEqual(OK);
  });

  const NOT_TAKEN: readonly (readonly [string, Between])[] = [
    ['refused', () => REFUSED],
    ['answered as unknown', () => ({ outcome: 'unknown' })],
    ['a rejected promise', () => Promise.reject(new Error('no luck with 24000 of COF-I'))],
    [
      'a throw',
      () => {
        throw new Error('no luck with 24000 of COF-I');
      },
    ],
  ];

  /** Fixed, and written out here, so that a changed number is seen. */
  const TRIES = 3;

  it.each(NOT_TAKEN)(
    '[F06] a scan that is %s is logged once in fixed words, and the next signals try that same item again, three times in all',
    async (_, between) => {
      expect(SCAN_TRIES).toBe(TRIES);
      const demo = await demoAt(1);
      demo.control.between = between;
      const unhandled = await unhandledDuring(async () => {
        for (let count = 0; count < TRIES - 1; count += 1) {
          expect(demo.scan()).toEqual(OK);
          await demo.settle();
        }
      });
      expect(unhandled).toEqual([]);
      expect(skusAsked(demo)).toEqual([RICE, RICE]);
      expect(demo.eight()).toEqual(refusal('stillScanning'));
      const { capture } = demo.bench;
      expect(capture.records()).toMatchObject([
        { step: 'Scan', msg: 'A step of the simulated cashier failed.' },
      ]);
      expect(levelsOf(capture)).toEqual([50]);
      for (const secret of ['no luck', RICE, COFFEE, '24000', demo.register.scope.basketId]) {
        expect(capture.lines.join('\n')).not.toContain(secret);
      }

      demo.control.between = null;
      for (let count = 1; count < SOLO_SCANS.length; count += 1) {
        expect(demo.scan()).toEqual(OK);
        await demo.settle();
      }
      expect(demo.basket().totalPaise).toBe(SAMPLE_PAISE);
      expect(capture.records()).toHaveLength(1);
    },
  );

  /** Gives the signal for the next scan until nothing is left, and tells how often it was taken. */
  async function scanToTheEnd(demo: Demo): Promise<number> {
    let taken = 0;
    for (; demo.scan().ok; taken += 1) {
      if (taken > 50) throw new Error('The scans do not end.');
      await demo.settle();
    }
    expect(demo.scan()).toEqual(refusal('allScanned'));
    return taken;
  }

  /** So many lines in the log, one for each place that failed, and nothing of an item in them. */
  function expectFailedPlaces(demo: Demo, places: number): void {
    const { capture } = demo.bench;
    expect(capture.records().map(({ step, msg }) => [step, msg])).toEqual(
      Array(places).fill(['Scan', 'A step of the simulated cashier failed.']),
    );
    for (const secret of ['no luck', ...SOLO_SCANS, '24000', demo.register.scope.basketId]) {
      expect(capture.lines.join('\n')).not.toContain(secret);
    }
  }

  it.each(NOT_TAKEN)(
    '[F06] an item whose scan is %s every time is left out after the third try: the next one follows, and 8 gives the review total of what is on the bill',
    async (_, between) => {
      const demo = await demoAt(0);
      demo.control.between = (action, take) =>
        action.type === 'Scan' && action.sku === RICE ? between(action, take) : take();
      const unhandled = await unhandledDuring(async () => {
        expect(await scanToTheEnd(demo)).toBe(SOLO_SCANS.length + TRIES - 1);
      });
      expect(unhandled).toEqual([]);
      expect(skusAsked(demo)).toEqual([COFFEE, RICE, RICE, RICE, COFFEE, BREAD, TEA]);
      expect(linesOf(demo)).toEqual([
        [COFFEE, 2],
        [BREAD, 1],
        [TEA, 1],
      ]);
      expectFailedPlaces(demo, 1);
      expect(demo.eight()).toEqual(OK);
      await demo.settle();
      expect(demo.basket()).toMatchObject({ state: 'READY', totalPaise: 74_000 });
      expect(demo.heard()).toEqual(['basketReady']);
    },
  );

  it('[F06] the last item, refused every time: 8 is told that it still scans until it is left out', async () => {
    const demo = await demoAt(4);
    demo.control.between = (action, take) => (action.type === 'Scan' ? REFUSED : take());
    for (let count = 0; count < TRIES; count += 1) {
      expect(demo.eight()).toEqual(refusal('stillScanning'));
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
    }
    expect(demo.scan()).toEqual(refusal('allScanned'));
    expect(demo.eight()).toEqual(OK);
    await demo.settle();
    expect(demo.basket()).toMatchObject({ state: 'READY', totalPaise: 98_000 });
  });

  it('[F06] every item refused every time: each is tried three times, the list ends, and 8 marks the empty bill ready', async () => {
    const demo = await demoAt(0);
    demo.control.between = (action, take) => (action.type === 'Scan' ? REFUSED : take());
    expect(await scanToTheEnd(demo)).toBe(TRIES * SOLO_SCANS.length);
    expect(skusAsked(demo)).toEqual(SOLO_SCANS.flatMap((sku) => [sku, sku, sku]));
    expectFailedPlaces(demo, SOLO_SCANS.length);
    expect(demo.eight()).toEqual(OK);
    await demo.settle();
    expect(demo.basket()).toMatchObject({ state: 'READY', lines: [], totalPaise: 0 });
    expect(demo.heard()).toEqual(['basketReady']);
  });

  it('[F06] a signal that comes while a try is under way is no try of its own', async () => {
    const demo = await demoAt(1);
    const register = holding();
    demo.control.between = register.between;
    for (let count = 0; count < TRIES; count += 1) {
      for (let again = 0; again < TRIES; again += 1) {
        expect(demo.scan()).toEqual(OK);
        await demo.settle();
      }
      expect(skusAsked(demo)).toEqual(Array(count + 1).fill(RICE));
      register.letGo(REFUSED);
      await demo.settle();
    }
    expect(demo.scan()).toEqual(OK);
    expect(skusAsked(demo).at(-1)).toBe(COFFEE);
    register.letGo();
    await demo.settle();
  });

  it('[F06] another item that fails later is logged too, once', async () => {
    const demo = await demoAt(0);
    for (let nth = 0; nth < SOLO_SCANS.length; nth += 1) {
      demo.control.between = () => REFUSED;
      for (let count = 0; count < 2; count += 1) {
        demo.scan();
        await demo.settle();
      }
      demo.control.between = null;
      demo.scan();
      await demo.settle();
    }
    expect(demo.basket().totalPaise).toBe(SAMPLE_PAISE);
    expect(demo.bench.capture.records()).toHaveLength(SOLO_SCANS.length);
  });

  it.each([
    ['unknown', (): CommandResult => ({ outcome: 'unknown' })],
    [
      'an error',
      (): CommandResult => {
        throw new Error('the answer was lost');
      },
    ],
  ])(
    '[F06] an item that is on the bill though its scan was answered with %s is not scanned twice',
    async (_, answer) => {
      const demo = await demoAt(0);
      demo.control.between = async (_action, take) => {
        await take();
        return answer();
      };
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
      demo.control.between = null;
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
      expect(linesOf(demo)).toEqual([
        [COFFEE, 1],
        [RICE, 1],
      ]);
      expect(demo.bench.capture.records()).toEqual([]);
    },
  );

  it('[T02] closed while a scan is held back, it logs nothing for it, asks for nothing more and answers a closed checkout', async () => {
    for (const registerCloses of [false, true]) {
      const demo = await demoAt(1);
      const register = holding();
      const unhandled = await unhandledDuring(async () => {
        demo.control.between = register.between;
        expect(demo.scan()).toEqual(OK);
        demo.cashier.close();
        if (registerCloses) demo.register.close();
        register.letGo(registerCloses ? undefined : REFUSED);
        await demo.settle();
      });
      expect(unhandled).toEqual([]);
      expect(demo.scan()).toEqual(refusal('basketClosed'));
      await demo.settle();
      expect(skusAsked(demo)).toEqual([RICE]);
      expect(demo.bench.capture.records()).toEqual([]);
    }
  });

  it('[T02] two demos at once: each cashier keeps its own place in the list', async () => {
    const bench = serviceDeps();
    const first = await openDemo(bench, callHandle('callera'), { scans: 0 });
    const second = await openDemo(bench, callHandle('callerb'), { scans: 0 });
    for (let count = 0; count < 3; count += 1) {
      first.scan();
      await first.settle();
    }
    expect(second.basket()).toMatchObject({ lines: [], totalPaise: 0 });
    first.send(COFFEE, ONE_COFFEE);
    expect(first.scan()).toEqual(refusal('requestOpen'));
    for (let nth = 0; nth < SOLO_SCANS.length; nth += 1) {
      expect(second.scan()).toEqual(OK);
      await second.settle();
    }
    expect(second.basket().totalPaise).toBe(SAMPLE_PAISE);
    expect(first.basket().totalPaise).toBe(88_000);
  });
});

describe('[F06] a checkout that is closed or gone', () => {
  const OVER: readonly (readonly [string, (real: Snapshot | null) => Snapshot | null])[] = [
    ['closed', (real) => real && { ...real, basket: { ...real.basket, state: 'CLOSED' } }],
    ['gone', () => null],
  ];
  it.each(OVER)(
    '[F06] every signal is told that it is closed before anything else, before the last scan too, when it is %s',
    async (_, view) => {
      const early = await openDemo(serviceDeps(), callHandle('callera'), { scans: 2 });
      early.control.basket = view;
      expect([early.nine(), early.eight(), early.scan()]).toEqual(
        Array(3).fill(refusal('basketClosed')),
      );
      await early.settle();
      expect(early.asked).toEqual([]);

      const demo = await openDemo();
      demo.control.basket = view;
      expect([demo.nine(), demo.eight()]).toEqual([
        refusal('basketClosed'),
        refusal('basketClosed'),
      ]);
      // Also with a request that would wait for a decision.
      demo.control.basket = (real) => real;
      await demo.sendAndReceive(COFFEE, ONE_COFFEE);
      demo.control.basket = view;
      demo.asked.length = 0;
      expect([demo.nine(), demo.eight()]).toEqual([
        refusal('basketClosed'),
        refusal('basketClosed'),
      ]);
      await demo.settle();
      expect(demo.asked).toEqual([]);
    },
  );
});

describe('[F06] an action that fails', () => {
  const FAILURES: readonly (readonly [string, (message: string) => Between])[] = [
    ['a rejected promise', (message) => () => Promise.reject(new Error(message))],
    [
      'a throw',
      (message) => () => {
        throw new Error(message);
      },
    ],
  ];
  const STEPS: readonly (readonly [SoloAction['type'], string, Proposal])[] = [
    ['CardRendered', COFFEE, ONE_COFFEE],
    ['ApplyRequest', COFFEE, ONE_COFFEE],
    ['CloseReview', BREAD, { kind: 'priceReview' }],
  ];

  /** One line, at the level of an error, of fixed words: nothing of the error, the request or the basket. */
  function expectOneLine(demo: Demo, step: string, secrets: readonly string[]): void {
    const { capture } = demo.bench;
    expect(capture.records()).toMatchObject([
      { step, msg: 'A step of the simulated cashier failed.' },
    ]);
    expect(levelsOf(capture)).toEqual([50]);
    expect(Object.keys(capture.records()[0] ?? {})).not.toContain('err');
    for (const secret of secrets) expect(capture.lines.join('\n')).not.toContain(secret);
  }

  for (const [how, failing] of FAILURES) {
    it.each(STEPS)(
      `[F06] ${how} at %s is logged once with no identifier, escapes nothing, and the next 9 decides`,
      async (type, sku, proposal) => {
        const demo = await openDemo();
        const request = demo.send(sku, proposal);
        const { requestId, basketId } = request;
        const fail = failing(`no luck with ${requestId} of ${basketId}`);
        demo.control.between = (action, take) =>
          action.type === type ? fail(action, take) : take();
        // 9 comes before the timer, which makes the acknowledgement that failed for 9 once more.
        expect(demo.nine()).toEqual(OK);
        await demo.receive();
        const tries = demo.types().filter((asked) => asked === type).length;
        expect(tries).toBe(type === 'CardRendered' ? 2 : 1);
        expect(demo.bench.capture.records()).toHaveLength(tries);
        if (tries === 1) expectOneLine(demo, type, ['no luck', requestId, basketId]);
        expect(demo.openRequest()?.requestId).toBe(requestId);

        demo.control.between = null;
        expect(demo.nine()).toEqual(OK);
        await demo.settle();
        expect(demo.openRequest()).toBeNull();
        expect(demo.heard()).toHaveLength(3);
        expect(demo.bench.capture.records()).toHaveLength(tries);
      },
    );

    it(`[F06] ${how} at the acknowledgement does not leave the timer, and is logged once when 9 waits for it too`, async () => {
      const demo = await openDemo();
      const { requestId, basketId } = demo.send(COFFEE, ONE_COFFEE);
      demo.control.between = failing(`no luck with ${requestId}`);
      // A timer that throws would be thrown from here.
      demo.bench.scheduler.advanceBy(RECEIPT_MS);
      expect(demo.nine()).toEqual(OK);
      await turns(50);
      expect(demo.types()).toEqual(['CardRendered']);
      expectOneLine(demo, 'CardRendered', ['no luck', requestId, basketId]);
    });

    it(`[F06] ${how} at Ready is logged once, escapes nothing, and the next 8 marks it ready`, async () => {
      const demo = await openDemo();
      const { basketId } = demo.register.scope;
      demo.control.between = failing(`no luck with ${basketId}`);
      expect(demo.eight()).toEqual(OK);
      await demo.settle();
      expectOneLine(demo, 'Ready', ['no luck', basketId]);
      demo.control.between = null;
      expect(demo.eight()).toEqual(OK);
      await demo.settle();
      expect(demo.basket().state).toBe('READY');
    });
  }

  it('[F06] a register that cannot be read is acted on by neither key nor timer, and each try is logged once', async () => {
    const demo = await openDemo();
    const request = demo.send(COFFEE, ONE_COFFEE);
    const unreadable = (): never => {
      throw new Error(`no luck with ${request.requestId}`);
    };
    demo.control.open = unreadable;
    demo.bench.scheduler.advanceBy(RECEIPT_MS);
    expectOneLine(demo, 'read', ['no luck', request.requestId]);
    expect([demo.nine(), demo.eight()]).toEqual([refusal('basketClosed'), refusal('basketClosed')]);
    expect(demo.bench.capture.records()).toHaveLength(3);
    expect(demo.asked).toEqual([]);

    demo.control.open = (real) => real;
    expect(demo.nine()).toEqual(OK);
    await demo.settle();
    expect(demo.statusOf(request)).toBe('VERIFIED');
  });

  it('[F06] a log that fails too stops nothing', async () => {
    const bench = serviceDeps();
    const logger = Object.create(bench.deps.logger, {
      error: {
        value: () => {
          throw new Error('the log failed');
        },
      },
    }) as Bench['deps']['logger'];
    const demo = await openDemo({ ...bench, deps: { ...bench.deps, logger } });
    demo.control.between = () => Promise.reject(new Error('the register failed'));
    expect(demo.eight()).toEqual(OK);
    await demo.settle();
    demo.control.between = null;
    expect(demo.eight()).toEqual(OK);
    await demo.settle();
    expect(demo.basket().state).toBe('READY');
  });
});

describe('[T02] the end of the simulated cashier', () => {
  it('[T02] closed before its turn, it leaves no timer and no subscription, and acknowledges nothing', async () => {
    const demo = await openDemo();
    // Two new cards in one turn.
    demo.send(BREAD, { kind: 'remove' });
    await demo.withdraw();
    const request = demo.send(COFFEE, ONE_COFFEE);
    const { scheduler } = demo.bench;
    /** The register's own for an open request: the notice of a late receipt, and the expiry. */
    const ofTheRegister = 2;
    expect(scheduler.pendingCount()).toBe(ofTheRegister + 1);
    demo.cashier.close();
    expect(scheduler.pendingCount()).toBe(ofTheRegister);
    expect(demo.inbox.ended).toBe(1);

    demo.cashier.close();
    expect(scheduler.pendingCount()).toBe(ofTheRegister);
    expect(demo.inbox.ended).toBe(1);
    await demo.receive();
    expect(demo.statusOf(request)).toBe('QUEUED');
    expect(demo.asked).toEqual([]);
  });

  it('[T02] closed, it answers every key with a closed checkout, and a card that comes late starts nothing', async () => {
    const demo = await openDemo();
    demo.cashier.close();
    demo.send(COFFEE, ONE_COFFEE);
    const [card] = demo.cards;
    if (card === undefined) throw new Error('expected a card');
    const pending = demo.bench.scheduler.pendingCount();
    demo.inbox.deliver(card);
    expect(demo.bench.scheduler.pendingCount()).toBe(pending);
    expect([demo.nine(), demo.eight()]).toEqual([refusal('basketClosed'), refusal('basketClosed')]);
    await demo.receive();
    expect(demo.asked).toEqual([]);
    // The basket itself still stands: it is the cashier that is gone.
    expect(demo.basket().state).toBe('SCANNING');
  });

  it('[T02] closed at any moment of a 9, it asks for nothing after that', async () => {
    const askedBefore = new Set<number>();
    for (let count = 0; count <= 30; count += 1) {
      const demo = await openDemo();
      demo.send(COFFEE, ONE_COFFEE);
      demo.nine();
      await turns(count);
      demo.cashier.close();
      const before = demo.asked.length;
      askedBefore.add(before);
      await demo.receive();
      expect(demo.asked).toHaveLength(before);
      expect(demo.bench.capture.records()).toEqual([]);
    }
    // Between the acknowledgement and the decision, and after both.
    expect([...askedBefore]).toEqual([1, 2]);
  });

  it.each([
    ['taken by a register that still stands', false],
    ['refused by a register that is closed too', true],
  ] as const)(
    '[T02] closed while a Ready is held back, later %s: it asks for nothing more, logs nothing and leaves no rejection',
    async (_, registerCloses) => {
      const demo = await openDemo();
      const register = holding();
      const unhandled = await unhandledDuring(async () => {
        demo.control.between = register.between;
        expect(demo.eight()).toEqual(OK);
        demo.cashier.close();
        if (registerCloses) demo.register.close();
        expect(demo.eight()).toEqual(refusal('basketClosed'));
        register.letGo();
        await demo.settle();
      });
      expect(unhandled).toEqual([]);
      expect(demo.types()).toEqual(['Ready']);
      expect(demo.bench.capture.records()).toEqual([]);
      expect(demo.heard()).toEqual(registerCloses ? [] : ['basketReady']);
      expect(demo.register.snapshot()?.basket.state).toBe(registerCloses ? undefined : 'READY');
      expect(demo.eight()).toEqual(refusal('basketClosed'));
    },
  );

  it('[T02] a Ready that fails only after the close is logged once like any other, with no rejection left and nothing more asked', async () => {
    const demo = await openDemo();
    const register = holding();
    const unhandled = await unhandledDuring(async () => {
      demo.control.between = register.between;
      expect(demo.eight()).toEqual(OK);
      demo.cashier.close();
      register.letGo(Promise.reject(new Error('the register failed')));
      await demo.settle();
    });
    expect(unhandled).toEqual([]);
    expect(demo.types()).toEqual(['Ready']);
    expect(demo.bench.capture.records()).toMatchObject([{ step: 'Ready' }]);
    expect(demo.basket().state).toBe('SCANNING');
  });
});

describe('[T02] what the simulated cashier can reach', () => {
  it('[T02] a whole demo takes the five actions and no other, with its own capability: empty, ₹1,140, ₹900, ₹860, ready, and nothing declined', async () => {
    const demo = await openDemo(serviceDeps(), callHandle('callera'), { scans: 0 });
    expect(demo.basket()).toMatchObject({ lines: [], totalPaise: 0 });
    for (let nth = 0; nth < SOLO_SCANS.length; nth += 1) {
      expect(demo.scan()).toEqual(OK);
      await demo.settle();
    }
    expect(demo.basket().totalPaise).toBe(SAMPLE_PAISE);
    const steps = [
      [COFFEE, ONE_COFFEE, 90_000],
      [RICE, { kind: 'discountReview' }, 86_000],
      [TEA, { kind: 'discountReview' }, 86_000],
    ] as const satisfies readonly (readonly [string, Proposal, number])[];
    for (const [sku, proposal, total] of steps) {
      await demo.sendAndReceive(sku, proposal);
      expect(demo.nine()).toEqual(OK);
      await demo.settle();
      expect(demo.basket().totalPaise).toBe(total);
    }
    expect(demo.eight()).toEqual(OK);
    await demo.settle();
    expect(demo.basket()).toMatchObject({ state: 'READY', totalPaise: 86_000 });
    expect(new Set(demo.types())).toEqual(new Set(SOLO_ACTION_TYPES));
    expect(demo.heard()).not.toContain('DECLINED');
  });

  it('[T02] its code names no other action of a cashier', () => {
    const source = readFileSync(new URL('./index.ts', import.meta.url), 'utf8');
    const named = CASHIER_COMMAND_TYPES.filter((type) =>
      new RegExp(String.raw`\b${type}\b`).test(source),
    );
    expect([...named].sort()).toEqual([...SOLO_ACTION_TYPES].sort());
  });

  it('[T02] two demos at once: the keys of one move its own basket alone', async () => {
    const bench = serviceDeps();
    const first = await openDemo(bench, callHandle('callera'));
    const second = await openDemo(bench, callHandle('callerb'));
    const waiting = second.send(COFFEE, ONE_COFFEE);
    await first.sendAndReceive(BREAD, { kind: 'remove' });
    expect(first.nine()).toEqual(OK);
    await first.settle();
    first.eight();
    await first.settle();
    expect(first.basket()).toMatchObject({ state: 'READY', totalPaise: 104_000 });

    expect(second.types()).toEqual(['CardRendered']);
    expect(second.statusOf(waiting)).toBe('DELIVERED');
    expect(second.basket()).toMatchObject({ state: 'SCANNING', totalPaise: SAMPLE_PAISE });
    first.cashier.close();
    expect(second.nine()).toEqual(OK);
    await second.settle();
    expect(second.basket().totalPaise).toBe(90_000);
  });
});
