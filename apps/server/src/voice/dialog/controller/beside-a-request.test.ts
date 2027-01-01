import { afterEach, describe, expect, it } from 'vitest';

import type { OpenQuestion } from '../../../services/facade.js';
import { lineChange } from '../../../services/requests/test-support.js';
import { statedByOpen } from '../../session/facts/index.js';
import { openAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import type { Beside, LeftRequest, Resolution } from '../types.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  RICE,
  TEA,
  draftRemoval,
  hearToTheEnd,
  lineOf,
  offerWithdrawal,
  pendingOf,
  saidWithin,
  sayWords,
  sendRemoval,
  stageOf,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * A sentence that holds questions, or further requests, beside its first request, in a whole call
 * (docs/FEATURES.md, F02, F04, F05 and section 6.6; docs/TEST_PLAN.md, T03 and T06): the answers and
 * the names of what is still to be asked come first, as one line, and then the request goes exactly
 * the way it goes when it was said alone. So each test of that way is a comparison: the same call,
 * with the same request said alone.
 *
 * Each call is a staffed call on the sample basket (two packets of instant coffee; rice, bread and
 * tea, one each), with the fake facades, a real call session and consent gate, and a resolver that
 * answers as the test says.
 */

const TEA_REMOVAL = /^Tea, .* Ask the cashier to remove this item from the bill\? /u;
const REQUEST_OPEN = 'A request is already open. You can ask for its status.';
const SORRY_FIRST = "Sorry, I didn't catch that. Please say it again.";
const REST_FIRST = "I didn't catch the rest. Please say it again.";
const MORE = 'There is more on the list. You can ask for it again afterwards.';

const ask = (about: OpenQuestion['ask']): OpenQuestion => ({
  ask: about,
  of: 'all',
  items: [],
  number: 0,
});
const TOTAL = ask('total');
const THE_BILL = ask('line');

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
}

/** Every call a test made: none may log a failed step. */
const calls: ConversationHarness[] = [];
afterEach(() => {
  for (const { capture } of calls.splice(0)) {
    const faults = capture
      .records()
      .filter(({ event }) => event === 'spokenFactsFailed' || event === 'conversationFailed');
    expect(faults, 'what the log says of a failed step').toEqual([]);
  }
});

async function linkedCall(
  lines?: readonly { readonly sku: typeof COFFEE; readonly quantity: number }[],
): Promise<Call> {
  const resolver = wordsResolver();
  const h = await staffedCall({
    ...(lines === undefined ? {} : { lines }),
    parts: (real) => ({ ...real, resolver }),
  });
  calls.push(h);
  return { h, resolver };
}

function says({ h, resolver }: Call, resolution: Resolution): Promise<string[]> {
  resolver.next = resolution;
  return sayWords(h, 'Some words of the caller.');
}

const answerNow = ({ h }: Call, question: OpenQuestion): string =>
  openAnswer(h.fakes.query.view(), question, h.fakes.request.latest()).text;

const beside = (parts: Partial<Beside>): Beside => ({
  questions: [],
  more: false,
  left: [],
  ...parts,
});

const left = (c: Call, what: LeftRequest['what'], sku: typeof COFFEE): LeftRequest => ({
  what,
  item: lineOf(c.h, sku).item,
});

/** The removal of an item, with what the sentence held beside it. */
const removal = (c: Call, sku: typeof COFFEE, held?: Beside): Resolution => ({
  kind: 'change',
  change: { lineId: lineOf(c.h, sku).lineId, proposal: { kind: 'remove' } },
  ...(held === undefined ? {} : { beside: held }),
});

async function pressOne(h: ConversationHarness): Promise<void> {
  h.press('1');
  await h.settle();
}

const sentStatuses = ({ h }: Call): string[] => h.fakes.requests.sent().map(({ status }) => status);

/** What the resolver gives for the first request of a sentence: each way that a request can go. */
const REQUESTS: readonly {
  readonly what: string;
  readonly of: (c: Call, held?: Beside) => Resolution;
}[] = [
  { what: 'a change', of: (c, held) => removal(c, TEA, held) },
  {
    what: 'a question back about the item',
    of: (c, held) => ({
      kind: 'clarify',
      question: { kind: 'whichItem', items: [lineOf(c.h, COFFEE).item, lineOf(c.h, RICE).item] },
      ...(held === undefined ? {} : { beside: held }),
    }),
  },
  {
    what: 'a refusal that was understood',
    of: (_, held) => ({
      kind: 'refuse',
      reason: 'quantityOutOfRange',
      item: null,
      ...(held === undefined ? {} : { beside: held }),
    }),
  },
  {
    what: 'a refusal of something the call cannot do',
    of: (_, held) => ({
      kind: 'refuse',
      reason: 'unsupported',
      item: null,
      ...(held === undefined ? {} : { beside: held }),
    }),
  },
  {
    what: 'words that could not all be used',
    of: (_, held) => ({
      kind: 'refuse',
      reason: 'notAllHeard',
      item: null,
      ...(held === undefined ? {} : { beside: held }),
    }),
  },
];

const PLACES: readonly {
  readonly place: string;
  readonly reach: (c: Call) => Promise<void>;
}[] = [
  { place: 'nothing waiting', reach: () => Promise.resolve() },
  {
    place: 'a request waiting for its yes',
    reach: async ({ h }) => {
      await draftRemoval(h);
      await hearToTheEnd(h);
    },
  },
  {
    place: 'a request open',
    reach: async ({ h }) => {
      await sendRemoval(h);
    },
  },
  {
    place: 'an offer to withdraw waiting',
    reach: async ({ h }) => {
      await sendRemoval(h);
      await offerWithdrawal(h);
      await hearToTheEnd(h);
    },
  },
];

/* ------------------------------------------------------------------------------------------ *
 * The line, and what follows it
 * ------------------------------------------------------------------------------------------ */

describe('[F05] what stood beside a request is said first, as one line', () => {
  it('[F05] the answers in the order asked, then what is still to be asked, then the readback', async () => {
    const c = await linkedCall();
    const said = await says(
      c,
      removal(
        c,
        COFFEE,
        beside({
          questions: [ask('discount'), TOTAL],
          left: [left(c, 'remove', TEA), left(c, 'price', RICE)],
        }),
      ),
    );
    expect(said).toEqual([
      'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it. Your current total is one thousand one hundred forty rupees. I take one request at a time. Please ask again afterwards about removing tea and the price of rice.',
      'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.',
    ]);
  });

  it('[F02] after answers the line for words that were not caught says that it is about the rest', async () => {
    const c = await linkedCall();
    const recover = (held: Beside): Resolution => ({
      kind: 'recover',
      reason: 'invalid',
      beside: held,
    });
    expect(await says(c, recover(beside({ questions: [TOTAL] })))).toEqual([
      answerNow(c, TOTAL),
      REST_FIRST,
    ]);
    // The second in a row, and the row is not set back by the answer.
    expect(await says(c, recover(beside({ questions: [TOTAL] })))).toEqual([
      answerNow(c, TOTAL),
      "I didn't catch the rest. Press the hash key for the keypad menu, or 0 for help.",
    ]);
    const other = await linkedCall();
    expect(
      await says(other, recover(beside({ left: [left(other, 'remove', TEA)] }))),
      'with no answer before it',
    ).toEqual([
      'I take one request at a time. Please ask again afterwards about removing tea.',
      SORRY_FIRST,
    ]);
  });

  it('[F05] an empty list of everything adds no line', async () => {
    const c = await linkedCall();
    const said = await says(c, removal(c, TEA, beside({})));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(TEA_REMOVAL);
  });

  it('[F05] with a request already open, the answers are said and the change is refused as it is alone', async () => {
    const c = await linkedCall();
    await sendRemoval(c.h);
    expect(await says(c, removal(c, TEA, beside({ questions: [TOTAL] })))).toEqual([
      answerNow(c, TOTAL),
      REQUEST_OPEN,
    ]);
    // A question back that belongs to a change is not asked then either.
    c.resolver.marksQuestions = true;
    const question: Resolution = {
      kind: 'clarify',
      question: { kind: 'howManyRemain', item: lineOf(c.h, TEA).item },
      beside: beside({ questions: [TOTAL] }),
    };
    expect(await says(c, question)).toEqual([answerNow(c, TOTAL), REQUEST_OPEN]);
    expect(c.h.fakes.draft.current()).toBeNull();
    expect(sentStatuses(c)).toEqual(['QUEUED']);
  });

  it('[T03] an item that the bill does not give any more is not named, and no answer gives a fact, when the bill cannot be checked as the line is sent', async () => {
    const c = await linkedCall();
    c.resolver.next = {
      kind: 'refuse',
      reason: 'unavailable',
      item: null,
      beside: beside({ questions: [THE_BILL], left: [left(c, 'remove', TEA)] }),
    };
    c.h.speak('Some words of the caller.');
    c.h.fakes.register.setAvailability('gap');
    await c.h.settle();
    const said = [...c.h.fresh(), ...(await saidWithin(c.h, AFTER_MS))];
    expect(said).toEqual([
      `${answerNow(c, THE_BILL)} I take one request at a time. Please ask again afterwards about removing an item.`,
      'I cannot check the bill right now.',
    ]);
    expect(said.join(' ')).not.toMatch(/coffee|rice|bread|\btea\b|rupee/iu);
  });

  it('[T03][F08] a fact said beside a request that changes afterwards is corrected, and the line states what it gave', async () => {
    const c = await linkedCall();
    const refusal: Resolution = {
      kind: 'refuse',
      reason: 'declined',
      item: null,
      beside: beside({ questions: [TOTAL] }),
    };
    const view = c.h.fakes.query.view();
    expect(await says(c, refusal)).toHaveLength(2);
    expect(c.h.queued.at(-2)?.states?.()).toEqual(statedByOpen(view, TOTAL));
    await c.h.settle(1_000);
    c.h.fakes.register.setQuantity(COFFEE, 1);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual(['Your current total is nine hundred rupees.']);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Nothing about the request changes
 * ------------------------------------------------------------------------------------------ */

describe('[T06] what stands beside a request changes nothing about it', () => {
  const CASES = REQUESTS.flatMap((request) => PLACES.map((place) => ({ ...request, ...place })));

  /** What one call says for the request, and where it stands after it. */
  async function goes(
    reach: (c: Call) => Promise<void>,
    of: (c: Call, held?: Beside) => Resolution,
    held: ((c: Call) => Beside) | null,
  ): Promise<{ readonly said: string[]; readonly stands: unknown; readonly c: Call }> {
    const c = await linkedCall();
    await reach(c);
    c.h.freshCalls();
    const reasons = c.h.reasons.length;
    const understood = c.h.understood.length;
    const said = await says(c, of(c, held?.(c)));
    const pending = c.h.callSession.gate.pending();
    return {
      c,
      said,
      stands: {
        reasons: c.h.reasons.slice(reasons),
        understood: c.h.understood.length - understood,
        pending: pending === null ? null : [pending.subject.kind, stageOf(c.h)],
        draft: c.h.fakes.draft.current()?.draft.kind ?? null,
        sent: sentStatuses(c),
        steps: c.h.freshCalls(),
      },
    };
  }

  it.each(CASES)(
    '[T06][F05] $what, with $place: the same lines after it, the same steps, and the same thing waiting',
    async ({ of, reach }) => {
      const alone = await goes(reach, of, null);
      const withMore = await goes(reach, of, (c) =>
        beside({ questions: [TOTAL], left: [left(c, 'price', BREAD)] }),
      );
      expect(withMore.said).toEqual([
        `${answerNow(withMore.c, TOTAL)} I take one request at a time. Please ask again afterwards about the price of bread.`,
        ...alone.said,
      ]);
      expect(withMore.stands).toEqual(alone.stands);
    },
  );

  it.each(CASES)(
    '[T12][F04] $what, with $place: it counts in the row of failures as it does alone',
    async ({ of, reach }) => {
      const next = async (held: ((c: Call) => Beside) | null): Promise<string[]> => {
        const { c } = await goes(reach, of, held);
        return says(c, { kind: 'refuse', reason: 'unsupported', item: null });
      };
      expect(await next(() => beside({ questions: [TOTAL] }))).toEqual(await next(null));
    },
  );

  it.each([
    {
      by: 'a yes',
      early: (h: ConversationHarness): Promise<void> => h.utter('Yes.', 0, 100),
      yes: (h: ConversationHarness): Promise<void> => h.utter('Yes.'),
    },
    { by: 'a 1', early: pressOne, yes: pressOne },
  ])(
    '[T06][F05] after answers beside a request, $by sends it once, and only after its own readback was heard to its end',
    async ({ early, yes }) => {
      const c = await linkedCall();
      const { h } = c;
      const said = await says(
        c,
        removal(c, TEA, beside({ questions: [THE_BILL], left: [left(c, 'remove', BREAD)] })),
      );
      expect(said).toHaveLength(2);
      expect(said[1]).toMatch(TEA_REMOVAL);
      expect(stageOf(h)).toBe('reading');
      // Heard: the answers, and not yet the end of the readback.
      await early(h);
      await h.settle(AFTER_MS);
      expect(sentStatuses(c), 'before the end of the readback').toEqual([]);
      h.fresh();
      await hearToTheEnd(h);
      await yes(h);
      await h.settle();
      expect(h.fresh()).toEqual([
        requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view()),
      ]);
      expect(sentStatuses(c)).toEqual(['QUEUED']);
      // The request that was left is not made by a further yes.
      await h.utter('Yes.');
      await h.settle(60_000);
      expect(sentStatuses(c)).toEqual(['QUEUED']);
      expect(h.fakes.draft.current()).toBeNull();
    },
  );

  it('[T06][F05] with a request waiting, the new one replaces it: a yes after its readback sends the new one alone', async () => {
    const c = await linkedCall();
    const { h } = c;
    await draftRemoval(h);
    await hearToTheEnd(h);
    const before = pendingOf(h).id;
    const said = await says(c, removal(c, TEA, beside({ questions: [TOTAL] })));
    expect(said).toEqual([
      answerNow(c, TOTAL),
      'Your request for instant coffee was cancelled. Nothing was sent.',
      expect.stringMatching(TEA_REMOVAL),
    ]);
    expect(pendingOf(h).id).not.toBe(before);
    expect(sentStatuses(c)).toEqual([]);
    await hearToTheEnd(h);
    await h.utter('Yes.');
    await h.settle();
    const sentFor = h.fakes.requests.sent().map((sent) => lineChange(sent).lineId);
    expect(sentFor).toEqual([lineOf(h, TEA).lineId]);
  });

  it('[T06][F05] a yes after the question back is its answer, and no yes to a request that waits', async () => {
    const c = await linkedCall();
    const { h } = c;
    await draftRemoval(h);
    await hearToTheEnd(h);
    const question = REQUESTS[1]?.of(c, beside({ questions: [TOTAL] }));
    if (question === undefined) throw new Error('expected a question back');
    await says(c, question);
    c.resolver.next = { kind: 'abandoned' };
    await h.utter('Yes.');
    await h.settle(AFTER_MS);
    expect(sentStatuses(c)).toEqual([]);
  });

  it('[T06][F02] a long list beside a request asks nothing: "go on" goes on with nothing, and a yes is the answer to the readback', async () => {
    const c = await linkedCall(
      [COFFEE, RICE, BREAD, TEA, COFFEE, RICE, BREAD, TEA].map((sku) => ({ sku, quantity: 1 })),
    );
    const { h } = c;
    const said = await says(c, removal(c, TEA, beside({ questions: [THE_BILL] })));
    expect(said[0]).toBe(`${answerNow(c, THE_BILL)} ${MORE}`);
    expect(said).toHaveLength(2);
    expect(h.queued.some(({ asksBack }) => asksBack === true)).toBe(false);
    await hearToTheEnd(h);
    c.resolver.next = { kind: 'abandoned' };
    expect((await sayWords(h, 'Go on.')).join(' ')).not.toContain('rupees');
    expect(sentStatuses(c)).toEqual([]);
  });
});
