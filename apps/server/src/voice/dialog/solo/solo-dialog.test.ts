import {
  OPEN_REQUEST_STATUSES,
  TERMINAL_REQUEST_STATUSES,
  type Request,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { err, ok, type Result } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import type { BasketView, SoloSignal, SoloSignalRefusal } from '../../../services/facade.js';
import type { FlowSession } from '../../session/index.js';
import { sendRemovalOfFirstItem, soloCall } from '../controller/test-support.js';
import type { OutcomeAnnouncement, OutcomeWords } from '../outcomes/types.js';
import type { DialogDeps } from '../types.js';
import { READING_HELD_MS, createSoloDialog, type SoloDialog } from './index.js';
import { SCAN_AFTER_MS } from './scans.js';
import { FINISHED, GUIDANCE, GUIDANCE_PAUSED, HOUR, QUIET, openRequest } from './test-support.js';
import { ASK_ANOTHER, ASK_ANOTHER_PAUSED, SOLO_FINISHED } from './words.js';

/*
 * The solo dialog by itself (docs/FEATURES.md, F06, "Solo mode"; the contract is `index.ts`): the
 * words it gives for each announcement, when it gives them no words, its countdown, and the review
 * that begins by itself, with a facade, a gate and an estimate of the speaking time that the test
 * drives. What a whole call says is tested beside this file: `after-request.test.ts`,
 * `closing-quiet.test.ts`, `review-by-itself.test.ts`, `scans-in-a-call.test.ts` and
 * `staffed.test.ts`; when an item is scanned, in `scans.test.ts`.
 */

const READY = { available: true, state: 'READY' } as BasketView;

function broken(): never {
  throw new Error('a fault whose words no log line may hold');
}

/** What the dialog reads. The test changes it. */
interface World {
  spokenBy: number;
  over: () => boolean;
  pending: () => unknown;
  open: () => unknown;
  view: () => BasketView;
  /** How many lines wait in the speech queue. */
  waiting: () => number;
  /** Whether speech is paused. */
  paused: () => boolean;
  workingOut: () => boolean;
  /** Whether the reading of the bill has nothing left to say. */
  readingOver: () => boolean;
  /** What the simulated cashier answers to a signal. */
  signal: () => Result<null, SoloSignalRefusal>;
}

interface Alone {
  readonly dialog: SoloDialog;
  readonly world: World;
  /** The words given so far, oldest first. */
  readonly given: OutcomeWords[];
  /** The signals given to the simulated cashier so far, oldest first, and when. */
  readonly signals: { readonly signal: SoloSignal; readonly at: number }[];
  readonly scheduler: Awaited<ReturnType<typeof soloCall>>['scheduler'];
  readonly events: () => unknown[];
  /** A request of a call, closed or open as the test says. */
  readonly request: Request;
  /** How many timers of the dialog are waiting. */
  readonly timers: () => number;
}

async function alone(): Promise<Alone> {
  const h = await soloCall();
  await sendRemovalOfFirstItem(h);
  const request = openRequest(h);
  h.hangUp();
  await h.settle(HOUR);
  const before = h.scheduler.pendingCount();
  const world: World = {
    spokenBy: h.scheduler.now(),
    over: () => false,
    pending: () => null,
    open: () => null,
    view: () => READY,
    waiting: () => 0,
    paused: () => false,
    workingOut: () => false,
    readingOver: () => true,
    signal: () => ok(null),
  };
  const signals: Alone['signals'] = [];
  const { facades } = h.deps;
  const deps = {
    ...h.deps,
    facades: {
      ...facades,
      query: { ...facades.query, view: () => world.view() },
      request: { ...facades.request, open: () => world.open() },
      session: {
        ...facades.session,
        soloSignal: (signal: SoloSignal) => {
          // Everything was scanned before these tests begin: the scans are tested beside this file.
          if (signal === 'scanNext') return err('allScanned');
          signals.push({ signal, at: h.scheduler.now() });
          return world.signal();
        },
      },
    },
  } as DialogDeps;
  const session = {
    get ended(): boolean {
      return world.over();
    },
    gate: { pending: () => world.pending() },
    input: { mode: () => 'conversation' },
    speech: { waiting: () => world.waiting() },
    paused: () => world.paused(),
  } as unknown as FlowSession;
  const given: OutcomeWords[] = [];
  const dialog = createSoloDialog(deps);
  dialog.started({
    session,
    spokenBy: () => world.spokenBy,
    workingOut: () => world.workingOut(),
    readingOver: () => world.readingOver(),
    say: (words) => {
      given.push(words);
    },
  });
  // The dialog asks for a scan once, and hears that nothing is left to scan.
  await h.scheduler.advanceByAsync(SCAN_AFTER_MS);
  world.spokenBy = h.scheduler.now();
  const loggedBefore = h.capture.records().length;
  return {
    dialog,
    world,
    given,
    signals,
    scheduler: h.scheduler,
    events: () =>
      h.capture
        .records()
        .slice(loggedBefore)
        .map(({ event }) => event),
    request,
    timers: () => h.scheduler.pendingCount() - before,
  };
}

const status = (request: Request, now: RequestStatus): OutcomeAnnouncement => ({
  kind: 'requestStatus',
  request: { ...request, status: now },
});

/** The one line of the words given last, rendered as the queue would. */
function rendered(a: Alone, keyed = true): string {
  const [line] = a.given.at(-1)?.lines ?? [];
  if (line === undefined) throw new Error('expected a line');
  // The dialog reads for itself whether speech is paused: what the queue tells it is not used.
  return line.render(keyed, () => READY, false);
}

describe('[F06] the words of the solo dialog', () => {
  it('[F06] are these three lines, and none says paid or payment', () => {
    expect(ASK_ANOTHER).toBe(GUIDANCE);
    expect(ASK_ANOTHER_PAUSED).toBe(GUIDANCE_PAUSED);
    expect(SOLO_FINISHED).toBe(FINISHED);
    expect(`${ASK_ANOTHER} ${ASK_ANOTHER_PAUSED} ${SOLO_FINISHED}`).not.toMatch(/paid|pay/i);
  });

  it('[F06] the line after a resolved request is worded each time by whether speech is paused then', async () => {
    const a = await alone();
    a.world.paused = () => true;
    a.dialog.heard(status(a.request, 'VERIFIED'));
    expect(rendered(a), 'paused').toBe(GUIDANCE_PAUSED);
    a.world.paused = () => false;
    expect(rendered(a), 'resumed').toBe(GUIDANCE);
    a.world.paused = () => true;
    expect(rendered(a), 'paused again').toBe(GUIDANCE_PAUSED);
  });

  it.each([...TERMINAL_REQUEST_STATUSES])(
    '[F06] a request closed as %s: one line, an outcome for the linked call, and the call stays',
    async (closed) => {
      const a = await alone();
      a.dialog.heard(status(a.request, closed));
      expect(a.given).toHaveLength(1);
      expect(a.given[0]).toMatchObject({
        lines: [{ priority: 'outcome', place: 'linked' }],
        then: 'stay',
      });
      expect(a.given[0]?.lines[0]?.coalesceKey).toBeUndefined();
      expect(rendered(a)).toBe(GUIDANCE);
      expect(a.timers(), 'no countdown').toBe(0);
    },
  );

  it('[F06] a request still open, whatever its state, and every other announcement: no words, and no countdown', async () => {
    const a = await alone();
    const { requestId } = a.request;
    const others: readonly OutcomeAnnouncement[] = [
      ...OPEN_REQUEST_STATUSES.map((open) => status(a.request, open)),
      { kind: 'receiptOutstanding', requestId },
      { kind: 'approvedWaiting', requestId },
      { kind: 'closeBlocked', requestId, action: 'ready' },
      { kind: 'basketReady' },
      { kind: 'reviewWithdrawn' },
      { kind: 'checkoutCompleted' },
    ];
    for (const announcement of others) a.dialog.heard(announcement);
    expect(a.timers()).toBe(0);
    await a.scheduler.advanceByAsync(HOUR);
    expect(a.given).toEqual([]);
  });
});

describe('[F06] the line after a resolved request gives no words where a caller who is finished would get no review total', () => {
  const LEFT_OUT: readonly { name: string; happens: (a: Alone) => void; keyed?: boolean }[] = [
    { name: 'the call has left the linked call', happens: () => undefined, keyed: false },
    {
      name: 'a request is open',
      happens: (a) => {
        a.world.open = () => a.request;
      },
    },
    {
      name: 'the open request cannot be read',
      happens: (a) => {
        a.world.open = broken;
      },
    },
    {
      name: 'a review total was announced since, and waits to be said',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = () => 1;
      },
    },
    {
      name: 'a review total was announced since, and the queue cannot be read',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = broken;
      },
    },
    {
      name: 'one was announced and said since, and another was announced and waits',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.dialog.reviewTotalSaid();
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = () => 1;
      },
    },
    {
      // The corner that stays: the dialog is not told of such a review total.
      name: 'one was announced since and said without its offer, or never said, and another line waits',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = () => 1;
      },
    },
    {
      name: 'the dialog was stopped',
      happens: (a) => {
        a.dialog.stop();
      },
    },
  ];

  it.each(LEFT_OUT)('[F06] $name', async ({ happens, keyed }) => {
    const a = await alone();
    a.dialog.heard(status(a.request, 'VERIFIED'));
    happens(a);
    expect(rendered(a, keyed)).toBe('');
  });

  it.each(LEFT_OUT)('[F06] $name, with speech paused', async ({ happens, keyed }) => {
    const a = await alone();
    a.world.paused = () => true;
    a.dialog.heard(status(a.request, 'VERIFIED'));
    happens(a);
    expect(rendered(a, keyed)).toBe('');
  });

  it('[F06] whether speech is paused cannot be read', async () => {
    const a = await alone();
    a.world.paused = broken;
    a.dialog.heard(status(a.request, 'VERIFIED'));
    expect(rendered(a)).toBe('');
  });

  const SAID: readonly { name: string; happens: (a: Alone) => void }[] = [
    { name: 'another line waits, and no review total was announced', happens: () => undefined },
    {
      name: 'the review total announced since has been said, and another line waits',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.dialog.reviewTotalSaid();
      },
    },
    {
      name: 'the review total announced since was not told as said, and nothing waits any more',
      happens: (a) => {
        a.dialog.heard({ kind: 'basketReady' });
        a.world.waiting = () => 0;
      },
    },
  ];

  it.each(SAID)('[F06] but has its words when $name', async ({ happens }) => {
    const a = await alone();
    a.world.waiting = () => 1;
    a.dialog.heard(status(a.request, 'VERIFIED'));
    happens(a);
    expect(rendered(a)).toBe(GUIDANCE);
  });

  it('[F06] a review total that was not told as said keeps it out, while another line waits, until one is next told as said; a line queued after that review total is not kept out', async () => {
    const a = await alone();
    a.world.waiting = () => 1;
    a.dialog.heard(status(a.request, 'VERIFIED'));
    const first = a.given.at(-1)?.lines[0];
    a.dialog.heard({ kind: 'basketReady' });
    expect(first?.render(true, () => READY, false)).toBe('');
    a.dialog.heard(status(a.request, 'EXPIRED'));
    expect(rendered(a), 'the line of a later request').toBe(GUIDANCE);
    expect(
      first?.render(true, () => READY, false),
      'still',
    ).toBe('');
    a.dialog.reviewTotalSaid();
    expect(first?.render(true, () => READY, false)).toBe(GUIDANCE);
  });

  it('[F06] a review total announced before the request closed does not count', async () => {
    const a = await alone();
    a.world.waiting = () => 1;
    a.dialog.heard({ kind: 'basketReady' });
    a.dialog.heard(status(a.request, 'REVIEWED_NO_CHANGE'));
    expect(rendered(a)).toBe(GUIDANCE);
  });
});

describe('[F06] the review that begins by itself', () => {
  interface Waiting extends Alone {
    /** When the request was received. */
    readonly at: number;
    /** Moves time on to `ms` after the receipt. */
    readonly to: (ms: number) => Promise<void>;
    /** How long after the receipt each signal was given. */
    readonly given9: () => number[];
  }

  /** The request was received now, and everything said has been spoken. */
  async function waiting(): Promise<Waiting> {
    const a = await alone();
    const delivered = { ...a.request, status: 'DELIVERED' } as const;
    a.world.open = () => delivered;
    a.dialog.heard(status(a.request, 'DELIVERED'));
    const at = a.scheduler.now();
    expect(a.signals, 'inside the delivery of the receipt').toEqual([]);
    return {
      ...a,
      at,
      to: (ms) => a.scheduler.advanceByAsync(at + ms - a.scheduler.now()),
      given9: () => {
        expect(a.signals.every(({ signal }) => signal === 'advance')).toBe(true);
        return a.signals.map((given) => given.at - at);
      },
    };
  }

  it('[T02][F06] a receipt line that is never said: the signal of 9, 5 seconds after the receipt, once, and no words', async () => {
    const w = await waiting();
    await w.to(4_999);
    expect(w.given9()).toEqual([]);
    await w.to(5_000);
    expect(w.given9()).toEqual([5_000]);
    expect(w.events()).toEqual(['soloReviewBegan']);
    expect(w.timers()).toBe(0);
    await w.to(HOUR);
    expect(w.given9()).toEqual([5_000]);
    expect(w.given).toEqual([]);
  });

  it('[T02][F06] 5 seconds after the lines said are over, also when more was said meanwhile', async () => {
    const w = await waiting();
    w.world.spokenBy = w.at + 4_000;
    await w.to(8_999);
    w.world.spokenBy = w.at + 6_000;
    await w.to(10_999);
    expect(w.given9()).toEqual([]);
    await w.to(11_000);
    expect(w.given9()).toEqual([11_000]);
  });

  it('[T02][F06][F10] a line reported as finished: 5 seconds after the report', async () => {
    const w = await waiting();
    w.world.spokenBy = w.at + 9_000;
    await w.to(5_000);
    w.world.spokenBy = w.at + 5_000;
    w.dialog.lineFinished?.();
    await w.to(9_999);
    expect(w.given9()).toEqual([]);
    await w.to(10_000);
    expect(w.given9()).toEqual([10_000]);
  });

  it('[T02][F06] each sign of the caller starts the 5 seconds again', async () => {
    const w = await waiting();
    for (const at of [4_999, 9_998, 10_500]) {
      await w.to(at);
      w.dialog.input();
      expect(w.timers(), 'one timer').toBe(1);
    }
    await w.to(15_499);
    expect(w.given9()).toEqual([]);
    await w.to(15_500);
    expect(w.given9()).toEqual([15_500]);
  });

  it('[T02][F06] signs that never end, words that are never worked out and lines that are never over: 30 seconds after the receipt it begins', async () => {
    const w = await waiting();
    w.world.workingOut = () => true;
    for (let at = 1_000; at < 30_000; at += 1_000) {
      await w.to(at);
      w.world.spokenBy = w.at + at + 3_000;
      w.dialog.input();
    }
    await w.to(29_999);
    expect(w.given9()).toEqual([]);
    await w.to(30_000);
    expect(w.given9()).toEqual([30_000]);
  });

  it('[T02][F06] not while the call works out what the caller said: at the first look once it has', async () => {
    const w = await waiting();
    w.world.workingOut = () => true;
    await w.to(12_100);
    expect(w.given9()).toEqual([]);
    w.world.workingOut = () => false;
    await w.to(12_249);
    expect(w.given9()).toEqual([]);
    await w.to(12_250);
    expect(w.given9()).toEqual([12_250]);
  });

  it('[T02][F06] not while an offer to withdraw waits, however long: just after the first look that finds it ended, so that the line about its end goes out first', async () => {
    const w = await waiting();
    w.world.pending = () => ({});
    await w.to(60_100);
    expect(w.given9()).toEqual([]);
    w.world.pending = () => null;
    await w.to(60_299);
    expect(w.given9()).toEqual([]);
    await w.to(60_300);
    expect(w.given9()).toEqual([60_300]);
  });

  it('[T02][F06] a new offer made just as the one before it ended holds the review back again', async () => {
    const w = await waiting();
    w.world.pending = () => ({});
    await w.to(60_100);
    w.world.pending = () => null;
    await w.to(60_260);
    w.world.pending = () => ({});
    await w.to(70_010);
    expect(w.given9()).toEqual([]);
    w.world.pending = () => null;
    await w.to(80_000);
    expect(w.given9()).toHaveLength(1);
  });

  it('[T02][F06] an offer that ends with a key of the caller within the 30 seconds: 5 seconds after the key', async () => {
    const w = await waiting();
    w.world.pending = () => ({});
    await w.to(12_000);
    w.world.pending = () => null;
    w.dialog.input();
    await w.to(16_999);
    expect(w.given9()).toEqual([]);
    await w.to(17_000);
    expect(w.given9()).toEqual([17_000]);
  });

  it('[T02][F06] 9 took the review: none begins by itself, also when the receipt is announced again', async () => {
    const w = await waiting();
    await w.to(1_000);
    w.dialog.reviewBegan?.();
    expect(w.timers()).toBe(0);
    w.dialog.heard(status(w.request, 'DELIVERED'));
    w.dialog.input();
    w.dialog.lineFinished?.();
    await w.to(HOUR);
    expect(w.given9()).toEqual([]);
    expect(w.events()).toEqual([]);
  });

  it('[T02][F06] 9 before the receipt was announced: none begins by itself', async () => {
    const a = await alone();
    a.world.open = () => ({ ...a.request, status: 'DELIVERED' });
    a.dialog.reviewBegan?.();
    a.dialog.heard(status(a.request, 'DELIVERED'));
    await a.scheduler.advanceByAsync(HOUR);
    expect(a.signals).toEqual([]);
  });

  it('[T02][F06] the receipt announced twice counts from the first', async () => {
    const w = await waiting();
    await w.to(3_000);
    w.dialog.heard(status(w.request, 'DELIVERED'));
    await w.to(5_000);
    expect(w.given9()).toEqual([5_000]);
  });

  const GONE: readonly { readonly name: string; readonly happens: (w: Waiting) => void }[] = [
    ...[...TERMINAL_REQUEST_STATUSES, 'DISCUSS', 'APPROVED_PENDING', 'UNCERTAIN'].map((now) => ({
      name: `the request was announced as ${now}`,
      happens: (w: Waiting): void => {
        w.dialog.heard(status(w.request, now as RequestStatus));
      },
    })),
    { name: 'no request is open', happens: ({ world }) => (world.open = () => null) },
    {
      name: 'the open request is another one',
      happens: (w) =>
        (w.world.open = () => ({ ...w.request, status: 'DELIVERED', requestId: 'another' })),
    },
    {
      name: 'the open request was approved',
      happens: (w) => (w.world.open = () => ({ ...w.request, status: 'APPROVED_PENDING' })),
    },
    { name: 'the call is over', happens: ({ world }) => (world.over = () => true) },
    {
      name: 'the dialog was stopped',
      happens: ({ dialog }) => {
        dialog.stop();
      },
    },
  ];

  it.each(GONE)(
    '[T02][F06] $name before it began: no signal, nothing logged, and no timer is left',
    async ({ happens }) => {
      const w = await waiting();
      await w.to(4_000);
      happens(w);
      await w.to(5_000);
      expect(w.timers()).toBe(0);
      w.dialog.input();
      w.dialog.lineFinished?.();
      await w.to(HOUR);
      expect(w.given9()).toEqual([]);
      expect(w.events()).toEqual([]);
    },
  );

  it.each(['nothingWaiting', 'basketClosed', 'notSolo'] as const)(
    '[T02][F06] the simulated cashier refuses the signal as %s: nothing is said or logged, and it is not asked again',
    async (refusal) => {
      const w = await waiting();
      w.world.signal = () => err(refusal);
      await w.to(HOUR);
      expect(w.given9()).toEqual([5_000]);
      expect(w.given).toEqual([]);
      expect(w.events()).toEqual([]);
    },
  );

  it('[T02][F06] the simulated cashier cannot be asked: it is asked again every 5 seconds while the request still waits, logged once in fixed words, and the review begins once it can be', async () => {
    const w = await waiting();
    const answers = w.world.signal;
    w.world.signal = broken;
    await w.to(18_000);
    expect(w.given9()).toEqual([5_000, 10_000, 15_000]);
    expect(w.events()).toEqual(['soloReviewFailed']);
    expect(w.timers(), 'the next look').toBe(1);
    w.world.signal = answers;
    await w.to(HOUR);
    expect(w.given9()).toEqual([5_000, 10_000, 15_000, 20_000]);
    expect(w.events()).toEqual(['soloReviewFailed', 'soloReviewBegan']);
    expect(w.given).toEqual([]);
    expect(w.timers()).toBe(0);
  });

  it.each(GONE)(
    '[T02][F06] $name after a signal that failed: it is not given again, and no timer is left',
    async ({ happens }) => {
      const w = await waiting();
      w.world.signal = broken;
      await w.to(7_000);
      expect(w.given9()).toEqual([5_000]);
      happens(w);
      await w.to(10_000);
      expect(w.timers()).toBe(0);
      w.dialog.input();
      w.dialog.lineFinished?.();
      await w.to(HOUR);
      expect(w.given9()).toEqual([5_000]);
      expect(w.events()).toEqual(['soloReviewFailed']);
    },
  );

  it('[T02][F06] a signal that failed after the simulated cashier had decided is not given again', async () => {
    const w = await waiting();
    // The decision is heard inside the signal, which then fails.
    w.world.signal = () => {
      w.world.open = () => ({ ...w.request, status: 'APPROVED_PENDING' });
      w.dialog.heard(status(w.request, 'APPROVED_PENDING'));
      return broken();
    };
    await w.to(HOUR);
    expect(w.given9()).toEqual([5_000]);
    expect(w.events()).toEqual(['soloReviewFailed']);
    expect(w.timers()).toBe(0);
  });

  it('[T02][F06] a failure is logged once for each request', async () => {
    const w = await waiting();
    w.world.signal = broken;
    await w.to(12_000);
    expect(w.events()).toEqual(['soloReviewFailed']);
    // The first request closes, and another one is received.
    w.dialog.heard(status(w.request, 'WITHDRAWN'));
    const next = { ...w.request, requestId: 'another', status: 'DELIVERED' } as Request;
    w.world.open = () => next;
    w.dialog.heard({ kind: 'requestStatus', request: next });
    await w.to(HOUR);
    expect(w.events()).toEqual(['soloReviewFailed', 'soloReviewFailed']);
  });

  it.each([
    { name: 'the open request', fail: (world: World) => (world.open = broken) },
    { name: 'the gate', fail: (world: World) => (world.pending = broken) },
  ])(
    '[T02][F06] $name cannot be read: it looks again every 5 seconds, logged once, and begins once it can',
    async ({ fail }) => {
      const w = await waiting();
      const held = { ...w.world };
      fail(w.world);
      await w.to(18_000);
      expect(w.given9()).toEqual([]);
      expect(w.events()).toEqual(['soloReviewUnclear']);
      Object.assign(w.world, held);
      await w.to(20_000);
      expect(w.given9()).toEqual([20_000]);
      expect(w.events()).toEqual(['soloReviewUnclear', 'soloReviewBegan']);
    },
  );

  it('[T02][F06] each request of a call gets its own review', async () => {
    const w = await waiting();
    await w.to(6_000);
    w.dialog.heard(status(w.request, 'REVIEWED_NO_CHANGE'));
    const next = { ...w.request, requestId: 'the-next-request', status: 'DELIVERED' } as Request;
    w.world.open = () => next;
    w.dialog.heard({ kind: 'requestStatus', request: next });
    await w.to(HOUR);
    expect(w.given9()).toEqual([5_000, 11_000]);
  });
});

describe('[F06] the countdown of the closing quiet', () => {
  /** The review total was said, and takes 5 seconds to speak. */
  async function counting(): Promise<Alone> {
    const a = await alone();
    a.world.spokenBy = a.scheduler.now() + 5_000;
    a.dialog.reviewTotalSaid();
    expect(a.timers()).toBe(1);
    return a;
  }

  it('[F06] gives the closing words and the end exactly the quiet after the total was spoken, once', async () => {
    const a = await counting();
    await a.scheduler.advanceByAsync(5_000 + QUIET - 1);
    expect(a.given).toEqual([]);
    await a.scheduler.advanceByAsync(1);
    expect(a.given).toHaveLength(1);
    expect(a.given[0]).toMatchObject({ lines: [{ priority: 'answer' }], then: 'end' });
    expect(rendered(a)).toBe(FINISHED);
    expect(a.events()).toEqual(['soloQuietOver']);
    expect(a.timers()).toBe(0);
    await a.scheduler.advanceByAsync(HOUR);
    expect(a.given).toHaveLength(1);
  });

  it('[F06] counts from now when everything said has been spoken already', async () => {
    const a = await alone();
    a.world.spokenBy = a.scheduler.now() - 60_000;
    a.dialog.reviewTotalSaid();
    await a.scheduler.advanceByAsync(QUIET - 1);
    expect(a.given).toEqual([]);
    await a.scheduler.advanceByAsync(1);
    expect(a.given).toHaveLength(1);
  });

  it('[F06] waits on for what was said meanwhile, each time again', async () => {
    const a = await counting();
    const { scheduler, world } = a;
    for (const more of [1, 7_000]) {
      world.spokenBy += more;
      const over = world.spokenBy + QUIET;
      await scheduler.advanceByAsync(over - 1 - scheduler.now());
      expect(a.given).toEqual([]);
      expect(a.timers(), 'one countdown').toBe(1);
    }
    await scheduler.advanceByAsync(1);
    expect(a.given).toHaveLength(1);
  });

  it('[F06] a new review total starts it afresh: one countdown at a time', async () => {
    const a = await counting();
    const { scheduler, world } = a;
    await scheduler.advanceByAsync(5_000 + QUIET - 1);
    world.spokenBy = scheduler.now() + 5_000;
    a.dialog.reviewTotalSaid();
    expect(a.timers()).toBe(1);
    await scheduler.advanceByAsync(5_000 + QUIET - 1);
    expect(a.given).toEqual([]);
    await scheduler.advanceByAsync(1);
    expect(a.given).toHaveLength(1);
  });

  it.each(['input', 'stop'] as const)(
    '[F06] %s cancels it: no timer is left, and nothing is said',
    async (method) => {
      const a = await counting();
      await a.scheduler.advanceByAsync(5_000 + QUIET - 1);
      a.dialog[method]();
      expect(a.timers()).toBe(0);
      await a.scheduler.advanceByAsync(HOUR);
      expect(a.given).toEqual([]);
    },
  );

  it('[F06] after stop a review total starts none', async () => {
    const a = await alone();
    a.dialog.stop();
    a.dialog.reviewTotalSaid();
    expect(a.timers()).toBe(0);
  });

  const DROPPED: readonly { name: string; change: (a: Alone) => void; fault?: boolean }[] = [
    { name: 'the call is over', change: ({ world }) => (world.over = () => true) },
    {
      name: 'a confirmation waits for its key',
      change: ({ world }) => (world.pending = () => ({})),
    },
    { name: 'a request is open', change: (a) => (a.world.open = () => a.request) },
    {
      name: 'the checkout is scanning again',
      change: ({ world }) =>
        (world.view = () => ({ available: true, state: 'SCANNING' }) as BasketView),
    },
    {
      name: 'the checkout is closed',
      change: ({ world }) =>
        (world.view = () => ({ available: true, state: 'CLOSED' }) as BasketView),
    },
    {
      name: 'the bill is not available',
      change: ({ world }) => (world.view = () => ({ available: false, reason: 'gap' })),
    },
    {
      name: 'the gate cannot be read',
      change: ({ world }) => (world.pending = broken),
      fault: true,
    },
    {
      name: 'the request cannot be read',
      change: ({ world }) => (world.open = broken),
      fault: true,
    },
    { name: 'the bill cannot be read', change: ({ world }) => (world.view = broken), fault: true },
  ];

  it.each(DROPPED)(
    '[F06] over while $name: nothing is said, the countdown is dropped for good, its callback does not throw, and the next review total starts a new one',
    async ({ change, fault = false }) => {
      const a = await counting();
      const held = { ...a.world };
      change(a);
      // A callback that throws would be thrown from the advance.
      await a.scheduler.advanceByAsync(5_000 + QUIET);
      expect(a.timers()).toBe(0);
      expect(a.events()).toEqual(fault ? ['soloQuietFailed'] : []);
      Object.assign(a.world, held);
      await a.scheduler.advanceByAsync(HOUR);
      expect(a.given, 'not by itself').toEqual([]);
      a.dialog.reviewTotalSaid();
      await a.scheduler.advanceByAsync(QUIET);
      expect(a.given).toHaveLength(1);
    },
  );

  describe('[F03][F06] over while the reading of the bill has something left to say', () => {
    /** Such a call, at the moment at which it would have ended. */
    async function heldBack(): Promise<Alone> {
      const a = await counting();
      a.world.readingOver = () => false;
      await a.scheduler.advanceByAsync(5_000 + QUIET);
      expect(a.given).toEqual([]);
      expect(a.timers(), 'one countdown').toBe(1);
      expect(a.events()).toEqual([]);
      return a;
    }

    it('[F03][F06] the call goes on, however long, and ends a whole quiet after the last line that was read', async () => {
      const a = await heldBack();
      await a.scheduler.advanceByAsync(60_000);
      expect(a.given).toEqual([]);
      expect(a.timers(), 'one countdown').toBe(1);
      // The last line is read, and takes 3 seconds.
      a.world.spokenBy = a.scheduler.now() + 3_000;
      await a.scheduler.advanceByAsync(3_000);
      a.world.readingOver = () => true;
      await a.scheduler.advanceByAsync(QUIET - 1);
      expect(a.given).toEqual([]);
      await a.scheduler.advanceByAsync(1);
      expect(a.given).toHaveLength(1);
      expect(a.given[0]?.then).toBe('end');
      expect(a.events()).toEqual(['soloQuietOver']);
      expect(a.timers()).toBe(0);
    });

    it('[F03][F06] with nothing said after all, it ends at the next look', async () => {
      const a = await heldBack();
      a.world.readingOver = () => true;
      await a.scheduler.advanceByAsync(READING_HELD_MS);
      expect(a.given).toHaveLength(1);
    });

    it.each(['input', 'stop'] as const)('[F03][F06] %s cancels it', async (method) => {
      const a = await heldBack();
      a.dialog[method]();
      expect(a.timers()).toBe(0);
      a.world.readingOver = () => true;
      await a.scheduler.advanceByAsync(HOUR);
      expect(a.given).toEqual([]);
    });

    it('[F03][F06] the reading cannot be asked: logged, and the countdown is dropped, as for the gate', async () => {
      const a = await heldBack();
      a.world.readingOver = broken;
      await a.scheduler.advanceByAsync(HOUR);
      expect(a.given).toEqual([]);
      expect(a.timers()).toBe(0);
      expect(a.events()).toEqual(['soloQuietFailed']);
    });

    it.each(DROPPED)('[F03][F06] and $name meanwhile: it is dropped all the same', async (left) => {
      const a = await heldBack();
      left.change(a);
      await a.scheduler.advanceByAsync(READING_HELD_MS);
      expect(a.timers()).toBe(0);
      a.world.readingOver = () => true;
      await a.scheduler.advanceByAsync(HOUR);
      expect(a.given).toEqual([]);
    });
  });

  describe('[F06][F10] a line reported as finished', () => {
    /** Reports a line; the lines said have then been spoken in `left` ms. */
    const reported = (a: Alone, left = 0): void => {
      a.world.spokenBy = a.scheduler.now() + left;
      a.dialog.lineFinished?.();
    };

    it.each([0, 3_000])(
      '[F06][F10] brings a running countdown forward, with %s ms of lines after it still to be spoken: the end comes a quiet after them, once',
      async (left) => {
        const a = await counting();
        await a.scheduler.advanceByAsync(1_000);
        reported(a, left);
        expect(a.timers(), 'one countdown').toBe(1);
        expect(a.given).toEqual([]);
        expect(a.events()).toEqual([]);
        await a.scheduler.advanceByAsync(left + QUIET - 1);
        expect(a.given).toEqual([]);
        await a.scheduler.advanceByAsync(1);
        expect(a.given).toHaveLength(1);
        expect(a.given[0]?.then).toBe('end');
        expect(a.events()).toEqual(['soloQuietOver']);
        await a.scheduler.advanceByAsync(HOUR);
        expect(a.given).toHaveLength(1);
      },
    );

    it('[F06][F10] in the last millisecond, again and again: a whole quiet from the last report, also where the time it counts from is long past', async () => {
      const a = await counting();
      await a.scheduler.advanceByAsync(5_000 + QUIET - 1);
      for (const left of [0, -60_000]) {
        reported(a, left);
        await a.scheduler.advanceByAsync(QUIET - 1);
        expect(a.given).toEqual([]);
        expect(a.timers()).toBe(1);
      }
      await a.scheduler.advanceByAsync(1);
      expect(a.given).toHaveLength(1);
    });

    it('[F06][F10] starts no countdown: not before a review total, not after the caller cancelled one, not after one was dropped, and not after the end or stop', async () => {
      const before = await alone();
      reported(before);
      expect(before.timers(), 'before a review total').toBe(0);

      const cancelled = await counting();
      cancelled.dialog.input();
      reported(cancelled);
      expect(cancelled.timers(), 'cancelled').toBe(0);

      const dropped = await counting();
      dropped.world.open = () => dropped.request;
      await dropped.scheduler.advanceByAsync(5_000 + QUIET);
      dropped.world.open = () => null;
      reported(dropped);
      expect(dropped.timers(), 'dropped').toBe(0);

      const stopped = await counting();
      stopped.dialog.stop();
      reported(stopped);
      expect(stopped.timers(), 'stopped').toBe(0);

      for (const a of [before, cancelled, dropped, stopped]) {
        await a.scheduler.advanceByAsync(HOUR);
        expect(a.given).toEqual([]);
        expect(a.events()).toEqual([]);
      }

      const over = await counting();
      await over.scheduler.advanceByAsync(5_000 + QUIET);
      reported(over);
      expect(over.timers(), 'after the end').toBe(0);
      expect(over.given).toHaveLength(1);
    });

    it.each(DROPPED)(
      '[F06][F10] and the countdown it brought forward ends no call while $name',
      async ({ change, fault = false }) => {
        const a = await counting();
        reported(a);
        change(a);
        await a.scheduler.advanceByAsync(HOUR);
        expect(a.given).toEqual([]);
        expect(a.timers()).toBe(0);
        expect(a.events()).toEqual(fault ? ['soloQuietFailed'] : []);
      },
    );
  });
});
