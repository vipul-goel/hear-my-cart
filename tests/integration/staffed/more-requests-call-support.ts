import type { Basket, Intent, IntentRef, RequestTopic } from '@hear-my-cart/contracts';
import { defaultFakeIntent } from '@hear-my-cart/server/ai';
import { expect } from 'vitest';

import basketFixture from '../../../fixtures/basket.json' with { type: 'json' };
import {
  ON_SCREEN,
  SENDING,
  hearUntilSilent,
  type Cashier,
  type ModelAnswer,
  type Party,
  type World,
} from './helpers/index.js';
import { billHeld } from './more-requests-support.js';

/*
 * What the tests of a whole call share that leads to an item being asked for, or to the help of the
 * cashier, by what the caller says (docs/FEATURES.md, F04 and F06). The words of a sentence that no
 * document fixes are checked for what they must name and what they must not claim, never word for word.
 */

/** How every readback of a request ends, word for word. */
export const HOW_TO_ANSWER = ' Please say yes to send it, or no to cancel it.';

/** The readback of one packet of filter coffee to be added, word for word. */
export const ADD_ONE_FILTER_COFFEE =
  'Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees?' +
  HOW_TO_ANSWER;

export const DONE_LINE = 'The cashier marked your request as done.';
export const CHECK_LINE = 'The cashier would like to check with you.';

/** What no line may say of a topic: that somebody came, or that a thing was given, done or paid. */
export const CLAIMS =
  /\b(?:came|coming|(?:has|have) come|on (?:the|their|its|his|her) way|gave|given|got you|brought|exchanged|swapped|replaced|packed|carried|paid|settled|solved|fixed|approved|confirmed|verified)\b/i;

/* ------------------------------------------------------------------------------------------ *
 * What the model makes of the words
 * ------------------------------------------------------------------------------------------ */

/** The words read by the rules of the built-in mock provider, as they stand. */
export const byItsWords: ModelAnswer = (context) => ({
  kind: 'intent',
  intent: defaultFakeIntent(context),
});

/** An answer about one item of the store, whether or not it is on the bill. Its label starts so. */
export function aboutStoreItem(name: string, intent: (ref: IntentRef) => Intent): ModelAnswer {
  return ({ candidates, storeItems = [] }) => {
    const named = [...candidates, ...storeItems].filter(({ label }) =>
      label.toLowerCase().startsWith(`${name.toLowerCase()} `),
    );
    const [only, ...others] = named;
    if (only === undefined || others.length > 0) throw new Error(`"${name}" is not one item.`);
    return { kind: 'intent', intent: intent(only.ref) };
  };
}

/* ------------------------------------------------------------------------------------------ *
 * Sentences
 * ------------------------------------------------------------------------------------------ */

/** A sentence of a caller that asks for something, and what its question must say. */
export interface InWords {
  readonly words: string;
  /** What the question must name. */
  readonly names: RegExp;
  /** What the card holds. */
  readonly card: Readonly<Record<string, unknown>>;
  /** What the caller said and the question must not pass on. */
  readonly hides?: RegExp;
}

export const A_FILTER_COFFEE: InWords = {
  words: 'Add a filter coffee.',
  names:
    /^Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees\?/,
  card: { kind: 'addItem', itemName: 'Filter coffee', size: '200 g', requestedQuantity: 1 },
};
export const TWO_FILTER_COFFEES: InWords = {
  words: 'Add two packets of filter coffee.',
  names: /^Ask the cashier to add two packets of filter coffee, two hundred grams, at /,
  card: { kind: 'addItem', itemName: 'Filter coffee', size: '200 g', requestedQuantity: 2 },
};

const topic = (
  words: string,
  of: RequestTopic,
  names: RegExp,
  hides?: RegExp,
): InWords & { readonly topic: RequestTopic } => ({
  words,
  topic: of,
  names,
  card: { kind: 'topic', topic: of },
  ...(hides === undefined ? {} : { hides }),
});

/** One sentence for each of the nine topics, two of them about an item and without one. */
export const EVERY_TOPIC: readonly (InWords & { readonly topic: RequestTopic })[] = [
  topic('I have a question for the cashier about the tea.', 'itemQuestion', /\btea\b/i),
  topic('I want to ask the cashier about one of the items.', 'itemQuestion', /\ban item\b/i),
  topic('This packet of tea is torn.', 'itemReplacement', /\btea\b/i, /\btorn\b/i),
  topic('This packet is torn.', 'itemReplacement', /\bitem\b/i, /\btorn\b/i),
  topic('Do you have oat milk?', 'itemNotInStore', /\bitem\b.*\bnot\b/i, /\b(?:oat|milk)\b/i),
  topic('I need a bag.', 'bag', /\bbag\b/i),
  topic('Can someone help me carry this?', 'packingHelp', /\b(?:pack|carry)/i),
  topic('Can I pay by card?', 'payment', /\bpay/i, /\bcard\b/i),
  topic('I need a printed receipt.', 'receipt', /\breceipt\b/i, /\bprinted\b/i),
  topic('Please wait a moment.', 'wait', /\bwait\b/i),
  topic('Can you call someone?', 'talk', /\b(?:talk|speak)\b/i),
];

/* ------------------------------------------------------------------------------------------ *
 * Steps
 * ------------------------------------------------------------------------------------------ */

const CATALOG_NAMES: readonly string[] = basketFixture.catalog.map(({ name }) => name);

/** Every text in a frame, whatever it is nested in, the names of its fields included. */
function textsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(textsIn);
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, inner]) => [key, ...textsIn(inner)]);
}

/**
 * The texts of these frames that hold what the caller said, whatever its capitals and its last stop.
 * A caller can say no more than the name of an item, which the bill and the card show from the store's
 * list. Then a text may be that name, letter for letter as the list has it, and nothing beside it: the
 * sentence as the caller's words came, with its full stop, is not that.
 */
export function wordsPassedOn(frames: readonly unknown[], said: string): string[] {
  const bare = said.toLowerCase().replace(/[.?!]+$/u, '');
  // An answer of one word is no sentence: "yes" can be part of any other word.
  if (!bare.includes(' ')) return [];
  const own = CATALOG_NAMES.find((name) => name.toLowerCase() === bare);
  return textsIn(frames).filter((text) => text.toLowerCase().includes(bare) && text !== own);
}

/** Nothing of the caller's words reaches the cashier's side, in any frame sent to that register. */
export function expectWordsKept({ cashier, caller }: Party): void {
  const frames = cashier.received().map(({ frame }) => frame);
  for (const said of caller.spoken()) {
    expect(wordsPassedOn(frames, said), `"${said}" on the cashier's side`).toEqual([]);
  }
}

/** The caller says it, and it is read back in one message. It is still playing: nothing was sent. */
export async function askInWords(
  world: World,
  { cashier, caller }: Party,
  asked: InWords,
): Promise<string> {
  const before = cashier.cards().length;
  world.model.whenAsked(asked.words, byItsWords);
  const heard = await caller.say(asked.words);
  expect(heard, 'one message with the question').toHaveLength(1);
  const [question = ''] = heard;
  expect(question).toMatch(asked.names);
  expect(question.endsWith(`?${HOW_TO_ANSWER}`), question).toBe(true);
  if (asked.hides !== undefined) expect(question).not.toMatch(asked.hides);
  expect(cashier.cards(), 'nothing is sent by asking').toHaveLength(before);
  return question;
}

/** The same, heard out and sent by a fresh 1: the card is on the screen, and all is heard out. */
export async function sendInWords(world: World, party: Party, asked: InWords): Promise<void> {
  const { cashier, caller } = party;
  const before = cashier.cards().length;
  await askInWords(world, party, asked);
  await caller.hearReadbackOut();
  expect(caller.heard()).toEqual([]);
  expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
  expect(cashier.cards(), 'one fresh 1, one card').toHaveLength(before + 1);
  expect(cashier.card()).toMatchObject({ ...asked.card, status: 'DELIVERED' });
  await hearUntilSilent(world, caller);
  expect(caller.heard()).toEqual([]);
  caller.read();
}

/** Everything the call says from now until it is silent: to the caller, and read of the bill. */
export async function hearAll(
  world: World,
  { caller }: Party,
): Promise<{ readonly said: string[]; readonly read: string[] }> {
  await hearUntilSilent(world, caller);
  return { said: caller.heard(), read: caller.read() };
}

/** The bill as it stands, to be held against later. */
export const billNow = (world: World, cashier: Cashier): Basket =>
  structuredClone(billHeld(world, cashier));
