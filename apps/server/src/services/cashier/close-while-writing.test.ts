/*
 * Ready and End pressed while an approved register write is still running. The request is open, so
 * Ready is refused at the press, and so is End when the basket is ready: the shopper is told once,
 * the press does not wait for the write, and it has no effect later. End while scanning, Reset and
 * the cashier's own edits still wait their turn behind the write. So does an End that names another
 * state than the basket is in: it is judged by the state it finds in its turn, and if that is still
 * another, it is refused for the state and the shopper hears nothing.
 */
import type { CommandResult, LaneLabel, Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { CommitFault } from '../ports.js';
import { lineChange } from '../requests/test-support.js';
import {
  COFFEE,
  LANE_A,
  LANE_B,
  RICE,
  TEA,
  callHandle,
  createBench,
  type Bench,
  type TimelineEntry,
} from './test-support.js';

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
const CALL = callHandle('call-a');
const CALL_B = callHandle('call-b');

/** How long a slow register write takes: well past the point where the request turns UNCERTAIN. */
const SLOW_MS = 30_000;
/** An approved request without a verified result turns UNCERTAIN this long after its approval. */
const UNCERTAIN_MS = 10_000;
/** The shopper hears that the register is awaited this long after the approval. */
const WAITING_NOTICE_MS = 2_000;

type Close = 'Ready' | 'End';
type Approved = 'APPROVED_PENDING' | 'UNCERTAIN';

const APPROVED_STATUSES = ['APPROVED_PENDING', 'UNCERTAIN'] as const;

/** Every press the open request refuses while its approved write runs. */
const REFUSED_PRESSES = APPROVED_STATUSES.flatMap((status) => [
  { status, close: 'Ready', state: 'SCANNING' } as const,
  { status, close: 'Ready', state: 'READY' } as const,
  { status, close: 'End', state: 'READY' } as const,
]);

interface Press {
  /** The answer so far: null while the press waits. */
  readonly answer: () => CommandResult | null;
}

/** The state End names when it is pressed now: the one the basket is in. */
function stateNow(bench: Bench, lane: LaneLabel): 'SCANNING' | 'READY' {
  const { state } = bench.basket(lane);
  if (state === 'CLOSED') throw new Error('End is not pressed on a closed basket');
  return state;
}

/** Sends an action for the lane's current generation and keeps its answer. */
function press(bench: Bench, type: Close | 'Reset', lane: LaneLabel = LANE_A): Press {
  let answer: CommandResult | null = null;
  const action = type === 'End' ? { type, state: stateNow(bench, lane) } : { type };
  void bench.actNow(lane, action).then((result) => {
    answer = result;
  });
  return { answer: () => answer };
}

/** Presses End with the state its button was drawn for, whatever state the basket is in. */
function pressEnd(bench: Bench, state: 'SCANNING' | 'READY'): Press {
  let answer: CommandResult | null = null;
  void bench.actNow(LANE_A, { type: 'End', state }).then((result) => {
    answer = result;
  });
  return { answer: () => answer };
}

/** A lane with the sample loaded and a linked call, marked Ready when the test needs it. */
async function openLane(bench: Bench, state: 'SCANNING' | 'READY'): Promise<void> {
  bench.open(LANE_A);
  await bench.loadSample(LANE_A);
  bench.linkCall(LANE_A, CALL);
  if (state === 'READY') expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
  expect(bench.basket(LANE_A).state).toBe(state);
}

const sendCoffee = (bench: Bench): Request =>
  bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });

/** The cashier approves, and the approved write starts with this fault. Later writes have none. */
async function approveWith(bench: Bench, request: Request, fault: CommitFault): Promise<void> {
  const reads = bench.faults.commitReads(LANE_A);
  bench.faults.setCommitFault(LANE_A, fault);
  expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);
  await bench.settle();
  bench.faults.clear(LANE_A);
  expect(bench.faults.commitReads(LANE_A)).toBe(reads + 1);
  expect(statusOf(bench, request)).toBe('APPROVED_PENDING');
}

/** A lane whose approved write has started and takes SLOW_MS from now. */
async function slowApproval(bench: Bench, state: 'SCANNING' | 'READY'): Promise<Request> {
  await openLane(bench, state);
  const request = sendCoffee(bench);
  await approveWith(bench, request, { kind: 'delay', delayMs: SLOW_MS });
  expect(bench.line(LANE_A, COFFEE).quantity).toBe(2);
  expect(bench.basket(LANE_A).state).toBe(state);
  return request;
}

/** Moves from the approval to the given status. Returns the time left until the write lands. */
async function reach(bench: Bench, request: Request, status: Approved): Promise<number> {
  const elapsed = status === 'UNCERTAIN' ? UNCERTAIN_MS : 0;
  await bench.advance(elapsed);
  expect(statusOf(bench, request)).toBe(status);
  return SLOW_MS - elapsed;
}

function statusOf(bench: Bench, request: Request): string {
  return bench.request(LANE_A, request.requestId, request.generation).status;
}

/** The cashier's own slow scan of tea, started and holding the queue for SLOW_MS. */
async function slowScan(bench: Bench): Promise<Press> {
  let answer: CommandResult | null = null;
  bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: SLOW_MS });
  void bench.actNow(LANE_A, { type: 'Scan', sku: TEA }).then((result) => {
    answer = result;
  });
  await bench.settle();
  bench.faults.clear(LANE_A);
  return { answer: () => answer };
}

/**
 * The cashier's own change of the tea, made against a version the line does not have: whenever it
 * runs, the register refuses it and the basket stays exactly as it was, READY included.
 */
function refusedEdit(bench: Bench): Press {
  let answer: CommandResult | null = null;
  const tea = bench.line(LANE_A, TEA);
  void bench
    .actNow(LANE_A, {
      type: 'SetQuantity',
      lineId: tea.lineId,
      expectedLineVersion: tea.version + 1,
      absoluteQuantity: 3,
    })
    .then((result) => {
      answer = result;
    });
  return { answer: () => answer };
}

const blockedEvents = (bench: Bench, lane: LaneLabel = LANE_A) =>
  bench.eventsOf(lane).filter((event) => event.kind === 'closeBlocked');

const told = (bench: Bench, kind: string) =>
  bench.heard(CALL).filter((announcement) => announcement.kind === kind);

/** One entry of the timeline in words; cards and links are left out. */
function inWords(entry: TimelineEntry): string[] {
  if (entry.source === 'pairing') return [`pairing ${entry.method}`];
  if (entry.source === 'lane') {
    if (entry.message.kind !== 'event') return [];
    const { event } = entry.message;
    if (event.kind === 'requestChanged') return [`event request ${event.payload.request.status}`];
    if (event.kind === 'basketStateChanged') return [`event basket ${event.payload.to}`];
    if (event.kind === 'closeBlocked') return [`event closeBlocked ${event.payload.action}`];
    return [`event ${event.kind}`];
  }
  if (entry.message.kind !== 'announcement') return [];
  const { announcement } = entry.message;
  if (announcement.kind === 'requestStatus')
    return [`heard request ${announcement.request.status}`];
  if (announcement.kind === 'closeBlocked') return [`heard closeBlocked ${announcement.action}`];
  if (announcement.kind === 'laneEnded') return [`heard laneEnded ${announcement.reason}`];
  return [`heard ${announcement.kind}`];
}

/** What happened from a point of the timeline on, in order. */
const story = (bench: Bench, from: number): string[] => bench.timeline.slice(from).flatMap(inWords);

const withoutBlocked = (lines: string[]): string[] =>
  lines.filter((line) => !line.includes('closeBlocked'));

describe('[T11] Ready and End at the press, while an approved write runs', () => {
  it.each(REFUSED_PRESSES)(
    '[T11] $close on a $state basket with the request $status is refused at once, not when the write lands',
    async ({ status, close, state }) => {
      const bench = createBench();
      const request = await slowApproval(bench, state);
      await reach(bench, request, status);
      const from = bench.timeline.length;

      const pressed = press(bench, close);
      await bench.settle();

      expect(pressed.answer()).toEqual(rejected('requestOpen'));
      const action = close === 'Ready' ? 'ready' : 'end';
      expect(story(bench, from)).toEqual([
        `event closeBlocked ${action}`,
        `heard closeBlocked ${action}`,
      ]);
      expect(blockedEvents(bench)).toMatchObject([
        { requestId: request.requestId, payload: { action } },
      ]);
      expect(told(bench, 'closeBlocked')).toEqual([
        { kind: 'closeBlocked', requestId: request.requestId, action },
      ]);
      // The write is still running.
      expect(bench.line(LANE_A, COFFEE).quantity).toBe(2);
      expect(statusOf(bench, request)).toBe(status);
    },
  );

  it.each(REFUSED_PRESSES)(
    '[T09] $close on a $state basket with the request $status changes no state and no revision, and writes nothing',
    async ({ status, close, state }) => {
      const bench = createBench();
      const request = await slowApproval(bench, state);
      await reach(bench, request, status);
      const basket = bench.basket(LANE_A);
      const open = bench.request(LANE_A, request.requestId);
      const reads = bench.faults.commitReads(LANE_A);
      const timers = bench.scheduler.pendingCount();

      press(bench, close);
      await bench.settle();

      expect(bench.basket(LANE_A)).toEqual(basket);
      expect(bench.request(LANE_A, request.requestId)).toEqual(open);
      expect(bench.faults.commitReads(LANE_A)).toBe(reads);
      expect(bench.scheduler.pendingCount()).toBe(timers);
      expect(bench.pairing.calls).toEqual([]);
      expect(bench.problems()).toEqual([]);
    },
  );
});

describe('[T11] what still waits its turn', () => {
  /** Moves the request to a status in which the cashier has not approved it. */
  async function unapproved(bench: Bench, status: 'QUEUED' | 'DELIVERED' | 'DISCUSS') {
    const request = sendCoffee(bench);
    if (status !== 'QUEUED') {
      expect(await bench.decide(LANE_A, 'CardRendered', request)).toEqual(APPLIED);
    }
    if (status === 'DISCUSS') {
      expect(await bench.decide(LANE_A, 'Discuss', request)).toEqual(APPLIED);
    }
    expect(statusOf(bench, request)).toBe(status);
    return request;
  }

  it.each(['QUEUED', 'DELIVERED', 'DISCUSS'] as const)(
    '[T11] Ready with the request %s waits behind a slow scan of the cashier, and is refused after it',
    async (status) => {
      const bench = createBench();
      await openLane(bench, 'SCANNING');
      const request = await unapproved(bench, status);
      const scan = await slowScan(bench);

      const ready = press(bench, 'Ready');
      await bench.advance(SLOW_MS - 1);
      expect(scan.answer()).toBeNull();
      expect(ready.answer()).toBeNull();
      expect(blockedEvents(bench)).toEqual([]);

      const from = bench.timeline.length;
      await bench.advance(1);
      expect(scan.answer()).toEqual(APPLIED);
      expect(ready.answer()).toEqual(rejected('requestOpen'));
      expect(story(bench, from)).toEqual([
        'event lineChanged',
        'event closeBlocked ready',
        'heard closeBlocked ready',
      ]);
      expect(statusOf(bench, request)).toBe(status);
      expect(bench.basket(LANE_A).state).toBe('SCANNING');
    },
  );

  it.each(['QUEUED', 'DELIVERED', 'DISCUSS'] as const)(
    '[T11] End on a ready basket with the request %s waits behind a slow edit the register refuses, and is refused after it',
    async (status) => {
      const bench = createBench();
      await openLane(bench, 'READY');
      const request = await unapproved(bench, status);
      bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: SLOW_MS });
      const edit = refusedEdit(bench);

      const end = press(bench, 'End');
      await bench.advance(SLOW_MS - 1);
      expect(edit.answer()).toBeNull();
      expect(end.answer()).toBeNull();
      expect(blockedEvents(bench)).toEqual([]);

      const from = bench.timeline.length;
      await bench.advance(1);
      expect(edit.answer()).toEqual(rejected('staleVersion'));
      expect(end.answer()).toEqual(rejected('requestOpen'));
      expect(story(bench, from)).toEqual(['event closeBlocked end', 'heard closeBlocked end']);
      expect(statusOf(bench, request)).toBe(status);
      expect(bench.basket(LANE_A).state).toBe('READY');
    },
  );

  it('[T11] End on a ready basket behind a slow edit and a Decline is judged after both, and completes the checkout', async () => {
    const bench = createBench();
    await openLane(bench, 'READY');
    const request = await unapproved(bench, 'DISCUSS');
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: SLOW_MS });
    const edit = refusedEdit(bench);
    const decline = bench.decide(LANE_A, 'Decline', request);
    const end = press(bench, 'End');
    await bench.advance(SLOW_MS - 1);
    expect(end.answer()).toBeNull();
    expect(statusOf(bench, request)).toBe('DISCUSS');

    const from = bench.timeline.length;
    await bench.advance(1);
    expect(edit.answer()).toEqual(rejected('staleVersion'));
    expect(await decline).toEqual(APPLIED);
    expect(end.answer()).toEqual(APPLIED);
    expect(story(bench, from)).toEqual([
      'event request DECLINED',
      'heard request DECLINED',
      'event basket CLOSED',
      'heard checkoutCompleted',
      'pairing basketClosed',
    ]);
  });

  it.each(APPROVED_STATUSES)(
    '[T11] End while scanning with the request %s waits for the approved write, then cancels the lane',
    async (status) => {
      const bench = createBench();
      const request = await slowApproval(bench, 'SCANNING');
      const left = await reach(bench, request, status);

      const end = press(bench, 'End');
      await bench.advance(left - 1);
      expect(end.answer()).toBeNull();
      expect(bench.basket(LANE_A).state).toBe('SCANNING');
      expect(blockedEvents(bench)).toEqual([]);

      const from = bench.timeline.length;
      await bench.advance(1);
      expect(end.answer()).toEqual(APPLIED);
      expect(story(bench, from)).toEqual([
        'event lineChanged',
        'event request VERIFIED',
        'heard request VERIFIED',
        'event basket CLOSED',
        'heard laneEnded laneCancelled',
        'pairing basketClosed',
      ]);
      expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    },
  );

  it.each(
    APPROVED_STATUSES.flatMap((status) => [
      { status, state: 'SCANNING' } as const,
      { status, state: 'READY' } as const,
    ]),
  )(
    '[T11] Reset of a $state basket with the request $status waits for the approved write, then starts the next generation',
    async ({ status, state }) => {
      const bench = createBench();
      const request = await slowApproval(bench, state);
      const old = bench.scope(LANE_A);
      const left = await reach(bench, request, status);

      const reset = press(bench, 'Reset');
      await bench.advance(left - 1);
      expect(reset.answer()).toBeNull();
      expect(bench.scope(LANE_A)).toEqual(old);
      expect(blockedEvents(bench)).toEqual([]);

      const from = bench.timeline.length;
      await bench.advance(1);
      expect(reset.answer()).toEqual(APPLIED);
      expect(story(bench, from).slice(-4)).toEqual([
        'event basket CLOSED',
        'heard laneEnded laneReset',
        'event basketStarted',
        'pairing laneReset',
      ]);
      expect(statusOf(bench, request)).toBe('VERIFIED');
      expect(bench.scope(LANE_A).generation).toBe(old.generation + 1);
      // The approved write went to the old basket only.
      const kept = bench.store.snapshot(old)?.basket;
      expect(kept?.state).toBe('CLOSED');
      const bound = lineChange(request).lineId;
      expect(kept?.lines.find(({ lineId }) => lineId === bound)?.quantity).toBe(1);
      expect(bench.basket(LANE_A)).toMatchObject({ state: 'SCANNING', revision: 0, lines: [] });
    },
  );
});

describe('[T11] a press sent from inside a step of the register', () => {
  interface Sent {
    readonly press: Press;
    /** How many entries the press itself added to the timeline before its call returned. */
    readonly addedInside: number;
  }

  /** Presses once, when the timeline first shows this moment, from inside its delivery. */
  function pressDuring(bench: Bench, moment: string, close: Close): Sent[] {
    const sent: Sent[] = [];
    const listen = (entry: TimelineEntry): void => {
      if (sent.length > 0 || !inWords(entry).includes(moment)) return;
      const before = bench.timeline.length;
      const pressed = press(bench, close);
      sent.push({ press: pressed, addedInside: bench.timeline.length - before });
    };
    bench.bus.subscribeLane(LANE_A, (message) => {
      listen({ source: 'lane', lane: LANE_A, message });
    });
    bench.bus.subscribeCall(CALL, (message) => {
      listen({ source: 'call', callHandle: CALL, message });
    });
    return sent;
  }

  const CLOSES = [
    { close: 'Ready', state: 'SCANNING', action: 'ready' },
    { close: 'End', state: 'READY', action: 'end' },
  ] as const;

  it.each(CLOSES)(
    '[T09] $close sent while the approval is delivered is taken after it and refused before the write lands',
    async ({ close, state, action }) => {
      const bench = createBench();
      await openLane(bench, state);
      const request = sendCoffee(bench);
      const sent = pressDuring(bench, 'event request APPROVED_PENDING', close);
      const from = bench.timeline.length;

      await approveWith(bench, request, { kind: 'delay', delayMs: SLOW_MS });

      expect(sent.map(({ addedInside }) => addedInside)).toEqual([0]);
      expect(sent[0]?.press.answer()).toEqual(rejected('requestOpen'));
      expect(story(bench, from)).toEqual([
        'event request APPROVED_PENDING',
        `event closeBlocked ${action}`,
        `heard closeBlocked ${action}`,
      ]);
      expect(bench.line(LANE_A, COFFEE).quantity).toBe(2);
    },
  );

  it.each(CLOSES)(
    '[T11] $close sent while the shopper is told the register is awaited is refused just after it',
    async ({ close, state, action }) => {
      const bench = createBench();
      const request = await slowApproval(bench, state);
      const sent = pressDuring(bench, 'heard approvedWaiting', close);
      const from = bench.timeline.length;

      await bench.advance(WAITING_NOTICE_MS);

      expect(sent.map(({ addedInside }) => addedInside)).toEqual([0]);
      expect(sent[0]?.press.answer()).toEqual(rejected('requestOpen'));
      expect(story(bench, from)).toEqual([
        'heard approvedWaiting',
        `event closeBlocked ${action}`,
        `heard closeBlocked ${action}`,
      ]);
      expect(statusOf(bench, request)).toBe('APPROVED_PENDING');
    },
  );

  it.each(CLOSES)(
    '[T08] $close sent while the request turns UNCERTAIN is refused just after it, and the shopper hears UNCERTAIN first',
    async ({ close, state, action }) => {
      const bench = createBench();
      const request = await slowApproval(bench, state);
      await bench.advance(UNCERTAIN_MS - 1);
      const sent = pressDuring(bench, 'event request UNCERTAIN', close);
      const from = bench.timeline.length;

      await bench.advance(1);

      expect(sent.map(({ addedInside }) => addedInside)).toEqual([0]);
      expect(sent[0]?.press.answer()).toEqual(rejected('requestOpen'));
      expect(story(bench, from)).toEqual([
        'event request UNCERTAIN',
        'heard request UNCERTAIN',
        `event closeBlocked ${action}`,
        `heard closeBlocked ${action}`,
      ]);
      expect(statusOf(bench, request)).toBe('UNCERTAIN');
      expect(bench.basket(LANE_A).state).toBe(state);
    },
  );

  it.each(CLOSES)(
    '[T11] $close put off until a step returns is sessionExpired when the lane closes first, and nothing is refused or told',
    async ({ close, state }) => {
      const bench = createBench();
      await slowApproval(bench, state);
      const sent = pressDuring(bench, 'heard approvedWaiting', close);
      const from = bench.timeline.length;

      // The notice is one step. The lane closes as soon as it returns, before the press is taken.
      bench.scheduler.advanceBy(WAITING_NOTICE_MS);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.press.answer()).toBeNull();
      bench.store.closeLane(LANE_A);
      await bench.settle();

      expect(sent[0]?.press.answer()).toEqual(rejected('sessionExpired'));
      expect(story(bench, from)).toEqual(['heard approvedWaiting']);
      await bench.advance(SLOW_MS);
      expect(story(bench, from)).toEqual(['heard approvedWaiting']);
      expect(bench.scheduler.pendingCount()).toBe(0);
      expect(bench.problems()).toEqual([]);
    },
  );

  it('[T09] Ready sent while the request turns UNCERTAIN, when that same step verifies it, joins the queue: nothing applies ahead of a slow scan', async () => {
    const bench = createBench();
    await openLane(bench, 'SCANNING');
    const request = sendCoffee(bench);
    // The write applied and its confirmation was lost: the check at UNCERTAIN finds it on the bill.
    await approveWith(bench, request, { kind: 'appliedUnconfirmed' });
    const scan = await slowScan(bench);
    const sent = pressDuring(bench, 'event request UNCERTAIN', 'Ready');

    await bench.advance(UNCERTAIN_MS);
    expect(statusOf(bench, request)).toBe('VERIFIED');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.press.answer()).toBeNull();
    expect(bench.basket(LANE_A).state).toBe('SCANNING');
    expect(told(bench, 'basketReady')).toEqual([]);

    const from = bench.timeline.length;
    await bench.advance(SLOW_MS - UNCERTAIN_MS);
    expect(scan.answer()).toEqual(APPLIED);
    expect(sent[0]?.press.answer()).toEqual(APPLIED);
    expect(story(bench, from)).toEqual([
      'event lineChanged',
      'event basket READY',
      'heard basketReady',
    ]);
    expect(blockedEvents(bench)).toEqual([]);
  });

  /** Presses End once, from inside the delivery of this lane event, naming this state. */
  function endDuring(bench: Bench, moment: string, state: 'SCANNING' | 'READY'): Sent[] {
    const sent: Sent[] = [];
    bench.bus.subscribeLane(LANE_A, (message) => {
      const words = inWords({ source: 'lane', lane: LANE_A, message });
      if (sent.length > 0 || !words.includes(moment)) return;
      const before = bench.timeline.length;
      const pressed = pressEnd(bench, state);
      sent.push({ press: pressed, addedInside: bench.timeline.length - before });
    });
    return sent;
  }

  it('[T11] End sent while Ready is delivered, naming SCANNING as before it, is refused for the state and does not complete the checkout', async () => {
    const bench = createBench();
    await openLane(bench, 'SCANNING');
    const sent = endDuring(bench, 'event basket READY', 'SCANNING');
    const from = bench.timeline.length;

    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    await bench.settle();

    expect(sent.map(({ addedInside }) => addedInside)).toEqual([0]);
    expect(sent[0]?.press.answer()).toEqual(rejected('staleVersion'));
    expect(story(bench, from)).toEqual(['event basket READY', 'heard basketReady']);
    expect(bench.basket(LANE_A).state).toBe('READY');
  });

  it('[T11] End sent while an edit of a ready basket is delivered, naming READY as before it, is refused for the state and does not cancel the lane', async () => {
    const bench = createBench();
    await openLane(bench, 'READY');
    const sent = endDuring(bench, 'event basket SCANNING', 'READY');
    const from = bench.timeline.length;

    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
    await bench.settle();

    expect(sent.map(({ addedInside }) => addedInside)).toEqual([0]);
    expect(sent[0]?.press.answer()).toEqual(rejected('staleVersion'));
    expect(story(bench, from)).toEqual([
      'event basket SCANNING',
      'event lineChanged',
      'heard reviewWithdrawn',
    ]);
    expect(bench.basket(LANE_A).state).toBe('SCANNING');
  });

  it('[T11] End sent while the approved write lands on a ready basket, naming READY as before it, is refused for the state: the open request is not given as the reason, nor told', async () => {
    const bench = createBench();
    const request = await slowApproval(bench, 'READY');
    await bench.advance(SLOW_MS - 1);
    const sent = endDuring(bench, 'event basket SCANNING', 'READY');
    const from = bench.timeline.length;

    await bench.advance(1);

    expect(sent.map(({ addedInside }) => addedInside)).toEqual([0]);
    expect(sent[0]?.press.answer()).toEqual(rejected('staleVersion'));
    // What the write alone does.
    expect(story(bench, from)).toEqual([
      'event basket SCANNING',
      'event lineChanged',
      'heard reviewWithdrawn',
      'event request VERIFIED',
      'heard request VERIFIED',
    ]);
    expect(statusOf(bench, request)).toBe('VERIFIED');
    expect(bench.basket(LANE_A).state).toBe('SCANNING');
  });
});

describe('[T11] End that names another state than the basket is in', () => {
  it.each(APPROVED_STATUSES)(
    '[T11] naming SCANNING on a ready basket with the request %s: it is not refused at the press, and once the write has put the basket back to scanning it cancels the lane, as its button said',
    async (status) => {
      const bench = createBench();
      const request = await slowApproval(bench, 'READY');
      const left = await reach(bench, request, status);
      const basket = bench.basket(LANE_A);
      const pressedAt = bench.timeline.length;

      const end = pressEnd(bench, 'SCANNING');
      await bench.settle();
      expect(end.answer()).toBeNull();
      expect(bench.timeline.slice(pressedAt)).toEqual([]);
      await bench.advance(left - 1);
      expect(end.answer()).toBeNull();
      expect(bench.basket(LANE_A)).toEqual(basket);

      const from = bench.timeline.length;
      await bench.advance(1);
      expect(end.answer()).toEqual(APPLIED);
      expect(story(bench, from)).toEqual([
        'event basket SCANNING',
        'event lineChanged',
        'heard reviewWithdrawn',
        'event request VERIFIED',
        'heard request VERIFIED',
        'event basket CLOSED',
        'heard laneEnded laneCancelled',
        'pairing basketClosed',
      ]);
      expect(statusOf(bench, request)).toBe('VERIFIED');
      expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
      expect(blockedEvents(bench)).toEqual([]);
      expect(told(bench, 'closeBlocked')).toEqual([]);
      expect(told(bench, 'checkoutCompleted')).toEqual([]);
    },
  );

  it.each(APPROVED_STATUSES)(
    '[T11] naming READY on a scanning basket with the request %s: it waits for the approved write, and is then refused for the state, with nothing told and the lane not cancelled',
    async (status) => {
      const bench = createBench();
      const request = await slowApproval(bench, 'SCANNING');
      const left = await reach(bench, request, status);
      const pressedAt = bench.timeline.length;

      const end = pressEnd(bench, 'READY');
      await bench.settle();
      expect(end.answer()).toBeNull();
      expect(bench.timeline.slice(pressedAt)).toEqual([]);
      await bench.advance(left - 1);
      expect(end.answer()).toBeNull();

      const from = bench.timeline.length;
      await bench.advance(1);
      expect(end.answer()).toEqual(rejected('staleVersion'));
      // What the write alone does.
      const landed = ['event lineChanged', 'event request VERIFIED', 'heard request VERIFIED'];
      expect(story(bench, from)).toEqual(landed);
      await bench.advance(SLOW_MS);
      expect(story(bench, from)).toEqual(landed);
      expect(bench.basket(LANE_A).state).toBe('SCANNING');
      expect(blockedEvents(bench)).toEqual([]);
      expect(told(bench, 'closeBlocked')).toEqual([]);
      expect(bench.pairing.calls).toEqual([]);
    },
  );

  it.each([
    { named: 'a delivered request', state: 'READY', other: 'SCANNING', status: 'DELIVERED' },
    { named: 'a delivered request', state: 'SCANNING', other: 'READY', status: 'DELIVERED' },
    { named: 'a lost approved write', state: 'READY', other: 'SCANNING', status: 'UNCERTAIN' },
    { named: 'a lost approved write', state: 'SCANNING', other: 'READY', status: 'UNCERTAIN' },
  ] as const)(
    '[T11] with $named open, End that names $other on a $state basket is refused for the state and leaves everything as it was, the one announcement of a blocked close included',
    async ({ state, other, status }) => {
      const bench = createBench();
      await openLane(bench, state);
      const request = sendCoffee(bench);
      if (status === 'DELIVERED') {
        expect(await bench.decide(LANE_A, 'CardRendered', request)).toEqual(APPLIED);
      } else {
        // The write has ended with no result, so it holds nothing up and the request stays open.
        await approveWith(bench, request, { kind: 'lost' });
        await reach(bench, request, 'UNCERTAIN');
      }
      expect(statusOf(bench, request)).toBe(status);
      const basket = bench.basket(LANE_A);
      const open = bench.request(LANE_A, request.requestId);
      const reads = bench.faults.commitReads(LANE_A);
      const timers = bench.scheduler.pendingCount();
      const from = bench.timeline.length;

      const end = pressEnd(bench, other);
      await bench.settle();
      expect(end.answer()).toEqual(rejected('staleVersion'));
      expect(bench.timeline.slice(from), 'published, told or sent to pairing').toEqual([]);
      expect(bench.basket(LANE_A)).toEqual(basket);
      expect(bench.request(LANE_A, request.requestId)).toEqual(open);
      expect(bench.faults.commitReads(LANE_A)).toBe(reads);
      expect(bench.scheduler.pendingCount()).toBe(timers);
      expect(bench.problems()).toEqual([]);

      // The first close that the request does block is announced, and only that one.
      const close = state === 'READY' ? 'End' : 'Ready';
      const action = state === 'READY' ? 'end' : 'ready';
      const blocked = press(bench, close);
      await bench.settle();
      expect(blocked.answer()).toEqual(rejected('requestOpen'));
      expect(story(bench, from)).toEqual([
        `event closeBlocked ${action}`,
        `heard closeBlocked ${action}`,
      ]);
      press(bench, close);
      await bench.settle();
      expect(told(bench, 'closeBlocked')).toHaveLength(1);
    },
  );
});

describe('[T11] a refused press is told once and has no effect later', () => {
  /** The same lane with the same slow approved write, and nothing pressed. */
  async function writeAlone(state: 'SCANNING' | 'READY') {
    const bench = createBench();
    const request = await slowApproval(bench, state);
    await bench.advance(SLOW_MS);
    expect(statusOf(bench, request)).toBe('VERIFIED');
    return { basket: bench.basket(LANE_A), story: story(bench, 0) };
  }

  it.each([
    { state: 'SCANNING', named: 'Ready twice', presses: ['Ready', 'Ready'] },
    { state: 'READY', named: 'End, Ready and End', presses: ['End', 'Ready', 'End'] },
  ] as const)(
    '[T11] $named pressed at APPROVED_PENDING and again at UNCERTAIN on a $state basket: one announcement, and the write alone decides the bill',
    async ({ state, presses }) => {
      const bench = createBench();
      const request = await slowApproval(bench, state);
      const pressed: Press[] = [];
      for (const status of APPROVED_STATUSES) {
        await reach(bench, request, status);
        for (const close of presses) {
          pressed.push(press(bench, close));
          await bench.settle();
        }
      }
      const refusals = pressed.map(() => rejected('requestOpen'));
      expect(pressed.map(({ answer }) => answer())).toEqual(refusals);
      const actions = [...presses, ...presses].map((close) => close.toLowerCase());
      const first = { kind: 'closeBlocked', requestId: request.requestId, action: actions[0] };
      expect(told(bench, 'closeBlocked')).toEqual([first]);
      // The register's log records each refused press; only the first is announced.
      const logged = actions.map((action) => ({ payload: { action } }));
      expect(blockedEvents(bench)).toMatchObject(logged);

      // The write lands, and much later nothing more has come of the presses.
      await bench.advance(SLOW_MS - UNCERTAIN_MS);
      const alone = await writeAlone(state);
      expect(statusOf(bench, request)).toBe('VERIFIED');
      expect(bench.basket(LANE_A)).toEqual(alone.basket);
      await bench.advance(SLOW_MS);
      expect(bench.basket(LANE_A)).toEqual(alone.basket);
      expect(withoutBlocked(story(bench, 0))).toEqual(alone.story);
      expect(told(bench, 'closeBlocked')).toEqual([first]);
      expect(blockedEvents(bench)).toHaveLength(actions.length);
      expect(pressed.map(({ answer }) => answer())).toEqual(refusals);
    },
  );

  it('[T11] a request whose blocked Ready was announced before its approval is not announced again while its write runs', async () => {
    const bench = createBench();
    await openLane(bench, 'SCANNING');
    const request = sendCoffee(bench);
    expect(await bench.decide(LANE_A, 'CardRendered', request)).toEqual(APPLIED);
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(rejected('requestOpen'));
    expect(told(bench, 'closeBlocked')).toHaveLength(1);

    await approveWith(bench, request, { kind: 'delay', delayMs: SLOW_MS });
    const again = press(bench, 'Ready');
    await bench.settle();
    expect(again.answer()).toEqual(rejected('requestOpen'));
    await bench.advance(SLOW_MS);
    expect(statusOf(bench, request)).toBe('VERIFIED');
    expect(told(bench, 'closeBlocked')).toHaveLength(1);
    expect(bench.basket(LANE_A).state).toBe('SCANNING');
  });

  it.each(APPROVED_STATUSES)(
    '[T11] End on a ready basket with the request %s neither completes nor cancels the checkout, then or after the write lands',
    async (status) => {
      const bench = createBench();
      const request = await slowApproval(bench, 'READY');
      const left = await reach(bench, request, status);

      press(bench, 'End');
      await bench.settle();
      expect(bench.basket(LANE_A).state).toBe('READY');

      await bench.advance(left - 1);
      const from = bench.timeline.length;
      await bench.advance(1);
      // What the write alone does: the edit takes the basket back to scanning, and it stays open.
      expect(story(bench, from)).toEqual([
        'event basket SCANNING',
        'event lineChanged',
        'heard reviewWithdrawn',
        'event request VERIFIED',
        'heard request VERIFIED',
      ]);
      await bench.advance(SLOW_MS);
      expect(bench.basket(LANE_A).state).toBe('SCANNING');
      expect(told(bench, 'checkoutCompleted')).toEqual([]);
      expect(told(bench, 'laneEnded')).toEqual([]);
      expect(bench.pairing.calls).toEqual([]);
    },
  );

  it('[T11] once the write has closed the request, a new Ready applies and the review is announced once', async () => {
    const bench = createBench();
    const request = await slowApproval(bench, 'SCANNING');
    press(bench, 'Ready');
    await bench.advance(SLOW_MS);
    expect(statusOf(bench, request)).toBe('VERIFIED');
    expect(told(bench, 'basketReady')).toEqual([]);
    expect(bench.basket(LANE_A).state).toBe('SCANNING');

    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    expect(bench.basket(LANE_A).state).toBe('READY');
    expect(bench.line(LANE_A, COFFEE).quantity).toBe(1);
    await bench.advance(SLOW_MS);
    expect(told(bench, 'basketReady')).toHaveLength(1);
  });

  it('[T11] after End was refused on a ready basket and the write landed, a new Ready and End complete the checkout', async () => {
    const bench = createBench();
    const request = await slowApproval(bench, 'READY');
    press(bench, 'End');
    await bench.advance(SLOW_MS);
    expect(statusOf(bench, request)).toBe('VERIFIED');

    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    expect(await bench.actNow(LANE_A, { type: 'End', state: 'READY' })).toEqual(APPLIED);
    // One review before the approved change, one after it.
    expect(told(bench, 'basketReady')).toHaveLength(2);
    expect(told(bench, 'checkoutCompleted')).toHaveLength(1);
    expect(told(bench, 'laneEnded')).toEqual([]);
  });
});

describe('[T08] an approved write that is refused, or whose confirmation is lost', () => {
  /**
   * A ready basket with an approved write that waits behind a slow edit. The register refuses both,
   * so nothing ever changes the basket.
   */
  async function refusedApproval(bench: Bench): Promise<Request> {
    await openLane(bench, 'READY');
    const request = sendCoffee(bench);
    bench.faults.setCommitFault(LANE_A, { kind: 'delay', delayMs: SLOW_MS });
    const approval = bench.decide(LANE_A, 'ApplyRequest', request);
    refusedEdit(bench);
    expect(await approval).toEqual(APPLIED);
    await bench.settle();
    bench.faults.setCommitFault(LANE_A, { kind: 'reject', rejection: 'amountUnsafe' });
    expect(statusOf(bench, request)).toBe('APPROVED_PENDING');
    return request;
  }

  it.each(
    APPROVED_STATUSES.flatMap((status) => [
      { status, close: 'Ready' } as const,
      { status, close: 'End' } as const,
    ]),
  )(
    '[T08] $close at $status, when the write then ends refused: refused at once, and the basket stays READY',
    async ({ status, close }) => {
      const bench = createBench();
      const request = await refusedApproval(bench);
      const left = await reach(bench, request, status);
      const basket = bench.basket(LANE_A);

      const pressed = press(bench, close);
      await bench.settle();
      expect(pressed.answer()).toEqual(rejected('requestOpen'));
      await bench.advance(left - 1);
      const from = bench.timeline.length;
      await bench.advance(1);

      expect(story(bench, from)).toEqual(['event request FAILED', 'heard request FAILED']);
      expect(bench.basket(LANE_A)).toEqual(basket);
      expect(told(bench, 'closeBlocked')).toHaveLength(1);
    },
  );

  it('[T11] End refused before the write ends refused does not complete the checkout; a new End does', async () => {
    const bench = createBench();
    const request = await refusedApproval(bench);
    press(bench, 'End');
    const from = bench.timeline.length;
    await bench.advance(SLOW_MS);
    expect(statusOf(bench, request)).toBe('FAILED');
    expect(story(bench, from).slice(-2)).toEqual(['event request FAILED', 'heard request FAILED']);
    expect(told(bench, 'checkoutCompleted')).toEqual([]);
    expect(bench.basket(LANE_A).state).toBe('READY');

    expect(await bench.actNow(LANE_A, { type: 'End', state: 'READY' })).toEqual(APPLIED);
    expect(told(bench, 'checkoutCompleted')).toHaveLength(1);
    expect(bench.basket(LANE_A).state).toBe('CLOSED');
  });

  it.each(APPROVED_STATUSES)(
    '[T11] End that names SCANNING on a ready basket with the request %s, when the write then ends refused: it waits, is refused for the state with nothing told, and a new End that names READY completes the checkout',
    async (status) => {
      const bench = createBench();
      const request = await refusedApproval(bench);
      const left = await reach(bench, request, status);
      const basket = bench.basket(LANE_A);
      const pressedAt = bench.timeline.length;

      const end = pressEnd(bench, 'SCANNING');
      await bench.settle();
      expect(end.answer()).toBeNull();
      expect(bench.timeline.slice(pressedAt)).toEqual([]);
      await bench.advance(left - 1);
      expect(end.answer()).toBeNull();

      const from = bench.timeline.length;
      await bench.advance(1);
      expect(end.answer()).toEqual(rejected('staleVersion'));
      expect(story(bench, from)).toEqual(['event request FAILED', 'heard request FAILED']);
      await bench.advance(SLOW_MS);
      expect(story(bench, from)).toEqual(['event request FAILED', 'heard request FAILED']);
      expect(bench.basket(LANE_A)).toEqual(basket);
      expect(basket.state).toBe('READY');
      expect(blockedEvents(bench)).toEqual([]);
      expect(bench.pairing.calls).toEqual([]);

      expect(await bench.actNow(LANE_A, { type: 'End', state: 'READY' })).toEqual(APPLIED);
      expect(told(bench, 'checkoutCompleted')).toHaveLength(1);
      expect(told(bench, 'laneEnded')).toEqual([]);
      expect(bench.basket(LANE_A).state).toBe('CLOSED');
    },
  );

  it('[T08] a write with no result: Ready is refused and told once over both statuses, and works once the cashier has made the change', async () => {
    const bench = createBench();
    await openLane(bench, 'SCANNING');
    const request = sendCoffee(bench);
    await approveWith(bench, request, { kind: 'lost' });
    for (const status of APPROVED_STATUSES) {
      await reach(bench, request, status);
      const ready = press(bench, 'Ready');
      await bench.settle();
      expect(ready.answer()).toEqual(rejected('requestOpen'));
    }
    expect(told(bench, 'closeBlocked')).toHaveLength(1);

    const coffee = bench.line(LANE_A, COFFEE);
    expect(
      await bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 1,
      }),
    ).toEqual(APPLIED);
    expect(statusOf(bench, request)).toBe('VERIFIED');
    expect(told(bench, 'basketReady')).toEqual([]);
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    expect(told(bench, 'basketReady')).toHaveLength(1);
    expect(told(bench, 'closeBlocked')).toHaveLength(1);
  });

  it.each(APPROVED_STATUSES)(
    '[T08] a write with no result and the request %s: Ready is refused at once even behind a slow scan, and never applies',
    async (status) => {
      const bench = createBench();
      await openLane(bench, 'SCANNING');
      const request = sendCoffee(bench);
      await approveWith(bench, request, { kind: 'lost' });
      await reach(bench, request, status);
      const scan = await slowScan(bench);

      const ready = press(bench, 'Ready');
      await bench.settle();
      expect(scan.answer()).toBeNull();
      expect(ready.answer()).toEqual(rejected('requestOpen'));

      await bench.advance(SLOW_MS);
      expect(scan.answer()).toEqual(APPLIED);
      expect(statusOf(bench, request)).toBe('UNCERTAIN');
      expect(blockedEvents(bench)).toHaveLength(1);
      expect(told(bench, 'closeBlocked')).toHaveLength(1);
      expect(bench.basket(LANE_A).state).toBe('SCANNING');
    },
  );
});

describe('[T11] only the lane and the generation the press names', () => {
  /** A second lane with its own sample and its own call, and no request. */
  async function secondLane(bench: Bench): Promise<void> {
    bench.open(LANE_B);
    await bench.loadSample(LANE_B);
    bench.linkCall(LANE_B, CALL_B);
  }

  it('[T11] Ready on another lane applies at once while this lane waits for its approved write', async () => {
    const bench = createBench();
    await secondLane(bench);
    await slowApproval(bench, 'SCANNING');

    const other = press(bench, 'Ready', LANE_B);
    await bench.settle();
    expect(other.answer()).toEqual(APPLIED);
    expect(bench.basket(LANE_B).state).toBe('READY');
    expect(bench.heard(CALL_B)).toEqual([{ kind: 'basketReady' }]);
    expect(bench.basket(LANE_A).state).toBe('SCANNING');
    expect(bench.heard(CALL).map(({ kind }) => kind)).toEqual(['requestStatus']);
  });

  it('[T11] a Ready refused on one lane reaches neither the basket, the log nor the call of another', async () => {
    const bench = createBench();
    await secondLane(bench);
    const request = await slowApproval(bench, 'SCANNING');
    const basket = bench.basket(LANE_B);
    const events = bench.eventsOf(LANE_B);

    const refused = press(bench, 'Ready');
    await bench.settle();
    expect(refused.answer()).toEqual(rejected('requestOpen'));
    await bench.advance(SLOW_MS);
    expect(statusOf(bench, request)).toBe('VERIFIED');
    expect(bench.basket(LANE_B)).toEqual(basket);
    expect(bench.eventsOf(LANE_B)).toEqual(events);
    expect(bench.heard(CALL_B)).toEqual([]);
    expect(await bench.actNow(LANE_B, { type: 'Ready' })).toEqual(APPLIED);
    expect(bench.heard(CALL_B)).toEqual([{ kind: 'basketReady' }]);
  });

  it.each(['Ready', 'End'] as const)(
    '[T09] %s naming the generation before a Reset is staleGeneration, not requestOpen, while the new one has an approved write running',
    async (close) => {
      const bench = createBench();
      await openLane(bench, 'SCANNING');
      const old = bench.scope(LANE_A);
      expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
      await bench.loadSample(LANE_A);
      bench.linkCall(LANE_A, CALL);
      expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
      const request = sendCoffee(bench);
      await approveWith(bench, request, { kind: 'delay', delayMs: SLOW_MS });

      const { generation } = old;
      const stale = bench.act(
        LANE_A,
        // READY, as the new basket is: End is refused for its generation alone.
        close === 'End' ? { type: close, generation, state: 'READY' } : { type: close, generation },
      );
      await bench.advance(SLOW_MS);
      expect(await stale).toEqual(rejected('staleGeneration'));
      expect(blockedEvents(bench)).toEqual([]);
      expect(told(bench, 'closeBlocked')).toEqual([]);
      expect(statusOf(bench, request)).toBe('VERIFIED');
      expect(bench.basket(LANE_A).state).toBe('SCANNING');
    },
  );

  it.each([
    // The new basket is empty and scanning, with no request: Ready marks it, and End cancels it.
    { close: 'Ready', then: ['event basket READY'] },
    { close: 'End', then: ['event basket CLOSED', 'pairing basketClosed'] },
  ] as const)(
    '[T09] $close naming the generation a waiting Reset will start waits behind the approved write and the Reset, then is judged on the new basket',
    async ({ close, then }) => {
      const bench = createBench();
      // Ready, so that an End of this generation that names READY would be refused at the press.
      const request = await slowApproval(bench, 'READY');
      const old = bench.scope(LANE_A);
      const reset = press(bench, 'Reset');
      let answer: CommandResult | null = null;
      const generation = old.generation + 1;
      // End names the state the new basket starts in.
      const action =
        close === 'End'
          ? ({ type: close, generation, state: 'SCANNING' } as const)
          : { type: close, generation };
      void bench.act(LANE_A, action).then((result) => {
        answer = result;
      });

      await bench.settle();
      expect(answer).toBeNull();
      await bench.advance(SLOW_MS - 1);
      expect(reset.answer()).toBeNull();
      expect(answer).toBeNull();
      expect(bench.scope(LANE_A)).toEqual(old);

      const from = bench.timeline.length;
      await bench.advance(1);
      expect(reset.answer()).toEqual(APPLIED);
      expect(answer).toEqual(APPLIED);
      expect(story(bench, from)).toEqual([
        'event basket SCANNING',
        'event lineChanged',
        'heard reviewWithdrawn',
        'event request VERIFIED',
        'heard request VERIFIED',
        'event basket CLOSED',
        'heard laneEnded laneReset',
        'event basketStarted',
        'pairing laneReset',
        ...then,
      ]);
      expect(statusOf(bench, request)).toBe('VERIFIED');
      expect(bench.basket(LANE_A)).toMatchObject({
        generation: old.generation + 1,
        state: close === 'Ready' ? 'READY' : 'CLOSED',
        lines: [],
      });
      expect(blockedEvents(bench)).toEqual([]);
      expect(told(bench, 'checkoutCompleted')).toEqual([]);
    },
  );

  it('[T09] an approved request left open on the generation before a Reset does not refuse Ready on the new one', async () => {
    const bench = createBench();
    await openLane(bench, 'SCANNING');
    const request = sendCoffee(bench);
    await approveWith(bench, request, { kind: 'lost' });
    const old = bench.scope(LANE_A);
    expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
    await bench.loadSample(LANE_A);
    bench.linkCall(LANE_A, CALL);
    await reach(bench, request, 'UNCERTAIN');

    expect(await bench.act(LANE_A, { type: 'Ready', generation: old.generation })).toEqual(
      rejected('staleGeneration'),
    );
    expect(await bench.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    expect(bench.basket(LANE_A).state).toBe('READY');
    expect(blockedEvents(bench)).toEqual([]);
  });

  it('[T11] a second request with its own slow write blocks Ready again, and is told once of its own', async () => {
    const bench = createBench();
    const first = await slowApproval(bench, 'SCANNING');
    press(bench, 'Ready');
    await bench.advance(SLOW_MS);
    expect(statusOf(bench, first)).toBe('VERIFIED');
    const second = bench.send(LANE_A, RICE, { kind: 'remove' });
    await approveWith(bench, second, { kind: 'delay', delayMs: SLOW_MS });

    for (let count = 0; count < 2; count += 1) {
      const ready = press(bench, 'Ready');
      await bench.settle();
      expect(ready.answer()).toEqual(rejected('requestOpen'));
    }
    expect(told(bench, 'closeBlocked')).toEqual([
      { kind: 'closeBlocked', requestId: first.requestId, action: 'ready' },
      { kind: 'closeBlocked', requestId: second.requestId, action: 'ready' },
    ]);
  });
});
