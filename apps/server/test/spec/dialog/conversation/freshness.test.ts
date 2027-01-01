import type { Request } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import type { Question } from '../../../../src/services/facade.js';
import { createQueryFacade } from '../../../../src/services/query/index.js';
import {
  createTestRegister,
  type TestRegister,
} from '../../../../src/services/query/test-support.js';
import {
  createConversationFlow,
  type ConversationParts,
} from '../../../../src/voice/dialog/controller/index.js';
import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  lineOf,
  wordsResolver,
  type WordsResolver,
} from '../../../../src/voice/dialog/controller/key-lines-support.js';
import {
  MODES,
  NEW_QUANTITY,
  REMOVAL,
  REPEATS,
  TOTAL,
  afterClosed,
  repeatAlertsOn,
  sendFromMenu,
} from '../../../../src/voice/dialog/controller/menu-repeat-support.js';
import {
  approve,
  openRequest,
} from '../../../../src/voice/dialog/controller/spoken-facts-support.js';
import {
  GUARD_MS,
  QUIET_MS,
  partsWithoutReading,
  sendRemovalOfFirstItem,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from '../../../../src/voice/dialog/controller/test-support.js';
import type { CallMode, DialogDeps } from '../../../../src/voice/dialog/types.js';
import { aboutItem, replyWith, scriptModel } from './call-support.js';

/*
 * Freshness in a whole call (docs/TEST_PLAN.md, T13; docs/EDGE_CASES.md, EC-FRESH and EC-SPEECH;
 * docs/FEATURES.md, F03, F07, F08 and section 6.6). The call says two lines by itself:
 *
 * - "There is a connection problem. I cannot give current bill details right now.", as the source
 *   of the bill turns stale, before any other line that waits;
 * - the answer again, with its value as it is now, when the bill changes while the call may still
 *   be saying the old one. The call cannot hear what the caller hears, so it goes by an estimate of
 *   how long each line takes: 5,500 ms for a total of ten words. The correction comes 900 ms after
 *   the change, or after the last of several quick ones and at most 1,500 ms after the first.
 *
 * The caller cannot see the bill. So each test holds the whole list of what the call says against a
 * list written out word for word, each line with the time it was sent, in milliseconds from the
 * start of the list: a line too many, too few, too early, too late or in the wrong order fails it.
 *
 * The calls are the controller's test calls on the sample bill: two packets of instant coffee, one
 * bag of rice, one loaf of bread and one packet of tea, ₹1,140. Everything said before a list
 * starts was said long ago, unless the test says otherwise. They read nothing of the bill by
 * themselves, so that the lists hold these two lines alone. How they stand beside the reading of the
 * bill has tests of its own (`dialog/reading/in-a-call/`).
 */

/** The feed-loss notice, word for word. */
const NOTICE = 'There is a connection problem. I cannot give current bill details right now.';

const TOTAL_900 = 'Your current total is nine hundred rupees.';
const TOTAL_1060 = 'Your current total is one thousand sixty rupees.';
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_1240 = 'Your current total is one thousand two hundred forty rupees.';
const TOTAL_1300 = 'Your current total is one thousand three hundred rupees.';
const TOTAL_1440 = 'Your current total is one thousand four hundred forty rupees.';
const TOTAL_1540 = 'Your current total is one thousand five hundred forty rupees.';
const TOTAL_1940 = 'Your current total is one thousand nine hundred forty rupees.';

const TWO_PACKETS = 'Instant coffee. Two packets are on the register.';
const TWO_LOAVES = 'Two loaves of bread are on the register.';
const RICE_OFFER =
  'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';
const SENDING = 'Sending your request.';
const ON_SCREEN = 'Your request is on the cashier’s screen.';
const COFFEE_GONE = 'Instant coffee is no longer on your bill.';
const COFFEE_GONE_660 = `${COFFEE_GONE} Your current total is six hundred sixty rupees.`;
const COFFEE_GONE_760 = `${COFFEE_GONE} Your current total is seven hundred sixty rupees.`;
const COFFEE_AGAIN_900 = `Instant coffee was removed and added again. One packet is on the register. ${TOTAL_900}`;
const DECLINED =
  'The cashier declined your request for instant coffee. Two packets are on the register.';
const REMOVAL_QUESTION =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill?';

const becauseStale = (what: string): string =>
  `${what} unavailable right now, because the register has stopped sending updates.`;
const becauseGap = (what: string): string =>
  `${what} unavailable right now, because some updates from the register were missed.`;

/** How long the total may take to say, by the call's estimate: ten words. */
const TOTAL_MS = 5_500;
/** From the last of a few quick changes to the correction. */
const SETTLED_MS = 900;
/** How long an alert, or an outcome of a register write, waits for others about the same write. */
const COALESCE_MS = 750;
/** Long after everything said so far was heard, and after everything the call would say by itself. */
const LONG_MS = 60_000;

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  readonly mode: CallMode;
  readonly parts: ConversationParts;
}

/** Every call a test made: none of them may log a fault of its record of what it said. */
const calls: ConversationHarness[] = [];

afterEach(() => {
  for (const { capture } of calls.splice(0)) {
    const faults = capture
      .records()
      .filter(({ event }) => event === 'spokenFactsFailed' || event === 'conversationFailed');
    expect(faults, 'what the log says of a failed step').toEqual([]);
  }
});

/** A linked call, its first lines heard long ago, with speech the test resolves itself. */
async function linkedCall(
  mode: CallMode = 'staffed',
  env: Record<string, string> = {},
): Promise<Call> {
  const resolver = wordsResolver();
  let made: ConversationParts | null = null;
  const options = {
    env,
    parts: (real: ConversationParts): ConversationParts => {
      made = { ...real, resolver };
      return made;
    },
  };
  const h = mode === 'solo' ? await soloCall(options) : await staffedCall(options);
  calls.push(h);
  if (made === null) throw new Error('expected the parts of the call');
  await longAgo(h);
  return { h, resolver, mode, parts: made };
}

/** Everything said so far was heard, long ago, and nothing was said since. */
async function longAgo(h: ConversationHarness): Promise<void> {
  h.fresh();
  await h.settle(LONG_MS);
  expect(h.fresh(), 'what the call says by itself while nothing happens').toEqual([]);
}

/** A staffed call over the real view of a test register, whose events the test can hold back. */
async function laneCall(): Promise<{ h: ConversationHarness; register: TestRegister }> {
  const register = createTestRegister();
  register.loadSample();
  register.source.link(register.scope());
  const h = await staffedCall({
    flow: (deps) => {
      const query = createQueryFacade({ catalog: register.catalog, source: register.source });
      const routed: DialogDeps = { ...deps, facades: { ...deps.facades, query } };
      return createConversationFlow(routed, partsWithoutReading(routed));
    },
  });
  calls.push(h);
  await longAgo(h);
  return { h, register };
}

/** One line and when it was sent, in milliseconds from the start of the list. */
type Line = readonly [at: number, words: string];

/** Starts a list: from now on, every line the call sends, whoever queued it, with its time. */
function listen(h: ConversationHarness): () => Line[] {
  const start = h.scheduler.now();
  const before = h.tracker.sent().length;
  return () => {
    const sent = h.tracker.sent();
    expect(
      sent.map(({ text }) => text),
      'every line sent has its time',
    ).toEqual(h.said());
    return sent.slice(before).map(({ text, sentAt }) => [sentAt - start, text]);
  };
}

/** The steps of a test, each at its time from the start, then a long while with nothing new. */
async function play(
  h: ConversationHarness,
  steps: readonly (readonly [at: number, step: () => unknown])[],
): Promise<void> {
  const start = h.scheduler.now();
  for (const [at, step] of steps) {
    await h.settle(start + at - h.scheduler.now());
    await step();
  }
  await h.settle(LONG_MS);
}

const press =
  ({ h }: Pick<Call, 'h'>, key: string) =>
  (): void => {
    h.press(key);
  };

/** Words of the caller that are still being said: the call waits for the rest. */
const speaking =
  ({ h }: Pick<Call, 'h'>) =>
  (): void => {
    h.speak('and then', false);
  };

const cut =
  ({ h }: Pick<Call, 'h'>) =>
  (): void => {
    h.interrupt();
  };

const setCoffee =
  ({ h }: Pick<Call, 'h'>, quantity: number) =>
  (): void => {
    h.fakes.register.setQuantity(COFFEE, quantity);
  };

const scan =
  ({ h }: Pick<Call, 'h'>, sku = BREAD) =>
  (): void => {
    h.fakes.register.scan(sku);
  };

const source =
  ({ h }: Pick<Call, 'h'>, state: 'stale' | 'gap' | null) =>
  (): void => {
    h.fakes.register.setAvailability(state);
  };

/** The caller pauses speech, long before what comes next. */
async function pause({ h }: Pick<Call, 'h'>): Promise<void> {
  h.press('*');
  await h.settle();
  expect(h.fresh().map((words) => words.split('. ', 1)[0])).toEqual(['Speech is paused']);
  await longAgo(h);
}

/** The caller asks this in words, which the call understands at once. */
const ask =
  ({ h, resolver }: Call, question: Question) =>
  (): void => {
    resolver.next = { kind: 'query', question };
    h.speak('Some words of the caller.');
  };

/**
 * The request open now is met by the register, and verified: the line it is for has this quantity,
 * written by the command the cashier approved, or by the cashier's hand.
 */
const verified =
  ({ h }: Pick<Call, 'h'>, quantity: number, origin: 'COMMAND' | 'MANUAL') =>
  (): void => {
    const { lineId, requestId } = openRequest(h);
    if (origin === 'COMMAND') approve(h);
    h.fakes.register.setQuantity(COFFEE, quantity);
    const view = h.fakes.query.view();
    if (!view.available) throw new Error('expected the bill to be readable');
    const line = [...view.lines, ...view.removed].find((each) => each.lineId === lineId);
    if (line === undefined) throw new Error('expected the line of the request');
    h.fakes.requests.update(requestId, {
      status: 'VERIFIED',
      origin,
      observed: {
        revision: view.revision,
        lineVersion: line.version,
        quantity,
        discountPaise: 0,
      },
    });
  };

const updated =
  ({ h }: Pick<Call, 'h'>, changes: Partial<Request>) =>
  (): void => {
    h.fakes.requests.update(openRequest(h).requestId, changes);
  };

/* ------------------------------------------------------------------------------------------ *
 * Facts withheld, and back
 * ------------------------------------------------------------------------------------------ */

describe('[T13] while the bill cannot be checked no fact of it is said', () => {
  it('[T13][F07][F08] the source turns stale: the notice at once, then each question is answered as unavailable with why; once the source is back the total is the current one (EC-FRESH-01, EC-FRESH-03, EC-FRESH-08, EC-FRESH-11)', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [10_000, source(c, 'stale')],
      [11_000, press(c, '3')],
      [12_000, press(c, '4')],
      [13_000, press(c, '5')],
      [14_000, press(c, '7')],
      [15_000, ask(c, { field: 'quantity', lineId: lineOf(c.h, COFFEE).lineId })],
      [16_000, ask(c, { field: 'total' })],
      [17_000, press(c, '7')],
      [18_000, setCoffee(c, 1)],
      [30_000, source(c, null)],
      [40_000, press(c, '3')],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [10_000, NOTICE],
      [11_000, becauseStale('The total is')],
      [12_000, becauseStale('The latest changes are')],
      [13_000, becauseStale('Discount information is')],
      [14_000, becauseStale('Discount information is')],
      [15_000, becauseStale('The quantity is')],
      [16_000, becauseStale('The total is')],
      [17_000, becauseStale('The total is')],
      [40_000, TOTAL_900],
    ]);
  });

  it('[T13][F07] an event of the register is missed: no fact is said until a fresh snapshot, and the call says nothing about it by itself (EC-FRESH-04)', async () => {
    const { h, register } = await laneCall();
    const c = { h };
    const heard = listen(h);
    await play(h, [
      [0, press(c, '3')],
      [
        10_000,
        () => {
          // The scan is stored and never delivered, and no snapshot comes: the next event shows
          // that one is missing.
          register.source.holdEvents();
          register.scan(BREAD);
          register.source.deliverAsStored();
          register.source.snapshotsFrom('none');
          register.scan(TEA);
        },
      ],
      [20_000, press(c, '3')],
      [21_000, press(c, '4')],
      [22_000, press(c, '5')],
      [
        30_000,
        () => {
          register.source.snapshotsFrom('register');
        },
      ],
      [31_000, press(c, '3')],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [20_000, becauseGap('The total is')],
      [21_000, becauseGap('The latest changes are')],
      [22_000, becauseGap('Discount information is')],
      [31_000, 'Your current total is one thousand four hundred rupees.'],
    ]);
  });

  it('[T13][F07] an event delivered again, or an older one after a newer, changes no value and gets no words (EC-FRESH-05, EC-FRESH-06)', async () => {
    const { h, register } = await laneCall();
    const c = { h };
    const before = register.history();
    const heard = listen(h);
    await play(h, [
      [0, press(c, '3')],
      [
        500,
        () => {
          register.setQuantity(COFFEE, 1);
        },
      ],
      [
        1_000,
        () => {
          // Every event of the sample at ₹1,140, then the change once more.
          register.source.deliver(before);
          register.source.deliver(register.history().slice(-1));
        },
      ],
      [10_000, press(c, '3')],
      [
        10_500,
        () => {
          register.source.deliver(register.history());
        },
      ],
      [20_000, press(c, '7')],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [500 + SETTLED_MS, TOTAL_900],
      [10_000, TOTAL_900],
      [20_000, TOTAL_900],
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The notice
 * ------------------------------------------------------------------------------------------ */

describe('[T13] the notice that the source of the bill is lost', () => {
  it('[T13][F08] is said before an answer that waits, which then gives no fact (EC-SPEECH-11)', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [
        0,
        () => {
          c.h.press('3');
          c.h.fakes.register.setAvailability('stale');
        },
      ],
    ]);
    expect(heard()).toEqual([
      [0, NOTICE],
      [0, becauseStale('The total is')],
    ]);
  });

  it('[T13][F08] is said once for one loss and again for the next, also while speech is paused, and does not end the call or ask for a new code (EC-CALL-12)', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, source(c, 'stale')],
      [30_000, source(c, null)],
      [60_000, press(c, '*')],
      [70_000, source(c, 'stale')],
      [90_000, source(c, null)],
      [100_000, press(c, '3')],
    ]);
    const paused = heard().find(([at]) => at === 60_000)?.[1] ?? '';
    expect(paused).toMatch(/^Speech is paused\. /);
    expect(heard()).toEqual([
      [0, NOTICE],
      [60_000, paused],
      [70_000, NOTICE],
      [100_000, TOTAL_1140],
    ]);
    expect(c.h.callSession.ended).toBe(false);
  });

  it('[T13] the source turns stale and is back before anything could be sent: the notice is said once, then the line that waited, with its fact', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [
        0,
        () => {
          c.h.press('3');
          c.h.fakes.register.setAvailability('stale');
          c.h.fakes.register.setAvailability(null);
        },
      ],
    ]);
    // The notice is not taken back once it is queued, also when the facts return first: the source
    // was lost, and the notice may have taken the place of an earlier one. The answer after it is
    // worded as it is sent, from the bill that can be read again.
    expect(heard()).toEqual([
      [0, NOTICE],
      [0, TOTAL_1140],
    ]);
  });

  it('[T13][T02] a solo demo has none: its source is always live (EC-FRESH-12)', async () => {
    const c = await linkedCall('solo');
    const heard = listen(c.h);
    await play(c.h, [
      [0, source(c, 'stale')],
      [30_000, source(c, null)],
    ]);
    expect(heard()).toEqual([]);
  });

  it('[T13] a gap alone has none (EC-FRESH-04)', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, source(c, 'gap')],
      [30_000, source(c, null)],
    ]);
    expect(heard()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The correction
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a value that turned out stale as it was said is corrected', () => {
  it.each(MODES)(
    '[T13][F07] %s call: the total of ₹1,140 is being said as it becomes ₹900: the total of ₹900 follows, once (EC-FRESH-07)',
    async (mode) => {
      const c = await linkedCall(mode);
      const heard = listen(c.h);
      await play(c.h, [
        [0, press(c, '3')],
        [1_000, setCoffee(c, 1)],
      ]);
      expect(heard()).toEqual([
        [0, TOTAL_1140],
        [1_000 + SETTLED_MS, TOTAL_900],
      ]);
    },
  );

  it('[T13][F03] a change just after the total has been said is a routine one, and is silent; one just before is corrected (EC-SPEECH-01)', async () => {
    for (const [at, correction] of [
      [TOTAL_MS - 1, [[TOTAL_MS - 1 + SETTLED_MS, TOTAL_1240]]],
      [TOTAL_MS + 1, []],
    ] as const) {
      const c = await linkedCall();
      const heard = listen(c.h);
      await play(c.h, [
        [0, press(c, '3')],
        [at, scan(c)],
      ]);
      expect(heard(), `bread scanned at ${String(at)} ms`).toEqual([
        [0, TOTAL_1140],
        ...correction,
      ]);
    }
  });

  it('[T13] 0, then 3 one second later: the total counts from its own start, not from the end of the long help it cut', async () => {
    for (const [after, correction] of [
      [TOTAL_MS - 1, [[1_000 + TOTAL_MS - 1 + SETTLED_MS, TOTAL_1240]]],
      [TOTAL_MS + 1, []],
    ] as const) {
      const c = await linkedCall();
      const heard = listen(c.h);
      await play(c.h, [
        [0, press(c, '0')],
        [1_000, press(c, '3')],
        [1_000 + after, scan(c)],
      ]);
      const [help, ...rest] = heard();
      expect(help?.[1]).toMatch(/^Press 0 to hear these keys again, 3 for the total, /);
      expect(rest, `bread scanned ${String(after)} ms after the total`).toEqual([
        [1_000, TOTAL_1140],
        ...correction,
      ]);
    }
  });

  it('[T13] a value that is back before the correction is sent gets no words', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [1_000, setCoffee(c, 1)],
      [1_800, setCoffee(c, 2)],
    ]);
    expect(heard()).toEqual([[0, TOTAL_1140]]);
  });

  it('[T13] several scans as the correction is said give one more correction, once the first has had the time to be said, with the latest total; with no further scan there is no further line', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [1_000, scan(c)],
      [3_000, scan(c)],
      [4_000, scan(c)],
      [5_000, scan(c)],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [1_900, TOTAL_1240],
      // The first total, then the first correction, each of ten words.
      [2 * TOTAL_MS, TOTAL_1540],
    ]);
  });

  it('[T13][F03] with every alert and watch off, as they are unless asked for, and after they were turned off again, the correction is said all the same', async () => {
    for (const asked of [false, true]) {
      const c = await linkedCall();
      if (asked) {
        await repeatAlertsOn(c);
        c.resolver.next = { kind: 'alerts', repeats: false, discounts: false };
        c.h.speak('Stop telling me about repeats.');
        await c.h.settle();
        await longAgo(c.h);
      }
      expect(c.parts.alerts.settings()).toEqual({
        repeats: false,
        discounts: false,
        watchedLineId: null,
      });
      const heard = listen(c.h);
      await play(c.h, [
        [0, press(c, '3')],
        [1_000, scan(c)],
      ]);
      expect(heard()).toEqual([
        [0, TOTAL_1140],
        [1_900, TOTAL_1240],
      ]);
    }
  });

  it('[T13] the caller asks for the total in words, and an outcome is sent while the words are worked out, so the answer follows it: a change as the amount is being said is corrected', async () => {
    const h = await staffedCall();
    calls.push(h);
    const model = scriptModel(h);
    model.answer(
      'What is the total?',
      replyWith({ kind: 'query', field: 'total' }, { delayMs: 2_000 }),
    );
    await sendRemovalOfFirstItem(h);
    h.tracker.finish();
    await longAgo(h);
    const c = { h };
    const heard = listen(h);
    await play(h, [
      [
        0,
        () => {
          h.speak('What is the total?');
        },
      ],
      [1_000, updated(c, { status: 'DELIVERED' })],
      // Seven words of the outcome, 4,150 ms, then ten of the total: until 10,650 ms.
      [10_000, scan(c)],
    ]);
    expect(heard()).toEqual([
      [1_000, ON_SCREEN],
      // The question has had no answer for 1.5 seconds.
      [1_500, 'One moment.'],
      [2_000, TOTAL_1140],
      [10_000 + SETTLED_MS, TOTAL_1240],
    ]);
  });

  /** What the caller asked, what then happens on the register, and what follows the answer. */
  const ANSWERS: readonly {
    readonly what: string;
    readonly question: (c: Call) => Question;
    /** Before the question, long ago. */
    readonly before?: (c: Call) => void;
    readonly happens: (c: Call) => void;
    readonly said: string;
    readonly follows: string | null;
  }[] = [
    {
      what: 'the unit price of an item that is then taken off the bill: it still costs that, so nothing',
      question: (c) => ({ field: 'unitPrice', lineId: lineOf(c.h, RICE).lineId }),
      happens: (c) => c.h.fakes.register.setQuantity(RICE, 0),
      said: 'The unit price of rice is four hundred rupees, for one bag.',
      follows: null,
    },
    {
      what: 'the line price of an item that is then taken off the bill: that it is off the bill',
      question: (c) => ({ field: 'linePrice', lineId: lineOf(c.h, RICE).lineId }),
      happens: (c) => c.h.fakes.register.setQuantity(RICE, 0),
      said: 'The line price of rice is four hundred rupees, for one bag.',
      follows: 'Rice is no longer on the bill.',
    },
    {
      what: 'the quantity of an item taken off and scanned again in the same quantity: nothing',
      question: (c) => ({ field: 'quantity', lineId: lineOf(c.h, RICE).lineId }),
      happens: ({ h }) => {
        h.fakes.register.setQuantity(RICE, 0);
        h.fakes.register.scan(RICE);
      },
      said: 'Rice. One bag is on the register.',
      follows: null,
    },
    {
      what: 'the quantity of an item taken off and scanned again in another quantity: how many now',
      question: (c) => ({ field: 'quantity', lineId: lineOf(c.h, COFFEE).lineId }),
      happens: ({ h }) => {
        h.fakes.register.setQuantity(COFFEE, 0);
        h.fakes.register.scan(COFFEE);
      },
      said: TWO_PACKETS,
      follows: 'Instant coffee was removed and added again. One packet is on the register.',
    },
    {
      what: 'that every item has a quantity of one, and one is scanned again: its quantity',
      question: () => ({ field: 'repeats' }),
      before: (c) => c.h.fakes.register.setQuantity(COFFEE, 1),
      happens: (c) => c.h.fakes.register.scan(BREAD),
      said: 'Every item on the bill has a quantity of one.',
      follows: 'Bread. Two loaves are on the register.',
    },
    {
      what: 'that no item discount is listed, and one is given: the discount',
      question: () => ({ field: 'discount' }),
      // The store has an offer on the rice alone, which would be told as long as it is not applied.
      before: (c) => c.h.fakes.register.setQuantity(RICE, 0),
      happens: (c) => c.h.fakes.register.setDiscount(BREAD, 1_000),
      said: 'No item discount is listed on your bill.',
      follows: 'Bread has a discount of ten rupees.',
    },
    {
      what: 'that an offer is not on the bill yet, and it is applied: the discount',
      question: () => ({ field: 'discount' }),
      happens: (c) => c.h.fakes.register.setDiscount(RICE, 4_000),
      said: RICE_OFFER,
      follows: 'Rice has a discount of forty rupees.',
    },
    {
      what: 'that nothing has changed, and something does: the change',
      question: () => ({ field: 'changes' }),
      happens: (c) => c.h.fakes.register.setQuantity(COFFEE, 1),
      said: 'No item on the bill has changed since you connected.',
      follows: 'Here is the latest change. Instant coffee changed from two packets to one packet.',
    },
    {
      what: 'the total, and the store’s prices are no longer complete: no amount',
      question: () => ({ field: 'total' }),
      happens: ({ h }) => {
        h.fakes.register.setCompleteness({ prices: false, discounts: true });
        h.fakes.register.setQuantity(COFFEE, 1);
      },
      said: TOTAL_1140,
      follows: null,
    },
  ];

  it.each(ANSWERS.map((each) => [each.what, each] as const))(
    '[T13] the caller is told %s',
    async (_what, { question, before, happens, said, follows }) => {
      const c = await linkedCall();
      before?.(c);
      await longAgo(c.h);
      const heard = listen(c.h);
      await play(c.h, [
        [0, ask(c, question(c))],
        [
          1_000,
          () => {
            happens(c);
          },
        ],
      ]);
      // The caller has spoken, so the line waits for the quiet window too.
      const at = Math.max(1_000 + SETTLED_MS, QUIET_MS);
      expect(heard()).toEqual([[0, said], ...(follows === null ? [] : [[at, follows]])]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Beside the other lines of the call
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a correction never repeats what another line told, and never takes its place', () => {
  it('[T13][F07] a request verified by the command gives its outcome alone, as it tells the new total', async () => {
    const c = await linkedCall();
    await sendFromMenu(c, NEW_QUANTITY);
    await longAgo(c.h);
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [1_000, verified(c, 1, 'COMMAND')],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [1_000 + COALESCE_MS, `Your bill now shows one packet. ${TOTAL_900}`],
    ]);
  });

  it('[T13][F07] a request the cashier met by hand gives its outcome, which tells no total, then the total', async () => {
    const c = await linkedCall();
    await sendFromMenu(c, NEW_QUANTITY);
    await longAgo(c.h);
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [1_000, verified(c, 1, 'MANUAL')],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [1_000 + COALESCE_MS, 'Your bill already shows one.'],
      [1_000 + SETTLED_MS, TOTAL_900],
    ]);
  });

  /** The caller has repeat alerts on, and asks how many loaves there are, then for the total. */
  async function askingForBread(env: Record<string, string> = {}): Promise<Call> {
    const c = await linkedCall('staffed', env);
    await repeatAlertsOn(c);
    await longAgo(c.h);
    return c;
  }
  const askBread = (c: Call): (() => void) =>
    ask(c, { field: 'quantity', lineId: lineOf(c.h, BREAD).lineId });
  const ONE_LOAF = 'Bread. One loaf is on the register.';

  it('[T13][F03] with repeat alerts on, the alert tells the quantity, and then only the total follows', async () => {
    const c = await askingForBread();
    const heard = listen(c.h);
    await play(c.h, [
      [0, askBread(c)],
      [2_000, press(c, '3')],
      [3_000, scan(c)],
    ]);
    expect(heard()).toEqual([
      [0, ONE_LOAF],
      [2_000, TOTAL_1140],
      [3_000 + COALESCE_MS, TWO_LOAVES],
      [3_000 + SETTLED_MS, TOTAL_1240],
    ]);
  });

  it('[T13][F03] the alert is held while the caller speaks, and the correction with it: after the quiet window the alert, then only the total (EC-SPEECH-09)', async () => {
    const c = await askingForBread();
    const heard = listen(c.h);
    await play(c.h, [
      [0, askBread(c)],
      [2_000, press(c, '3')],
      [3_000, scan(c)],
      [3_500, speaking(c)],
      [4_500, speaking(c)],
    ]);
    expect(heard()).toEqual([
      [0, ONE_LOAF],
      [2_000, TOTAL_1140],
      [4_500 + QUIET_MS, TWO_LOAVES],
      [4_500 + QUIET_MS, TOTAL_1240],
    ]);
  });

  it('[T13][F03] with a coalescing window of 2,000 ms, longer than the correction waits, the alert is still first and the quantity is said once', async () => {
    const c = await askingForBread({ COALESCE_MS: '2000' });
    const heard = listen(c.h);
    await play(c.h, [
      [0, askBread(c)],
      [2_000, press(c, '3')],
      [3_000, scan(c)],
    ]);
    expect(heard()).toEqual([
      [0, ONE_LOAF],
      [2_000, TOTAL_1140],
      [5_000, TWO_LOAVES],
      [5_000, TOTAL_1240],
    ]);
  });

  it('[T13][F08] an outcome without a total that the caller cut goes first at the next pause, then the correction (EC-SPEECH-12)', async () => {
    const c = await linkedCall();
    await sendFromMenu(c, REMOVAL);
    await longAgo(c.h);
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [500, updated(c, { status: 'DECLINED', decision: 'declined' })],
      [700, cut(c)],
      [800, scan(c)],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [500, DECLINED],
      [700 + QUIET_MS, DECLINED],
      [700 + QUIET_MS, TOTAL_1240],
    ]);
  });

  it('[T13][F08] an outcome with a total that the caller cut goes first with the new total, and no correction follows', async () => {
    const c = await linkedCall();
    await sendFromMenu(c, REMOVAL);
    await longAgo(c.h);
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [1_000, verified(c, 0, 'COMMAND')],
      [1_900, cut(c)],
      [2_000, scan(c)],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [1_000 + COALESCE_MS, COFFEE_GONE_660],
      [1_900 + QUIET_MS, COFFEE_GONE_760],
    ]);
  });

  it('[T13][F08] while speech is paused the correction is an answer, so it is said before an outcome that the caller cut, which follows once at the next pause', async () => {
    const declined = await linkedCall();
    await sendFromMenu(declined, REMOVAL);
    await pause(declined);
    const afterDecline = listen(declined.h);
    await play(declined.h, [
      [0, press(declined, '3')],
      [500, updated(declined, { status: 'DECLINED', decision: 'declined' })],
      [700, cut(declined)],
      [800, scan(declined)],
    ]);
    expect(afterDecline()).toEqual([
      [0, TOTAL_1140],
      [500, DECLINED],
      [800 + SETTLED_MS, TOTAL_1240],
      [700 + QUIET_MS, DECLINED],
    ]);

    // An outcome that tells the total gives the new one a second time.
    const removed = await linkedCall();
    await sendFromMenu(removed, REMOVAL);
    await pause(removed);
    const afterRemoval = listen(removed.h);
    await play(removed.h, [
      [0, press(removed, '3')],
      [1_000, verified(removed, 0, 'COMMAND')],
      [1_900, cut(removed)],
      [2_000, scan(removed)],
    ]);
    expect(afterRemoval()).toEqual([
      [0, TOTAL_1140],
      [1_000 + COALESCE_MS, COFFEE_GONE_660],
      [2_000 + SETTLED_MS, 'Your current total is seven hundred sixty rupees.'],
      [1_900 + QUIET_MS, COFFEE_GONE_760],
    ]);
  });

  it('[T13][F03] speech is paused while the alert waits for the caller to stop speaking: the correction gives the quantity and the total at once, and the alert tells the quantity again once speech is on', async () => {
    const c = await askingForBread();
    const heard = listen(c.h);
    await play(c.h, [
      [0, askBread(c)],
      [2_000, press(c, '3')],
      [3_000, scan(c)],
      [3_300, speaking(c)],
      [3_600, press(c, '*')],
      [20_000, press(c, '*')],
    ]);
    const lines = heard().map(([at, words]) => [
      at,
      words.startsWith('Speech is') ? words.split('. ', 1)[0] : words,
    ]);
    expect(lines).toEqual([
      [0, ONE_LOAF],
      [2_000, TOTAL_1140],
      [3_600, 'Speech is paused'],
      [3_000 + SETTLED_MS, `Bread. Two loaves are on the register. ${TOTAL_1240}`],
      [20_000, 'Speech is on again.'],
      [20_000, TWO_LOAVES],
    ]);
  });

  it('[T13][T11] the review total after Ready is being said as the cashier edits the bill: the line that it no longer stands tells the new total, and no correction follows', async () => {
    const c = await linkedCall();
    const { register, pairing } = c.h.fakes;
    const heard = listen(c.h);
    await play(c.h, [
      [
        0,
        () => {
          register.setState('READY');
          pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
        },
      ],
      [
        1_000,
        () => {
          register.scan(BREAD);
          register.setState('SCANNING');
          pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
        },
      ],
    ]);
    expect(heard()).toEqual([
      [0, `Your basket is marked ready for checkout. ${TOTAL_1140} Say repeat to hear it again.`],
      [
        1_000,
        `Your basket changed after it was marked ready, so the earlier review total no longer stands. ${TOTAL_1240}`,
      ],
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What the caller does meanwhile
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a correction and what the caller does', () => {
  it('[T13] the caller asks for the total again before the correction is sent: the answer is the new total, and no correction follows', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [1_000, setCoffee(c, 1)],
      [1_500, press(c, '3')],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [1_500, TOTAL_900],
    ]);
  });

  it('[T13][F04] the keypad menu offers an item as its quantity changes: the quantity is corrected, and the menu stays where it was, so 1 still chooses that item', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '#')],
      [1_000, setCoffee(c, 1)],
      [10_000, press(c, '1')],
    ]);
    const [offered, corrected, chosen, ...more] = heard();
    expect(offered?.[1]).toMatch(
      /^Keypad menu\. Instant coffee, two packets\. Press 1 to choose it/,
    );
    expect(corrected).toEqual([1_900, 'Instant coffee. One packet is on the register.']);
    expect(chosen?.[0]).toBe(10_000);
    expect(chosen?.[1]).toMatch(/^You chose instant coffee\. /);
    expect(more).toEqual([]);
  });

  it.each(['3', '7'])(
    '[T13][F03] the caller cuts in while the old total may still be playing and the correction waits behind it, so the correction is lost before it starts: it is not said again by itself, and %s then gives the new total (EC-SPEECH-13)',
    async (key) => {
      const c = await linkedCall();
      const heard = listen(c.h);
      await play(c.h, [
        [0, press(c, '3')],
        [1_000, setCoffee(c, 1)],
        [1_950, cut(c)],
        [30_000, press(c, key)],
      ]);
      expect(heard()).toEqual([
        [0, TOTAL_1140],
        [1_900, TOTAL_900],
        [30_000, TOTAL_900],
      ]);
    },
  );

  it('[T13][F03] the caller cuts in with 0 while the correction waits behind the old total, so the correction is lost before it starts and is not said again by itself: 7 then gives the help again, the last answer, and 3 gives the current total', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [1_000, setCoffee(c, 1)],
      [3_000, press(c, '0')],
      [30_000, press(c, '7')],
      [60_000, press(c, '3')],
    ]);
    const help = heard().find(([at]) => at === 3_000)?.[1] ?? '';
    expect(help).toMatch(/^Press 0 to hear these keys again, 3 for the total, /);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [1_900, TOTAL_900],
      [3_000, help],
      [30_000, help],
      [60_000, TOTAL_900],
    ]);
  });

  it('[T13][F03] while the caller speaks on, nothing is said; one quiet window after the last words comes one correction, with the latest total', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [1_000, scan(c)],
      [1_500, speaking(c)],
      [2_000, scan(c)],
      [2_500, speaking(c)],
      [3_500, speaking(c)],
      [4_000, scan(c)],
      [4_500, speaking(c)],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [4_500 + QUIET_MS, TOTAL_1440],
    ]);
  });

  it.each([
    ['before the correction is due', 1_500],
    ['while the correction waits for the caller to stop speaking', 2_500],
  ])(
    '[T13][F08] speech is paused %s: the correction is still said, once, and not again when speech is on (EC-PAUSE)',
    async (_when, pausedAt) => {
      const c = await linkedCall();
      const heard = listen(c.h);
      await play(c.h, [
        [0, press(c, '3')],
        [1_000, scan(c)],
        [1_400, speaking(c)],
        [pausedAt, press(c, '*')],
        [20_000, press(c, '*')],
      ]);
      const at = Math.max(1_900, pausedAt);
      const lines = heard();
      expect(lines.filter(([, words]) => !words.startsWith('Speech is'))).toEqual([
        [0, TOTAL_1140],
        [at, TOTAL_1240],
      ]);
      expect(lines.map(([when, words]) => [when, words.split('. ', 1)[0]])).toEqual([
        [0, TOTAL_1140],
        [pausedAt, 'Speech is paused'],
        [at, TOTAL_1240],
        [20_000, 'Speech is on again.'],
      ]);
    },
  );

  it('[T13][F03] 7 after a correction: the last answer, which while speech is paused is the correction itself', async () => {
    for (const [paused, again] of [
      [false, RICE_OFFER],
      [true, TOTAL_1240],
    ] as const) {
      const c = await linkedCall();
      if (paused) await pause(c);
      const heard = listen(c.h);
      await play(c.h, [
        [0, press(c, '3')],
        [500, press(c, '5')],
        [1_000, scan(c)],
        [30_000, press(c, '7')],
      ]);
      expect(heard(), paused ? 'paused' : 'not paused').toEqual([
        [0, TOTAL_1140],
        [500, RICE_OFFER],
        [1_900, TOTAL_1240],
        [30_000, again],
      ]);
    }
  });

  /** When the reading of the removal is heard to the end: before the correction is due, or after. */
  it.each([
    ['is due as the readback may still be playing', 3_000, false],
    ['is due as the readback waits for its 1', 2_000, false],
    ['is due, with speech paused, as the readback may still be playing', 3_000, true],
    ['is due, with speech paused, as the readback waits for its 1', 2_000, true],
  ])(
    '[T13][T06] a correction that %s takes nothing from the confirmation: it is said only after the caller’s fresh 1, which sends the request exactly once, and 3 gives the current total (EC-PAUSE-12)',
    async (_when, finished, paused) => {
      const c = await linkedCall();
      if (paused) await pause(c);
      const { h } = c;
      const sendsAt = 4_000;
      const heard = listen(h);
      const gate = (): unknown[] => {
        const pending = h.callSession.gate.pending();
        return [pending?.subject.kind, pending?.state];
      };
      await play(h, [
        [0, press(c, '3')],
        [400, press(c, '#')],
        [800, press(c, '1')],
        [1_200, press(c, '2')],
        [1_900, scan(c, TEA)],
        [
          finished,
          () => {
            expect(gate()).toEqual(['draft', 'reading']);
            const readback = h.callSession.gate.pending()?.utteranceId ?? null;
            if (readback === null) throw new Error('expected the readback sent');
            h.tracker.finish(readback);
          },
        ],
        [
          sendsAt - 1,
          () => {
            expect(gate(), 'the correction opened, armed and ended nothing').toEqual([
              'draft',
              'armed',
            ]);
            expect(h.fakes.requests.sent()).toEqual([]);
          },
        ],
        [sendsAt, press(c, '1')],
        [sendsAt + 1_000, cut(c)],
        [20_000, press(c, '3')],
      ]);
      expect(finished + GUARD_MS).toBeLessThan(sendsAt);
      const menu = heard().filter(([at]) => at === 400 || at === 800);
      expect(menu.map(([at]) => at)).toEqual([400, 800]);
      expect(menu[0]?.[1]).toMatch(/^Keypad menu\. Instant coffee, two packets\. /);
      expect(menu[1]?.[1]).toMatch(/^You chose instant coffee\. /);
      expect(heard()).toEqual([
        [0, TOTAL_1140],
        ...menu,
        // In pause nothing said can be an answer, so the question names its two keys.
        [
          1_200,
          paused
            ? `${REMOVAL_QUESTION} Press 1 for yes, 2 for no.`
            : `${REMOVAL_QUESTION} Please say yes to send it, or no to cancel it.`,
        ],
        [sendsAt, SENDING],
        // It has been due since the bill settled and waited only for the answer. A key is no speech,
        // so no quiet window holds it after the 1.
        [sendsAt, TOTAL_1300],
        // The caller cut both. The outcome is kept and said again; the total is there for the asking.
        [sendsAt + 1_000 + QUIET_MS, SENDING],
        [20_000, TOTAL_1300],
      ]);
      expect(h.fakes.requests.sent()).toHaveLength(1);
      expect(h.trace.filter((step) => step === 'facade request.submit')).toHaveLength(1);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * A repeat after an outcome or an alert that a correction has followed
 * ------------------------------------------------------------------------------------------ */

/*
 * While a request's outcome is the last thing the call said, 7 and a repeat asked for in speech say
 * that request's status (docs/FEATURES.md, F03). Once the call has corrected itself after it, the
 * outcome is no longer the last, so a repeat gives the last answer, the total, from the bill as it
 * is then. In each of these the bill changes while the line may still be playing.
 */
describe('[T13] a repeat after a correction gives the last answer as the bill is now, never the old amount', () => {
  /** None of these lines says any of the words that the change made untrue. */
  function expectNoOldAmount(lines: readonly Line[], old: readonly string[]): void {
    for (const [, words] of lines) {
      for (const amount of old) expect(words).not.toContain(amount);
    }
  }

  for (const repeat of REPEATS) {
    it(`[T13] staffed call, the total, a removal sent from the keypad menu, then rice changes at once: the total is corrected, and ${repeat.by} gives the new total, not the status of the request`, async () => {
      const c = await linkedCall();
      await TOTAL.give(c);
      await sendFromMenu(c, REMOVAL);
      const heard = listen(c.h);
      c.h.fakes.register.setQuantity(RICE, 3);
      await c.h.settle(5_000);
      c.h.fresh();
      expect(await repeat.ask(c)).toEqual([TOTAL_1940]);
      await c.h.settle(LONG_MS);
      expect(heard()).toEqual([
        [SETTLED_MS, TOTAL_1940],
        [5_000, TOTAL_1940],
      ]);
      expectNoOldAmount(heard(), [TOTAL_1140, SENDING]);
    });

    it(`[T13] staffed call, a removal verified and said with its total, then rice changes at once: the total is corrected, and ${repeat.by} gives the new total, not the outcome`, async () => {
      const c = await linkedCall();
      await TOTAL.give(c);
      await sendFromMenu(c, REMOVAL);
      const heard = listen(c.h);
      verified(c, 0, 'COMMAND')();
      await c.h.settle(1_000);
      c.h.fakes.register.setQuantity(RICE, 2);
      await c.h.settle(5_000);
      c.h.fresh();
      expect(await repeat.ask(c)).toEqual([TOTAL_1060]);
      await c.h.settle(LONG_MS);
      expect(heard()).toEqual([
        [COALESCE_MS, COFFEE_GONE_660],
        [1_000 + SETTLED_MS, TOTAL_1060],
        [6_000, TOTAL_1060],
      ]);
      expectNoOldAmount(heard().slice(1), ['six hundred sixty', 'one hundred forty']);
    });

    for (const mode of MODES) {
      it(`[T13][T09] ${mode} call, a removal of instant coffee verified and said, then instant coffee scanned again while "Instant coffee is no longer on your bill." may still be playing: the caller hears that it was removed and added again, how many there are and the total, and ${repeat.by} gives the total`, async () => {
        const c = await linkedCall(mode);
        await TOTAL.give(c);
        await sendFromMenu(c, REMOVAL);
        const heard = listen(c.h);
        verified(c, 0, 'COMMAND')();
        await c.h.settle(1_000);
        c.h.fakes.register.scan(COFFEE);
        await c.h.settle(5_000);
        c.h.fresh();
        expect(await repeat.ask(c)).toEqual([TOTAL_900]);
        await c.h.settle(LONG_MS);
        expect(heard()).toEqual([
          [COALESCE_MS, COFFEE_GONE_660],
          ...afterClosed(mode).map((words) => [COALESCE_MS, words]),
          [1_000 + SETTLED_MS, COFFEE_AGAIN_900],
          [6_000, TOTAL_900],
        ]);
        expectNoOldAmount(heard().slice(1), [
          COFFEE_GONE,
          'six hundred sixty',
          'one hundred forty',
        ]);
      });
    }

    it(`[T13] staffed call, repeat alerts on, the total, a request received, then bread scanned again at once: the alert, then the corrected total, and ${repeat.by} gives that total`, async () => {
      const c = await linkedCall();
      await repeatAlertsOn(c);
      await longAgo(c.h);
      await TOTAL.give(c);
      await sendFromMenu(c, REMOVAL);
      updated(c, { status: 'DELIVERED' })();
      await c.h.settle();
      expect(c.h.fresh()).toEqual([ON_SCREEN]);
      const heard = listen(c.h);
      c.h.fakes.register.scan(BREAD);
      await c.h.settle(5_000);
      c.h.fresh();
      expect(await repeat.ask(c)).toEqual([TOTAL_1240]);
      await c.h.settle(LONG_MS);
      expect(heard()).toEqual([
        [COALESCE_MS, TWO_LOAVES],
        [SETTLED_MS, TOTAL_1240],
        [5_000, TOTAL_1240],
      ]);
      expectNoOldAmount(heard(), [TOTAL_1140, ON_SCREEN]);
    });

    it(`[T13] staffed call, a request the cashier met by hand, whose outcome tells no total, and the total corrected after it: ${repeat.by} gives the new total, not the outcome`, async () => {
      const c = await linkedCall();
      await sendFromMenu(c, NEW_QUANTITY);
      await longAgo(c.h);
      await TOTAL.give(c);
      const heard = listen(c.h);
      verified(c, 1, 'MANUAL')();
      await c.h.settle(5_000);
      c.h.fresh();
      expect(await repeat.ask(c)).toEqual([TOTAL_900]);
      await c.h.settle(LONG_MS);
      expect(heard()).toEqual([
        [COALESCE_MS, 'Your bill already shows one.'],
        [SETTLED_MS, TOTAL_900],
        [5_000, TOTAL_900],
      ]);
    });
  }
});

/* ------------------------------------------------------------------------------------------ *
 * The source is lost as a value is said
 * ------------------------------------------------------------------------------------------ */

describe('[T13] the source is lost as the total is being said', () => {
  it.each([
    [
      'the bill has changed when it is back: one correction then',
      1_000,
      true,
      [[20_900, TOTAL_900]],
    ],
    ['the bill is unchanged when it is back: no more words', 1_000, false, []],
    ['the total had been said before the loss: no more words', TOTAL_MS + 1, true, []],
  ] as const)('[T13] %s (EC-FRESH-03, EC-FRESH-07)', async (_what, lostAt, changes, follows) => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [lostAt, source(c, 'stale')],
      [10_000, setCoffee(c, changes ? 1 : 2)],
      [20_000, source(c, null)],
    ]);
    expect(heard()).toEqual([[0, TOTAL_1140], [lostAt, NOTICE], ...follows]);
  });

  it('[T13] a correction due as the source is lost gives no amount until the source is back', async () => {
    const c = await linkedCall();
    const heard = listen(c.h);
    await play(c.h, [
      [0, press(c, '3')],
      [1_000, setCoffee(c, 1)],
      [1_500, source(c, 'stale')],
      [20_000, source(c, null)],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [1_500, NOTICE],
      [20_900, TOTAL_900],
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * An old answer, another bill, and the end of the call
 * ------------------------------------------------------------------------------------------ */

describe('[T13] an old answer never follows a newer one, and nothing follows the call', () => {
  const HOW_MANY = 'How many packets of coffee?';
  const WHAT_TOTAL = 'What is the total?';

  it.each(['a key', 'words'] as const)(
    '[T13] words are still being worked out when the caller asks again with %s and the bill has changed: only the newer question is answered, and the older answer is never said',
    async (newer) => {
      const h = await staffedCall();
      calls.push(h);
      const model = scriptModel(h);
      model.answer(
        HOW_MANY,
        aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'quantity', ref }), {
          delayMs: 2_000,
        }),
      );
      model.answer(WHAT_TOTAL, replyWith({ kind: 'query', field: 'total' }));
      await longAgo(h);
      const c = { h };
      const heard = listen(h);
      await play(h, [
        [
          0,
          () => {
            h.speak(HOW_MANY);
          },
        ],
        [500, setCoffee(c, 1)],
        [
          1_000,
          () => {
            if (newer === 'a key') h.press('3');
            else h.speak(WHAT_TOTAL);
          },
        ],
      ]);
      expect(model.contexts[0]?.utterance, 'the older words reached the model').toBe(HOW_MANY);
      expect(heard()).toEqual([[1_000, TOTAL_900]]);
    },
  );

  it('[T13][T01] the call is linked to a second bill: nothing said of the first is corrected from it, and its own total is corrected as ever', async () => {
    const { h, register } = await laneCall();
    const c = { h };
    const heard = listen(h);
    await play(h, [
      [0, press(c, '3')],
      [
        1_000,
        () => {
          register.source.link(null);
          register.reset();
          register.scan(TEA);
          register.source.link(register.scope());
          register.scan(BREAD);
        },
      ],
      [20_000, press(c, '3')],
      [
        21_000,
        () => {
          register.scan(BREAD);
        },
      ],
    ]);
    expect(heard()).toEqual([
      [0, TOTAL_1140],
      [20_000, 'Your current total is two hundred sixty rupees.'],
      [21_900, 'Your current total is three hundred sixty rupees.'],
    ]);
  });

  /** Each way a call ends, with the words it then says. */
  const ENDS: readonly (readonly [
    what: string,
    end: (c: Call) => void,
    words: readonly RegExp[],
  ])[] = [
    [
      'the caller hangs up',
      ({ h }) => {
        h.hangUp();
      },
      [],
    ],
    [
      'the cashier completes the checkout',
      ({ h }) => {
        h.fakes.pairing.deliver({
          kind: 'announcement',
          announcement: { kind: 'checkoutCompleted' },
        });
      },
      [/^The cashier has finished reviewing your bill, so this call will end now\./],
    ],
    ...(
      [
        ['laneReset', /^The cashier reset this checkout, so this call will end now\./],
        ['laneCancelled', /^The cashier cancelled this checkout, so this call will end now\./],
        ['sessionEnded', /^The checkout session has ended, so this call will end now\./],
      ] as const
    ).map(
      ([reason, words]) =>
        [
          `the lane ends (${reason})`,
          ({ h }: Call) => {
            h.fakes.pairing.endLink(reason);
          },
          [words],
        ] as const,
    ),
  ];

  it.each(ENDS)(
    '[T13][F08] %s while a correction is due or waits for the caller to stop speaking: the correction is not said after that, and no timer is left',
    async (_what, end, words) => {
      for (const endsAt of [1_500, 2_500]) {
        const c = await linkedCall();
        const heard = listen(c.h);
        await play(c.h, [
          [0, press(c, '3')],
          [1_000, scan(c)],
          [1_400, speaking(c)],
          [
            endsAt,
            () => {
              end(c);
            },
          ],
        ]);
        const [total, ...rest] = heard();
        expect(total).toEqual([0, TOTAL_1140]);
        expect(rest.map(([at]) => at)).toEqual(words.map(() => endsAt));
        rest.forEach(([, said], index) => {
          expect(said).toMatch(words[index] ?? /^$/);
        });
        c.h.hangUp();
        await c.h.settle();
        expect(c.h.scheduler.pendingCount(), 'timers once the call is over').toBe(0);
      }
    },
  );
});
