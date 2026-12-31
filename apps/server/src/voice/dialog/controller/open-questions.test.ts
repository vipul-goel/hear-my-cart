import type { Intent } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import type { OpenQuestion } from '../../../services/facade.js';
import { statedByOpen } from '../../session/facts/index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  inbound,
  piece,
  prompt,
} from '../../session/playback/test-support.js';
import { openAnswer, queryAnswer, requestStatusAnswer } from '../../templates/query/index.js';
import type { CallMode, Resolution } from '../types.js';
import { createConversation } from './index.js';
import {
  AFTER_MS,
  BREAD,
  CANNOT_HELP_FIRST,
  COFFEE,
  HELP_ON_THE_BILL,
  RICE,
  TEA,
  draftRemoval,
  hearToTheEnd,
  lineOf,
  offerWithdrawal,
  openMenu,
  pendingOf,
  pressKey,
  saidWithin,
  sayWords,
  sendRemoval,
  stageOf,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import {
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';

/*
 * Open questions in a whole call (docs/FEATURES.md, F02, F03, F08 and section 6.6;
 * docs/TEST_PLAN.md, T03 and T06): what the caller hears for them, from which state of the bill,
 * what happens to a question that waits for a yes, and "Shall I go on?" with the yes and the no that
 * belong to it. The words of the answers are the templates' (templates/query), and how several are
 * put together is in open-answers.test.ts. What a sentence held beside a request is in
 * beside-a-request.test.ts.
 *
 * Each call is on the sample basket (two packets of instant coffee; rice, bread and tea, one each)
 * or on a longer bill, with the fake facades and a real call session and consent gate. The resolver
 * answers as the test says, but in the first group, where the call's own resolver asks a scripted
 * model.
 */

const RICE_OFFER =
  'Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';
const WHOLE_BILL =
  'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees. Tea, one box, one hundred sixty rupees. Your current total is one thousand one hundred forty rupees.';
const REMOVAL =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';
const SORRY_FIRST = "Sorry, I didn't catch that. Please say it again.";
const NOT_ALL = 'I could not use all of what you said.';
const FEED_LOSS = 'There is a connection problem. I cannot give current bill details right now.';
const GO_ON = 'Shall I go on?';
const MORE = 'There is more on the list. You can ask for it again afterwards.';
const CHANGED = 'The bill has changed.';
const ALL_RIGHT = 'All right.';

const ask = (
  about: OpenQuestion['ask'],
  of: OpenQuestion['of'] = 'all',
  items: OpenQuestion['items'] = [],
): OpenQuestion => ({ ask: about, of, items, number: 0 });
const THE_BILL = ask('line');
const TOTAL = ask('total');
const DISCOUNTS = ask('discount');
const STATUS = ask('status');

const questions = (...asked: OpenQuestion[]): Resolution => ({
  kind: 'questions',
  questions: asked,
  more: false,
});
const UNSUPPORTED: Resolution = { kind: 'refuse', reason: 'unsupported', item: null };
const NOT_ALL_HEARD: Resolution = { kind: 'refuse', reason: 'notAllHeard', item: null };
const TIMEOUT = { kind: 'recover', reason: 'timeout' } as const satisfies Resolution;
const DECLINED = { kind: 'refuse', reason: 'declined', item: null } as const satisfies Resolution;

/** Eight lines, so that a list of them has two parts. */
const EIGHT = [COFFEE, RICE, BREAD, TEA, COFFEE, RICE, BREAD, TEA].map((sku) => ({
  sku,
  quantity: 1,
}));

const MODES: readonly CallMode[] = ['staffed', 'solo'];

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
  options: ConversationHarnessOptions = {},
  mode: CallMode = 'staffed',
): Promise<Call> {
  const resolver = wordsResolver();
  const all = {
    ...options,
    parts: (real) => ({ ...real, resolver }),
  } satisfies ConversationHarnessOptions;
  const h = mode === 'solo' ? await soloCall(all) : await staffedCall(all);
  calls.push(h);
  return { h, resolver };
}

const longBill = (mode: CallMode = 'staffed'): Promise<Call> => linkedCall({ lines: EIGHT }, mode);

/** The caller says something that the resolver takes as this. */
function says({ h, resolver }: Call, resolution: Resolution): Promise<string[]> {
  resolver.next = resolution;
  return sayWords(h, 'Some words of the caller.');
}

/** What the template answers from the bill as it is now. */
const answerNow = ({ h }: Call, question: OpenQuestion, from = 0): string =>
  openAnswer(h.fakes.query.view(), question, h.fakes.request.latest(), from).text;

const FIRST_PART = (c: Call): string => `${answerNow(c, THE_BILL)} ${GO_ON}`;
const SECOND_PART = (c: Call): string => answerNow(c, THE_BILL, 6);

/** The list of the long bill is asked for, and the call has asked whether to go on. */
async function askedToGoOn(c: Call): Promise<void> {
  expect(await says(c, questions(THE_BILL))).toEqual([FIRST_PART(c)]);
  c.h.freshCalls();
  c.resolver.next = { kind: 'abandoned' };
}

/** Nothing was drafted, sent or withdrawn, and nothing waits for a yes. */
function nothingDone(h: ConversationHarness): void {
  expect(h.fakes.requests.sent()).toEqual([]);
  expect(h.fakes.draft.current()).toBeNull();
  expect(h.callSession.gate.pending()).toBeNull();
  expect(h.trace.filter((step) => step.startsWith('facade request.'))).toEqual([]);
}

/** How often the resolver was handed words. */
const handed = (h: ConversationHarness): number =>
  h.trace.filter((step) => step === 'resolver.resolve').length;

/* ------------------------------------------------------------------------------------------ *
 * Plain sentences
 * ------------------------------------------------------------------------------------------ */

describe('[F02] three plain sentences in a call, with the call’s own resolver', () => {
  const asked = (about: 'line' | 'discount'): Intent => ({
    kind: 'questions',
    questions: [{ ask: about, of: 'all', refs: [], number: 0 }],
  });
  const plainCall = async (mode: CallMode): Promise<ConversationHarness> => {
    const h = await (mode === 'solo' ? soloCall() : staffedCall());
    calls.push(h);
    return h;
  };
  const answered = async (
    h: ConversationHarness,
    words: string,
    intent: Intent,
  ): Promise<string[]> => {
    h.intents.script(words, { kind: 'intent', intent });
    return [...(await sayWords(h, words)), ...(await saidWithin(h, AFTER_MS))];
  };

  it.each(MODES)(
    '[F02][F03] on a %s call: help, any discount on any item, and the items in the bag',
    async (mode) => {
      const h = await plainCall(mode);
      const [help, ...rest] = await sayWords(h, 'Help.');
      expect(rest).toEqual([]);
      expect(help).toBe(HELP_ON_THE_BILL[mode]);
      const onBill = [COFFEE, RICE, BREAD, TEA].map((sku) => lineOf(h, sku).item.spokenName);
      expect(onBill.filter((name) => help?.includes(name))).toHaveLength(2);
      expect(help, 'an item that is not on the bill').not.toMatch(/filter/iu);
      expect(h.intents.calls, 'help needs no model').toBe(0);

      expect(await answered(h, 'Is there any discount on any item?', asked('discount'))).toEqual([
        RICE_OFFER,
      ]);
      expect(await answered(h, 'List the items in the bag.', asked('line'))).toEqual([WHOLE_BILL]);
      nothingDone(h);
    },
  );

  it('[F02] several questions of one sentence are one line, in the order asked, and beyond three it says so', async () => {
    const h = await plainCall('staffed');
    const four: Intent = {
      kind: 'questions',
      questions: (['total', 'discount', 'itemCount', 'unitCount'] as const).map((about) => ({
        ask: about,
        of: 'all',
        refs: [],
        number: 0,
      })),
    };
    const words = 'What is my total, any discounts, how many items and how many packets?';
    const view = h.fakes.query.view();
    const text = (about: OpenQuestion['ask']): string => openAnswer(view, ask(about), null).text;
    expect(await answered(h, words, four)).toEqual([
      `${text('total')} ${text('discount')} ${text('itemCount')} I can answer three questions at a time. Please ask the rest again.`,
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * An answer in every other respect
 * ------------------------------------------------------------------------------------------ */

describe('[F02] an answer to open questions is an answer in every other respect', () => {
  it.each([
    { of: 'an unsupported request', failure: UNSUPPORTED, first: CANNOT_HELP_FIRST },
    { of: 'a model that is too slow', failure: TIMEOUT, first: SORRY_FIRST },
    {
      of: 'words that could not all be used',
      failure: NOT_ALL_HEARD,
      first: `${NOT_ALL} Please say it again in fewer words.`,
    },
  ])('[T12][F04] it sets the row of failures back, after $of', async ({ failure, first }) => {
    const c = await linkedCall();
    expect(await says(c, failure)).toEqual([first]);
    expect(await says(c, questions(TOTAL))).toEqual([answerNow(c, TOTAL)]);
    expect(await says(c, failure), 'the first in a row again').toEqual([first]);
  });

  it.each([
    { what: 'a request', open: draftRemoval, question: REMOVAL },
    {
      what: 'an offer to withdraw',
      open: async (h: ConversationHarness): Promise<void> => {
        await sendRemoval(h);
        await offerWithdrawal(h);
      },
      question: OFFER,
    },
  ])(
    '[T06][F05] while $what waits, its question is read again after the answer, and only a yes after that reading was heard counts',
    async ({ open, question }) => {
      const c = await linkedCall();
      const { h } = c;
      await open(h);
      await hearToTheEnd(h);
      const sent = h.fakes.request.latest()?.status ?? null;
      const answer = answerNow(c, THE_BILL);
      expect(await says(c, questions(THE_BILL))).toEqual([answer, question]);
      expect(h.reasons.at(-1)).toBe('answered');
      expect(stageOf(h), 'read again, and not heard yet').toBe('reading');
      await h.utter('Yes.', 0, 100);
      await h.settle();
      expect(h.fakes.request.latest()?.status ?? null, 'a yes before its end').toBe(sent);
      h.fresh();
      await h.settle(AFTER_MS);
      h.fresh();
      await hearToTheEnd(h);
      await h.utter('Yes.');
      await h.settle();
      expect(h.fakes.request.latest()?.status).toBe(sent === null ? 'QUEUED' : 'WITHDRAWN');
      expect(h.fakes.requests.sent()).toHaveLength(1);
    },
  );

  it('[T12] it ends the row of failed answers to a question that waits', async () => {
    const KEYS = 'Say yes or no, or press 1 for yes, 2 for no.';
    const c = await linkedCall();
    await draftRemoval(c.h);
    expect((await says(c, UNSUPPORTED)).at(-1), 'after one').toBe(REMOVAL);
    await says(c, questions(TOTAL));
    expect((await says(c, UNSUPPORTED)).at(-1), 'the first again').toBe(REMOVAL);
    // With nothing between them, the second names the keys.
    expect((await says(c, UNSUPPORTED)).at(-1)).toContain(KEYS);
  });

  it('[T12] the draft dialog is told that a question was answered as an answer that gives a fact is sent, and not for one that gives none', async () => {
    let told = 0;
    const resolver = wordsResolver();
    const h = await staffedCall({
      parts: (real) => {
        const { asking } = real.draft;
        if (asking === undefined) throw new Error('expected the draft dialog to take it');
        const answered = (): void => {
          told += 1;
          asking.answered();
        };
        return { ...real, resolver, draft: { ...real.draft, asking: { ...asking, answered } } };
      },
    });
    calls.push(h);
    const c: Call = { h, resolver };
    await says(c, questions(TOTAL, THE_BILL));
    expect(told, 'once for the line').toBe(1);
    await says(c, questions(ask('noData')));
    expect(told).toBe(1);
    await says(c, { ...DECLINED, beside: { questions: [TOTAL], more: false, left: [] } });
    expect(told, 'beside words that were understood').toBe(2);
    await says(c, { ...TIMEOUT, beside: { questions: [TOTAL], more: false, left: [] } });
    expect(told, 'beside words that were not').toBe(2);
    h.fakes.register.setAvailability('gap');
    await says(c, questions(TOTAL));
    expect(told).toBe(2);
  });

  it('[T03] 7 and a repeat in words say it again, from the bill as it is then', async () => {
    const c = await linkedCall();
    const before = answerNow(c, THE_BILL);
    expect(await says(c, questions(THE_BILL))).toEqual([before]);
    await c.h.settle(60_000);
    c.h.fakes.register.scan(TEA);
    await c.h.settle(60_000);
    c.h.fresh();
    const now = answerNow(c, THE_BILL);
    expect(now).not.toBe(before);
    expect(await pressKey(c.h, '7')).toEqual([now]);
    expect(await sayWords(c.h, 'Say that again.')).toEqual([now]);
    expect(await says(c, { kind: 'repeat' })).toEqual([now]);
  });

  it('[F05] a status among the questions is said as it stands, and offers nothing', async () => {
    const c = await linkedCall();
    await sendRemoval(c.h);
    const status = requestStatusAnswer(c.h.fakes.request.latest(), c.h.fakes.query.view());
    expect(await says(c, questions(STATUS, TOTAL))).toEqual([`${status} ${answerNow(c, TOTAL)}`]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    expect(c.h.callSession.gate.pending()).toBeNull();
  });

  it('[F02] two totals that would be, in one sentence: each its own, and what closes them once', async () => {
    const c = await linkedCall();
    const without = (sku: typeof BREAD): OpenQuestion => ({
      ...ask('totalIfRemoved', 'named', [lineOf(c.h, sku).item]),
    });
    expect(await says(c, questions(without(BREAD), without(TEA)))).toEqual([
      'Without bread, your total would be one thousand forty rupees. Without tea, your total would be nine hundred eighty rupees. Each of these is worked out on its own. The bill has not changed. Your current total is one thousand one hundred forty rupees.',
    ]);
    expect(await says(c, questions(without(BREAD)))).toEqual([
      'Without bread, your total would be one thousand forty rupees. The bill has not changed. Your current total is one thousand one hundred forty rupees.',
    ]);
  });

  it('[F02] a question whose item the words leave open is told so, beside the answer to another, and is never told as missing', async () => {
    const c = await linkedCall();
    const open: OpenQuestion = { ...ask('unitPrice', 'named'), unclear: true };
    expect(await says(c, questions(TOTAL, open))).toEqual([
      `${answerNow(c, TOTAL)} I'm not sure which item you mean. Please ask about it by name.`,
    ]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What the cashier can be asked for
 * ------------------------------------------------------------------------------------------ */

describe('[F02][F05] "You can ask the cashier for it." is said only while no request of the caller is open', () => {
  const OFFERED = 'Rice has an offer of forty rupees off, which is not on your bill yet.';
  /** The same fact by each way to ask for it, each a whole answer of its own. */
  const everyWay = async (c: Call): Promise<string[][]> => {
    const rice = lineOf(c.h, RICE);
    return [
      await pressKey(c.h, '5'),
      await pressKey(c.h, '7'),
      await says(c, { kind: 'query', question: { field: 'discount' } }),
      await says(c, { kind: 'query', question: { field: 'discount', lineId: rice.lineId } }),
      await says(c, questions(DISCOUNTS)),
      await sayWords(c.h, 'Say that again.'),
      await says(c, questions(ask('offer', 'named', [rice.item]))),
    ];
  };
  const all = (words: string): string[][] => Array.from({ length: 7 }, () => [words]);

  it.each(MODES)(
    '[F02] %s: with none open, with one that waits for its yes, with one open, and with one that is closed; by the open questions, the plain question and key 5, and said again',
    async (mode) => {
      const c = await linkedCall({}, mode);
      expect(await everyWay(c), 'no request').toEqual(all(RICE_OFFER));
      await draftRemoval(c.h);
      await hearToTheEnd(c.h);
      expect((await says(c, questions(DISCOUNTS)))[0], 'not sent yet').toBe(RICE_OFFER);
      await c.h.utter('No.');
      await c.h.settle();
      c.h.fresh();
      const { requestId } = await sendRemoval(c.h);
      expect(await everyWay(c), 'one open').toEqual(all(OFFERED));
      c.h.fakes.requests.update(requestId, { status: 'DECLINED', decision: 'declined' });
      await c.h.settle(AFTER_MS);
      c.h.fresh();
      expect(await everyWay(c), 'one closed').toEqual(all(RICE_OFFER));
    },
  );

  it('[F02] it is read as the line is worded: an answer said again after a request was sent leaves it out, and has it back once that is closed', async () => {
    const c = await linkedCall();
    expect(await says(c, questions(DISCOUNTS))).toEqual([RICE_OFFER]);
    const line = c.h.queued.at(-1);
    const { requestId } = await sendRemoval(c.h);
    expect(line?.render()).toBe(OFFERED);
    c.h.fakes.requests.update(requestId, { status: 'DECLINED', decision: 'declined' });
    expect(line?.render()).toBe(RICE_OFFER);
  });

  it('[F02] an answer beside a request leaves it out while a request is open', async () => {
    const c = await linkedCall();
    await sendRemoval(c.h);
    const beside = { questions: [DISCOUNTS], more: false, left: [] };
    const change = { lineId: lineOf(c.h, TEA).lineId, proposal: { kind: 'remove' } } as const;
    expect(await says(c, { kind: 'change', change, beside })).toEqual([
      OFFERED,
      'A request is already open. You can ask for its status.',
    ]);
  });

  it('[F02] with a request that cannot be read it is left out, since the call might refuse to take one up', async () => {
    let broken = false;
    const h = await staffedCall({
      flow: (deps) => {
        const request = {
          ...deps.facades.request,
          open: () => {
            if (broken) throw new Error('the request cannot be read');
            return deps.facades.request.open();
          },
        };
        return createConversation({ ...deps, facades: { ...deps.facades, request } });
      },
    });
    expect(await pressKey(h, '5')).toEqual([RICE_OFFER]);
    broken = true;
    expect(await pressKey(h, '5')).toEqual([OFFERED]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Facts
 * ------------------------------------------------------------------------------------------ */

describe('[T03][F08] the facts in an answer to open questions', () => {
  it('[T03] the answer is worded from the bill as it is sent, not as it was when the question was understood', async () => {
    const c = await linkedCall();
    c.resolver.next = questions(TOTAL);
    c.h.speak('Some words of the caller.');
    // The bill changes before the line is sent.
    c.h.fakes.register.setQuantity(COFFEE, 1);
    await c.h.settle();
    expect(c.h.fresh()).toEqual(['Your current total is nine hundred rupees.']);
  });

  it('[T03][F08] a value said in it that changes while it may still be heard is corrected, as after 3 and 5', async () => {
    const change = async (
      begin: (c: Call) => Promise<string[]>,
      write: (c: Call) => void,
    ): Promise<{ readonly said: string[]; readonly after: string[]; readonly c: Call }> => {
      const c = await linkedCall();
      const said = await begin(c);
      await c.h.settle(1_000);
      write(c);
      return { said, after: await saidWithin(c.h, AFTER_MS), c };
    };
    const oneCoffee = ({ h }: Call): void => {
      h.fakes.register.setQuantity(COFFEE, 1);
    };
    const total = await change((c) => says(c, questions(TOTAL)), oneCoffee);
    const three = await change(({ h }) => pressKey(h, '3'), oneCoffee);
    expect(total.said).toEqual(three.said);
    expect(total.after).toEqual(['Your current total is nine hundred rupees.']);
    expect(total.after).toEqual(three.after);

    const discount = ({ h }: Call): void => {
      h.fakes.register.setDiscount(RICE, 4_000);
    };
    const offers = await change((c) => says(c, questions(DISCOUNTS)), discount);
    const five = await change(({ h }) => pressKey(h, '5'), discount);
    expect(offers.said).toEqual(five.said);
    expect(offers.after).toEqual([
      queryAnswer(offers.c.h.fakes.query.view(), { field: 'discount' }),
    ]);
    expect(offers.after).toEqual(five.after);
  });

  it('[T03][F08] each line states to the record what its words gave, of the part that was said', async () => {
    const c = await longBill();
    const view = c.h.fakes.query.view();
    const states = (): unknown => c.h.queued.at(-1)?.states?.();
    await askedToGoOn(c);
    expect(states()).toEqual(statedByOpen(view, THE_BILL));
    expect(await sayWords(c.h, 'Yes.')).toEqual([SECOND_PART(c)]);
    expect(states()).toEqual(statedByOpen(view, THE_BILL, 6));
  });

  it.each(['stale', 'gap'] as const)(
    '[T13] with the bill not to be checked (%s), no answer gives a fact, and help names no item',
    async (reason) => {
      const c = await linkedCall();
      c.h.fakes.register.setAvailability(reason);
      await c.h.settle(AFTER_MS);
      expect(c.h.fresh()).toEqual(reason === 'stale' ? [FEED_LOSS] : []);
      const lines = [
        ...(await says(c, questions(THE_BILL, DISCOUNTS))),
        ...(await sayWords(c.h, 'Help.')),
        ...(await says(c, UNSUPPORTED)),
      ];
      expect(lines).toEqual([
        `${answerNow(c, THE_BILL)} ${answerNow(c, DISCOUNTS)}`,
        'I cannot check the bill right now. Please ask again in a little while. To hear the keys, say, which keys.',
        "I can't help with that. Say help to hear what you can ask.",
      ]);
      expect(lines.join(' ')).not.toMatch(/coffee|rice|bread|tea\b|rupee/iu);
    },
  );

  it('[T03] a list whose bill cannot be checked by the time the caller says yes gives no part of it', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    c.h.fakes.register.setAvailability('gap');
    const said = await sayWords(c.h, 'Go on.');
    expect(said).toEqual([answerNow(c, THE_BILL)]);
    expect(said.join(' ')).not.toMatch(/coffee|rice|bread|tea\b|rupee/iu);
    expect(said.join(' ')).not.toContain(GO_ON);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Shall I go on
 * ------------------------------------------------------------------------------------------ */

describe('[F02] "Shall I go on?" after the first part of a long list', () => {
  it.each(MODES)(
    '[F02] on a %s call: a yes gives the rest with the total, once, with no model asked',
    async (mode) => {
      const c = await longBill(mode);
      await askedToGoOn(c);
      const before = handed(c.h);
      const rest = await sayWords(c.h, 'Yes.');
      expect(rest).toEqual([SECOND_PART(c)]);
      expect(rest[0]).toContain(answerNow(c, TOTAL));
      expect(rest[0]).not.toContain(GO_ON);
      expect(handed(c.h), 'read from a closed list').toBe(before);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
      // The list is at its end: a yes now is any other yes.
      expect(await sayWords(c.h, 'Yes.')).toEqual([]);
      expect(handed(c.h)).toBe(before + 1);
      nothingDone(c.h);
    },
  );

  it.each(['Yes, please.', 'Go ahead.', 'Go on.', 'Continue.', 'More.', 'Next.'])(
    '[F02] "%s" goes on',
    async (words) => {
      const c = await longBill();
      await askedToGoOn(c);
      expect(await sayWords(c.h, words)).toEqual([SECOND_PART(c)]);
      nothingDone(c.h);
    },
  );

  it.each(['No.', 'No, thank you.', 'Stop.', "That's enough."])(
    '[F02] "%s" ends it with "All right.", and a yes after that is any other yes',
    async (words) => {
      const c = await longBill();
      await askedToGoOn(c);
      const before = handed(c.h);
      expect(await sayWords(c.h, words)).toEqual([ALL_RIGHT]);
      expect(handed(c.h)).toBe(before);
      expect(await sayWords(c.h, 'Yes.')).toEqual([]);
      expect(handed(c.h)).toBe(before + 1);
      nothingDone(c.h);
    },
  );

  it('[F02] anything else goes its ordinary way, and ends it', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    expect(await says(c, questions(TOTAL))).toEqual([answerNow(c, TOTAL)]);
    c.resolver.next = { kind: 'abandoned' };
    const before = handed(c.h);
    expect(await sayWords(c.h, 'Go on.')).toEqual([]);
    expect(handed(c.h)).toBe(before + 1);
    nothingDone(c.h);
  });

  it('[F02] a key ends it: its own line is said, and a yes after it is any other yes', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    expect(await pressKey(c.h, '3')).toEqual([answerNow(c, TOTAL)]);
    const before = handed(c.h);
    expect(await sayWords(c.h, 'Yes.')).toEqual([]);
    expect(handed(c.h)).toBe(before + 1);
    nothingDone(c.h);
  });

  it('[T03][F02] after a repeat by 7 or in words, it belongs to the line said last', async () => {
    for (const again of [
      ({ h }: Call) => pressKey(h, '7'),
      ({ h }: Call) => sayWords(h, 'Say that again.'),
    ]) {
      const c = await longBill();
      await askedToGoOn(c);
      expect(await again(c)).toEqual([FIRST_PART(c)]);
      expect(await sayWords(c.h, 'Yes.')).toEqual([SECOND_PART(c)]);
      // The line said last is the second part: a repeat of it asks nothing.
      expect(await again(c)).toEqual([SECOND_PART(c)]);
      const before = handed(c.h);
      expect(await sayWords(c.h, 'Yes.')).toEqual([]);
      expect(handed(c.h)).toBe(before + 1);
      nothingDone(c.h);
    }
  });

  it('[T03][F02] a repeat after the bill has changed words the first part anew, and the list goes on from that', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    await c.h.settle(60_000);
    c.h.fakes.register.setQuantity(BREAD, 4);
    await c.h.settle(60_000);
    c.h.fresh();
    expect(await pressKey(c.h, '7')).toEqual([FIRST_PART(c)]);
    expect(await sayWords(c.h, 'Yes.'), 'nothing changed since that line').toEqual([
      SECOND_PART(c),
    ]);
  });

  it('[T03][F02] when the bill has changed since, the list is said from its start, after saying so', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    await c.h.settle(60_000);
    c.h.fakes.register.setQuantity(TEA, 3);
    await c.h.settle(60_000);
    c.h.fresh();
    expect(await sayWords(c.h, 'Go on.')).toEqual([`${CHANGED} ${FIRST_PART(c)}`]);
    expect(await sayWords(c.h, 'Go on.')).toEqual([SECOND_PART(c)]);
    nothingDone(c.h);
  });

  it('[F02] a checkout marked ready changes nothing on the bill, so the list goes on', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    c.h.fakes.register.setState('READY');
    await c.h.settle(AFTER_MS);
    c.h.fresh();
    expect(await sayWords(c.h, 'Yes.')).toEqual([SECOND_PART(c)]);
  });

  it('[F02] an answer to it is no failure and sets the row of failures back', async () => {
    const c = await longBill();
    expect(await says(c, TIMEOUT)).toEqual([SORRY_FIRST]);
    await askedToGoOn(c);
    await sayWords(c.h, 'Yes.');
    expect(await says(c, TIMEOUT)).toEqual([SORRY_FIRST]);
  });

  it('[F02] of two long lists in one sentence, only the last goes on', async () => {
    const c = await longBill();
    const sizes = ask('size');
    expect(await says(c, questions(THE_BILL, sizes))).toEqual([
      `${answerNow(c, THE_BILL)} ${MORE} ${answerNow(c, sizes)} ${GO_ON}`,
    ]);
    expect(await sayWords(c.h, 'Yes.')).toEqual([answerNow(c, sizes, 6)]);
  });

  it('[F02] worded again while speech is paused, when nothing said is taken, the line says that there is more and asks nothing', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    const line = c.h.queued.at(-1);
    expect(await pressKey(c.h, '*')).toHaveLength(1);
    expect(line?.render()).toBe(`${answerNow(c, THE_BILL)} ${MORE}`);
    expect(await pressKey(c.h, '*')).toHaveLength(1);
    c.h.freshCalls();
    const before = handed(c.h);
    expect(await sayWords(c.h, 'Yes.'), 'the pause ended it').toEqual([]);
    expect(handed(c.h)).toBe(before + 1);
  });

  it('[F02] the keypad menu ends it, and a yes said there goes on with nothing', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    await openMenu(c.h);
    const inMenu = await sayWords(c.h, 'Yes.');
    expect(inMenu.join(' ')).not.toContain('rupees');
    await pressKey(c.h, '0');
    const before = handed(c.h);
    expect(await sayWords(c.h, 'Go on.')).toEqual([]);
    expect(handed(c.h)).toBe(before + 1);
    nothingDone(c.h);
  });
});

describe('[T06] the yes to "Shall I go on?" is no consent', () => {
  it('[T06] the line that asks is marked as a question of the call’s own; no other answer is', async () => {
    const long = await longBill();
    await askedToGoOn(long);
    expect(long.h.queued.at(-1)?.asksBack).toBe(true);
    await sayWords(long.h, 'Yes.');
    expect(long.h.queued.at(-1)?.asksBack ?? false, 'the last part').toBe(false);
    const short = await linkedCall();
    await says(short, questions(THE_BILL));
    expect(short.h.queued.at(-1)?.asksBack ?? false, 'a list said whole').toBe(false);
  });

  it.each(['Yes.', 'Go on.', 'No.', 'Stop.'])(
    '[T06] "%s" never reaches the gate and never sends, withdraws or drafts, with an open request or none',
    async (words) => {
      for (const requestOpen of [false, true]) {
        const c = await linkedCall({ lines: EIGHT });
        if (requestOpen) await sendRemovalOnLongBill(c);
        const status = c.h.fakes.request.latest()?.status ?? null;
        await askedToGoOn(c);
        const offered = c.h.turns.length;
        await c.h.utter(words);
        await c.h.settle(AFTER_MS);
        expect(c.h.fresh()).toHaveLength(1);
        expect(c.h.turns, 'the words come as speech, not from the gate').toHaveLength(offered + 1);
        expect(c.h.reasons.at(-1), 'no question is read again for them').toBeNull();
        expect(c.h.freshCalls(), 'steps of the dialogs').toEqual([]);
        expect(
          c.h.capture.records().filter(({ event }) => event === 'spokenAnswer'),
          'only the yes that sent the request before',
        ).toHaveLength(requestOpen ? 1 : 0);
        expect(c.h.fakes.request.latest()?.status ?? null).toBe(status);
        expect(c.h.fakes.draft.current()).toBeNull();
        expect(c.h.callSession.gate.pending()).toBeNull();
      }
    },
  );

  /** The removal of the first line is asked for in words, heard to its end, and sent with a yes. */
  async function sendRemovalOnLongBill(c: Call): Promise<void> {
    await says(c, {
      kind: 'change',
      change: { lineId: lineOf(c.h, COFFEE).lineId, proposal: { kind: 'remove' } },
    });
    await hearToTheEnd(c.h);
    await c.h.utter('Yes.');
    await c.h.settle();
    c.h.tracker.finish();
    await c.h.settle(60_000);
    c.h.fresh();
    expect(c.h.fakes.request.open()).not.toBeNull();
  }

  it('[T06] while a request waits, the list asks nothing: it says that there is more, and the question of the request follows', async () => {
    const c = await longBill();
    const change: Resolution = {
      kind: 'change',
      change: { lineId: lineOf(c.h, TEA).lineId, proposal: { kind: 'remove' } },
    };
    const [readback] = await says(c, change);
    await hearToTheEnd(c.h);
    expect(await says(c, questions(THE_BILL))).toEqual([
      `${answerNow(c, THE_BILL)} ${MORE}`,
      readback,
    ]);
    expect(c.h.queued.some(({ asksBack }) => asksBack === true)).toBe(false);
    // "Go on" is no yes to the request, and goes on with nothing.
    c.resolver.next = UNSUPPORTED;
    const said = await sayWords(c.h, 'Go on.');
    expect(said).toEqual(["I can't help with that.", readback]);
    expect(c.h.fakes.requests.sent()).toEqual([]);
  });

  it('[T06] a request that comes to wait ends it: a yes then is the answer to the request, once that was heard to its end, and the list is not gone on with', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    const [readback, ...none] = await says(c, {
      kind: 'change',
      change: { lineId: lineOf(c.h, TEA).lineId, proposal: { kind: 'remove' } },
    });
    expect(none).toEqual([]);
    expect(readback).toMatch(/^Tea, .* Please say yes to send it, or no to cancel it\.$/u);
    await hearToTheEnd(c.h);
    await c.h.utter('Yes.');
    await c.h.settle();
    expect(c.h.fresh()).toEqual([
      requestStatusAnswer(c.h.fakes.request.latest(), c.h.fakes.query.view()),
    ]);
    expect(c.h.fakes.requests.sent()).toHaveLength(1);
    // Nor once the request is settled.
    await c.h.settle(60_000);
    c.h.fresh();
    const before = handed(c.h);
    c.resolver.next = { kind: 'abandoned' };
    expect(await sayWords(c.h, 'Go on.')).toEqual([]);
    expect(handed(c.h)).toBe(before + 1);
  });

  it('[T06] a yes said to it as a request begins to wait is not the yes to the request', async () => {
    const c = await longBill();
    await askedToGoOn(c);
    c.resolver.next = {
      kind: 'change',
      change: { lineId: lineOf(c.h, TEA).lineId, proposal: { kind: 'remove' } },
    };
    c.h.speak('Remove the tea.');
    c.h.speak('Yes.');
    await c.h.settle(AFTER_MS);
    expect(c.h.fakes.requests.sent()).toEqual([]);
  });

  it.each(['laneReset', 'laneCancelled', 'sessionEnded'] as const)(
    '[F02] it does not outlast the link (%s): nothing of the list is said after its end, also when the line is worded again',
    async (reason) => {
      const c = await longBill();
      await askedToGoOn(c);
      const asking = c.h.queued.at(-1);
      c.h.fakes.pairing.endLink(reason);
      await c.h.settle(100);
      c.h.fresh();
      expect(asking?.render() ?? '').not.toContain(GO_ON);
      c.h.speak('Yes.');
      await c.h.settle(AFTER_MS);
      expect(c.h.fresh().join(' ')).not.toMatch(/rupees|coffee|rice|bread|tea\b/iu);
      expect(c.h.fakes.requests.sent()).toEqual([]);
      expect(c.h.trace.filter((step) => step.startsWith('facade request.'))).toEqual([]);
    },
  );

  it('[F02] nor does the answer of one call go on in another', async () => {
    const one = await longBill();
    const other = await longBill();
    await askedToGoOn(one);
    other.resolver.next = { kind: 'abandoned' };
    expect(await sayWords(other.h, 'Yes.')).toEqual([]);
    expect(await sayWords(one.h, 'Yes.')).toEqual([SECOND_PART(one)]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * The line nobody heard
 * ------------------------------------------------------------------------------------------ */

describe('[T12] an answer to open questions that the caller’s voice cut off', () => {
  /** The caller speaks over the line sent last: before any of it was heard, or once a part was. */
  async function over(c: Call, words: string, heard: string | null = null): Promise<string[]> {
    const { h } = c;
    await h.settle(300);
    const platform = (...wires: readonly Parameters<typeof inbound>[0][]): void => {
      for (const wire of wires) h.callSession.onMessage(inbound(wire));
    };
    if (heard === null) platform(CALLER_ON, INTERRUPT);
    else platform(SPEECH_ON, CALLER_ON, SPEECH_OFF, piece(heard), INTERRUPT);
    await h.settle(500);
    platform(CALLER_OFF, prompt(words));
    await h.settle();
    return h.fresh();
  }
  /** A call that has reported its own speech, so that it can tell what nobody heard. */
  async function reporting(c: Call): Promise<Call> {
    c.h.callSession.onMessage(inbound(SPEECH_ON));
    c.h.callSession.onMessage(inbound(SPEECH_OFF));
    await c.h.settle();
    return c;
  }

  it.each([
    { by: 'an unsupported request', next: UNSUPPORTED, line: CANNOT_HELP_FIRST },
    { by: 'a model that is too slow', next: TIMEOUT, line: SORRY_FIRST },
    {
      by: 'words that could not all be used',
      next: NOT_ALL_HEARD,
      line: `${NOT_ALL} Please say it again in fewer words.`,
    },
  ])('[T12] is said again, once, before the line for $by', async ({ next, line }) => {
    const c = await reporting(await linkedCall());
    const answer = answerNow(c, THE_BILL);
    expect(await says(c, questions(THE_BILL))).toEqual([answer]);
    c.resolver.next = next;
    expect(await over(c, 'Some other words.')).toEqual([answer, line]);
  });

  it('[T12] is left behind by new questions, and is not said again once a part of it was heard', async () => {
    const c = await reporting(await linkedCall());
    await says(c, questions(THE_BILL));
    c.resolver.next = questions(TOTAL);
    expect(await over(c, 'Some other words.')).toEqual([answerNow(c, TOTAL)]);
    const heard = await reporting(await linkedCall());
    await says(heard, questions(THE_BILL));
    heard.resolver.next = UNSUPPORTED;
    expect(await over(heard, 'Some other words.', 'Instant coffee, two')).toEqual([
      CANNOT_HELP_FIRST,
    ]);
  });

  it('[T06][F02] a yes that cut off "Shall I go on?" before any of it was heard is no answer to it; after a part was heard it is', async () => {
    const c = await reporting(await longBill());
    await askedToGoOn(c);
    const before = handed(c.h);
    expect(await over(c, 'Yes.')).toEqual([]);
    expect(handed(c.h)).toBe(before + 1);
    const heard = await reporting(await longBill());
    await askedToGoOn(heard);
    expect(await over(heard, 'Yes.', 'Instant coffee, one')).toEqual([SECOND_PART(heard)]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Refusals
 * ------------------------------------------------------------------------------------------ */

describe('[F05] refusals of words that could not all be used, and of words that were understood', () => {
  const FIRST = `${NOT_ALL} Please say it again in fewer words.`;
  const KEYS = `${FIRST} Press the hash key for the keypad menu, or 0 for help.`;

  it('[T12][F05] not all used: a failure in the row, with what to do first and the keys from the second on', async () => {
    const c = await linkedCall();
    expect(await says(c, NOT_ALL_HEARD)).toEqual([FIRST]);
    expect(await says(c, NOT_ALL_HEARD)).toEqual([KEYS]);
    expect(await says(c, questions(TOTAL))).toEqual([answerNow(c, TOTAL)]);
    expect(await says(c, TIMEOUT)).toEqual([SORRY_FIRST]);
    expect(await says(c, NOT_ALL_HEARD), 'second in a row, after another kind').toEqual([KEYS]);
  });

  it('[T06][F05] not all used, while a request waits: its first sentence alone, and the question again as after unclear words', async () => {
    const c = await linkedCall();
    await draftRemoval(c.h);
    await hearToTheEnd(c.h);
    const waits = pendingOf(c.h).id;
    expect(await says(c, NOT_ALL_HEARD)).toEqual([NOT_ALL, REMOVAL]);
    expect(c.h.reasons.at(-1)).toBe('unclear');
    expect(pendingOf(c.h).id).toBe(waits);
    const [first, question] = await says(c, NOT_ALL_HEARD);
    expect(first).toBe(NOT_ALL);
    expect(question, 'the second in a row names the keys').toContain('press 1 for yes, 2 for no');
    expect(c.h.fakes.requests.sent()).toEqual([]);
  });

  it.each(['notARequest', 'declined', 'noOwnPrice'] as const)(
    '[T12][F05] %s was understood: it sets the row back, and a question that waits is read again as after an answer',
    async (reason) => {
      const refusal: Resolution = { kind: 'refuse', reason, item: null };
      const c = await linkedCall();
      expect(await says(c, TIMEOUT)).toEqual([SORRY_FIRST]);
      const [line, ...none] = await says(c, refusal);
      expect(none).toEqual([]);
      expect(line).toMatch(/Nothing was sent\.$/u);
      expect(await says(c, TIMEOUT)).toEqual([SORRY_FIRST]);
      await draftRemoval(c.h);
      await hearToTheEnd(c.h);
      expect(await says(c, refusal)).toEqual([line, REMOVAL]);
      expect(c.h.reasons.at(-1)).toBe('answered');
      expect(c.h.fakes.requests.sent()).toEqual([]);
    },
  );
});
