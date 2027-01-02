import type {
  Intent,
  IntentRef,
  OpenQuestion,
  Request,
  RequestCard,
  RequestTopic,
} from '@hear-my-cart/contracts';
import { expect } from 'vitest';

import {
  ITEMS,
  aboutItem,
  openTwoLanes,
  plainAnswer,
  BRISK_WORD_MS,
  markLane,
  type Caller,
  type DemoItem,
  type LaneMark,
  type ModelAnswer,
  type Party,
  type World,
} from './helpers/index.js';
import {
  YES_TOO_EARLY,
  answer,
  listen,
  scriptOtherWords,
  type WrongAnswer,
} from './t06-spoken-support.js';

/*
 * What the tests of an item to be added, of a topic for the cashier and of an offer that the call
 * makes by itself share, on staffed calls and in a demo (docs/FEATURES.md, F02, F05 and section 6.5;
 * docs/TEST_PLAN.md, T05 and T06).
 *
 * The bill is the sample bill, on which there is no filter coffee. The words of the questions are
 * written out here, as far as a document gives them.
 */

export const HOW_TO_SEND = ' Please say yes to send it, or no to cancel it.';
/** The short line of a question that neither the bill nor the store's list can answer. */
export const NO_ANSWER = "I don't have that information.";
/** What is heard when nobody has answered an offer of the call for 10 seconds. */
export const LAPSED = 'All right, nothing was sent.';
export const LAPSE_MS = 10_000;

/* ------------------------------------------------------------------------------------------ *
 * What is asked for, and how the model reads it
 * ------------------------------------------------------------------------------------------ */

/** An answer about the one item of the store that is not on the bill, by the name it starts with. */
export function aboutStoreItem(item: string, intent: (ref: IntentRef) => Intent): ModelAnswer {
  return ({ storeItems = [] }) => {
    const named = storeItems.filter(({ label }) => label.toLowerCase().startsWith(item));
    const [only] = named;
    if (only === undefined || named.length > 1) {
      return { kind: 'failure', failure: 'unavailable' };
    }
    return { kind: 'intent', intent: intent(only.ref) };
  };
}

const noData = (ref?: IntentRef): Intent => {
  const question: OpenQuestion =
    ref === undefined
      ? { ask: 'noData', of: 'all', refs: [], number: 0 }
      : { ask: 'noData', of: 'named', refs: [ref], number: 0 };
  return { kind: 'questions', questions: [question] };
};

/** One thing a caller asks for, or is offered. */
export interface Ask {
  readonly title: string;
  readonly words: string;
  readonly answer: ModelAnswer;
  /** True when the call offers it by itself: the caller only asked a question. */
  readonly offered: boolean;
  /** The question word for word, or what it must and must not hold where no document fixes it. */
  readonly question: string | { readonly like: readonly RegExp[]; readonly unlike: RegExp };
  /** What the card shows of it. */
  readonly card: Readonly<Record<string, unknown>>;
  /** Words that the caller typed and that may stand nowhere on the cashier's side. */
  readonly typed: RegExp;
}

const topicCard = (
  topic: RequestTopic,
  item?: { readonly name: string; readonly size: string },
) => ({
  kind: 'topic',
  topic,
  ...(item === undefined ? {} : { itemName: item.name, size: item.size }),
});
const TEA = { name: 'Tea', size: '250 g' };

const coffeeCard = (requestedQuantity: number) => ({
  kind: 'addItem',
  itemName: 'Filter coffee',
  size: '200 g',
  unitPricePaise: 26_000,
  requestedQuantity,
});

export const ADD_ONE: Ask = {
  title: 'one filter coffee to be added',
  words: 'Add a filter coffee, would you.',
  answer: aboutStoreItem('filter coffee', (ref) => ({ kind: 'addDraft', ref, quantity: 1 })),
  offered: false,
  question:
    'Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees?',
  card: coffeeCard(1),
  typed: /would you/i,
};
export const ADD_TWO: Ask = {
  title: 'two filter coffees to be added',
  words: 'Add two packets of filter coffee, would you.',
  answer: aboutStoreItem('filter coffee', (ref) => ({ kind: 'addDraft', ref, quantity: 2 })),
  offered: false,
  question: {
    like: [
      /^Ask the cashier to add two packets of filter coffee, two hundred grams\b/,
      /\btwo hundred sixty rupees\b/,
    ],
    unlike: /would you/i,
  },
  card: coffeeCard(2),
  typed: /would you/i,
};
export const OTHER_TEA: Ask = {
  title: 'a different one of the tea',
  words: 'This packet of tea is torn.',
  answer: aboutItem('tea', (ref) => ({ kind: 'topicDraft', topic: 'itemReplacement', ref })),
  offered: false,
  question: {
    like: [/\btea\b/, /\b(?:different|another|other|replace|exchange)\b/],
    unlike: /torn/i,
  },
  card: topicCard('itemReplacement', TEA),
  typed: /torn/i,
};
export const A_BAG: Ask = {
  title: 'a bag',
  words: 'I need a bag to carry it home.',
  answer: plainAnswer({ kind: 'topicDraft', topic: 'bag' }),
  offered: false,
  question: { like: [/\bbag\b/], unlike: /\b(?:home|carry|need)\b/i },
  card: topicCard('bag'),
  typed: /carry it|home/i,
};
export const ABOUT_TEA: Ask = {
  title: 'the offer after a question about the tea',
  words: 'When does the tea expire?',
  answer: aboutItem('tea', noData),
  offered: true,
  question: 'Ask the cashier about the tea?',
  card: topicCard('itemQuestion', TEA),
  // The whole word: every card has a field whose name begins with it.
  typed: /\bexpire\b/i,
};
export const ABOUT_NONE: Ask = {
  title: 'the offer after a question that names no item',
  words: 'When does this expire?',
  answer: plainAnswer(noData()),
  offered: true,
  question: 'Ask the cashier a question about an item?',
  card: topicCard('itemQuestion'),
  typed: /\bexpire\b/i,
};

export const REQUESTS: readonly Ask[] = [ADD_ONE, OTHER_TEA, A_BAG];
export const OFFERS: readonly Ask[] = [ABOUT_TEA, ABOUT_NONE];
export const ASKS: readonly Ask[] = [...REQUESTS, ...OFFERS];

/** For `it.each`: the title first. */
export const titled = (asks: readonly Ask[]) => asks.map((ask) => [ask.title, ask] as const);

/** Fails unless this is a reading of exactly that, and gives the question alone. */
export function questionIn({ question, offered }: Ask, line: string): string {
  const before = offered ? `${NO_ANSWER} ` : '';
  expect(line.startsWith(before), line).toBe(true);
  expect(line.endsWith(HOW_TO_SEND), line).toBe(true);
  const asks = line.slice(before.length, -HOW_TO_SEND.length);
  if (typeof question === 'string') expect(asks).toBe(question);
  else {
    expect(asks).toMatch(/^Ask the cashier [^?.!]+\?$/);
    for (const pattern of question.like) expect(asks).toMatch(pattern);
    expect(asks).not.toMatch(question.unlike);
  }
  return asks;
}

/**
 * The caller says the words, and one message answers them: of an offer the short line first, then the
 * question and how to answer it. It is playing. Gives the question alone.
 */
export async function askFor(world: World, caller: Caller, ask: Ask): Promise<string> {
  world.model.whenAsked(ask.words, ask.answer);
  const said = await caller.say(ask.words);
  expect(said, ask.words).toHaveLength(1);
  return questionIn(ask, said[0] ?? '');
}

/* ------------------------------------------------------------------------------------------ *
 * Nothing is sent that was not read and then agreed to
 * ------------------------------------------------------------------------------------------ */

/** The question that a request was sent for, as the caller has to have heard it. */
function questionFor(request: Request, nameOf: (lineId: string) => string): RegExp {
  if (request.kind === 'addItem') {
    return request.quantity === 1
      ? /Ask the cashier to add one packet of filter coffee,/
      : /Ask the cashier to add (?!one )\w+ packets of filter coffee,/;
  }
  if (request.kind !== 'topic') return /Ask the cashier (?:to|for)\b[^?]*\?/;
  if ('lineId' in request) {
    return new RegExp(`Ask the cashier [^?]*\\b${nameOf(request.lineId)}\\b[^?]*\\?`, 'i');
  }
  if (request.topic === 'bag') return /Ask the cashier [^?]*\bbag\b[^?]*\?/;
  return /Ask the cashier [^?]*\bitem\b[^?]*\?/;
}

/**
 * From now on each request of this lane is held against what its caller had heard at the moment it
 * was sent: the last question must be the one for exactly this request, and its reading must have
 * been heard to its end. `check` fails on one for which that is not so.
 */
export function watchSending(
  world: World,
  { cashier, caller }: Party,
): { readonly check: () => void; readonly count: () => number } {
  const wrong: string[] = [];
  let count = 0;
  const { id, generation } = cashier.bill();
  const names = new Map<string, string>();
  world.services.bus.subscribeBasket({ basketId: id, generation }, (event) => {
    if (event.kind !== 'requestChanged' || event.payload.previousStatus !== null) return;
    count += 1;
    const { request } = event.payload;
    for (const line of world.services.store.current(cashier.lane)?.basket.lines ?? []) {
      const item = Object.values(ITEMS).find(({ sku }) => sku === line.sku);
      if (item !== undefined) names.set(line.lineId, item.name);
    }
    const tracker = world.trackers()?.[world.callers().indexOf(caller)];
    const last = tracker?.sent().findLast(({ text }) => /Ask the cashier [^?]*\?/.test(text));
    const wanted = questionFor(request, (lineId) => names.get(lineId) ?? 'an unknown line');
    if (last === undefined || !wanted.test(last.text)) {
      wrong.push(`sent without its question: ${request.kind}, after "${last?.text ?? 'nothing'}"`);
    } else if (tracker?.answer(last.id) !== 'finished') {
      wrong.push(`sent before its question was heard out: "${last.text}"`);
    }
  });
  return {
    count: () => count,
    check: () => {
      expect(wrong).toEqual([]);
      expect(cashier.framesOf('Card').length, 'cards').toBe(count);
    },
  };
}

/* ------------------------------------------------------------------------------------------ *
 * A question on a staffed call
 * ------------------------------------------------------------------------------------------ */

export interface Asked {
  readonly world: World;
  readonly party: Party;
  readonly bystander: LaneMark;
  readonly ask: Ask;
  /** The question alone, as it was read first. */
  readonly asks: string;
  readonly writes: number;
  readonly bill: string;
  readonly sending: ReturnType<typeof watchSending>;
}

/** Two lanes, and this is asked for on the first: its question is playing. */
export async function openAsked(ask: Ask): Promise<Asked> {
  const { world, a, b } = await openTwoLanes();
  a.caller.wordMs = BRISK_WORD_MS;
  scriptOtherWords(world);
  const bystander = markLane(world, b);
  const sending = watchSending(world, a);
  const writes = a.cashier.writes().length;
  const bill = JSON.stringify(a.cashier.bill());
  const asks = await askFor(world, a.caller, ask);
  return { world, party: a, bystander, ask, asks, writes, bill, sending };
}

/** No card was ever sent, none is held, and the bill is as it was. */
export function expectNoCard({ world, party: { cashier }, writes, bill, sending }: Asked): void {
  expect(cashier.framesOf('Card'), 'cards').toEqual([]);
  expect(world.services.requests.openCards(cashier.lane)).toEqual([]);
  expect(cashier.writes(), 'writes to the register').toHaveLength(writes);
  expect(JSON.stringify(cashier.bill())).toBe(bill);
  sending.check();
}

/** What this card holds beside what every card does. */
export function saysOnly(card: RequestCard): Record<string, unknown> {
  const KEPT = ['kind', 'topic', 'itemName', 'size', 'unitPricePaise', 'requestedQuantity'];
  return Object.fromEntries(Object.entries(card).filter(([key]) => KEPT.includes(key)));
}

/** One card was sent, which is this request and nothing of the caller's words; the bill is as it was. */
export function expectOneCard(asked: Asked, ask: Ask = asked.ask): RequestCard {
  const { party, writes, bill, sending } = asked;
  const { cashier } = party;
  const sent = cashier.framesOf('Card').map(({ card }) => card);
  expect(sent, 'cards').toHaveLength(1);
  const card = cashier.card();
  expect(cashier.cards()).toHaveLength(1);
  expect(saysOnly(card)).toEqual(ask.card);
  const shown = JSON.stringify([...cashier.framesOf('Card'), ...cashier.framesOf('CardUpdate')]);
  expect(shown, 'the words of the caller').not.toMatch(ask.typed);
  expect(cashier.writes(), 'the bill is the cashier’s').toHaveLength(writes);
  expect(JSON.stringify(cashier.bill())).toBe(bill);
  sending.check();
  return card;
}

/**
 * Everything is heard to its end until the question is the last thing said and its guard window has
 * passed. When something else was said last, the silence brings the question by itself.
 */
export async function hearAgain(world: World, caller: Caller, asks: string): Promise<void> {
  for (let round = 0; round < 60; round += 1) {
    await caller.hearEverythingOut();
    caller.heard();
    if (caller.lines().at(-1)?.includes(asks) === true) {
      await world.pass(world.config.timing.consentGuardMs);
      expect(caller.heard()).toEqual([]);
      return;
    }
    await world.pass(250);
    caller.heard();
  }
  throw new Error(`The question did not come again. Said last: ${String(caller.lines().at(-1))}`);
}

/**
 * One fresh yes after a wrong answer: the question is heard again first. After a sound without words
 * one yes more is needed: the first is told that it may have come too early.
 */
export async function freshYes(
  world: World,
  caller: Caller,
  asks: string,
  wrong: WrongAnswer,
  nothingYet: () => void,
): Promise<void> {
  await hearAgain(world, caller, asks);
  if (wrong.leavesASound === true) {
    const said = await answer(world, caller, 'Yes.');
    expect(said[0], 'the first yes after the sound').toBe(YES_TOO_EARLY.draft);
    expect(said.at(-1)).toContain(asks);
    nothingYet();
    await hearAgain(world, caller, asks);
  }
  nothingYet();
  await answer(world, caller, 'Yes.');
}

/** A fresh answer to the question, which is playing. Gives what is said to it at once. */
export async function confirm(world: World, caller: Caller, way: 'yes' | '1'): Promise<string[]> {
  await caller.hearReadbackOut();
  expect(caller.heard()).toEqual([]);
  return way === '1' ? caller.press('1') : answer(world, caller, 'Yes.');
}

/** A yes and a 1 that no question waits for, with everything heard out. */
export async function yesAndOne(world: World, caller: Caller): Promise<void> {
  await listen(world, caller, 2_000);
  await answer(world, caller, 'Yes.');
  await listen(world, caller, 1_000);
  await caller.press('1');
  await listen(world, caller, 3_000);
}

export const ADDED: DemoItem = ITEMS.filterCoffee;
