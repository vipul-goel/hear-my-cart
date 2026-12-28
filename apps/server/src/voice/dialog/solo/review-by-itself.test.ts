import { describe, expect, it } from 'vitest';

import type { SoloSignal } from '../../../services/facade.js';
import { withdrawOffer } from '../../templates/readback/index.js';
import {
  COFFEE,
  hearToTheEnd,
  lineOf,
  sendRemoval,
  wordsResolver,
} from '../controller/key-lines-support.js';
import {
  sendRemovalOfFirstItem,
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from '../controller/test-support.js';
import type { Resolution } from '../types.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import { HOUR, fromPlatform, heardAll, loggedAs, openRequest } from './test-support.js';

/*
 * The review that the simulated cashier of a solo demo begins by itself, on a whole call with the
 * solo dialog that a call is built with (docs/FEATURES.md, F06, "Solo mode"; docs/TEST_PLAN.md,
 * T02): when it begins, what puts it off, and what keeps it from beginning. The lane of these calls
 * is a stand-in that writes the signal down and decides nothing, so the request stays open and a
 * second signal would show. Time moves only on the fake scheduler.
 */

const RECEIVED = 'The simulated cashier received your request and is checking it.';
const KEPT = 'Nothing was sent. Your request was not withdrawn and is still open.';
const RECEIPT_MS = estimatedSpeakingMs(RECEIVED);
const AFTER = 5_000;
const LATEST = 30_000;

/** What the caller says in these tests. No log line may hold a word of it. */
const WORDS = 'marmalade and gherkins';

interface Received {
  readonly h: ConversationHarness;
  /** When the request was received, which is when its receipt line was sent. */
  readonly at: number;
  /** Moves time on to `ms` after the receipt. */
  readonly to: (ms: number) => Promise<void>;
  /** How long after the receipt each signal reached the simulated cashier. */
  readonly began: () => number[];
}

/** The request is received: on a solo call the receipt line follows at once. */
async function receive(h: ConversationHarness, signals: () => number[]): Promise<Received> {
  await h.settle(60_000);
  heardAll(h);
  h.fresh();
  const at = h.scheduler.now();
  h.fakes.requests.update(openRequest(h).requestId, { status: 'DELIVERED' });
  await h.settle();
  return {
    h,
    at,
    to: (ms) => h.settle(at + ms - h.scheduler.now()),
    began: () => signals().map((time) => time - at),
  };
}

/** Notes the clock time of every signal to begin a review, which the fakes still take. */
function watchReviews({ fakes, scheduler }: ConversationHarness, signals: number[]): void {
  const taken = fakes.session.soloSignal.bind(fakes.session);
  Object.assign(fakes.session, {
    soloSignal: (signal: SoloSignal) => {
      if (signal === 'advance') signals.push(scheduler.now());
      return taken(signal);
    },
  });
}

/** A solo call whose removal of instant coffee was just received, its receipt line sent. */
async function received(
  options: Omit<ConversationHarnessOptions, 'start' | 'flow'> = {},
): Promise<Received> {
  const signals: number[] = [];
  const h = await soloCall(options);
  // The harness hands every signal to the fakes, which record it: the time is taken as it is given.
  watchReviews(h, signals);
  await sendRemoval(h);
  const r = await receive(h, () => signals);
  expect(h.fresh(), 'the receipt line').toEqual([RECEIVED]);
  return r;
}

describe('[T02][F06] the simulated cashier reviews by itself', () => {
  it('[T02][F06] nothing but the receipt line: the review begins 5 seconds after that line is over, once, and nothing is said for it', async () => {
    const { h, to, began } = await received();
    await to(RECEIPT_MS + AFTER - 1);
    expect(began()).toEqual([]);
    await to(RECEIPT_MS + AFTER);
    expect(began()).toEqual([RECEIPT_MS + AFTER]);
    await to(HOUR);
    expect(began()).toHaveLength(1);
    expect(h.fresh()).toEqual([]);
    expect(loggedAs(h, 'soloReviewBegan')).toHaveLength(1);
  });

  it('[T02][F06][F10] the receipt line reported as finished early: 5 seconds after the report', async () => {
    const { h, to, began } = await received();
    await to(1_000);
    heardAll(h);
    await to(1_000 + AFTER);
    expect(began()).toEqual([1_000 + AFTER]);
  });

  it('[T02][F06] the receipt line is lost on its way to the caller: the review still begins, no later than it would have', async () => {
    let fails = false;
    const signals: number[] = [];
    const h = await soloCall({ sendThrows: () => fails });
    await sendRemoval(h);
    watchReviews(h, signals);
    await h.settle(60_000);
    heardAll(h);
    h.fresh();
    fails = true;
    const r = await receive(h, () => signals);
    expect(h.fresh(), 'the receipt line').toEqual([]);
    await r.to(AFTER - 1);
    expect(r.began()).toEqual([]);
    // A line lost on its way out counts as said: nothing told the call how much of it was heard.
    await r.to(RECEIPT_MS + AFTER);
    expect(r.began()).toHaveLength(1);
  });

  const SIGNS: readonly {
    readonly name: string;
    readonly sign: (h: ConversationHarness) => void;
  }[] = [
    {
      name: 'a key with no action',
      sign: (h) => {
        h.press('1');
      },
    },
    {
      name: 'speech that has begun',
      sign: (h) => {
        h.speak(WORDS, false);
      },
    },
    {
      name: 'the caller cutting in',
      sign: (h) => {
        h.interrupt();
      },
    },
    {
      name: 'the platform reporting that the caller speaks',
      sign: (h) => {
        fromPlatform(h, { type: 'info', name: 'clientSpeaking', value: 'on' });
      },
    },
  ];

  it.each(SIGNS)('[T02][F06] $name puts it off: the 5 seconds start again', async ({ sign }) => {
    const { h, to, began } = await received();
    const at = RECEIPT_MS + AFTER - 1;
    await to(at);
    sign(h);
    await to(at + AFTER - 1);
    expect(began()).toEqual([]);
    await h.settle(60_000);
    expect(began()).toHaveLength(1);
    expect(began()[0]).toBeLessThanOrEqual(LATEST);
    expect(h.capture.textWithoutLoggerNumbers()).not.toMatch(/marmalade|gherkins/i);
  });

  it('[T02][F06] noise that never ends: it begins 30 seconds after the receipt', async () => {
    const { h, to, began } = await received();
    for (let at = 2_000; at < LATEST; at += 2_000) {
      await to(at);
      h.speak(WORDS, false);
    }
    await to(LATEST - 1);
    expect(began()).toEqual([]);
    await to(LATEST);
    expect(began()).toEqual([LATEST]);
  });

  it('[T02][F06] 9 begins it at once, and it does not begin again by itself', async () => {
    const { h, to, began } = await received();
    await to(500);
    h.press('9');
    expect(began()).toEqual([500]);
    await to(HOUR);
    expect(began()).toEqual([500]);
    expect(loggedAs(h, 'soloReviewBegan')).toEqual([]);
  });

  it('[T02][F06] while the call still works out what the caller said it does not begin; once it has, it does', async () => {
    let answer: (resolution: Resolution) => void = () => undefined;
    const { h, to, began } = await received({
      parts: (real) => ({
        ...real,
        resolver: {
          ...wordsResolver(),
          resolve: () =>
            new Promise<Resolution>((resolve) => {
              answer = resolve;
            }),
        },
      }),
    });
    h.speak(WORDS);
    await to(20_000);
    expect(began()).toEqual([]);
    answer({ kind: 'abandoned' });
    await to(20_500);
    expect(began()).toHaveLength(1);
  });

  it('[T02][F06] speech that is never worked out holds it for 30 seconds at most', async () => {
    const { h, to, began } = await received({
      parts: (real) => ({
        ...real,
        resolver: { ...wordsResolver(), resolve: () => new Promise<Resolution>(() => undefined) },
      }),
    });
    h.speak(WORDS);
    await to(LATEST - 1);
    expect(began()).toEqual([]);
    await to(LATEST);
    expect(began()).toEqual([LATEST]);
  });
});

describe('[T02][F06] an offer to withdraw holds the review back', () => {
  /** 6 one second after the receipt line: the status, then the offer. */
  async function offered(): Promise<Received> {
    const r = await received();
    await r.to(RECEIPT_MS + 1_000);
    r.h.press('6');
    await r.h.settle();
    expect(r.h.fresh()).toEqual([RECEIVED, withdrawOffer(lineOf(r.h, COFFEE).item)]);
    expect(r.h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
    return r;
  }

  it('[T02][F06] while it waits for its key, also longer than 30 seconds, no review begins; once its time has run out, it does at once', async () => {
    const { h, began, at } = await offered();
    await hearToTheEnd(h);
    let held = 0;
    while (h.callSession.gate.pending() !== null) {
      expect(began(), 'while the offer waits').toEqual([]);
      held = h.scheduler.now() - at;
      expect(held, 'the offer ends').toBeLessThan(HOUR);
      await h.settle(100);
    }
    expect(held).toBeGreaterThan(LATEST);
    await h.settle(250);
    expect(began()).toHaveLength(1);
    expect(h.fakes.request.latest()?.status, 'the request').toBe('DELIVERED');
  });

  it('[T02][F06] 2 keeps the request, in a line that names no key, and the review begins 5 seconds after that line', async () => {
    const { h, began, at } = await offered();
    await hearToTheEnd(h);
    heardAll(h);
    h.press('2');
    await h.settle();
    expect(h.fresh()).toEqual([KEPT]);
    const over = h.scheduler.now() - at + estimatedSpeakingMs(KEPT);
    await h.settle(estimatedSpeakingMs(KEPT) + AFTER - 1);
    expect(began()).toEqual([]);
    await h.settle(1);
    expect(began()).toEqual([over + AFTER]);
  });

  it('[T02][F06] 1 withdraws it: no review begins, and no refusal is logged', async () => {
    const { h, began } = await offered();
    await hearToTheEnd(h);
    h.press('1');
    await h.settle(HOUR);
    expect(h.fakes.request.latest()?.status).toBe('WITHDRAWN');
    expect(began()).toEqual([]);
    expect(h.capture.textWithoutLoggerNumbers()).not.toMatch(/soloReview|solo signal/i);
  });
});

describe('[T02][F06] no review begins by itself', () => {
  const ENDS: readonly {
    readonly name: string;
    readonly happens: (h: ConversationHarness) => void;
  }[] = [
    {
      name: 'the call is over',
      happens: (h) => {
        h.hangUp();
      },
    },
    {
      name: 'the basket is gone',
      happens: (h) => {
        h.fakes.pairing.deliver({ kind: 'link', link: null });
      },
    },
    {
      name: 'the request expired',
      happens: (h) => {
        h.fakes.requests.update(openRequest(h).requestId, {
          status: 'EXPIRED',
          expiredReason: 'timeout',
        });
      },
    },
  ];

  it.each(ENDS)('[T02][F06] once $name', async ({ happens }) => {
    const { h, to, began } = await received();
    await to(RECEIPT_MS + AFTER - 1);
    happens(h);
    await to(HOUR);
    expect(began()).toEqual([]);
    expect(loggedAs(h, 'soloReviewUnclear')).toEqual([]);
    expect(loggedAs(h, 'soloReviewFailed')).toEqual([]);
  });

  it('[T02][F06] on a staffed call: a request received and left waiting for ten minutes gets no signal and no timer of this kind', async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    await h.settle(60_000);
    heardAll(h);
    h.fresh();
    const timers = h.scheduler.pendingCount();
    h.fakes.requests.update(openRequest(h).requestId, { status: 'DELIVERED' });
    await h.settle();
    expect(h.fresh()).toEqual(['Your request is on the cashier’s screen.']);
    expect(h.scheduler.pendingCount(), 'timers started by the receipt').toBeLessThanOrEqual(timers);
    await h.settle(600_000);
    expect(h.trace.filter((entry) => entry.includes('soloSignal'))).toEqual([]);
    expect(h.fakes.request.open()?.status).toBe('DELIVERED');
  });
});
