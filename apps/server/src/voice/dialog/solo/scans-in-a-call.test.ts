import { describe, expect, it } from 'vitest';

import { NOTHING_WAITING, SOLO_STARTED } from '../controller/words.js';
import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  askQuantity,
  draftRemoval,
  hearToTheEnd,
  openMenu,
  sendRemoval,
  wordsResolver,
  type WordsResolver,
} from '../controller/key-lines-support.js';
import { TOTAL_QUESTION, coffeeRemoval } from '../controller/key-sentence-support.js';
import { welcome } from '../../templates/welcome.js';
import {
  conversationHarness,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from '../controller/test-support.js';
import type { Resolution } from '../types.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import {
  HOUR,
  READY_1140,
  ended,
  fromPlatform,
  heardAll,
  loggedAs,
  openRequest,
} from './test-support.js';

/*
 * The scans of a solo demo on a whole call with the solo dialog that a call is built with
 * (docs/FEATURES.md, F06, "Solo mode"; docs/TEST_PLAN.md, T02): the bill is empty at the start, and
 * the simulated cashier scans instant coffee, rice, instant coffee, bread and tea, one after the
 * other, while the caller has nothing to do with the call. The lane of these calls is a stand-in that
 * scans on each signal. Nothing says an item here: a scan brings no line of its own. Time moves only
 * on the fake scheduler.
 */

const LIST = [COFFEE, RICE, COFFEE, BREAD, TEA];
const START_MS = estimatedSpeakingMs(SOLO_STARTED);
/** When each item is scanned, after the start line was sent, for a caller who does nothing. */
const UNDISTURBED = [1, 2, 3, 4, 5].map((nth) => START_MS + nth * 1_000);

const SCANS_FIRST =
  'The simulated cashier scans the rest first. Then you will hear the review total.';

/** What the caller says in these tests. No log line may hold a word of it. */
const WORDS = 'marmalade and gherkins';

interface Demo {
  readonly h: ConversationHarness;
  /** When the start line was sent. */
  readonly at: number;
  /** Moves time on to `ms` after the start line. */
  readonly to: (ms: number) => Promise<void>;
  /** The items scanned so far, and how long after the start line. */
  readonly scans: () => { readonly sku: string; readonly at: number }[];
  /** How many items were scanned so far. */
  readonly count: () => number;
  /** The items and quantities on the bill, and its total in paise. */
  readonly bill: () => { readonly items: [string, number][]; readonly totalPaise: number };
  /** The signals given to the simulated cashier so far, but for the scans. */
  readonly others: () => string[];
}

/** A solo call just started by a caller who heard the welcome out, its start line sent. */
async function demo(options: Omit<ConversationHarnessOptions, 'start'> = {}): Promise<Demo> {
  const scanned: { sku: string; at: number }[] = [];
  const h = conversationHarness({ spokenOnBasket: true, lines: [], toScan: LIST, ...options });
  await h.settle();
  heardAll(h);
  h.press('1');
  await h.settle();
  expect(h.fresh()).toEqual([welcome(), 'This is a solo demo, and the cashier is simulated.']);
  const at = h.scheduler.now();
  h.fakes.query.onNotice((notice) => {
    if (notice.kind !== 'applied' || notice.event.kind !== 'lineChanged') return;
    const { cause, after } = notice.event.payload;
    if (cause === 'scan') scanned.push({ sku: after.sku, at: h.scheduler.now() - at });
  });
  return {
    h,
    at,
    to: (ms) => h.settle(at + ms - h.scheduler.now()),
    scans: () => [...scanned],
    count: () => scanned.length,
    bill: () => {
      const view = h.fakes.query.view();
      if (!view.available) throw new Error('expected the bill');
      return {
        items: view.lines.map((line) => [line.item.sku, line.quantity]),
        totalPaise: view.totalPaise,
      };
    },
    others: () =>
      h.fakes.calls.flatMap((call) =>
        call.method === 'session.soloSignal' && call.signal !== 'scanNext' ? [call.signal] : [],
      ),
  };
}

const FULL_BILL = {
  items: [
    [COFFEE, 2],
    [RICE, 1],
    [BREAD, 1],
    [TEA, 1],
  ],
  totalPaise: 114_000,
};

/** A demo whose speech goes to a test resolver. */
async function spokenDemo(): Promise<Demo & { readonly resolver: WordsResolver }> {
  const resolver = wordsResolver();
  return { ...(await demo({ parts: (real) => ({ ...real, resolver }) })), resolver };
}

describe('[T02][F06] the simulated cashier scans the bill of a solo demo', () => {
  it('[T02][F06] the bill is empty and open at the start; for a caller who does nothing the five items come one by one, a second after the start line and a second apart, and the bill ends at 1,140 rupees', async () => {
    const d = await demo();
    expect(d.bill()).toEqual({ items: [], totalPaise: 0 });
    await d.to(START_MS + 999);
    expect(d.count()).toBe(0);
    for (const [index, at] of UNDISTURBED.entries()) {
      await d.to(at);
      expect(d.scans().map(({ sku }) => sku)).toEqual(LIST.slice(0, index + 1));
    }
    expect(d.scans().map(({ at }) => at)).toEqual(UNDISTURBED);
    expect(d.bill()).toEqual(FULL_BILL);
    await d.to(HOUR);
    expect(d.count()).toBe(5);
    expect(d.bill()).toEqual(FULL_BILL);
    expect(d.others(), 'no review total and no review').toEqual([]);
    expect(d.h.fresh(), 'said for the scans').toEqual([]);
    expect(ended(d.h)).toBe(false);
  });

  it('[T02][F06][F10] the start line reported as finished: a second after the report', async () => {
    const d = await demo();
    await d.to(3_000);
    heardAll(d.h);
    await d.to(3_999);
    expect(d.count()).toBe(0);
    await d.to(4_000);
    expect(d.count()).toBe(1);
  });

  it('[T02][F06] a key that is answered: the next item a second after the answer is over', async () => {
    const d = await demo();
    await d.to(START_MS + 1_500);
    d.h.press('0');
    await d.h.settle();
    const [help] = d.h.fresh();
    const over = START_MS + 1_500 + estimatedSpeakingMs(help ?? '');
    await d.to(over + 999);
    expect(d.count()).toBe(1);
    await d.to(over + 1_000);
    expect(d.count()).toBe(2);
    await d.to(HOUR);
    expect(d.bill()).toEqual(FULL_BILL);
  });

  it('[T02][F06] speech that has begun holds the next item until its words are answered, however long they are worked out', async () => {
    let answer: (resolution: Resolution) => void = () => undefined;
    const d = await demo({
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
    await d.to(START_MS + 1_500);
    fromPlatform(d.h, { type: 'info', name: 'clientSpeaking', value: 'on' });
    await d.to(START_MS + 5_000);
    expect(d.count(), 'while the caller speaks').toBe(1);
    d.h.speak(WORDS);
    await d.to(START_MS + 15_000);
    expect(d.count(), 'while the words are worked out').toBe(1);
    expect(d.h.fresh()).toEqual(['One moment.']);
    answer(TOTAL_QUESTION);
    await d.h.settle();
    const [said = '', ...more] = d.h.fresh();
    expect(said).toContain('Your current total is');
    expect(more).toEqual([]);
    const over = START_MS + 15_000 + estimatedSpeakingMs(said);
    await d.to(over + 999);
    expect(d.count(), 'while the answer is said').toBe(1);
    await d.to(over + 1_250);
    expect(d.count()).toBe(2);
    await d.to(HOUR);
    expect(d.bill()).toEqual(FULL_BILL);
    expect(d.h.capture.textWithoutLoggerNumbers()).not.toMatch(/marmalade|gherkins/i);
  });

  it('[T02][F06] noise near the phone that never becomes words: an item 20 seconds after the first sound', async () => {
    const d = await demo();
    for (let at = START_MS + 500; at < START_MS + 30_000; at += 2_000) {
      await d.to(at);
      fromPlatform(d.h, { type: 'info', name: 'clientSpeaking', value: 'on' });
      await d.to(at + 300);
      fromPlatform(d.h, { type: 'info', name: 'clientSpeaking', value: 'off' });
    }
    expect(d.scans().map(({ at }) => at)).toEqual([START_MS + 20_500]);
  });
});

describe('[T02][F06] what the caller has begun holds the scans back for as long as it lasts', () => {
  /** A demo with the first item on the bill, and nothing being said. */
  async function firstItem(): Promise<Demo> {
    const d = await demo();
    await d.to(START_MS + 1_100);
    expect(d.count()).toBe(1);
    heardAll(d.h);
    return d;
  }

  it('[T02][F04][F06] the keypad menu, and a quantity being entered; they go on once it is left', async () => {
    const d = await firstItem();
    await openMenu(d.h);
    await d.h.settle(60_000);
    expect(d.count(), 'in the item list').toBe(1);
    d.h.press('0');
    await d.h.settle();
    d.h.fresh();
    await askQuantity(d.h);
    expect(d.h.inputMode()).toBe('quantityDigits');
    d.h.press('3');
    await d.h.settle(2_000);
    expect(d.count(), 'while digits are entered').toBe(1);
    // The hash key ends the entry, and the readback it brings is cancelled.
    d.h.press('#');
    await d.h.settle();
    expect(d.h.callSession.gate.pending()?.subject.kind).toBe('draft');
    d.h.press('2');
    await d.to(HOUR);
    expect(d.bill()).toEqual(FULL_BILL);
  });

  it('[T02][T06][F05][F06] a readback, being read and heard to its end; cancelled, the scans go on', async () => {
    const d = await firstItem();
    await draftRemoval(d.h);
    await d.h.settle(20_000);
    expect(d.count(), 'while the readback is read').toBe(1);
    await hearToTheEnd(d.h);
    await d.h.settle(5_000);
    expect(d.count(), 'while it waits for its answer').toBe(1);
    d.h.press('2');
    await d.to(HOUR);
    expect(d.bill()).toEqual(FULL_BILL);
    expect(d.h.fakes.request.latest(), 'nothing was sent').toBeNull();
  });

  it('[T02][F06] an open request, and an offer to withdraw it; a removal of coffee, which is on the list once more, leaves the list as it is', async () => {
    const d = await firstItem();
    await sendRemoval(d.h);
    await d.h.settle(60_000);
    expect(d.count(), 'while the request is open').toBe(1);
    d.h.fresh();
    d.h.press('6');
    await d.h.settle();
    expect(d.h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
    await d.h.settle(10_000);
    expect(d.count(), 'while the offer waits').toBe(1);

    const { requestId } = openRequest(d.h);
    d.h.fakes.register.setQuantity(COFFEE, 0);
    d.h.fakes.requests.update(requestId, { status: 'REVIEWED_NO_CHANGE' });
    expect(d.bill().items).toEqual([]);
    await d.to(HOUR);
    expect(d.scans().map(({ sku }) => sku)).toEqual(LIST);
    expect(d.bill()).toEqual({
      items: [
        [RICE, 1],
        [COFFEE, 1],
        [BREAD, 1],
        [TEA, 1],
      ],
      totalPaise: 90_000,
    });
  });
});

describe('[T02][F06] a caller who is finished before the last scan', () => {
  const WAYS: readonly {
    readonly name: string;
    readonly give: (h: ConversationHarness) => void;
  }[] = [
    {
      name: '8',
      give: (h) => {
        h.press('8');
      },
    },
    {
      name: '"I\'m finished."',
      give: (h) => {
        h.speak("I'm finished.");
      },
    },
  ];

  it.each(WAYS)(
    '[T02][F06] $name: one line, the rest of the items promptly, and the review total by itself once the line is over',
    async ({ give }) => {
      const d = await demo();
      const at = START_MS + 2_200;
      await d.to(at);
      expect(d.count()).toBe(2);
      give(d.h);
      await d.h.settle();
      expect(d.h.fresh()).toEqual([SCANS_FIRST]);
      await d.to(at + 1_000);
      expect(d.bill(), 'the rest is on the bill').toEqual(FULL_BILL);
      const over = at + estimatedSpeakingMs(SCANS_FIRST);
      await d.to(over - 1);
      expect(d.h.fresh(), 'before the line is over').toEqual([]);
      await d.to(over + 100);
      expect(d.h.fresh()).toEqual([READY_1140]);
      expect(d.others()).toEqual(['reviewTotal', 'reviewTotal']);
    },
  );

  it.each(WAYS)('[T02][F06] $name, said twice: one review total', async ({ give }) => {
    const d = await demo();
    await d.to(START_MS + 1_200);
    give(d.h);
    await d.h.settle();
    give(d.h);
    await d.to(START_MS + 60_000);
    expect(d.h.fresh()).toEqual([
      SCANS_FIRST,
      SCANS_FIRST,
      READY_1140,
      expect.stringMatching(/^The solo demo is finished/),
    ]);
    expect(d.bill()).toEqual(FULL_BILL);
    expect(d.count()).toBe(5);
  });

  it('[T02][F06] a question meanwhile is answered first; the rest and the review total then follow', async () => {
    const d = await spokenDemo();
    await d.to(START_MS + 1_200);
    d.h.press('8');
    await d.to(START_MS + 1_500);
    expect(d.count()).toBe(2);
    d.resolver.next = TOTAL_QUESTION;
    d.h.speak(WORDS);
    await d.h.settle();
    const [first, answer = ''] = d.h.fresh();
    expect(first).toBe(SCANS_FIRST);
    expect(answer, 'the total of what is on the bill so far').toContain('Your current total is');
    const over =
      START_MS + 1_200 + estimatedSpeakingMs(SCANS_FIRST) + estimatedSpeakingMs(answer);
    await d.to(over - 1);
    expect(d.count(), 'while the answer is said').toBe(2);
    await d.to(over + 5_000);
    expect(d.bill()).toEqual(FULL_BILL);
    expect(d.h.fresh()).toEqual([READY_1140]);
  });

  it('[T02][T06][F05][F06] a change asked for meanwhile: its readback comes first, and the caller is not finished any more: no review total comes by itself', async () => {
    const d = await spokenDemo();
    await d.to(START_MS + 1_200);
    d.h.press('8');
    await d.to(START_MS + 1_500);
    d.resolver.next = coffeeRemoval(d.h);
    d.h.speak(WORDS);
    await d.h.settle();
    expect(d.h.callSession.gate.pending()?.subject.kind).toBe('draft');
    d.h.fresh();
    await hearToTheEnd(d.h);
    d.h.press('2');
    await d.to(HOUR);
    expect(d.h.fakes.request.latest(), 'nothing was sent').toBeNull();
    expect(d.bill()).toEqual(FULL_BILL);
    expect(d.others(), 'the signal of 8 alone').toEqual(['reviewTotal']);
    expect(d.h.said()).not.toContain(READY_1140);
    d.h.press('8');
    await d.h.settle();
    expect(d.h.said().at(-1), 'said again').toBe(READY_1140);
  });

  it('[T02][F06] after the last scan: the review total at once, as today', async () => {
    const d = await demo();
    await d.to(START_MS + 60_000);
    d.h.press('8');
    await d.h.settle();
    expect(d.h.fresh()).toEqual([READY_1140]);
  });
});

describe('[T02][F06] the scans and the rest of the call', () => {
  it('[T02][F06] 9 while the simulated cashier still scans: nothing waits for it, and the scans go on after that line', async () => {
    const d = await demo();
    await d.to(START_MS + 1_200);
    d.h.press('9');
    await d.h.settle();
    expect(d.h.fresh()).toEqual([NOTHING_WAITING]);
    await d.to(HOUR);
    expect(d.bill()).toEqual(FULL_BILL);
  });

  it('[T02][F03][F06] while speech is paused the scans go on, and sounds near the phone hold back nothing', async () => {
    const d = await demo();
    d.h.press('*');
    await d.h.settle();
    const [notice = ''] = d.h.fresh();
    const over = START_MS + estimatedSpeakingMs(notice);
    for (let at = over + 100; at < over + 6_000; at += 300) {
      await d.to(at);
      fromPlatform(d.h, { type: 'info', name: 'clientSpeaking', value: 'on' });
    }
    expect(d.bill()).toEqual(FULL_BILL);
  });

  it.each([
    {
      name: 'the call is over',
      end: (h: ConversationHarness) => {
        h.hangUp();
      },
    },
    {
      name: 'the basket is gone',
      end: (h: ConversationHarness) => {
        h.fakes.pairing.deliver({ kind: 'link', link: null });
      },
    },
  ])(
    '[T02][F06] once $name, nothing is scanned any more, also when the caller was finished',
    async ({ end }) => {
      const d = await demo();
      await d.to(START_MS + 1_200);
      d.h.press('8');
      await d.h.settle();
      end(d.h);
      await d.to(HOUR);
      expect(d.count()).toBe(1);
      expect(loggedAs(d.h, 'soloScanUnclear')).toEqual([]);
      expect(loggedAs(d.h, 'soloScanFailed')).toEqual([]);
    },
  );

  it('[T01][F06] a staffed call is never scanned for: ten minutes with an empty bill, and no signal', async () => {
    const h = await staffedCall({ lines: [], toScan: LIST });
    await h.settle(600_000);
    const view = h.fakes.query.view();
    expect(view.available && view.lines).toEqual([]);
    expect(h.trace.filter((entry) => entry.includes('solo'))).toEqual([]);
  });
});
