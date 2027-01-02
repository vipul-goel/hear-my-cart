import { VersionSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { PlaybackTracker, SpeechPriority } from '../../session/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { SPEECH_PAUSED } from '../pause/words.js';
import type { ReadingDialog, ReadingLevel } from '../reading/index.js';
import type { Resolution } from '../types.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  RICE,
  TEA,
  draftRemoval,
  lineOf,
  offerWithdrawal,
  quietMs,
  sendRemoval,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { approve, openRequest, platformError, verifyRemoval } from './spoken-facts-support.js';
import { soloCall, staffedCall, type ConversationHarness } from './test-support.js';

/*
 * What the call says by itself as the cashier marks the basket ready, and as a ready basket is edited,
 * while a question waits for its yes, in whole calls (docs/FEATURES.md, F01, F03, F05, F06 and sections
 * 6.5 and 6.6; docs/TEST_PLAN.md, T01, T04, T05, T06 and T13). Neither comes between the question and
 * its yes. Each is said after what the call says to the end of the question, once, as the bill is then,
 * and the two questions that the call then has asked never take each other's yes.
 *
 * The sample bill has two packets of instant coffee, and one each of rice, bread and tea: five units,
 * for one thousand one hundred forty rupees. A call reads nothing of its bill by itself here, unless
 * the test says so.
 */

const READY = 'Your basket is marked ready for checkout.';
const NO_LONGER =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';
const FIVE_UNITS = 'Four different items are on your bill, five units in all.';
const SIX_UNITS = 'Four different items are on your bill, six units in all.';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const WITH_BREAD = 'Your current total is one thousand two hundred forty rupees.';
const WITHOUT_TEA = 'Your current total is nine hundred eighty rupees.';
const BREAD_WITHOUT_TEA = 'Your current total is one thousand eighty rupees.';
const AGAIN = 'Say repeat to hear it again.';
const BY_KEY_7 = 'Press 7 to hear it again.';
const EVERY_ITEM = 'Shall I read every item?';
const TWO_LOAVES = 'Two loaves of bread are on the register.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
const KEPT = 'Your request was not withdrawn and is still open.';
const REQUEST_CHANGED =
  'The status of your request changed, so it was not withdrawn. You can ask for its status.';
const TIMED_OUT =
  'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.';

/** Longer than a line waits for more changes, and shorter than the call waits for an answer. */
const A_WHILE_MS = 1_200;

/** Long enough for everything that a call has to say by itself. */
const ALL_SAID_MS = 60_000;

const LEVELS = ['items', 'totals', 'nothing'] as const;

/* ------------------------------------------------------------------------------------------ *
 * A call
 * ------------------------------------------------------------------------------------------ */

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

/**
 * A linked call, whose resolver answers as the test says. With a level, it reads so much by itself, and
 * has read what it had to. `start` is a staffed call unless the test says otherwise.
 */
async function linked(level?: ReadingLevel, start = staffedCall): Promise<Call> {
  const resolver = wordsResolver();
  const lines: Sent[] = [];
  let reading: ReadingDialog | undefined;
  let built: ConversationHarness | null = null;
  const h = await start({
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
    await h.settle(ALL_SAID_MS);
    reading?.setLevel(level, h.view());
    await h.settle(ALL_SAID_MS);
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

/** Repeat alerts are on, and what was said for that is over. */
async function repeatsOn(call: Call): Promise<void> {
  await speak(call, { kind: 'alerts', repeats: true });
  await call.h.settle(AFTER_MS);
  call.h.fresh();
}

/** The caller asks the cashier in words to take this item off: its question is sent. */
async function askRemoval(call: Call, sku: typeof RICE): Promise<void> {
  await speak(call, {
    kind: 'change',
    change: { lineId: lineOf(call.h, sku).lineId, proposal: { kind: 'remove' } },
  });
}

/** Every request sent or withdrawn so far. */
const steps = ({ h }: Call): string[] =>
  h.trace.filter((entry) => /^facade request\.(submit|withdraw)$/u.test(entry));

/** The request as the caller is told of it. */
const statusNow = ({ h }: Call): string =>
  requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());

/* ------------------------------------------------------------------------------------------ *
 * The cashier
 * ------------------------------------------------------------------------------------------ */

const marksReady = ({ h }: Call): void => {
  h.fakes.register.setState('READY');
  h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
};

/** The cashier edits the basket that is marked ready, which makes it an open one again. */
const edits = ({ h }: Call, edit: (register: typeof h.fakes.register) => void): void => {
  h.fakes.register.setState('SCANNING');
  edit(h.fakes.register);
  h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
};

const withoutTea = (call: Call): void => {
  edits(call, (register) => register.setQuantity(TEA, 0));
};

/** The caller has heard the basket marked ready before the question. */
async function heardReady(call: Call): Promise<void> {
  marksReady(call);
  await call.h.settle(ALL_SAID_MS);
  call.h.fresh();
}

/* ------------------------------------------------------------------------------------------ *
 * What the call says by itself, and the questions
 * ------------------------------------------------------------------------------------------ */

interface News {
  readonly what: string;
  /** What the caller has heard before the question. */
  readonly before: (call: Call) => Promise<void>;
  /** What the cashier does while the question waits. */
  readonly happens: (call: Call) => void;
  readonly says: string;
  /** The same in a call that reads its bill. */
  readonly saysReading: string;
}

const MARKED_READY: News = {
  what: 'the review total, as the cashier marks the basket ready',
  before: () => Promise.resolve(),
  happens: marksReady,
  says: `${READY} ${TOTAL} ${AGAIN}`,
  saysReading: `${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`,
};
const EDITED_AFTER_READY: News = {
  what: 'that the review total no longer stands, as a basket marked ready is edited',
  before: heardReady,
  happens: withoutTea,
  says: `${NO_LONGER} ${WITHOUT_TEA}`,
  saysReading: `${NO_LONGER} ${WITHOUT_TEA}`,
};
const BOTH = [MARKED_READY, EDITED_AFTER_READY];

interface Waits {
  readonly question: string;
  readonly first: (h: ConversationHarness) => Promise<unknown>;
  /** Brings the call to the question, which is sent. */
  readonly open: (h: ConversationHarness) => Promise<unknown>;
  /** What the call says to a no. */
  readonly refused: string;
}

const DRAFT: Waits = {
  question: 'a request',
  first: () => Promise.resolve(),
  open: draftRemoval,
  refused: CANCELLED,
};
const OFFER: Waits = {
  question: 'an offer to withdraw',
  first: sendRemoval,
  open: offerWithdrawal,
  refused: KEPT,
};
const QUESTIONS = [DRAFT, OFFER];

const CASES = BOTH.flatMap((news) => QUESTIONS.map((waits) => ({ ...news, waits })));

/** A call with the question heard to its end, and the news not happened yet. */
async function asked(
  { before, waits }: Pick<(typeof CASES)[number], 'before' | 'waits'>,
  level?: ReadingLevel,
): Promise<Call> {
  const call = await linked(level);
  await waits.first(call.h);
  await call.h.settle(level === undefined ? 0 : ALL_SAID_MS);
  call.h.fresh();
  await before(call);
  await waits.open(call.h);
  await call.h.armReadback();
  return call;
}

describe('[T06] the basket is marked ready, or edited after that, while a request waits for its yes', () => {
  it.each([
    { ...MARKED_READY, says: `${READY} ${WITH_BREAD} ${AGAIN}` },
    { ...EDITED_AFTER_READY, says: `${NO_LONGER} ${BREAD_WITHOUT_TEA}` },
  ])(
    '[T06][F05] $what, while a request waits: nothing is said before the yes, as an alert waits too; the first yes counts, once; then what came of it, this line, and the alert',
    async ({ says, ...news }) => {
      const call = await linked();
      const { h } = call;
      await repeatsOn(call);
      await news.before(call);
      await draftRemoval(h);
      await h.armReadback();
      h.fakes.register.scan(BREAD);
      news.happens(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh(), 'between the question and the yes').toEqual([]);
      expect(h.callSession.gate.pending()).not.toBeNull();
      expect(steps(call)).toHaveLength(0);

      await h.utter('Yes.');
      await h.settle(AFTER_MS);
      expect(steps(call)).toEqual(['facade request.submit']);
      expect(h.fresh()).toEqual([statusNow(call), says, TWO_LOAVES]);
    },
  );

  it.each(
    [
      { ...MARKED_READY, saysReading: `${READY} ${SIX_UNITS} ${WITH_BREAD} ${EVERY_ITEM}` },
      { ...EDITED_AFTER_READY, saysReading: `${NO_LONGER} ${BREAD_WITHOUT_TEA}` },
    ].flatMap((news) => LEVELS.map((level) => ({ ...news, level }))),
  )(
    '[T06][F05][F03] in a call with $level read, $what, while a request waits: nothing is said before the yes, which counts, once; then what came of it, this line, and what the scan brings, once each',
    async ({ saysReading, level, ...news }) => {
      const call = await linked(level);
      const { h } = call;
      await repeatsOn(call);
      await news.before(call);
      await draftRemoval(h);
      await h.armReadback();
      h.fakes.register.scan(BREAD);
      news.happens(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh(), 'between the question and the yes').toEqual([]);

      await h.utter('Yes.');
      await h.settle(ALL_SAID_MS);
      expect(steps(call)).toEqual(['facade request.submit']);
      const after = h.fresh();
      expect(after.slice(0, 2)).toEqual([statusNow(call), saysReading]);
      expect(after.slice(2).filter((text) => /bread/iu.test(text))).toHaveLength(1);
      expect(after.filter((text) => /marked ready/u.test(text))).toHaveLength(1);
    },
  );
});

describe('[T06] the question is answered with a yes', () => {
  it.each(
    CASES.flatMap((one) =>
      [
        { by: 'a spoken yes', spoken: true },
        { by: '1', spoken: false },
      ].map((answer) => ({ ...one, ...answer })),
    ),
  )(
    '[T06][F05] $what, while $waits.question waits, and $by: it counts at once and once; then what came of it, and this line, once',
    async ({ waits, spoken, says, ...news }) => {
      const call = await asked({ ...news, waits });
      const { h } = call;
      const before = steps(call).length;
      news.happens(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      if (spoken) await h.utter('Yes.');
      else h.press('1');
      await h.settle(AFTER_MS);
      expect(h.callSession.gate.pending()).toBeNull();
      expect(steps(call)).toHaveLength(before + 1);
      expect(h.fresh()).toEqual([statusNow(call), says]);
      await h.settle(ALL_SAID_MS);
      expect(h.fresh(), 'said once').toEqual([]);
      expect(steps(call)).toHaveLength(before + 1);
    },
  );

  it.each(CASES)(
    '[T06][F05] $what, while $waits.question is still being read: that reading is not cut short or said again, and the yes to it counts',
    async ({ waits, says, ...news }) => {
      const call = await linked();
      const { h } = call;
      await waits.first(h);
      await news.before(call);
      await waits.open(h);
      const before = steps(call).length;
      news.happens(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.armReadback();
      await h.utter('Yes.');
      await h.settle(AFTER_MS);
      expect(steps(call)).toHaveLength(before + 1);
      expect(h.fresh()).toEqual([statusNow(call), says]);
    },
  );
});

describe('[T06] the question ends without a yes', () => {
  it.each(
    CASES.flatMap((one) => [
      { ...one, how: 'a 2', end: (h: ConversationHarness) => Promise.resolve(h.press('2')) },
      { ...one, how: 'a spoken no', end: (h: ConversationHarness) => h.utter('No.') },
    ]),
  )(
    '[T06][F05] $what, and $waits.question that ends by $how: said once, right after what the call says to that',
    async ({ waits, end, says, ...news }) => {
      const call = await asked({ ...news, waits });
      const { h } = call;
      const before = steps(call).length;
      news.happens(call);
      await h.settle(A_WHILE_MS);
      await end(h);
      await h.settle(AFTER_MS);
      expect(h.fresh()).toEqual([waits.refused, says]);
      await h.settle(ALL_SAID_MS);
      expect(h.fresh()).toEqual([]);
      expect(steps(call)).toHaveLength(before);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what, and a request that nobody answers: nothing of it until the time is over, and once after that is said',
    async ({ says, ...news }) => {
      const call = await asked({ ...news, waits: DRAFT });
      const { h, lines } = call;
      const from = lines.length;
      news.happens(call);
      await h.settle(ALL_SAID_MS);
      const since = lines.slice(from);
      expect(since.filter(({ pending }) => pending).map(({ text }) => text)).not.toContain(says);
      expect(since.filter(({ pending }) => !pending).map(({ text }) => text)).toEqual([
        TIMED_OUT,
        says,
      ]);
    },
  );

  it.each(BOTH)(
    '[T06][F05] $what, and a request that another one replaces: it waits for the answer to that one',
    async ({ says, ...news }) => {
      const call = await asked({ ...news, waits: DRAFT });
      const { h } = call;
      news.happens(call);
      await h.settle(A_WHILE_MS);
      await askRemoval(call, RICE);
      await h.settle(quietMs(h));
      expect(h.fresh()).toEqual([
        'Your request for instant coffee was cancelled. Nothing was sent.',
        expect.stringMatching(/^Rice.*remove this item from the bill\?/u),
      ]);
      await h.armReadback();
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.utter('Yes.');
      await h.settle(AFTER_MS);
      expect(h.fresh()).toEqual([statusNow(call), says]);
      expect(steps(call)).toHaveLength(1);
      expect(openRequest(h).lineId).toBe(lineOf(h, RICE).lineId);
    },
  );

  it('[T06][F05] the basket was marked ready and edited, and then the cashier changes the very item of the request: the question is over at once, that is said, and then this line, with the bill as it is', async () => {
    const call = await linked();
    const { h } = call;
    await heardReady(call);
    await askRemoval(call, COFFEE);
    await h.armReadback();
    h.fresh();
    withoutTea(call);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([]);
    h.fakes.register.setQuantity(COFFEE, 1);
    expect(h.callSession.gate.pending()).toBeNull();
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([
      expect.stringMatching(/Nothing was sent/u),
      `${NO_LONGER} Your current total is seven hundred forty rupees.`,
    ]);
    expect(steps(call)).toEqual([]);
  });

  it('[T06][F05] the basket is marked ready, and then the cashier changes the very item of the request, which ends both: nothing is said of a basket that is not ready any more', async () => {
    const call = await linked();
    const { h } = call;
    await askRemoval(call, COFFEE);
    await h.armReadback();
    h.fresh();
    marksReady(call);
    await h.settle(A_WHILE_MS);
    edits(call, (register) => register.setQuantity(COFFEE, 1));
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([expect.stringMatching(/Nothing was sent/u)]);
  });
});

describe('[T01][T05] what is said of the bill once the question is over', () => {
  it.each(QUESTIONS)(
    '[T01][T05][F05] the basket is marked ready while $question waits, and edited again before the answer: neither is said, as the caller never heard that it was ready',
    async (waits) => {
      const call = await asked({ ...MARKED_READY, waits });
      const { h } = call;
      marksReady(call);
      await h.settle();
      withoutTea(call);
      await h.settle(A_WHILE_MS);
      await h.utter('Yes.');
      await h.settle(ALL_SAID_MS);
      expect(h.fresh()).toEqual([statusNow(call)]);
      expect(h.capture.records().filter(({ event }) => event === 'speechRenderEmpty')).toEqual([]);
    },
  );

  it.each(LEVELS)(
    '[T01][T05][F03][F05] the same in a call with %s read: the change of the item is told once, as on any bill, and nothing of Ready',
    async (level) => {
      const call = await asked({ ...MARKED_READY, waits: DRAFT }, level);
      const { h } = call;
      marksReady(call);
      await h.settle();
      withoutTea(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.utter('Yes.');
      await h.settle(ALL_SAID_MS);
      const said = h.fresh();
      expect(said[0]).toBe(statusNow(call));
      expect(said.filter((text) => /ready/iu.test(text))).toEqual([]);
      expect(said.filter((text) => /\btea\b/iu.test(text))).toHaveLength(level === 'items' ? 1 : 0);
      expect(said.filter((text) => text.includes(WITHOUT_TEA))).toHaveLength(
        level === 'nothing' ? 0 : 1,
      );
    },
  );

  it.each(QUESTIONS)(
    '[T01][T05][F05] the basket is marked ready, edited and marked ready again while $question waits: one line at Ready, for the bill as it is',
    async (waits) => {
      const call = await asked({ ...MARKED_READY, waits }, 'nothing');
      const { h } = call;
      marksReady(call);
      await h.settle();
      edits(call, (register) => register.scan(BREAD));
      marksReady(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.utter('Yes.');
      await h.settle(ALL_SAID_MS);
      expect(h.fresh()).toEqual([
        statusNow(call),
        `${READY} ${SIX_UNITS} ${WITH_BREAD} ${EVERY_ITEM}`,
      ]);
    },
  );

  it.each(QUESTIONS)(
    '[T01][T05][F05] the caller has heard the review total; the basket is edited and marked ready again while $question waits: that the earlier total no longer stands, with no total of its own, and one line at Ready with the new one',
    async (waits) => {
      const call = await asked({ ...EDITED_AFTER_READY, waits });
      const { h } = call;
      withoutTea(call);
      await h.settle();
      marksReady(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.utter('Yes.');
      await h.settle(ALL_SAID_MS);
      expect(h.fresh()).toEqual([statusNow(call), NO_LONGER, `${READY} ${WITHOUT_TEA} ${AGAIN}`]);
    },
  );

  it('[T01][T05][F05] the same, and the total is again the one that the caller heard: it still stands, so that it does not is never said', async () => {
    const call = await asked({ ...EDITED_AFTER_READY, waits: DRAFT });
    const { h } = call;
    edits(call, (register) => register.scan(BREAD));
    await h.settle();
    h.fakes.register.setQuantity(BREAD, 1);
    marksReady(call);
    await h.settle(A_WHILE_MS);
    await h.utter('Yes.');
    await h.settle(ALL_SAID_MS);
    expect(h.fresh()).toEqual([statusNow(call), `${READY} ${TOTAL} ${AGAIN}`]);
  });

  it('[T01][T05][F05] the caller has heard the review total; the basket is edited, marked ready and edited once more: that the total no longer stands is said once, with the total as it is', async () => {
    const call = await asked({ ...EDITED_AFTER_READY, waits: DRAFT });
    const { h } = call;
    edits(call, (register) => register.scan(BREAD));
    marksReady(call);
    await h.settle();
    withoutTea(call);
    await h.settle(A_WHILE_MS);
    await h.utter('Yes.');
    await h.settle(ALL_SAID_MS);
    expect(h.fresh()).toEqual([statusNow(call), `${NO_LONGER} ${BREAD_WITHOUT_TEA}`]);
  });

  it('[T01][T05][F05] after a basket that was marked ready unheard and edited, the next Ready and the next edit are said as ever', async () => {
    const call = await asked({ ...MARKED_READY, waits: DRAFT });
    const { h } = call;
    marksReady(call);
    withoutTea(call);
    await h.utter('No.');
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([CANCELLED]);
    marksReady(call);
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([`${READY} ${WITHOUT_TEA} ${AGAIN}`]);
    edits(call, (register) => register.scan(BREAD));
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([`${NO_LONGER} ${BREAD_WITHOUT_TEA}`]);
  });

  it('[T01][T05][F05] the edit is told and the change of the item too, once each, in a call that reads every item', async () => {
    const call = await asked({ ...EDITED_AFTER_READY, waits: DRAFT }, 'items');
    const { h } = call;
    withoutTea(call);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([]);
    await h.utter('Yes.');
    await h.settle(ALL_SAID_MS);
    const [status, edited, ...rest] = h.fresh();
    expect(status).toBe(statusNow(call));
    expect(edited).toBe(`${NO_LONGER} ${WITHOUT_TEA}`);
    expect(rest.filter((text) => /\btea\b/iu.test(text))).toHaveLength(1);
    expect(rest.filter((text) => text.includes(WITHOUT_TEA))).toEqual([]);
  });
});

describe('[T05][T13] what another line told while the question waited', () => {
  const TOTAL_ASKED: Resolution = { kind: 'query', question: { field: 'total' } };

  /** The caller asks for the total while the question waits, and both are heard to their end. */
  async function totalAsked(call: Call, total: string): Promise<void> {
    await speak(call, TOTAL_ASKED);
    await call.h.settle(quietMs(call.h));
    expect(call.h.fresh()).toEqual([total, expect.stringMatching(/\?/u)]);
    await call.h.armReadback();
  }

  it.each(QUESTIONS)(
    '[T05][T13][F05] the caller asks for the total while $question waits: the line at Ready leaves it out, and keeps the count and the offer',
    async (waits) => {
      const call = await asked({ ...MARKED_READY, waits }, 'nothing');
      const { h } = call;
      marksReady(call);
      await h.settle(A_WHILE_MS);
      await totalAsked(call, TOTAL);
      h.fresh();
      await h.utter('Yes.');
      await h.settle(ALL_SAID_MS);
      expect(h.fresh()).toEqual([statusNow(call), `${READY} ${FIVE_UNITS} ${EVERY_ITEM}`]);
    },
  );

  it('[T05][T13][F05] and said again on request, it is whole', async () => {
    const call = await asked({ ...MARKED_READY, waits: DRAFT }, 'nothing');
    const { h } = call;
    marksReady(call);
    await totalAsked(call, TOTAL);
    await h.utter('No.');
    await h.settle(AFTER_MS);
    expect(h.fresh().at(-1)).toBe(`${READY} ${FIVE_UNITS} ${EVERY_ITEM}`);
    h.press('7');
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([`${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`]);
  });

  it('[T05][T13][F05] the total changes after it was told: the line at Ready gives the new one', async () => {
    const call = await asked({ ...MARKED_READY, waits: DRAFT }, 'nothing');
    const { h } = call;
    marksReady(call);
    await totalAsked(call, TOTAL);
    edits(call, (register) => register.scan(BREAD));
    marksReady(call);
    await h.settle(A_WHILE_MS);
    await h.utter('No.');
    await h.settle(AFTER_MS);
    const said = h.fresh();
    expect(said[0]).toBe(CANCELLED);
    expect(said.filter((text) => text.includes(WITH_BREAD))).toHaveLength(1);
    expect(said.filter((text) => text.startsWith(READY))).toEqual([
      expect.stringMatching(/^Your basket is marked ready for checkout\. Four .*every item\?$/u),
    ]);
  });

  it('[T05][T13][F05] the caller cuts the answer with the total off: the line at Ready gives it', async () => {
    const call = await asked({ ...MARKED_READY, waits: DRAFT }, 'nothing');
    const { h } = call;
    marksReady(call);
    await h.settle(A_WHILE_MS);
    await speak(call, TOTAL_ASKED);
    h.interrupt();
    await h.settle(AFTER_MS);
    h.fresh();
    await h.utter('No.');
    await h.settle(AFTER_MS);
    expect(h.fresh().at(-1)).toBe(`${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`);
  });

  it('[T05][T13][F05] the caller asks for the total after the edit: that the earlier one no longer stands is said alone', async () => {
    const call = await asked({ ...EDITED_AFTER_READY, waits: DRAFT });
    const { h } = call;
    withoutTea(call);
    await h.settle(A_WHILE_MS);
    await totalAsked(call, WITHOUT_TEA);
    await h.utter('Yes.');
    await h.settle(ALL_SAID_MS);
    expect(h.fresh()).toEqual([statusNow(call), NO_LONGER]);
  });

  it.each(BOTH)(
    '[T05][T13][F05] the total was just said and is not true any more, and $what: the new total is told once, and not by a correction as well',
    async ({ before, happens }) => {
      const call = await linked();
      const { h } = call;
      await before(call);
      h.press('3');
      await h.settle();
      expect(h.fresh()).toEqual([TOTAL]);
      await draftRemoval(h);
      await h.armReadback();
      happens(call);
      h.fakes.register.scan(BREAD);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.utter('Yes.');
      await h.settle(ALL_SAID_MS);
      const now = before === MARKED_READY.before ? WITH_BREAD : BREAD_WITHOUT_TEA;
      const said = h.fresh();
      expect(said[0]).toBe(statusNow(call));
      expect(said.filter((text) => text.includes(now))).toHaveLength(1);
    },
  );
});

describe('[T06] two questions, one yes', () => {
  /** The first part of the bill, as the call reads it out. */
  const FIRST_PART = /^Instant coffee/u;

  interface Before {
    readonly how: string;
    readonly waits: Waits;
    readonly end: (h: ConversationHarness) => Promise<unknown>;
    readonly says: (call: Call) => string;
    /** How many requests are sent or withdrawn by then. */
    readonly steps: number;
  }
  const no = (h: ConversationHarness): Promise<void> => h.utter('No.');
  const yes = (h: ConversationHarness): Promise<void> => h.utter('Yes.');
  /** The open request changes, and the call has not heard of it: the answer is the first to find out. */
  const requestChanges = (h: ConversationHarness): void => {
    const { requestId, version } = openRequest(h);
    h.fakes.requests.update(requestId, { version: VersionSchema.parse(version + 1) });
  };
  const ENDED: readonly Before[] = [
    { how: 'sent', waits: DRAFT, end: yes, says: statusNow, steps: 1 },
    { how: 'cancelled', waits: DRAFT, end: no, says: () => CANCELLED, steps: 0 },
    {
      how: 'given up, as nobody answered',
      waits: DRAFT,
      end: async (h) => {
        while (h.callSession.gate.pending() !== null) await h.settle(500);
      },
      says: () => TIMED_OUT,
      steps: 0,
    },
    { how: 'withdrawn', waits: OFFER, end: yes, says: statusNow, steps: 2 },
    { how: 'kept', waits: OFFER, end: no, says: () => KEPT, steps: 1 },
    {
      how: 'over, as the request had changed before the yes',
      waits: OFFER,
      end: (h) => {
        requestChanges(h);
        return yes(h);
      },
      says: () => REQUEST_CHANGED,
      steps: 1,
    },
    {
      how: 'over, as the request had changed before the 1',
      waits: OFFER,
      end: (h) => {
        requestChanges(h);
        return Promise.resolve(h.press('1'));
      },
      says: () => REQUEST_CHANGED.replace('You can ask for', 'Press 6 for'),
      steps: 1,
    },
  ];

  /** A call whose question has just ended so, and whose line at Ready has just asked its own. */
  async function offered(before: Before, level: ReadingLevel): Promise<Call> {
    const call = await asked({ ...MARKED_READY, waits: before.waits }, level);
    const { h } = call;
    marksReady(call);
    await h.settle(A_WHILE_MS);
    await before.end(h);
    await h.settle();
    expect(h.fresh().slice(-2)).toEqual([
      before.says(call),
      `${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`,
    ]);
    expect(steps(call)).toHaveLength(before.steps);
    return call;
  }

  it.each(
    ENDED.flatMap((before) =>
      LEVELS.flatMap((level) =>
        [4_000, 30_000].map((later) => ({ ...before, level, later, seconds: later / 1_000 })),
      ),
    ),
  )(
    '[T06][F03][F05] $waits.question is $how, in a call with $level read, and the line at Ready asks whether to read every item: a yes $seconds seconds later reads the bill, and nothing is sent or withdrawn',
    async ({ level, later, ...before }) => {
      const call = await offered(before, level);
      const { h } = call;
      await h.utter('Yes.', later);
      await h.settle();
      expect(h.fresh()).toEqual([expect.stringMatching(FIRST_PART)]);
      await h.settle(AFTER_MS);
      expect(steps(call)).toHaveLength(before.steps);
      expect(h.callSession.gate.pending()).toBeNull();
    },
  );

  it.each(ENDED)(
    '[T06][F05] $waits.question is $how, and the caller says yes once more in the same breath, or has begun it before the line at Ready: no bill is read, and nothing more is sent or withdrawn',
    async (before) => {
      for (const { afterMs, forMs } of [
        { afterMs: 0, forMs: 300 },
        { afterMs: 500, forMs: 500 },
        { afterMs: 100, forMs: 2_500 },
      ]) {
        const call = await offered(before, 'nothing');
        const { h } = call;
        await h.utter('Yes.', afterMs, forMs);
        await h.settle(AFTER_MS);
        expect(h.fresh().filter((text) => FIRST_PART.test(text))).toEqual([]);
        expect(steps(call)).toHaveLength(before.steps);
      }
    },
  );

  it('[T06][F05] the yes in the same breath was not the answer to the offer: the next one, begun after it, still is', async () => {
    const call = await offered(ENDED[0] as Before, 'nothing');
    const { h } = call;
    await h.utter('Yes.', 0, 300);
    await h.settle();
    expect(h.fresh()).toEqual([]);
    await h.utter('Yes.', 4_000);
    await h.settle();
    expect(h.fresh()).toEqual([expect.stringMatching(FIRST_PART)]);
    expect(steps(call)).toHaveLength(1);
  });

  it.each(['cancelled', 'kept'])(
    '[T06][F05] a question %s, and then a no to the offer: the call says that it is all right, and reads nothing',
    async (how) => {
      const call = await offered(ENDED.find((one) => one.how === how) as Before, 'nothing');
      const { h } = call;
      await h.utter('No.', 4_000);
      await h.settle(ALL_SAID_MS);
      expect(h.fresh()).toEqual(['All right.']);
    },
  );

  it.each(LEVELS)(
    '[T06][F05] the offer is made, and then a request is asked for and read back, in a call with %s read: the yes is the request’s alone, and the offer is over',
    async (level) => {
      const call = await linked(level);
      const { h } = call;
      marksReady(call);
      await h.settle(AFTER_MS);
      expect(h.fresh()).toEqual([`${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`]);
      await askRemoval(call, RICE);
      expect(h.fresh()).toEqual([expect.stringMatching(/^Rice.*remove this item/u)]);
      await h.armReadback();
      await h.utter('Yes.');
      await h.settle();
      expect(steps(call)).toEqual(['facade request.submit']);
      await h.utter('Yes.', 4_000);
      await h.settle(ALL_SAID_MS);
      expect(h.fresh().filter((text) => FIRST_PART.test(text))).toEqual([]);
      expect(steps(call)).toHaveLength(1);
    },
  );

  it('[T06][F05] with no item left on the bill the line at Ready asks nothing, and a yes after it is none to a question', async () => {
    const call = await asked({ ...MARKED_READY, waits: DRAFT }, 'nothing');
    const { h } = call;
    marksReady(call);
    for (const sku of [RICE, BREAD, TEA, COFFEE]) h.fakes.register.setQuantity(sku, 0);
    await h.settle(AFTER_MS);
    expect(h.fresh().filter((text) => text.startsWith(READY))).toEqual([
      `${READY} No items are on the bill. Your current total is zero rupees. ${AGAIN}`,
    ]);
    await h.utter('Yes.', 4_000);
    await h.settle();
    expect(h.turns.at(-1)).not.toHaveProperty('begunAfterQuestion');
    expect(steps(call)).toEqual([]);
  });
});

describe('[T04][T06] the basket or the lane ends while the line waits', () => {
  const CLOSING =
    'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.';
  const RESET =
    'The cashier reset this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.';
  const CANCELLED_CHECKOUT =
    'The cashier cancelled this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.';

  const ENDS: readonly {
    readonly how: string;
    readonly end: (call: Call) => void;
    readonly says: string;
  }[] = [
    {
      how: 'the cashier finishes the checkout',
      end: ({ h }) => {
        h.fakes.register.setState('CLOSED');
        h.fakes.pairing.deliver({
          kind: 'announcement',
          announcement: { kind: 'checkoutCompleted' },
        });
      },
      says: CLOSING,
    },
    { how: 'the lane is reset', end: ({ h }) => h.fakes.pairing.endLink('laneReset'), says: RESET },
    {
      how: 'the checkout is cancelled',
      end: ({ h }) => h.fakes.pairing.endLink('laneCancelled'),
      says: CANCELLED_CHECKOUT,
    },
  ];

  it.each(CASES.flatMap((one) => ENDS.map((ending) => ({ ...one, ending }))))(
    '[T04][T06][F05] $what, while $waits.question waits, and then $ending.how: the closing words are the last, and nothing of the line is said before or after them, but for the final bill when the line at Ready waited and the checkout is finished; an edit that was not told yet is told before them when the checkout is finished and every item is read',
    async ({ waits, ending, ...news }) => {
      for (const level of [undefined, ...LEVELS]) {
        const call = await asked({ ...news, waits }, level);
        const { h } = call;
        const before = steps(call).length;
        news.happens(call);
        await h.settle(A_WHILE_MS);
        ending.end(call);
        await h.settle(ALL_SAID_MS);
        // Nobody is sent away from a finished checkout without the bill, nor, while every item is read,
        // without a change to it that was not told yet (final-bill.test.ts).
        const unheard = news.what === MARKED_READY.what && ending.says === CLOSING;
        const untold =
          news.what === EDITED_AFTER_READY.what && ending.says === CLOSING && level === 'items';
        const finalBill = level === undefined ? TOTAL : `${FIVE_UNITS} ${TOTAL}`;
        const first = unheard ? [finalBill] : untold ? ['Tea was taken off your bill.'] : [];
        expect(h.fresh(), level ?? 'no reading').toEqual([...first, ending.says]);
        expect(steps(call)).toHaveLength(before);
        expect(h.types().at(-1)).toBe('end');
      }
    },
  );
});

describe('[T01][T06] the review total that the caller asked for', () => {
  /** The lines at Ready queued so far, and whether each is one that the call says by itself. */
  const queuedAtReady = ({ h }: Call): (boolean | undefined)[] =>
    h.queued
      .filter(({ priority, asksBack }) => priority === 'answer' && typeof asksBack === 'function')
      .map(({ byItself }) => byItself);

  it('[T01][T06][F06] 8 and "I\'m finished" in a solo demo, also with the basket ready already: an answer that waits for nothing; on a staffed call the cashier brings it, and it can wait', async () => {
    const demo = await linked('nothing', soloCall);
    demo.h.press('8');
    await demo.h.settle(A_WHILE_MS);
    await demo.h.utter("I'm finished.");
    await demo.h.settle(A_WHILE_MS);
    const line = `${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`;
    expect(demo.h.fresh()).toEqual([line, line]);
    expect(queuedAtReady(demo)).toEqual([undefined, undefined]);

    const staffed = await linked('nothing');
    marksReady(staffed);
    await staffed.h.settle(A_WHILE_MS);
    expect(staffed.h.fresh()).toEqual([line]);
    expect(queuedAtReady(staffed)).toEqual([true]);
  });

  it('[T01][T06][F05][F06] 8, and at once the keys that ask for a change: the review total goes before the question, with no offer of its own, and the yes is the request’s', async () => {
    const call = await linked('nothing', soloCall);
    const { h, lines } = call;
    const from = lines.length;
    h.press('8#12');
    await h.settle();
    const said = lines.slice(from).map(({ text }) => text);
    expect(said[0]).toMatch(/^Your basket is marked ready for checkout\./u);
    expect(said[0]).not.toContain(EVERY_ITEM);
    expect(said.at(-1)).toMatch(/^Instant coffee.*remove this item/u);
    await h.armReadback();
    await h.utter('Yes.');
    await h.settle();
    expect(steps(call)).toEqual(['facade request.submit']);
  });

  it('[T01][T06][F05][F06] 8 in a solo demo while a question waits: the simulated cashier is not asked, and nothing comes of it after the answer', async () => {
    const call = await linked('nothing', soloCall);
    const { h } = call;
    await askRemoval(call, RICE);
    await h.armReadback();
    h.fresh();
    const signals = (): number =>
      h.trace.filter((entry) => entry === 'facade session.soloSignal').length;
    const before = signals();
    h.press('8');
    await h.settle(A_WHILE_MS);
    expect(signals()).toBe(before);
    expect(h.fresh().filter((text) => text.startsWith(READY))).toEqual([]);
    h.press('2');
    await h.settle(AFTER_MS);
    expect(h.fresh().filter((text) => text.startsWith(READY))).toEqual([]);
  });
});

describe('[T01][T02][T13] what rests on the line at Ready', () => {
  const DEMO_OVER = /^The solo demo is finished/u;

  it.each(LEVELS)(
    '[T02][T06][F06] a solo demo with %s read, whose line at Ready had to wait for an answer: the demo ends by itself after it, as ever',
    async (level) => {
      const call = await linked(level, soloCall);
      const { h } = call;
      await askRemoval(call, RICE);
      await h.armReadback();
      h.fresh();
      marksReady(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      await h.utter('No.');
      await h.settle(ALL_SAID_MS);
      expect(h.fresh()).toEqual([
        CANCELLED,
        `${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`,
        expect.stringMatching(DEMO_OVER),
      ]);
    },
  );

  it('[T02][T06][F06] the same, and the caller had asked for the total meanwhile: the line without its total starts the quiet too', async () => {
    const call = await linked('nothing', soloCall);
    const { h } = call;
    await askRemoval(call, RICE);
    await h.armReadback();
    marksReady(call);
    await speak(call, { kind: 'query', question: { field: 'total' } });
    await h.settle(quietMs(h));
    await h.armReadback();
    h.fresh();
    await h.utter('No.');
    await h.settle(ALL_SAID_MS);
    expect(h.fresh()).toEqual([
      CANCELLED,
      `${READY} ${FIVE_UNITS} ${EVERY_ITEM}`,
      expect.stringMatching(DEMO_OVER),
    ]);
  });

  it('[T02][T06][F06] the line was dropped, since the basket is not ready any more: the demo does not end, and the next review total is said and ends it', async () => {
    const call = await linked('nothing', soloCall);
    const { h } = call;
    await askRemoval(call, RICE);
    await h.armReadback();
    h.fresh();
    marksReady(call);
    withoutTea(call);
    await h.settle(A_WHILE_MS);
    await h.utter('No.');
    await h.settle(ALL_SAID_MS);
    expect(h.fresh()).toEqual([CANCELLED]);
    h.press('8');
    await h.settle(ALL_SAID_MS);
    expect(h.fresh()).toEqual([
      expect.stringMatching(/^Your basket is marked ready for checkout\. Three /u),
      expect.stringMatching(DEMO_OVER),
    ]);
  });

  it.each(['items', 'totals'] as const)(
    '[T01][T13][F03] in a call with %s read, a scan while the late line is being said: the count and the total that it gave are told anew',
    async (level) => {
      const call = await asked({ ...MARKED_READY, waits: DRAFT }, level);
      const { h } = call;
      marksReady(call);
      await h.settle(A_WHILE_MS);
      await h.utter('No.');
      await h.settle(1_000);
      expect(h.fresh().at(-1)).toBe(`${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`);
      edits(call, (register) => register.scan(BREAD));
      await h.settle(ALL_SAID_MS);
      const said = h.fresh();
      expect(said[0]).toBe(`${NO_LONGER} ${WITH_BREAD}`);
      expect(said.filter((text) => text.includes(WITH_BREAD))).toHaveLength(1);
    },
  );

  it('[T05][T13][F06][F08] an approved request is carried out on a basket marked ready while the offer to withdraw it waits: the total is given once, by the outcome', async () => {
    const call = await asked({ ...EDITED_AFTER_READY, waits: OFFER });
    const { h } = call;
    expect(h.callSession.gate.pending()?.subject.kind).toBe('withdrawal');
    approve(h);
    edits(call, (register) => register.setQuantity(COFFEE, 0));
    verifyRemoval(h);
    await h.settle(ALL_SAID_MS);
    const said = h.fresh();
    expect(said.filter((text) => /total is/u.test(text))).toEqual([
      'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.',
    ]);
    expect(said.filter((text) => text.startsWith(NO_LONGER))).toHaveLength(1);
  });

  it('[T12][T06][F05] the platform reports an error before the yes: nothing of the line is said before the question is over, and it is said once after that', async () => {
    const call = await asked({ ...MARKED_READY, waits: DRAFT });
    const { h } = call;
    marksReady(call);
    await h.settle();
    platformError(h);
    await h.settle(A_WHILE_MS);
    expect(h.fresh().filter((text) => text.startsWith(READY))).toEqual([]);
    h.press('2');
    await h.settle(AFTER_MS);
    expect(h.fresh().filter((text) => text.startsWith(READY))).toEqual([
      `${READY} ${TOTAL} ${AGAIN}`,
    ]);
  });

  it('[T12][T06][F05] the line on the edit was cut off, and a question is asked before it is said again: it waits for the answer', async () => {
    const call = await linked();
    const { h } = call;
    await heardReady(call);
    withoutTea(call);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([`${NO_LONGER} ${WITHOUT_TEA}`]);
    h.interrupt();
    await h.settle();
    await draftRemoval(h);
    await h.armReadback();
    await h.settle(A_WHILE_MS + quietMs(h));
    expect(h.fresh()).toEqual([]);
    h.press('2');
    await h.settle(AFTER_MS);
    expect(h.fresh()).toEqual([CANCELLED, `${NO_LONGER} ${WITHOUT_TEA}`]);
  });
});

describe('[T06][T12] with speech paused', () => {
  it.each(BOTH)(
    '[T06][T12][F03] $what, while an offer to withdraw waits: it waits too, 1 withdraws the request once, and the line comes after that',
    async ({ says, ...news }) => {
      const call = await linked();
      const { h } = call;
      await sendRemoval(h);
      await news.before(call);
      h.press('*');
      await h.settle();
      h.fresh();
      await offerWithdrawal(h);
      await h.armReadback();
      news.happens(call);
      await h.settle(A_WHILE_MS);
      expect(h.fresh()).toEqual([]);
      h.press('1');
      await h.settle(AFTER_MS);
      expect(steps(call)).toEqual(['facade request.submit', 'facade request.withdraw']);
      expect(h.fresh()).toEqual([statusNow(call), says.replace(AGAIN, BY_KEY_7)]);
    },
  );

  it('[T06][T12][F03] a request asked for by key, in a call that reads its bill: the line at Ready comes after 1, asks nothing, and names the key', async () => {
    const call = await linked('items');
    const { h } = call;
    h.press('*');
    await h.settle(AFTER_MS);
    h.fresh();
    await draftRemoval(h);
    await h.armReadback();
    marksReady(call);
    await h.settle(A_WHILE_MS);
    expect(h.fresh()).toEqual([]);
    h.press('1');
    await h.settle(AFTER_MS);
    expect(steps(call)).toHaveLength(1);
    expect(h.fresh()).toEqual([statusNow(call), `${READY} ${FIVE_UNITS} ${TOTAL} ${BY_KEY_7}`]);
  });

  it('[T06][T12][F03] star pauses speech while a request waits: the request is over, the pause is said, and then the line', async () => {
    const call = await asked({ ...MARKED_READY, waits: DRAFT });
    const { h } = call;
    marksReady(call);
    await h.settle(A_WHILE_MS);
    h.press('*');
    await h.settle(AFTER_MS);
    expect(h.callSession.gate.pending()).toBeNull();
    const said = h.fresh();
    expect(said).toContain(SPEECH_PAUSED);
    expect(said.at(-1)).toBe(`${READY} ${TOTAL} ${BY_KEY_7}`);
    expect(said.filter((text) => text.startsWith(READY))).toHaveLength(1);
    expect(steps(call)).toEqual([]);
  });
});
