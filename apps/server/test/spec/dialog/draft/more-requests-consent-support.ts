import type { IntentRef, Request, RequestTopic, Sku } from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import type { FakeIntentStep, IntentContext } from '../../../../src/ai/index.js';
import {
  QuestionCall,
  SPOKEN_MS,
  answerWith,
  type Mode,
  type Tracker,
} from './spoken-consent-support.js';

/*
 * What the tests of the consent to two more kinds of request share (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, F05 and section 6.5): an item of the store to be added to the bill, and the help
 * of the cashier with one topic. The second is asked for by the shopper, or offered by the call
 * itself when it has no answer to a question.
 *
 * The bill of every call is the sample bill. The store sells filter coffee, which is not on it.
 */

export const HOW_TO_SEND = ' Please say yes to send it, or no to cancel it.';
/** In place of that sentence when the keys are due. */
export const WITH_KEYS = ' Say yes or no, or press 1 for yes, 2 for no.';
/** The short line of a question that neither the bill nor the store's list can answer. */
export const NO_ANSWER = "I don't have that information.";
/** What the caller hears when nobody has answered an offer of the call for 10 seconds. */
export const LAPSED = 'All right, nothing was sent.';
export const LAPSE_MS = 10_000;

/** An item of the store or of the bill, by the reference that the model was given for it. */
function referTo(context: IntentContext, item: string): IntentRef {
  const found = [...context.candidates, ...(context.storeItems ?? [])].find(({ label }) =>
    label.toLowerCase().startsWith(item),
  );
  if (found === undefined) throw new Error(`The ${item} was not sent to the model.`);
  return found.ref;
}

type Step = (context: IntentContext) => FakeIntentStep;

/** The model reads: so many of this item to be added. */
export const adds =
  (item: string, quantity: number): Step =>
  (context) =>
    answerWith({ kind: 'addDraft', ref: referTo(context, item), quantity });

/** The model reads: the cashier is wanted for this topic, about this item when one is given. */
export const calls =
  (topic: RequestTopic, item?: string): Step =>
  (context) =>
    answerWith({
      kind: 'topicDraft',
      topic,
      ...(item === undefined ? {} : { ref: referTo(context, item) }),
    });

/** The model reads: a question that the data cannot answer, about this item when one is given. */
export const unanswerable =
  (item?: string): Step =>
  (context) =>
    answerWith({
      kind: 'questions',
      questions: [
        item === undefined
          ? { ask: 'noData', of: 'all', refs: [], number: 0 }
          : { ask: 'noData', of: 'named', refs: [referTo(context, item)], number: 0 },
      ],
    });

/** What the cashier is sent, as far as a request says it. */
export type Wanted =
  | { readonly kind: 'addItem'; readonly sku: Sku; readonly quantity: number }
  | { readonly kind: 'topic'; readonly topic: RequestTopic; readonly about: Sku | null };

export interface Ask {
  readonly title: string;
  readonly words: string;
  readonly step: Step;
  /** True when the call offers it by itself: the caller only asked a question. */
  readonly offered: boolean;
  /** The question, word for word, or what it must and must not hold where no document fixes it. */
  readonly question: string | { readonly like: readonly RegExp[]; readonly unlike: RegExp };
  readonly wanted: Wanted;
}

export const ADD_ONE: Ask = {
  title: 'one filter coffee to be added',
  words: 'Add a filter coffee.',
  step: adds('filter coffee', 1),
  offered: false,
  question:
    'Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees?',
  wanted: { kind: 'addItem', sku: 'COF-F', quantity: 1 },
};
export const OTHER_TEA: Ask = {
  title: 'a different one of the tea',
  words: 'This packet of tea is torn.',
  step: calls('itemReplacement', 'tea'),
  offered: false,
  question: {
    like: [/\btea\b/, /\b(?:different|another|other|replace|exchange)\b/],
    unlike: /torn/i,
  },
  wanted: { kind: 'topic', topic: 'itemReplacement', about: 'TEA' },
};
export const A_BAG: Ask = {
  title: 'a bag',
  words: 'I need a bag.',
  step: calls('bag'),
  offered: false,
  question: { like: [/\bbag\b/], unlike: /\b(?:need|rice)\b/i },
  wanted: { kind: 'topic', topic: 'bag', about: null },
};
export const ABOUT_TEA: Ask = {
  title: 'the offer after a question about the tea',
  words: 'When does the tea expire?',
  step: unanswerable('tea'),
  offered: true,
  question: 'Ask the cashier about the tea?',
  wanted: { kind: 'topic', topic: 'itemQuestion', about: 'TEA' },
};
export const ABOUT_NONE: Ask = {
  title: 'the offer after a question that names no item',
  words: 'When does this expire?',
  step: unanswerable(),
  offered: true,
  question: 'Ask the cashier a question about an item?',
  wanted: { kind: 'topic', topic: 'itemQuestion', about: null },
};

export const REQUESTS: readonly Ask[] = [ADD_ONE, OTHER_TEA, A_BAG];
export const OFFERS: readonly Ask[] = [ABOUT_TEA, ABOUT_NONE];
export const ASKS: readonly Ask[] = [...REQUESTS, ...OFFERS];

/** Fails unless this is the question alone: one question, which says no more than it may. */
export function expectQuestion({ question }: Ask, said: string): void {
  if (typeof question === 'string') {
    expect(said).toBe(question);
    return;
  }
  expect(said).toMatch(/^Ask the cashier [^?.!]+\?$/);
  for (const pattern of question.like) expect(said).toMatch(pattern);
  expect(said).not.toMatch(question.unlike);
}

/** A whole call on which one of these is asked for or offered, and read back. */
export class MoreCall extends QuestionCall {
  #ask: Ask;
  #asks = '';

  constructor(ask: Ask, mode: Mode, tracker: Tracker) {
    super({ kind: 'draft', mode, tracker });
    this.#ask = ask;
  }

  /** The question alone, as it was read first. */
  override get asks(): string {
    return this.#asks;
  }

  override get question(): string {
    return `${this.#asks}${HOW_TO_SEND}`;
  }

  override get withKeys(): string {
    return `${this.#asks}${WITH_KEYS}`;
  }

  /**
   * The caller says the words, and what they get is one message: for an offer the short line, and
   * then the question with how to answer it. It was sent just now, and nothing of it was played.
   */
  async reads(ask: Ask = this.#ask): Promise<void> {
    this.#ask = ask;
    this.reply(ask.words, ask.step);
    this.heard();
    await this.speak(ask.words);
    const heard = this.heard();
    expect(heard, ask.words).toHaveLength(1);
    const [line = ''] = heard;
    const before = ask.offered ? `${NO_ANSWER} ` : '';
    expect(line.startsWith(before), line).toBe(true);
    expect(line.endsWith(HOW_TO_SEND), line).toBe(true);
    this.#asks = line.slice(before.length, -HOW_TO_SEND.length);
    expectQuestion(ask, this.#asks);
    expect(this.gate(), 'it waits, and was not heard yet').toBe('reading');
  }

  /** Nothing was ever sent on this call. */
  expectNoneSent(why = 'nothing was sent'): void {
    expect(this.sent(), why).toBe(0);
    expect(this.fakes.requests.sent(), why).toEqual([]);
  }

  /** Exactly this was sent on the call, once, and nothing else. */
  expectSentOnly(ask: Ask = this.#ask): void {
    expect(this.sent(), 'sent').toBe(1);
    const sent = this.fakes.requests.sent();
    expect(sent).toHaveLength(1);
    expect(sent.map((request) => this.#asWanted(request))).toEqual([ask.wanted]);
  }

  #asWanted(request: Request): Wanted | null {
    if (request.kind === 'addItem') {
      return { kind: 'addItem', sku: request.sku, quantity: request.quantity };
    }
    if (request.kind !== 'topic') return null;
    const { topic } = request;
    if (!('lineId' in request)) return { kind: 'topic', topic, about: null };
    const view = this.fakes.query.view();
    const line = view.available
      ? view.lines.find(({ lineId }) => lineId === request.lineId)
      : undefined;
    return { kind: 'topic', topic, about: line?.item.sku ?? null };
  }
}

/** A call with its bill read out, on which the question was sent just now. */
export async function askingFor(ask: Ask, mode: Mode, tracker: Tracker): Promise<MoreCall> {
  const call = new MoreCall(ask, mode, tracker);
  await call.linked();
  await call.reads();
  return call;
}

/** The ways in which an answer does not count. Each begins as the question was sent just now. */
export const WRONG_WAYS: readonly {
  readonly title: string;
  readonly give: (call: MoreCall) => Promise<void>;
  /**
   * True when the caller was heard and no finished words came of it. The next yes can be taken to
   * belong to that sound: then it does not count, and the question is read again.
   */
  readonly leavesASound?: boolean;
}[] = [
  { title: 'a yes before the question ends', give: (call) => call.speak('Yes.') },
  {
    title: 'a yes too soon after the message',
    give: async (call) => {
      await call.untilArmed();
      await call.words('Yes.');
    },
  },
  {
    title: 'a yes that is not finished',
    give: async (call) => {
      await call.untilArmed();
      await call.frame('promptPartial', { text: 'Yes' });
      await call.pass(3_500);
    },
    leavesASound: true,
  },
  {
    title: 'a 1 that cuts the question off',
    give: (call) => call.player.cutWithKey('1', { pass: call.pass }),
  },
  { title: 'an early 1, with the question played on', give: (call) => call.press('1') },
  {
    title: 'digits typed ahead',
    give: async (call) => {
      await call.player.cutWithKey('1', { pass: call.pass });
      await call.press('11');
    },
  },
  {
    title: 'the question interrupted by a sound',
    give: async (call) => {
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutBySound({ pass: call.pass });
      await call.pass(SPOKEN_MS);
    },
    leavesASound: true,
  },
];

export const FRESH = ['yes', '1'] as const;

/** The question was heard to its end, and this answer to it counts. */
export async function freshly(call: MoreCall, answer: (typeof FRESH)[number]): Promise<void> {
  await call.untilArmed();
  if (answer === '1') await call.press('1');
  else await call.answer('Yes.');
}
