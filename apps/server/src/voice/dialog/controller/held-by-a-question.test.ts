import type { Sku } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { PlaybackTracker, SpeechPriority } from '../../session/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import type { ReadingDialog, ReadingLevel } from '../reading/index.js';
import type { Resolution } from '../types.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  RICE,
  TEA,
  cutIn,
  draftRemoval,
  lineOf,
  offerWithdrawal,
  quietMs,
  sendRemoval,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { about, approve, openRequest, verifyRemoval } from './spoken-facts-support.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * What a whole call says by itself while a question waits for its yes (docs/FEATURES.md, F05 and
 * sections 6.5 and 6.6; docs/TEST_PLAN.md, T05, T06 and T13): an alert, an announcement of the watched
 * line and the correction of a value already said come after the answer, and the first yes counts.
 * The request and the offer are about instant coffee, and the cashier changes another item meanwhile.
 *
 * The sample bill has two packets of instant coffee, and one each of rice, bread and tea; its total is
 * one thousand one hundred forty rupees. A call reads nothing of its bill by itself here, unless the
 * test says so, so that only an alert or a correction can tell a change.
 */

const TWO_LOAVES = 'Two loaves of bread are on the register.';
const TWO_TEAS = 'Two boxes of tea are on the register.';
const DISCOUNT = 'Rice now has a discount of forty rupees.';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_WITH_BREAD = 'Your current total is one thousand two hundred forty rupees.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
const KEPT = 'Your request was not withdrawn and is still open.';
const TIMED_OUT =
  'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.';

/**
 * Longer than an alert and a correction wait for more changes, and so short that the caller's yes
 * still comes before the call asks for a yes or a no because of the silence.
 */
const A_WHILE_MS = 1_200;

/** A line that the socket has taken. */
interface Sent {
  readonly priority: SpeechPriority;
  readonly text: string;
  /** True when a question was waiting for its yes as the line was sent. */
  readonly pending: boolean;
}

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  /** Every line sent, oldest first. */
  readonly lines: readonly Sent[];
}

/** A linked call, whose resolver answers as the test says. With a level, it reads so much by itself. */
async function linked(level?: ReadingLevel): Promise<Call> {
  const resolver = wordsResolver();
  const lines: Sent[] = [];
  let reading: ReadingDialog | undefined;
  let built: ConversationHarness | null = null;
  const h = await staffedCall({
    reads: level !== undefined,
    parts: (real) => {
      ({ reading } = real);
      return { ...real, resolver };
    },
    track: (scripted): PlaybackTracker => ({
      variant: scripted.variant,
      utteranceSent(utterance) {
        const pending = (built?.callSession.gate.pending() ?? null) !== null;
        lines.push({ priority: utterance.priority, text: utterance.text, pending });
        scripted.utteranceSent(utterance);
      },
      observe: (message) => {
        scripted.observe(message);
      },
      answer: (id) => scripted.answer(id),
      onChange: (listener) => scripted.onChange(listener),
      observedShapes: () => scripted.observedShapes(),
    }),
  });
  built = h;
  if (level !== undefined) {
    await h.settle(60_000);
    reading?.setLevel(level, h.view());
    await h.settle(60_000);
  }
  h.fresh();
  return { h, resolver, lines };
}

/** The caller says something that the call understands like this, and the answer is sent. */
async function speak({ h, resolver }: Call, next: Resolution): Promise<void> {
  resolver.next = next;
  await h.utter('Some words of the caller.');
  await h.settle();
  resolver.next = { kind: 'abandoned' };
}

/** The same, with nothing left to say once it is over. */
async function ask(call: Call, next: Resolution): Promise<void> {
  await speak(call, next);
  await call.h.settle(AFTER_MS);
  call.h.fresh();
}

/* ------------------------------------------------------------------------------------------ *
 * What the call has to tell by itself
 * ------------------------------------------------------------------------------------------ */

interface News {
  readonly name: string;
  /** What the caller asked for, or heard, right before the question. */
  readonly before: (call: Call) => Promise<void>;
  /** What the cashier does while the question waits. */
  readonly happens: (call: Call) => void;
  readonly undone: (call: Call) => void;
  readonly says: string;
  /** What the caller asks while the question waits, whose answer tells it. */
  readonly asks: (call: Call) => Resolution;
}

const quantityOf = ({ h }: Call, sku: Sku): Resolution => ({
  kind: 'query',
  question: about('quantity', lineOf(h, sku).lineId),
});

const REPEAT: News = {
  name: 'a repeat alert',
  before: (call) => ask(call, { kind: 'alerts', repeats: true }),
  happens: ({ h }) => h.fakes.register.scan(BREAD),
  undone: ({ h }) => h.fakes.register.setQuantity(BREAD, 1),
  says: TWO_LOAVES,
  asks: (call) => quantityOf(call, BREAD),
};
const DISCOUNTED: News = {
  name: 'a discount alert',
  before: (call) => ask(call, { kind: 'alerts', discounts: true }),
  happens: ({ h }) => h.fakes.register.setDiscount(RICE, 4_000),
  undone: ({ h }) => h.fakes.register.setDiscount(RICE, 0),
  says: DISCOUNT,
  asks: ({ h }) => ({ kind: 'query', question: about('discount', lineOf(h, RICE).lineId) }),
};
const WATCHED: News = {
  name: 'an announcement of the watched line',
  before: (call) => ask(call, { kind: 'watch', lineId: lineOf(call.h, TEA).lineId }),
  happens: ({ h }) => h.fakes.register.setQuantity(TEA, 2),
  undone: ({ h }) => h.fakes.register.setQuantity(TEA, 1),
  says: TWO_TEAS,
  asks: (call) => quantityOf(call, TEA),
};
const CORRECTED: News = {
  name: 'the correction of a total that was just said',
  before: async ({ h }) => {
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([TOTAL]);
  },
  happens: ({ h }) => h.fakes.register.scan(BREAD),
  undone: ({ h }) => h.fakes.register.setQuantity(BREAD, 1),
  says: TOTAL_WITH_BREAD,
  asks: () => ({ kind: 'query', question: { field: 'total' } }),
};
const ALL_NEWS = [REPEAT, DISCOUNTED, WATCHED, CORRECTED];

/* ------------------------------------------------------------------------------------------ *
 * What waits for a yes
 * ------------------------------------------------------------------------------------------ */

interface Waits {
  readonly question: string;
  /** What comes before the news is arranged. */
  readonly first: (h: ConversationHarness) => Promise<unknown>;
  /** Brings the call to the question, which is sent. */
  readonly open: (h: ConversationHarness) => Promise<unknown>;
  /** The step that a yes takes, once. */
  readonly step: string;
  /** What the call says to a no. */
  readonly refused: string;
}

const DRAFT: Waits = {
  question: 'a request',
  first: () => Promise.resolve(),
  open: draftRemoval,
  step: 'facade request.submit',
  refused: CANCELLED,
};
const OFFER: Waits = {
  question: 'an offer to withdraw',
  first: sendRemoval,
  open: offerWithdrawal,
  step: 'facade request.withdraw',
  refused: KEPT,
};

const CASES = ALL_NEWS.flatMap((news) => [DRAFT, OFFER].map((waits) => ({ ...news, waits })));

/** A call with the question sent, and the news not happened yet. */
async function opened(
  { before, waits }: Pick<(typeof CASES)[number], 'before' | 'waits'>,
  level?: ReadingLevel,
): Promise<Call> {
  const call = await linked(level);
  await waits.first(call.h);
  await before(call);
  await waits.open(call.h);
  return call;
}

/** How often the call has sent a request, or withdrawn one. */
const taken = ({ h }: Call, { step }: Waits): number =>
  h.trace.filter((entry) => entry === step).length;

/** The request as the caller is told of it. */
const statusNow = ({ h }: Call): string =>
  requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());

describe('[T05][T06] something happens while a question waits, and the caller says yes', () => {
  it.each(CASES)(
    '[T05][T06][F05] $name while $waits.question is read or waits for its answer: nothing is said before the yes, the first yes counts, and it is told after that',
    async ({ waits, ...news }) => {
      for (const { spoken, whileRead } of [
        { spoken: true, whileRead: true },
        { spoken: true, whileRead: false },
        { spoken: false, whileRead: true },
        { spoken: false, whileRead: false },
      ]) {
        const call = await opened({ ...news, waits });
        const { h } = call;
        const takenBefore = taken(call, waits);
        if (whileRead) news.happens(call);
        await h.settle(1_000);
        await h.armReadback();
        if (!whileRead) news.happens(call);
        await h.settle(A_WHILE_MS);
        expect(h.fresh(), 'between the question and its yes').toEqual([]);

        if (spoken) await h.utter('Yes.');
        else h.press('1');
        await h.settle();
        expect(h.callSession.gate.pending()).toBeNull();
        expect(taken(call, waits) - takenBefore, 'sent or withdrawn').toBe(1);
        await h.settle(quietMs(h));
        expect(h.fresh()).toEqual([statusNow(call), news.says]);
        await h.settle(A_WHILE_MS);
        expect(h.fresh(), 'told once').toEqual([]);
        expect(taken(call, waits) - takenBefore).toBe(1);
      }
    },
  );
});

describe('[T05][T06] something happens while a question waits, and it ends without a yes', () => {
  interface Ending {
    readonly how: string;
    readonly end: (h: ConversationHarness) => Promise<unknown>;
    readonly says: (waits: Waits, h: ConversationHarness) => string;
  }
  const ENDINGS: readonly Ending[] = [
    {
      how: 'a 2',
      end: (h) => {
        h.press('2');
        return h.settle();
      },
      says: ({ refused }) => refused,
    },
    { how: 'a spoken no', end: (h) => h.utter('No.'), says: ({ refused }) => refused },
  ];

  it.each(CASES.flatMap((one) => ENDINGS.map((ending) => ({ ...one, ending }))))(
    '[T05][T06][F05] $name and $waits.question that ends by $ending.how: told once, after what the call says to that',
    async ({ waits, ending, ...news }) => {
      const call = await opened({ ...news, waits });
      const { h } = call;
      const takenBefore = taken(call, waits);
      news.happens(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await ending.end(h);
      await h.settle(quietMs(h));
      expect(h.fresh()).toEqual([ending.says(waits, h), news.says]);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      expect(taken(call, waits)).toBe(takenBefore);
    },
  );

  it.each(ALL_NEWS)(
    '[T05][T06][F05] $name and a request that nobody answers: nothing of it until the time is over, and once after that is said',
    async (news) => {
      const call = await opened({ ...news, waits: DRAFT });
      const { h, lines } = call;
      const from = lines.length;
      news.happens(call);
      await h.settle(60_000);
      const since = lines.slice(from);
      expect(since.filter(({ pending }) => pending).map(({ text }) => text)).not.toContain(
        news.says,
      );
      expect(since.filter(({ pending }) => !pending).map(({ text }) => text)).toEqual([
        TIMED_OUT,
        news.says,
      ]);
    },
  );

  it.each(ALL_NEWS)(
    '[T05][T06][F05] $name and a request whose own line the cashier changes: the question is over at once, that is said, and then the news',
    async (news) => {
      // Asked for in words: the keypad menu says how many of the item there are, which the change would
      // make false as well.
      const call = await linked();
      const { h } = call;
      await news.before(call);
      await speak(call, {
        kind: 'change',
        change: { lineId: lineOf(h, COFFEE).lineId, proposal: { kind: 'remove' } },
      });
      expect(h.fresh()).toEqual([expect.stringMatching(/^Instant coffee.*remove this item/u)]);
      news.happens(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      h.fakes.register.setQuantity(COFFEE, 1);
      expect(h.callSession.gate.pending()).toBeNull();
      await h.settle();
      const [first, ...rest] = h.fresh();
      expect(first).toMatch(/Nothing was sent/u);
      await h.settle(A_WHILE_MS);
      const after = [...rest, ...h.fresh()];
      // The total that was said is corrected by the bill as it is now, without one of the coffees.
      const now = news === CORRECTED ? 'Your current total is one thousand rupees.' : news.says;
      expect(after).toEqual([now]);
      expect(taken(call, DRAFT)).toBe(0);
    },
  );

  it.each(ALL_NEWS)(
    '[T05][T06][F05] $name and a request that another one replaces: it waits for the answer to that one',
    async (news) => {
      const call = await opened({ ...news, waits: DRAFT });
      const { h } = call;
      news.happens(call);
      await h.settle(A_WHILE_MS);
      await speak(call, {
        kind: 'change',
        change: { lineId: lineOf(h, RICE).lineId, proposal: { kind: 'remove' } },
      });
      await h.settle(quietMs(h));
      expect(h.fresh()).toEqual([
        'Your request for instant coffee was cancelled. Nothing was sent.',
        expect.stringMatching(/^Rice.*remove this item from the bill\?/u),
      ]);
      await h.armReadback();
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.utter('Yes.');
      await h.settle(quietMs(h));
      expect(h.fresh()).toEqual([statusNow(call), news.says]);
      expect(taken(call, DRAFT)).toBe(1);
      expect(openRequest(h).lineId).toBe(lineOf(h, RICE).lineId);
    },
  );
});

describe('[T05][T06][T13] what the caller knows by the time a question is answered', () => {
  it.each(CASES)(
    '[T05][T06][F05] $name, and the caller asks for that before answering $waits.question: the answer tells it, and nothing else does',
    async ({ waits, ...news }) => {
      const call = await opened({ ...news, waits });
      const { h, lines } = call;
      const takenBefore = taken(call, waits);
      news.happens(call);
      await h.armReadback();
      await h.settle(A_WHILE_MS);
      const from = lines.length;
      await speak(call, news.asks(call));
      await h.settle(quietMs(h));
      await h.armReadback();
      await h.utter('Yes.');
      await h.settle(AFTER_MS);
      const since = lines.slice(from);
      expect(taken(call, waits) - takenBefore).toBe(1);
      expect(since.filter(({ priority }) => priority === 'alert')).toEqual([]);
      expect(since.filter(({ pending }) => !pending).map(({ text }) => text)).toEqual([
        statusNow(call),
      ]);
      // The answer, and the question read again after it.
      expect(since.filter(({ pending }) => pending)).toHaveLength(2);
    },
  );

  it.each(CASES)(
    '[T05][T06][F05] $name, and the cashier takes it back before $waits.question is answered: nothing is said of it',
    async ({ waits, ...news }) => {
      const call = await opened({ ...news, waits });
      const { h } = call;
      news.happens(call);
      await h.settle(A_WHILE_MS);
      news.undone(call);
      await h.armReadback();
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.utter('Yes.');
      await h.settle(AFTER_MS);
      expect(h.fresh()).toEqual([statusNow(call)]);
      const empty = h.capture.records().filter(({ event }) => event === 'speechRenderEmpty');
      expect(empty).toEqual([]);
    },
  );

  it('[T05][T13][F06] the cashier declines the request while the offer to withdraw it waits: the outcome, which gives no total, and what became of the offer are said first, and then the total is corrected', async () => {
    const call = await opened({ ...CORRECTED, waits: OFFER });
    const { h } = call;
    CORRECTED.happens(call);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([]);
    const request = openRequest(h);
    h.fakes.requests.update(request.requestId, {
      status: 'DECLINED',
      decision: 'declined',
      timestamps: { ...request.timestamps, updatedAt: h.scheduler.now() },
    });
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([
      'The cashier declined your request for instant coffee. Two packets are on the register.',
      'The status of your request changed, so it was not withdrawn. You can ask for its status.',
      TOTAL_WITH_BREAD,
    ]);
  });

  it('[T05][T13][F06] the request is carried out while the offer waits: its outcome gives the total as it is, and the total said before is not corrected as well', async () => {
    const call = await opened({ ...CORRECTED, waits: OFFER });
    const { h } = call;
    CORRECTED.happens(call);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([]);
    approve(h);
    h.fakes.register.setQuantity(COFFEE, 0);
    verifyRemoval(h);
    await h.settle(AFTER_MS);
    const said = h.fresh();
    expect(said[0]).toBe(
      'Instant coffee is no longer on your bill. Your current total is seven hundred sixty rupees.',
    );
    expect(said.slice(1).filter((text) => /total/u.test(text))).toEqual([]);
  });
});

describe('[T05][T06][T12] a question with speech paused', () => {
  /** A call with a request sent, speech paused, the total just said and the offer being read. */
  async function pausedWithOffer(): Promise<Call> {
    const call = await linked();
    const { h } = call;
    await sendRemoval(h);
    h.press('*');
    await h.settle();
    h.fresh();
    await CORRECTED.before(call);
    await offerWithdrawal(h);
    return call;
  }

  it('[T05][T06][T12] the total that was just said changes: it waits though it is queued as an answer, 1 withdraws the request once, and the total comes after that', async () => {
    const call = await pausedWithOffer();
    const { h } = call;
    CORRECTED.happens(call);
    await h.armReadback();
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([]);
    const queued = h.queued.findLast(({ corrects }) => corrects === true);
    expect(queued?.priority, 'queued as an answer').toBe('answer');
    h.press('1');
    await h.settle();
    expect(taken(call, OFFER)).toBe(1);
    expect(h.fresh()).toEqual([statusNow(call), TOTAL_WITH_BREAD]);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([]);
  });

  it('[T05][T06][T12] it holds up neither the offer that is read again after a cut, nor what is said to a key or as speech is on again; an answer that gives the total leaves nothing to say', async () => {
    const call = await pausedWithOffer();
    const { h } = call;
    const offer = h.callSession.gate.pending();
    CORRECTED.happens(call);
    await h.settle(A_WHILE_MS);
    expect(await cutIn(h), 'read again').toEqual([
      expect.stringMatching(/^Do you want to withdraw your request/u),
    ]);
    h.press('1');
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([
      'That key came too early, so it did not count. Your request was not withdrawn.',
    ]);
    h.press('*');
    await h.settle(A_WHILE_MS);
    const resumed = h.fresh();
    expect(resumed[0]).toBe(SPEECH_RESUMED);
    expect(resumed).not.toContain(TOTAL_WITH_BREAD);
    expect(h.callSession.gate.pending()?.id, 'the offer still waits').toBe(offer?.id);

    await speak(call, CORRECTED.asks(call));
    await h.settle(quietMs(h));
    expect(h.fresh()).toEqual([
      TOTAL_WITH_BREAD,
      expect.stringMatching(/^Do you want to withdraw your request/u),
    ]);
    await h.utter('No.');
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([KEPT]);
    expect(taken(call, OFFER)).toBe(0);
  });

  it('[T05][T06][T12] star pauses speech with a question open and a correction waiting: the question is over, the pause is said, and then the total', async () => {
    const call = await opened({ ...CORRECTED, waits: DRAFT });
    const { h } = call;
    CORRECTED.happens(call);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([]);
    h.press('*');
    await h.settle(A_WHILE_MS);
    expect(h.callSession.gate.pending()).toBeNull();
    const said = h.fresh();
    expect(said.at(-1)).toBe(TOTAL_WITH_BREAD);
    expect(said.filter((text) => text === TOTAL_WITH_BREAD)).toHaveLength(1);
    expect(said).toContain(SPEECH_PAUSED);
    expect(taken(call, DRAFT)).toBe(0);
  });

  it('[T05][T06][F03] and an alert waits for speech to be on again', async () => {
    const call = await opened({ ...REPEAT, waits: DRAFT });
    const { h } = call;
    REPEAT.happens(call);
    await h.settle(A_WHILE_MS);
    h.press('*');
    await h.settle(60_000);
    expect(h.fresh()).not.toContain(TWO_LOAVES);
    h.press('*');
    await h.settle(A_WHILE_MS);
    expect(h.fresh().at(-1)).toBe(TWO_LOAVES);
  });
});

describe('[T05][T06][F03] a question in a call that reads its bill', () => {
  it.each(['items', 'totals', 'nothing'] as const)(
    '[T05][T06][T13][F03] with %s read, the price of the tea was just said and a second one is scanned: the yes counts, and the new quantity and price are told once, after it',
    async (level) => {
      const call = await linked(level);
      const { h, lines } = call;
      const { lineId } = lineOf(h, TEA);
      await speak(call, { kind: 'query', question: about('linePrice', lineId) });
      expect(h.fresh().at(-1)).toMatch(/one hundred sixty rupees/u);
      await speak(call, {
        kind: 'change',
        change: { lineId: lineOf(h, BREAD).lineId, proposal: { kind: 'remove' } },
      });
      expect(h.fresh()).toEqual([expect.stringMatching(/^Bread.*remove this item/u)]);
      h.fakes.register.scan(TEA);
      await h.armReadback();
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      const from = lines.length;
      await h.utter('Yes.');
      await h.settle(60_000);
      expect(taken(call, DRAFT)).toBe(1);
      const since = lines.slice(from);
      expect(since.some(({ pending }) => pending)).toBe(false);
      const aboutTea = since.filter(({ text }) => /tea/iu.test(text));
      expect(aboutTea.map(({ text }) => text)).toEqual([
        'The line price of tea is three hundred twenty rupees, for two boxes.',
      ]);
      expect(since.indexOf(aboutTea[0] as Sent)).toBeGreaterThan(0);
    },
  );

  it.each(['totals', 'nothing'] as const)(
    '[T05][T06][F03] with %s read, an alert waits for the answer as it does in a call without a reading',
    async (level) => {
      const call = await opened({ ...REPEAT, waits: DRAFT }, level);
      const { h, lines } = call;
      const from = lines.length;
      REPEAT.happens(call);
      await h.armReadback();
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.utter('Yes.');
      await h.settle(60_000);
      expect(taken(call, DRAFT)).toBe(1);
      const since = lines.slice(from).map(({ text }) => text);
      expect(since.filter((text) => text === TWO_LOAVES)).toHaveLength(1);
      expect(since.indexOf(TWO_LOAVES)).toBe(1);
      expect(since.filter((text) => text === TOTAL_WITH_BREAD)).toHaveLength(
        level === 'totals' ? 1 : 0,
      );
    },
  );
});
