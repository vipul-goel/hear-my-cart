import type { LineId } from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger, type LineCapture } from '../../../logging/index.js';
import type {
  BasketFacts,
  BasketNotice,
  BasketView,
  LineFacts,
  OpenQuestion,
  Question,
} from '../../../services/facade.js';
import { estimatedSpeakingMs } from '../../dialog/welcome/index.js';
import { openAnswer, queryAnswer } from '../../templates/query/index.js';
import {
  SKU,
  UNAVAILABLE,
  change,
  item,
  keyOf,
  line,
  lineIdOf,
  nineLineView,
  sampleLines,
  view,
} from '../../templates/query/test-support.js';
import type { FlowSayOptions, SpeechPriority, Utterance, UtteranceId } from '../types.js';
import {
  createSpokenFacts,
  statedByOpen,
  statedFrom,
  type FactsSession,
  type SaidLine,
  type SpokenFacts,
} from './index.js';

/*
 * The record of one call's spoken facts, by itself, with a fake speech queue and a fake clock: when
 * it says the feed-loss notice, and when and how it corrects a value that turned out stale as it was
 * being said (docs/TEST_PLAN.md, T13; docs/EDGE_CASES.md, EC-FRESH; docs/FEATURES.md, F07, F08 and
 * section 6.6).
 *
 * The sample bill is two packets of instant coffee, one bag of rice, one loaf of bread and one
 * packet of tea: ₹1,140. `tell` says the answer to a question as the call would, so the record is
 * told its words and what they state. The fake queue sends a line the record queues at once, unless
 * the test holds it, as the real one holds an alert while the caller speaks. Every list of what the
 * record said is the whole list, each line with the time it was sent, counted from the start.
 */

const START_MS = Date.UTC(2026, 0, 5, 9, 30);

/** The feed-loss notice of these tests. The record takes its words from the call's templates. */
const NOTICE = 'The notice of the call.';

const COFFEE = lineIdOf(SKU.coffee);
const RICE = lineIdOf(SKU.rice);

const TOTAL: Question = { field: 'total' };
const COFFEE_QUANTITY: Question = { field: 'quantity', lineId: COFFEE };

const TOTAL_900 = 'Your current total is nine hundred rupees.';
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_1240 = 'Your current total is one thousand two hundred forty rupees.';
const TOTAL_1340 = 'Your current total is one thousand three hundred forty rupees.';
const TOTAL_1440 = 'Your current total is one thousand four hundred forty rupees.';
const ONE_PACKET = 'Instant coffee. One packet is on the register.';

/** How long the total of ₹1,140 may take to say, by the call's estimate. */
const TOTAL_1140_MS = 5_500;

/** When a correction is queued: a little after the change, so that quick changes give one. */
const SETTLED_MS = 900;
/** The longest that more changes put it off, from the first. */
const LONGEST_MS = 1_500;

/* ------------------------------------------------------------------------------------------ *
 * The bench
 * ------------------------------------------------------------------------------------------ */

/** A line the record said, and when. */
interface Said {
  readonly at: number;
  readonly priority: SpeechPriority;
  readonly words: string;
}

interface QueuedLine {
  readonly id: UtteranceId;
  readonly utterance: Utterance;
  readonly options: FlowSayOptions | undefined;
}

/** What a test can make throw. */
type Part =
  | 'view'
  | 'answer'
  | 'feedLoss'
  | 'clock'
  | 'schedule'
  | 'speakingMs'
  | 'logger'
  | 'say'
  | 'cancel'
  | 'paused'
  | 'saidView';

interface Bench {
  readonly record: SpokenFacts;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  /** Every line the record queued, sent or not. */
  readonly queued: QueuedLine[];
  /** What of the session the record used, by name. */
  readonly used: Set<string>;
  readonly broken: Set<Part>;
  /** The bill the record reads. */
  bill: BasketView;
  /** True while the queue holds alerts, as while the caller speaks. */
  holdsAlerts: boolean;
  paused: boolean;
  /** What the record said since the last look, whole, with the times from the start. */
  fresh(): Said[];
  /** The words of `fresh`. */
  words(): string[];
  /** Time goes on. */
  wait(ms: number): void;
  /** The register's bill becomes this one, one revision on, and the record is told. */
  change(parts: Parameters<typeof view>[0]): void;
  /** The view of the bill becomes this one, and the record is told that it did. */
  becomes(next: BasketView): void;
  /** The call answers a question from the bill as it is now. Returns the words. */
  tell(question: Question, priority?: SpeechPriority): string;
  /** The call answers an open question from the bill as it is now. */
  tellOpen(question: OpenQuestion): void;
  /** The call says a line that states no fact of the bill. */
  tellWords(words: string, priority?: SpeechPriority): void;
  /** What the record gave back for each line it was told, oldest first. */
  readonly ends: (() => void)[];
  /** The queue sends what it held. */
  release(): void;
}

/** The sample bill with these lines in place of the ones of the same item. */
function sampleWith(...changed: readonly LineFacts[]): LineFacts[] {
  return sampleLines().map(
    (each) => changed.find(({ item }) => item.sku === each.item.sku) ?? each,
  );
}

const coffees = (quantity: number): LineFacts => line(SKU.coffee, { quantity, version: 2 });
const breads = (quantity: number): LineFacts => line(SKU.bread, { quantity, version: 2 });

/** The sample bill without the line of this item. */
const without = (sku: string): LineFacts[] => sampleLines().filter(({ item }) => item.sku !== sku);

/** The line of an item that was taken off the bill. */
const gone = (sku: string): LineFacts => line(sku, { quantity: 0, version: 2 });

const of1140 = (): BasketFacts => view({ lines: sampleLines() });

function bench(options: { readonly bill?: BasketView } = {}): Bench {
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const broken = new Set<Part>();
  const queued: QueuedLine[] = [];
  const used = new Set<string>();
  let waiting: QueuedLine[] = [];
  let said: Said[] = [];
  let revision = 1;

  const checked = <T>(part: Part, value: () => T): T => {
    if (broken.has(part)) throw new Error(`${part} of the test fails, at ₹1,140 for coffee`);
    return value();
  };

  const flush = (): void => {
    const held = ({ utterance }: QueuedLine): boolean =>
      utterance.priority === 'alert' && (self.holdsAlerts || self.paused);
    for (const each of waiting.filter((one) => !held(one))) {
      if (!waiting.includes(each)) continue;
      waiting = waiting.filter((one) => one !== each);
      let words = '';
      try {
        words = each.utterance.render();
      } catch {
        // As the real queue does: a line whose rendering throws is dropped.
      }
      if (words === '') continue;
      const { priority } = each.utterance;
      said.push({ at: scheduler.now() - START_MS, priority, words });
      told({
        priority,
        words,
        states: each.utterance.states?.() ?? [],
        at: scheduler.now(),
        view: () => checked('saidView', () => self.bill),
      });
    }
  };

  /** The record is told of a line, and what it gives back for it is kept. */
  const told = (line: SaidLine): void => {
    const ended = record.said(line);
    if (typeof ended === 'function') self.ends.push(ended);
  };

  const session: FactsSession = new Proxy(
    {
      speech: {
        say: (utterance: Utterance, sayOptions?: FlowSayOptions) =>
          checked('say', () => {
            const id = `line-${String(queued.length + 1)}` as UtteranceId;
            const each = { id, utterance, options: sayOptions };
            queued.push(each);
            if (sayOptions?.replaces === 'feedLoss') {
              waiting = waiting.filter((one) => one.options?.replaces !== 'feedLoss');
            }
            waiting.push(each);
            scheduler.schedule(0, flush);
            return id;
          }),
        cancel: (id: UtteranceId) =>
          checked('cancel', () => {
            const found = waiting.some((one) => one.id === id);
            waiting = waiting.filter((one) => one.id !== id);
            return found;
          }),
      },
      paused: () => checked('paused', () => self.paused),
      ended: false,
    },
    {
      get: (target, key) => {
        used.add(String(key));
        return Reflect.get(target, key) as unknown;
      },
    },
  );

  const record = createSpokenFacts({
    clock: { now: () => checked('clock', () => scheduler.now()) },
    scheduler: {
      schedule: (delayMs, callback) =>
        checked('schedule', () => scheduler.schedule(delayMs, callback)),
    },
    logger: new Proxy(logger, {
      get: (target, key) => checked('logger', () => Reflect.get(target, key) as unknown),
    }),
    view: () => checked('view', () => self.bill),
    words: {
      answer: (of, question) => checked('answer', () => queryAnswer(of, question)),
      feedLoss: () => checked('feedLoss', () => NOTICE),
    },
    lineChangeKey: (lineId: LineId, version) => `${lineId}:${String(version)}`,
    speakingMs: (words) => checked('speakingMs', () => estimatedSpeakingMs(words)),
  });

  const notify = (notice: BasketNotice): void => {
    record.noticed(notice, session);
  };

  const self: Bench = {
    record,
    scheduler,
    capture,
    queued,
    used,
    broken,
    bill: options.bill ?? of1140(),
    holdsAlerts: false,
    paused: false,
    fresh: () => {
      const heard = said;
      said = [];
      return heard;
    },
    words: () => self.fresh().map(({ words }) => words),
    wait: (ms) => {
      scheduler.advanceBy(ms);
    },
    change: (parts) => {
      revision += 1;
      self.bill = view({ revision, ...parts });
      notify({ kind: 'applied', event: {} as Extract<BasketNotice, { kind: 'applied' }>['event'] });
    },
    becomes: (next) => {
      self.bill = next;
      notify({ kind: 'availability', view: next });
    },
    tell: (question, priority = 'answer') => {
      const words = queryAnswer(self.bill, question);
      told({
        priority,
        words,
        states: statedFrom(self.bill, question),
        at: scheduler.now(),
        view: () => checked('saidView', () => self.bill),
      });
      return words;
    },
    tellOpen: (question) => {
      told({
        priority: 'answer',
        words: openAnswer(self.bill, question, null).text,
        states: statedByOpen(self.bill, question),
        at: scheduler.now(),
        view: () => checked('saidView', () => self.bill),
      });
    },
    tellWords: (words, priority = 'answer') => {
      told({ priority, words, states: [], at: scheduler.now(), view: () => self.bill });
    },
    ends: [],
    release: () => {
      scheduler.schedule(0, flush);
      scheduler.advanceBy(0);
    },
  };
  return self;
}

/** A linked call: the record has been told that the bill can be read. */
function linked(options: { readonly bill?: BasketView } = {}): Bench {
  const b = bench(options);
  b.becomes(b.bill);
  expect(b.queued, 'a link says nothing').toEqual([]);
  return b;
}

/** The total as it is corrected: after the change settles, as an alert. */
const corrected = (words: string, at: number): Said => ({ at, priority: 'alert', words });

/* ------------------------------------------------------------------------------------------ *
 * The feed-loss notice
 * ------------------------------------------------------------------------------------------ */

describe('[T13] the notice that the register has stopped sending', () => {
  const notice = (at: number): Said => ({ at, priority: 'safety', words: NOTICE });

  it('[T13] is said at once, at the priority that comes before every other, and in the place of one still waiting, as the source turns stale (EC-FRESH-01)', () => {
    const b = linked();
    b.becomes(UNAVAILABLE.stale);
    expect(b.queued.map(({ options }) => options)).toEqual([{ replaces: 'feedLoss' }]);
    b.wait(0);
    expect(b.fresh()).toEqual([notice(0)]);
    b.wait(600_000);
    expect(b.fresh(), 'and never again by itself').toEqual([]);
  });

  it('[T13] is said once for one loss, however often the loss is told', () => {
    const b = linked();
    b.becomes(UNAVAILABLE.stale);
    b.becomes(UNAVAILABLE.stale);
    b.wait(5_000);
    b.becomes(UNAVAILABLE.stale);
    b.wait(5_000);
    expect(b.fresh()).toEqual([notice(0)]);
  });

  it('[T13] is said again for a second loss, once the bill could be read in between', () => {
    const b = linked();
    b.becomes(UNAVAILABLE.stale);
    b.wait(1_000);
    b.becomes(of1140());
    b.wait(1_000);
    expect(b.fresh()).toEqual([notice(0)]);
    b.becomes(UNAVAILABLE.stale);
    b.wait(1_000);
    expect(b.fresh()).toEqual([notice(2_000)]);
  });

  it('[T13] is not said for a gap in the events; a loss found during the gap has its notice (EC-FRESH-04)', () => {
    const b = linked();
    b.becomes(UNAVAILABLE.gap);
    b.wait(60_000);
    expect(b.fresh()).toEqual([]);
    b.becomes(UNAVAILABLE.stale);
    b.wait(0);
    expect(b.fresh()).toEqual([notice(60_000)]);
  });

  it('[T13] is not said before the link, nor as a link ends', () => {
    const b = bench({ bill: UNAVAILABLE.notLinked });
    b.becomes(UNAVAILABLE.notLinked);
    b.wait(60_000);
    expect(b.queued).toEqual([]);
    b.becomes(of1140());
    b.becomes(UNAVAILABLE.notLinked);
    b.wait(60_000);
    expect(b.queued).toEqual([]);
  });

  it('[T13][T02] is never said on a solo demo (EC-FRESH-12)', () => {
    const b = linked({ bill: view({ lines: sampleLines(), mode: 'solo' }) });
    b.becomes(UNAVAILABLE.stale);
    b.wait(60_000);
    expect(b.queued).toEqual([]);
  });

  it('[T13] a second link of the call has a notice of its own', () => {
    const b = linked();
    b.becomes(UNAVAILABLE.stale);
    b.wait(0);
    b.becomes(UNAVAILABLE.notLinked);
    expect(b.fresh()).toEqual([notice(0)]);
    b.wait(1_000);
    b.becomes(UNAVAILABLE.stale);
    b.wait(0);
    expect(b.fresh()).toEqual([notice(1_000)]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * When a correction is said
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a value that turned out stale as it was said is corrected once', () => {
  it('[T13] the total of ₹1,140 is being said and becomes ₹900: one correction, with the total alone, just under a second later (EC-FRESH-07)', () => {
    const b = linked();
    expect(b.tell(TOTAL)).toBe(TOTAL_1140);
    b.wait(1_000);
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(SETTLED_MS - 1);
    expect(b.queued, 'nothing before the change has settled').toEqual([]);
    b.wait(1);
    expect(b.fresh()).toEqual([corrected(TOTAL_900, 1_000 + SETTLED_MS)]);
    expect(b.queued).toHaveLength(1);
    const [only] = b.queued;
    expect(only?.utterance.states?.(), 'the correction says what it states').toEqual([TOTAL]);
    b.wait(600_000);
    expect(b.fresh(), 'one change, one correction').toEqual([]);
    expect(b.scheduler.pendingCount()).toBe(0);
  });

  it('[T13] a change in the last moment of the line is corrected; one after the line has ended is a routine scan and gets no words (EC-SPEECH-01)', () => {
    for (const [after, expected] of [
      [TOTAL_1140_MS - 1, [corrected(TOTAL_900, TOTAL_1140_MS - 1 + SETTLED_MS)]],
      [TOTAL_1140_MS + 1, []],
    ] as const) {
      const b = linked();
      b.tell(TOTAL);
      b.wait(after);
      b.change({ lines: sampleWith(coffees(1)) });
      b.wait(60_000);
      expect(b.fresh(), `a change ${String(after)} ms after the total was sent`).toEqual(expected);
    }
  });

  it('[T13] with nothing said of the bill, no change of the bill gets any words', () => {
    const b = linked();
    b.tellWords('Speech is on again.');
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(60_000);
    expect(b.queued).toEqual([]);
  });

  it('[T13] quick changes give one correction, with the latest total: each puts it off again, and 1,500 ms after the first it is said', () => {
    for (const [times, latest, at] of [
      [[0, 400], TOTAL_1340, 400 + SETTLED_MS],
      [[0, 800], TOTAL_1340, LONGEST_MS],
      [[0, 500, 1_000], TOTAL_1440, LONGEST_MS],
    ] as const) {
      const b = linked();
      b.tell(TOTAL);
      for (const [scan, time] of times.entries()) {
        b.wait(START_MS + time - b.scheduler.now());
        b.change({ lines: sampleWith(breads(scan + 2)) });
      }
      b.wait(60_000);
      expect(b.fresh(), `changes at ${times.join(', ')} ms`).toEqual([corrected(latest, at)]);
    }
  });

  it('[T13] a value that comes back before the correction is sent needs none', () => {
    const b = linked();
    b.tell(TOTAL);
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(SETTLED_MS - 1);
    b.change({ lines: sampleLines() });
    b.wait(60_000);
    expect(b.fresh()).toEqual([]);
    expect(b.scheduler.pendingCount()).toBe(0);
  });

  it('[T13] one that comes back while the correction waits in the queue takes the correction back', () => {
    const b = linked();
    b.tell(TOTAL);
    b.holdsAlerts = true;
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(SETTLED_MS + 100);
    expect(b.queued).toHaveLength(1);
    b.change({ lines: sampleLines() });
    b.holdsAlerts = false;
    b.release();
    b.wait(60_000);
    expect(b.fresh()).toEqual([]);
  });

  it('[T13] a change while the correction waits in the queue gives one correction still, with the total as it is when it is sent', () => {
    const b = linked();
    b.tell(TOTAL);
    b.holdsAlerts = true;
    b.change({ lines: sampleWith(breads(2)) });
    b.wait(3_000);
    b.change({ lines: sampleWith(breads(3)) });
    b.wait(3_000);
    expect(b.fresh()).toEqual([]);
    b.holdsAlerts = false;
    b.release();
    expect(b.words()).toEqual([TOTAL_1340]);
    b.wait(60_000);
    expect(b.words()).toEqual([]);
  });

  it('[T13] several changes as a correction is said give one next correction, when the first has had the time to be said, with the latest total; with no further change there is no further line', () => {
    const b = linked();
    b.tell(TOTAL);
    b.change({ lines: sampleWith(breads(2)) });
    b.wait(SETTLED_MS);
    expect(b.fresh()).toEqual([corrected(TOTAL_1240, SETTLED_MS)]);
    // The total was cut by nothing, so the correction starts as the total has been said. Both have
    // ten words, so both take as long.
    const heard = 2 * TOTAL_1140_MS;
    b.wait(TOTAL_1140_MS + 500 - SETTLED_MS);
    b.change({ lines: sampleWith(breads(3)) });
    b.wait(700);
    b.change({ lines: sampleWith(breads(4)) });
    b.wait(heard - TOTAL_1140_MS - 1_200 - 1);
    expect(b.fresh(), 'nothing while the first is being said').toEqual([]);
    b.wait(1);
    expect(b.fresh()).toEqual([corrected(TOTAL_1440, heard)]);
    b.wait(600_000);
    expect(b.fresh()).toEqual([]);
    expect(b.scheduler.pendingCount()).toBe(0);
  });

  it('[T13] a correction that the caller cut to ask again holds up no later one: the next waits for its own change to settle, not for the end of words nobody heard', () => {
    const b = linked();
    b.tell(TOTAL);
    b.change({ lines: sampleWith(breads(2)) });
    b.wait(SETTLED_MS);
    expect(b.fresh()).toEqual([corrected(TOTAL_1240, SETTLED_MS)]);
    // The first total has been said, and the correction is being said: a key cuts it, and the answer
    // gives the total as it is then.
    b.wait(6_000);
    expect(b.tell(TOTAL)).toBe(TOTAL_1240);
    b.wait(1_000);
    b.change({ lines: sampleWith(breads(3)) });
    b.wait(60_000);
    expect(b.fresh()).toEqual([corrected(TOTAL_1340, SETTLED_MS + 7_000 + SETTLED_MS)]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What a correction says
 * ------------------------------------------------------------------------------------------ */

/** A question, a bill it is asked of, the bill after a change, and the correction, if any. */
interface Falsity {
  readonly what: string;
  readonly question: Question;
  readonly before?: Parameters<typeof view>[0];
  readonly after: Parameters<typeof view>[0];
  readonly said: string;
  /** The correction; null when what was said is still true. */
  readonly correction: string | null;
}

const ONE_OF_EACH = sampleWith(line(SKU.coffee));
const AGAIN: LineId = lineIdOf(SKU.coffee, 2);
const coffeeAgain = (quantity: number): LineFacts =>
  line(SKU.coffee, { quantity, lineId: AGAIN, version: 1 });

const FALSITY: readonly Falsity[] = [
  {
    what: 'the quantity, when the register shows another',
    question: COFFEE_QUANTITY,
    after: { lines: sampleWith(coffees(1)) },
    said: 'Instant coffee. Two packets are on the register.',
    correction: ONE_PACKET,
  },
  {
    what: 'the quantity, when the item leaves the bill',
    question: COFFEE_QUANTITY,
    after: { lines: without(SKU.coffee), removed: [gone(SKU.coffee)] },
    said: 'Instant coffee. Two packets are on the register.',
    correction: 'Instant coffee is no longer on the bill.',
  },
  {
    what: 'the quantity, when the item was scanned again in the same quantity',
    question: COFFEE_QUANTITY,
    after: { lines: [...without(SKU.coffee), coffeeAgain(2)], removed: [gone(SKU.coffee)] },
    said: 'Instant coffee. Two packets are on the register.',
    correction: null,
  },
  {
    what: 'the quantity, when the item was scanned again in another quantity',
    question: COFFEE_QUANTITY,
    after: { lines: [...without(SKU.coffee), coffeeAgain(1)], removed: [gone(SKU.coffee)] },
    said: 'Instant coffee. Two packets are on the register.',
    correction: 'Instant coffee was removed and added again. One packet is on the register.',
  },
  {
    what: 'the quantity of coffee, when only the bread changes',
    question: COFFEE_QUANTITY,
    after: { lines: sampleWith(breads(2)) },
    said: 'Instant coffee. Two packets are on the register.',
    correction: null,
  },
  {
    what: 'the unit price, when the item leaves the bill',
    question: { field: 'unitPrice', lineId: RICE },
    after: { lines: without(SKU.rice), removed: [gone(SKU.rice)] },
    said: 'The unit price of rice is four hundred rupees, for one bag.',
    correction: null,
  },
  {
    what: 'the unit price, when the quantity changes',
    question: { field: 'unitPrice', lineId: COFFEE },
    after: { lines: sampleWith(coffees(1)) },
    said: 'The unit price of instant coffee is two hundred forty rupees, for one packet.',
    correction: null,
  },
  {
    what: 'the unit price, when the register shows another',
    question: { field: 'unitPrice', lineId: RICE },
    after: {
      lines: sampleWith({
        ...line(SKU.rice, { version: 2 }),
        unitPricePaise: 38_000,
        linePricePaise: 38_000,
      }),
    },
    said: 'The unit price of rice is four hundred rupees, for one bag.',
    correction: 'The unit price of rice is three hundred eighty rupees, for one bag.',
  },
  {
    what: 'the line price, when the quantity changes',
    question: { field: 'linePrice', lineId: COFFEE },
    after: { lines: sampleWith(coffees(1)) },
    said: 'The line price of instant coffee is four hundred eighty rupees, for two packets.',
    correction: 'The line price of instant coffee is two hundred forty rupees, for one packet.',
  },
  {
    what: 'the line price, when the item leaves the bill',
    question: { field: 'linePrice', lineId: COFFEE },
    after: { lines: without(SKU.coffee), removed: [gone(SKU.coffee)] },
    said: 'The line price of instant coffee is four hundred eighty rupees, for two packets.',
    correction: 'Instant coffee is no longer on the bill.',
  },
  {
    what: 'the size, whatever happens to the item',
    question: { field: 'size', lineId: RICE },
    after: { lines: without(SKU.rice), removed: [gone(SKU.rice)] },
    said: 'Rice comes in a 5 kg bag.',
    correction: null,
  },
  {
    what: 'that an item has no discount, once it has one',
    question: { field: 'discount', lineId: RICE },
    after: { lines: sampleWith(line(SKU.rice, { discountPaise: 4_000, version: 2 })) },
    said: 'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    correction: 'Rice has a discount of forty rupees.',
  },
  {
    what: 'that an offer is not on the bill yet, once it is',
    question: { field: 'discount' },
    after: { lines: sampleWith(line(SKU.rice, { discountPaise: 4_000, version: 2 })) },
    said: 'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    correction: 'Rice has a discount of forty rupees.',
  },
  {
    what: 'that an offer is not on the bill yet, when another item gets a discount',
    question: { field: 'discount' },
    after: { lines: sampleWith(line(SKU.bread, { discountPaise: 1_000, version: 2 })) },
    said: 'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    correction: null,
  },
  {
    what: 'that an offer is not on the bill yet, when its item leaves the bill',
    question: { field: 'discount' },
    after: { lines: without(SKU.rice), removed: [gone(SKU.rice)] },
    said: 'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    correction: null,
  },
  {
    what: 'that no discount is listed, once one is',
    question: { field: 'discount' },
    before: { lines: without(SKU.rice) },
    after: {
      lines: without(SKU.rice).map((each) =>
        each.item.sku === SKU.bread ? line(SKU.bread, { discountPaise: 1_000, version: 2 }) : each,
      ),
    },
    said: 'No item discount is listed on your bill.',
    correction: 'Bread has a discount of ten rupees.',
  },
  {
    what: 'that no item is on the bill, asked about discounts, once one is',
    question: { field: 'discount' },
    before: { lines: [] },
    after: { lines: [line(SKU.bread)] },
    said: 'No items are on the bill.',
    correction: 'No item discount is listed on your bill.',
  },
  {
    what: 'a discount that is taken off',
    question: { field: 'discount' },
    before: { lines: sampleWith(line(SKU.rice, { discountPaise: 4_000 })) },
    after: { lines: sampleLines() },
    said: 'Rice has a discount of forty rupees.',
    correction:
      'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
  },
  {
    what: 'that every item has a quantity of one, once one has two',
    question: { field: 'repeats' },
    before: { lines: ONE_OF_EACH },
    after: { lines: ONE_OF_EACH.map((each) => (each.item.sku === SKU.bread ? breads(2) : each)) },
    said: 'Every item on the bill has a quantity of one.',
    correction: 'Bread. Two loaves are on the register.',
  },
  {
    what: 'that every item has a quantity of one, when one more item is scanned once',
    question: { field: 'repeats' },
    before: { lines: without(SKU.coffee) },
    after: { lines: [...without(SKU.coffee), line(SKU.coffee)] },
    said: 'Every item on the bill has a quantity of one.',
    correction: null,
  },
  {
    what: 'that nothing has changed, once something has',
    question: { field: 'changes' },
    after: {
      lines: sampleWith(coffees(1)),
      changes: [change(line(SKU.coffee, { quantity: 2 }), coffees(1))],
    },
    said: 'No item on the bill has changed since you connected.',
    correction: 'Here is the latest change. Instant coffee changed from two packets to one packet.',
  },
  {
    what: 'the latest change, once there is a newer one',
    question: { field: 'changes' },
    before: {
      lines: sampleWith(coffees(1)),
      changes: [change(line(SKU.coffee, { quantity: 2 }), coffees(1))],
    },
    after: {
      lines: sampleWith(coffees(1), breads(2)),
      changes: [
        change(line(SKU.coffee, { quantity: 2 }), coffees(1)),
        change(line(SKU.bread), breads(2), 3),
      ],
    },
    said: 'Here is the latest change. Instant coffee changed from two packets to one packet.',
    correction: null,
  },
  {
    what: 'the total, when the store no longer declares its prices complete',
    question: TOTAL,
    after: { lines: sampleWith(coffees(1)), pricesComplete: false },
    said: TOTAL_1140,
    correction: null,
  },
];

describe('[T13] only what the bill makes false is corrected', () => {
  it.each(
    FALSITY.map((each) => [each.what, each.correction === null ? 'true' : 'false', each] as const),
  )(
    '[T13] the caller is told %s: what was said is %s then',
    (_what, _is, { question, before = { lines: sampleLines() }, after, said, correction }) => {
      const b = linked({ bill: view(before) });
      expect(b.tell(question), 'the words that were said').toBe(said);
      b.wait(500);
      b.change(after);
      b.wait(60_000);
      expect(b.fresh()).toEqual(
        correction === null ? [] : [corrected(correction, 500 + SETTLED_MS)],
      );
      expect(b.scheduler.pendingCount()).toBe(0);
    },
  );

  it('[T13] an unknown price is never said as an amount, in no correction either', () => {
    const b = linked();
    b.tell(TOTAL);
    b.tell(COFFEE_QUANTITY);
    b.change({ lines: sampleWith(coffees(1)), pricesComplete: false });
    b.wait(60_000);
    expect(b.words()).toEqual([ONE_PACKET]);
  });

  it('[T13] one line corrects everything that turned false, in the order it was said, with the total last and nothing twice', () => {
    const b = linked();
    b.tell(TOTAL);
    b.tell(COFFEE_QUANTITY);
    b.tell({ field: 'repeats' });
    b.change({ lines: sampleWith(coffees(3)) });
    b.wait(60_000);
    expect(b.words()).toEqual([
      'Instant coffee. Three packets are on the register. Your current total is one thousand three hundred eighty rupees.',
    ]);
  });

  it('[T13] an answer whose whole words are in another answer of the same correction is not said beside it: a bill that is now empty is said to be empty once, with its total', () => {
    const b = linked({ bill: view({ lines: [line(SKU.coffee, { quantity: 2 })] }) });
    expect(b.tell({ field: 'repeats' })).toBe('Instant coffee. Two packets are on the register.');
    expect(b.tell(TOTAL)).toBe('Your current total is four hundred eighty rupees.');
    b.change({ lines: [], removed: [gone(SKU.coffee)] });
    b.wait(60_000);
    expect(
      b.queued.map(({ utterance }) => utterance.states?.()),
      'the correction still states both answers',
    ).toEqual([[{ field: 'repeats' }, TOTAL]]);
    expect(b.words()).toEqual(['No items are on the bill. Your current total is zero rupees.']);
  });

  it('[T13] an answer whose words only end a sentence about another item is said beside it: coffee and filter coffee, two packets each', () => {
    // Spoken names with a capital inside, so that the words of one answer do end the other's.
    const named = (sku: string, spokenName: string, quantity: number): LineFacts =>
      line(sku, { quantity, version: quantity, item: item(sku, { spokenName }) });
    const both = (coffee: number, filterCoffee: number): LineFacts[] => [
      named(SKU.coffee, 'Coffee', coffee),
      named(SKU.filterCoffee, 'Filter Coffee', filterCoffee),
    ];
    const b = linked({ bill: view({ lines: both(1, 1) }) });
    expect(b.tell(COFFEE_QUANTITY)).toBe('Coffee. One packet is on the register.');
    expect(b.tell({ field: 'quantity', lineId: lineIdOf(SKU.filterCoffee) })).toBe(
      'Filter Coffee. One packet is on the register.',
    );
    b.change({ lines: both(2, 1) });
    b.change({ lines: both(2, 2) });
    b.wait(60_000);
    expect(b.words()).toEqual([
      'Coffee. Two packets are on the register. Filter Coffee. Two packets are on the register.',
    ]);
  });

  it('[T13] two answers of one correction that share a sentence, with neither whole in the other, are both said in full, in the order they were told', () => {
    const b = linked({
      bill: view({ lines: sampleWith(line(SKU.rice, { discountPaise: 4_000 })) }),
    });
    expect(b.tell({ field: 'quantity', lineId: RICE })).toBe('Rice. One bag is on the register.');
    expect(b.tell({ field: 'discount', lineId: RICE })).toBe(
      'Rice has a discount of forty rupees.',
    );
    // Rice is taken off, and scanned again twice: a new line, without the offer.
    const removed = [gone(SKU.rice)];
    b.change({ lines: without(SKU.rice), removed });
    for (const quantity of [1, 2]) {
      const again = line(SKU.rice, { quantity, lineId: lineIdOf(SKU.rice, 2), version: quantity });
      b.change({ lines: [...without(SKU.rice), again], removed });
    }
    b.wait(60_000);
    expect(b.words()).toEqual([
      'Rice was removed and added again. Two bags are on the register. Rice was removed and added again. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    ]);
  });

  it('[T13] an open answer is corrected as an answer about one fact is: the line and the total of a bill read out, nothing of what the total would be, and no line that was not said yet', () => {
    const asking = (
      ask: OpenQuestion['ask'],
      of: OpenQuestion['of'] = 'all',
      ...skus: readonly string[]
    ): OpenQuestion => ({ ask, of, items: skus.map(keyOf), number: 0 });
    const oneCoffee = { lines: sampleWith(coffees(1)) };
    const breadReduced = {
      lines: sampleWith(line(SKU.bread, { discountPaise: 1_000, version: 2 })),
    };
    const cases: readonly (readonly [OpenQuestion, Parameters<typeof view>[0], string[]])[] = [
      [
        asking('line'),
        oneCoffee,
        [
          `The line price of instant coffee is two hundred forty rupees, for one packet. ${TOTAL_900}`,
        ],
      ],
      [asking('itemCount'), oneCoffee, [ONE_PACKET]],
      [asking('totalIfRemoved', 'named', SKU.bread), oneCoffee, [TOTAL_900]],
      [asking('discountsTotal'), breadReduced, ['Bread has a discount of ten rupees.']],
      [asking('discount'), breadReduced, []],
      [asking('unitPrice', 'named', SKU.filterCoffee), oneCoffee, []],
      [asking('noData'), oneCoffee, []],
      // A comparison: the line that takes the place of the one that was named, and it alone.
      [
        asking('dearest'),
        { lines: sampleWith(line(SKU.tea, { quantity: 4, version: 2 })) },
        ['The line price of tea is six hundred forty rupees, for four boxes.'],
      ],
      [
        asking('mostUnits'),
        { lines: sampleWith(line(SKU.tea, { quantity: 4, version: 2 })) },
        ['Tea. Four boxes are on the register.'],
      ],
    ];
    for (const [question, after, expected] of cases) {
      const b = linked();
      b.tellOpen(question);
      b.wait(500);
      b.change(after);
      b.wait(60_000);
      expect(b.words(), question.ask).toEqual(expected);
    }
    const nine = nineLineView();
    const b = linked({ bill: nine });
    b.tellOpen(asking('line'));
    const soap = nine.lines.map((each) =>
      each.item.sku === 'SOAP' ? { ...each, quantity: 5, linePricePaise: 20_000 } : each,
    );
    b.change({ lines: soap, store: nine.store });
    b.wait(60_000);
    expect(b.words(), 'the seventh line on was not read out yet').toEqual([]);
  });

  describe('[T13] an answer that is worked out from a value and does not say it', () => {
    const asking = (
      ask: OpenQuestion['ask'],
      of: OpenQuestion['of'] = 'all',
      ...skus: readonly string[]
    ): OpenQuestion => ({ ask, of, items: skus.map(keyOf), number: 0 });
    const teas = (quantity: number): LineFacts => line(SKU.tea, { quantity, version: 2 });
    const TEA_PRICE: Question = { field: 'linePrice', lineId: lineIdOf(SKU.tea) };
    const TEA_QUANTITY: Question = { field: 'quantity', lineId: lineIdOf(SKU.tea) };
    const TWO_FOR_320 = 'The line price of tea is three hundred twenty rupees, for two boxes.';
    const TWO_BOXES = 'Tea. Two boxes are on the register.';

    /** The tea is told, there are two of it then, and this is asked before the correction is said. */
    function toldThenAsked(told: Question, question: OpenQuestion): string[] {
      const b = linked({ bill: view({ lines: sampleWith(coffees(5)) }) });
      b.tell(told);
      b.wait(500);
      b.change({ lines: sampleWith(coffees(5), teas(2)) });
      b.wait(200);
      b.tellOpen(question);
      b.wait(60_000);
      return b.words();
    }

    it.each([
      {
        name: 'the highest price',
        told: TEA_PRICE,
        asked: asking('dearest'),
        expected: TWO_FOR_320,
      },
      {
        name: 'the lowest price',
        told: TEA_PRICE,
        asked: asking('cheapest'),
        expected: TWO_FOR_320,
      },
      {
        name: 'a sum',
        told: TEA_PRICE,
        asked: asking('sum', 'named', SKU.coffee, SKU.tea),
        expected: TWO_FOR_320,
      },
      {
        name: 'the largest quantity',
        told: TEA_QUANTITY,
        asked: asking('mostUnits'),
        expected: TWO_BOXES,
      },
      { name: 'a count', told: TEA_QUANTITY, asked: asking('unitCount'), expected: TWO_BOXES },
    ])(
      '[T13] $name leaves the correction of what was said before as it is',
      ({ told, asked, expected }) => {
        expect(toldThenAsked(told, asked)).toEqual([expected]);
      },
    );

    it('[T13] one that names the item and gives its value takes the correction back, as any answer does', () => {
      const b = linked();
      b.tell(TEA_PRICE);
      b.wait(500);
      b.change({ lines: sampleWith(teas(4)) });
      b.wait(200);
      b.tellOpen(asking('dearest'));
      b.wait(60_000);
      expect(b.words()).toEqual([]);
    });

    it.each([
      { first: asking('dearest'), then: asking('cheapest') },
      { first: asking('cheapest'), then: asking('sum', 'named', SKU.coffee, SKU.bread, SKU.tea) },
      { first: asking('unitCount'), then: asking('mostUnits') },
    ])(
      '[T13] $first.ask that turned false is corrected, once, also when $then.ask was asked in between and does not say the value either',
      ({ first, then }) => {
        const b = linked({ bill: view({ lines: sampleWith(coffees(5)) }) });
        b.tellOpen(first);
        b.wait(500);
        b.change({ lines: sampleWith(coffees(5), teas(2)) });
        b.wait(200);
        b.tellOpen(then);
        b.wait(200);
        b.tellOpen(then);
        b.wait(60_000);
        expect(b.words()).toEqual([first.ask === 'unitCount' ? TWO_BOXES : TWO_FOR_320]);
      },
    );

    it('[T13] it is corrected itself when a value under it changes, and a value said before is then told once', () => {
      const b = linked();
      b.tell(TEA_PRICE);
      b.tellOpen(asking('dearest'));
      b.wait(500);
      b.change({ lines: sampleWith(teas(4)) });
      b.wait(60_000);
      expect(b.words()).toEqual([
        'The line price of tea is six hundred forty rupees, for four boxes.',
      ]);
    });
  });

  it('[T13] what an outcome, an alert or an answer has told since is left out, and with nothing left there is no correction', () => {
    const later: readonly (readonly [SpeechPriority, readonly Question[], string[]])[] = [
      ['alert', [COFFEE_QUANTITY], [TOTAL_900]],
      ['outcome', [COFFEE_QUANTITY, TOTAL], []],
      ['answer', [TOTAL], [ONE_PACKET]],
    ];
    for (const [priority, questions, expected] of later) {
      const b = linked();
      b.tell(COFFEE_QUANTITY);
      b.tell(TOTAL);
      b.change({ lines: sampleWith(coffees(1)) });
      b.wait(750);
      for (const question of questions) b.tell(question, priority);
      b.wait(60_000);
      expect(b.words(), `after ${priority}`).toEqual(expected);
    }
  });

  it('[T13] an answer that nothing is so, for every item, needs no correction once an alert has told the item that now is', () => {
    const none: readonly {
      readonly told: Question;
      readonly before: Parameters<typeof view>[0];
      readonly after: Parameters<typeof view>[0];
      readonly alert: Question;
      /** The correction when no alert has told it. */
      readonly correction: string;
    }[] = [
      {
        told: { field: 'repeats' },
        before: { lines: ONE_OF_EACH },
        after: {
          lines: ONE_OF_EACH.map((each) => (each.item.sku === SKU.bread ? breads(2) : each)),
        },
        alert: { field: 'quantity', lineId: lineIdOf(SKU.bread) },
        correction: 'Bread. Two loaves are on the register.',
      },
      {
        told: { field: 'discount' },
        before: { lines: sampleLines() },
        after: { lines: sampleWith(line(SKU.rice, { discountPaise: 4_000, version: 2 })) },
        alert: { field: 'discount', lineId: RICE },
        correction: 'Rice has a discount of forty rupees.',
      },
      {
        told: { field: 'changes' },
        before: { lines: sampleLines() },
        after: {
          lines: sampleWith(coffees(1)),
          changes: [change(line(SKU.coffee, { quantity: 2 }), coffees(1))],
        },
        alert: COFFEE_QUANTITY,
        correction:
          'Here is the latest change. Instant coffee changed from two packets to one packet.',
      },
    ];
    for (const { told, before, after, alert, correction } of none) {
      for (const alerted of [false, true]) {
        const b = linked({ bill: view(before) });
        b.tell(told);
        b.change(after);
        b.wait(750);
        if (alerted) b.tell(alert, 'alert');
        b.wait(60_000);
        expect(b.words(), `${told.field}, ${alerted ? 'alerted' : 'no alert'}`).toEqual(
          alerted ? [] : [correction],
        );
      }
    }
  });

  it('[T13] an item that left the bill is told once, however many answers about it that makes false', () => {
    const discounted = line(SKU.rice, { discountPaise: 4_000 });
    const b = linked({ bill: view({ lines: sampleWith(discounted) }) });
    b.tell({ field: 'discount', lineId: RICE });
    b.tell({ field: 'linePrice', lineId: RICE });
    b.tell({ field: 'quantity', lineId: RICE });
    b.change({ lines: without(SKU.rice), removed: [gone(SKU.rice)] });
    b.wait(60_000);
    expect(b.words()).toEqual(['Rice is no longer on the bill.']);
  });

  it('[T13] a line that tells the new value while the correction waits in the queue takes it back', () => {
    const b = linked();
    b.tell(TOTAL);
    b.holdsAlerts = true;
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(SETTLED_MS + 500);
    expect(b.queued).toHaveLength(1);
    b.tell(TOTAL, 'outcome');
    b.holdsAlerts = false;
    b.release();
    b.wait(60_000);
    expect(b.words()).toEqual([]);
  });

  it('[T13] said again, as by 7, a correction gives the total as it is by then, never the old amount (EC-SPEECH-13)', () => {
    const b = linked();
    b.tell(TOTAL);
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(SETTLED_MS);
    expect(b.words()).toEqual([TOTAL_900]);
    b.wait(60_000);
    b.change({ lines: sampleWith(breads(2)) });
    expect(b.queued[0]?.utterance.render()).toBe(TOTAL_1240);
  });

  it('[T13] a correction names no key, has no coalescing key, and uses nothing of the session but its speech and whether it is paused or over', () => {
    const b = linked();
    for (const question of [TOTAL, COFFEE_QUANTITY, { field: 'repeats' } as const]) {
      b.tell(question);
    }
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(SETTLED_MS);
    b.becomes(UNAVAILABLE.stale);
    b.wait(60_000);
    const words = b.words();
    expect(words).toHaveLength(2);
    for (const each of words) expect(each).not.toMatch(/\b(?:press|key|star|hash)\b|[0-9#*]/i);
    expect(b.queued.map(({ utterance }) => utterance.coalesceKey)).toEqual([undefined, undefined]);
    expect(b.queued.map(({ options }) => options)).toEqual([undefined, { replaces: 'feedLoss' }]);
    expect([...b.used].sort()).toEqual(['ended', 'paused', 'speech']);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * While speech is paused
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a correction while speech is paused', () => {
  it('[T13] is queued as an answer, as the queue says no alert then', () => {
    const b = linked();
    b.tell(TOTAL);
    b.paused = true;
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(60_000);
    expect(b.fresh()).toEqual([{ at: SETTLED_MS, priority: 'answer', words: TOTAL_900 }]);
  });

  it('[T13] paused while it waits as an alert: it is said once, right after the next line', () => {
    const b = linked();
    b.tell(TOTAL);
    b.holdsAlerts = true;
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(SETTLED_MS + 100);
    expect(b.fresh(), 'held').toEqual([]);
    b.paused = true;
    b.tellWords('Speech is paused.');
    b.wait(0);
    expect(b.fresh()).toEqual([{ at: SETTLED_MS + 100, priority: 'answer', words: TOTAL_900 }]);
    b.paused = false;
    b.holdsAlerts = false;
    b.release();
    b.wait(60_000);
    expect(b.fresh(), 'not a second time once speech is on again').toEqual([]);
  });

  it('[T13] said again by 7 once its item has left the bill, a correction of two answers about that item says so once, not once for each', () => {
    const b = linked();
    expect(b.tell({ field: 'quantity', lineId: RICE })).toBe('Rice. One bag is on the register.');
    expect(b.tell({ field: 'discount', lineId: RICE })).toBe(
      'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    );
    // As an answer, which it is while speech is paused, the correction is what 7 says again.
    b.paused = true;
    b.change({ lines: sampleWith(line(SKU.rice, { quantity: 2, version: 2 })) });
    b.wait(100);
    const offered = line(SKU.rice, { quantity: 2, discountPaise: 4_000, version: 3 });
    b.change({ lines: sampleWith(offered) });
    b.wait(60_000);
    expect(b.words()).toEqual([
      'Rice. Two bags are on the register. Rice has a discount of forty rupees.',
    ]);

    const removed = line(SKU.rice, { quantity: 0, version: 4 });
    b.change({ lines: without(SKU.rice), removed: [removed] });
    b.wait(60_000);
    expect(b.queued, 'the removal came after the words, so it has no correction').toHaveLength(1);
    const again = b.queued.map(({ utterance }) => utterance.render());
    expect(again).toEqual(['Rice is no longer on the bill.']);
    const both = b.queued.flatMap(({ utterance }) => utterance.states?.() ?? []);
    expect(both, 'two questions were answered, in the same words').toEqual([
      { field: 'quantity', lineId: RICE },
      { field: 'quantity', lineId: RICE },
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * While no fact can be given
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a value said as the facts are lost', () => {
  const back = (parts: Parameters<typeof view>[0]): BasketFacts => view({ revision: 5, ...parts });

  /** Why no fact can be given, as the test names say it. */
  const LOSSES = [
    ['the source turns stale', 'stale'],
    ['an event is missed', 'gap'],
  ] as const;

  it.each(LOSSES)(
    '[T13] %s as the total is said, and the bill has changed when it is back: one correction after that, however long it took (EC-FRESH-03)',
    (_what, reason) => {
      const b = linked();
      b.tell(TOTAL);
      b.wait(1_000);
      b.becomes(UNAVAILABLE[reason]);
      b.wait(60_000);
      const meanwhile = b.words();
      expect(meanwhile).toEqual(reason === 'stale' ? [NOTICE] : []);
      b.becomes(back({ lines: sampleWith(coffees(1)) }));
      b.wait(60_000);
      expect(b.fresh()).toEqual([corrected(TOTAL_900, 61_000 + SETTLED_MS)]);
    },
  );

  it.each(LOSSES)(
    '[T13] %s and the bill is back unchanged, or the total had been said before: no correction',
    (_what, reason) => {
      for (const [before, lines] of [
        [1_000, sampleLines()],
        [TOTAL_1140_MS + 1, sampleWith(coffees(1))],
      ] as const) {
        const b = linked();
        b.tell(TOTAL);
        b.wait(before);
        b.becomes(UNAVAILABLE[reason]);
        b.wait(5_000);
        b.fresh();
        b.becomes(back({ lines }));
        b.wait(60_000);
        expect(b.fresh(), `lost ${String(before)} ms after the total was sent`).toEqual([]);
      }
    },
  );

  it.each(LOSSES)(
    '[T13] %s as a correction is due: it gives no value then, and is said once the bill is back',
    (_what, reason) => {
      for (const due of [100, SETTLED_MS + 100]) {
        const b = linked();
        b.tell(TOTAL);
        b.holdsAlerts = true;
        b.change({ lines: sampleWith(coffees(1)) });
        b.wait(due);
        b.becomes(UNAVAILABLE[reason]);
        b.holdsAlerts = false;
        b.release();
        b.wait(10_000);
        expect(b.words(), 'no amount meanwhile').toEqual(reason === 'stale' ? [NOTICE] : []);
        b.becomes(back({ lines: sampleWith(breads(2)) }));
        b.wait(60_000);
        expect(b.words(), `due ${String(due)} ms after the change`).toEqual([TOTAL_1240]);
      }
    },
  );

  it('[T13] a bill that cannot be read as the correction is sent gives no words of it', () => {
    const b = linked();
    b.tell(TOTAL);
    b.change({ lines: sampleWith(coffees(1)) });
    // The view is lost with no notice yet, as while the facade still delivers another one.
    b.bill = UNAVAILABLE.gap;
    b.wait(60_000);
    expect(b.words()).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Another bill, and the end of the call
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a second link and the end of the call', () => {
  it('[T13][T01] what was said of one bill is never corrected from another', () => {
    const b = linked();
    b.tell(TOTAL);
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(100);
    b.becomes(UNAVAILABLE.notLinked);
    b.wait(100);
    b.becomes(view({ lines: [line(SKU.tea)], revision: 9 }));
    b.change({ lines: [line(SKU.tea, { quantity: 2 })], revision: 10 });
    b.wait(60_000);
    expect(b.fresh()).toEqual([]);
    expect(b.scheduler.pendingCount()).toBe(0);
  });

  it('[T13][T01] nor when the other bill comes with no word of the first one ending: its revision is lower', () => {
    const b = linked({ bill: view({ lines: sampleLines(), revision: 8 }) });
    b.tell(TOTAL);
    b.wait(100);
    b.becomes(view({ lines: [line(SKU.tea)], revision: 1 }));
    b.wait(60_000);
    expect(b.fresh()).toEqual([]);
  });

  it('[T13] on the second bill a value is corrected as on the first', () => {
    const b = linked();
    b.becomes(UNAVAILABLE.notLinked);
    b.becomes(view({ lines: sampleLines(), revision: 1 }));
    b.tell(TOTAL);
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(60_000);
    expect(b.fresh()).toEqual([corrected(TOTAL_900, SETTLED_MS)]);
  });

  it('[T13] after stop nothing is said and no timer is left, at each point of a correction', () => {
    for (const before of [0, 500, SETTLED_MS + 100]) {
      const b = linked();
      b.tell(TOTAL);
      b.holdsAlerts = true;
      b.change({ lines: sampleWith(coffees(1)) });
      b.wait(before);
      b.record.stop();
      expect(b.scheduler.pendingCount(), `stopped ${String(before)} ms after the change`).toBe(0);
      b.holdsAlerts = false;
      b.release();
      b.becomes(UNAVAILABLE.stale);
      b.becomes(view({ lines: sampleWith(breads(2)), revision: 7 }));
      b.tell(TOTAL);
      b.change({ lines: sampleWith(breads(3)), revision: 8 });
      b.wait(60_000);
      expect(b.words(), `stopped ${String(before)} ms after the change`).toEqual([]);
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * With the bill read aloud
 * ------------------------------------------------------------------------------------------ */

describe('[F03][T05] beside a call that reads every change of the bill by itself', () => {
  const COFFEE_PRICE: Question = { field: 'linePrice', lineId: COFFEE };

  /** The line told last is reported as finished. */
  const finishes = (b: Bench, at = b.ends.length - 1): void => {
    const ended = b.ends[at];
    if (ended === undefined) throw new Error('the record gave back nothing to call for that line');
    ended();
  };

  it('[F03][T05] a line that was reported as finished is corrected no more, though it might still be playing by the estimate', () => {
    const b = linked();
    b.tell(TOTAL);
    b.wait(TOTAL_1140_MS / 2);
    finishes(b);
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(60_000);
    expect(b.fresh()).toEqual([]);
    expect(b.scheduler.pendingCount()).toBe(0);
  });

  it('[T13] a value that turned false while its line still played is corrected, also when the end of the line is reported before the correction is sent', () => {
    const b = linked();
    b.tell(TOTAL);
    b.wait(1_000);
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(100);
    finishes(b);
    b.wait(60_000);
    expect(b.fresh()).toEqual([corrected(TOTAL_900, 1_000 + SETTLED_MS)]);
  });

  it('[F03][T05] one that is true again before its correction was sent is forgotten with the end of its line', () => {
    const b = linked();
    b.tell(TOTAL);
    b.change({ lines: sampleWith(coffees(1)) });
    finishes(b);
    b.wait(100);
    b.change({ lines: sampleLines() });
    b.wait(100);
    b.change({ lines: sampleWith(coffees(3)) });
    b.wait(60_000);
    expect(b.fresh()).toEqual([]);
  });

  it('[T13] the end of a line is the end of every line before it, and of none after it', () => {
    const b = linked();
    b.tell(COFFEE_QUANTITY, 'outcome');
    b.tellWords('A line that states nothing.', 'outcome');
    b.tell(TOTAL, 'outcome');
    finishes(b, 1);
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(60_000);
    expect(b.words(), 'the quantity was over, the total was not').toEqual([TOTAL_900]);
  });

  it.each(['stale', 'gap'] as const)(
    '[T13] a line whose end is reported while no fact can be given (%s) is compared with the bill once it is back, and is over then',
    (reason) => {
      const returning = (lines: ReturnType<typeof sampleLines>): Bench => {
        const b = linked();
        b.tell(TOTAL);
        b.wait(1_000);
        b.becomes(UNAVAILABLE[reason]);
        b.wait(100);
        finishes(b, 0);
        b.fresh();
        b.becomes(view({ revision: 5, lines }));
        return b;
      };
      const changed = returning(sampleWith(coffees(1)));
      changed.wait(60_000);
      expect(changed.words(), 'it may have changed before the end').toEqual([TOTAL_900]);

      const asBefore = returning(sampleLines());
      asBefore.change({ lines: sampleWith(coffees(1)) });
      asBefore.wait(60_000);
      expect(asBefore.words(), 'this change came after the end').toEqual([]);
    },
  );

  it('[T13] a report after the end of the call does nothing', () => {
    const b = linked();
    b.tell(TOTAL);
    b.record.stop();
    expect(() => {
      finishes(b);
    }).not.toThrow();
    b.wait(60_000);
    expect(b.queued).toEqual([]);
  });

  it('[F03][T05] a line of the reading is not corrected: the reading tells the change itself', () => {
    const b = linked();
    b.tell(COFFEE_PRICE, 'reading');
    b.tell(TOTAL, 'reading');
    b.wait(1_000);
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(60_000);
    expect(b.queued).toEqual([]);
  });

  it('[F03][T05] what the reading has told is not told again as the correction of an earlier line, whatever the question of that line was', () => {
    const b = linked();
    b.tell(COFFEE_QUANTITY);
    b.holdsAlerts = true;
    b.change({ lines: sampleWith(coffees(1)) });
    b.wait(SETTLED_MS);
    expect(b.queued, 'the correction waits').toHaveLength(1);
    b.tell(COFFEE_PRICE, 'reading');
    b.holdsAlerts = false;
    b.release();
    b.change({ lines: sampleWith(coffees(3)) });
    b.wait(60_000);
    expect(b.fresh()).toEqual([]);
  });

  it('[T13] what the reading did not tell is corrected beside it', () => {
    const b = linked();
    b.tell(TOTAL);
    b.change({ lines: sampleWith(coffees(1)) });
    b.tell(COFFEE_PRICE, 'reading');
    b.wait(60_000);
    expect(b.words()).toEqual([TOTAL_900]);
  });

  it('[T13] an answer that the caller cut a line of the reading for is over as soon as its own words are', () => {
    for (const [after, expected] of [
      [TOTAL_1140_MS - 1, [TOTAL_900]],
      [TOTAL_1140_MS + 1, []],
    ] as const) {
      const b = linked();
      b.tell({ field: 'discount' }, 'reading');
      b.wait(1_000);
      b.tell(TOTAL);
      b.wait(after);
      b.change({ lines: sampleWith(coffees(1)) });
      b.wait(60_000);
      expect(b.words(), `a change ${String(after)} ms after the answer`).toEqual(expected);
    }
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A part that fails
 * ------------------------------------------------------------------------------------------ */

describe('[T13] a record that fails never fails the call', () => {
  const PARTS: readonly Part[] = [
    'view',
    'answer',
    'feedLoss',
    'clock',
    'schedule',
    'speakingMs',
    'logger',
    'say',
    'cancel',
    'paused',
    'saidView',
  ];

  it.each(PARTS)(
    '[T13][F08] %s throws at every step: nothing is thrown into the call, and the log holds the fixed words alone',
    (part) => {
      const b = linked();
      /** Every step of a call whose total turns out stale, then the loss of the source. */
      const steps: readonly (() => void)[] = [
        () => b.tell(TOTAL),
        () => {
          b.change({ lines: sampleWith(coffees(1)) });
        },
        () => {
          b.holdsAlerts = true;
        },
        () => {
          b.tellWords('Speech is on again.');
        },
        () => {
          b.change({ lines: sampleWith(breads(2)) });
        },
        () => {
          b.becomes(UNAVAILABLE.stale);
        },
        () => {
          b.becomes(view({ lines: sampleWith(breads(3)), revision: 9 }));
        },
        () => {
          b.record.stop();
        },
      ];
      b.broken.add(part);
      for (const step of steps) {
        expect(() => {
          step();
          // The record's own timers run in the call too.
          b.wait(1_000);
        }).not.toThrow();
      }
      // The log itself cannot say that it failed, and a notice that gives no words is the queue's.
      const told = b.capture.records().length;
      if (part === 'logger' || part === 'feedLoss') expect(told).toBe(0);
      else expect(told, 'the failure was reached, and logged').toBeGreaterThan(0);
      for (const record of b.capture.records()) {
        expect(record).toMatchObject({
          event: 'spokenFactsFailed',
          msg: 'the record of spoken facts failed',
        });
      }
      expect(b.capture.lines.join('\n')).not.toMatch(
        /coffee|total|rupee|1,140|notice|thrown|test/i,
      );
    },
  );

  it('[T13] a bill that cannot be compared still has its notice, and a notice that cannot be queued still has its comparison', () => {
    const b = linked();
    b.tell(TOTAL);
    b.broken.add('clock');
    b.becomes(UNAVAILABLE.stale);
    b.wait(0);
    expect(b.words()).toEqual([NOTICE]);

    const other = linked();
    other.tell(TOTAL);
    other.broken.add('say');
    other.becomes(UNAVAILABLE.stale);
    other.broken.clear();
    other.becomes(view({ lines: sampleWith(coffees(1)), revision: 5 }));
    other.wait(60_000);
    expect(other.words()).toEqual([TOTAL_900]);
  });

  it('[T13] a notice that could not be queued is tried again when the loss is told again', () => {
    const b = linked();
    b.broken.add('say');
    b.becomes(UNAVAILABLE.stale);
    b.broken.clear();
    b.becomes(UNAVAILABLE.stale);
    b.wait(0);
    expect(b.words()).toEqual([NOTICE]);
  });
});
