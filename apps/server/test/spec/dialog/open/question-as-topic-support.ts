import { expect } from 'vitest';

import type { ModelReply } from '../resolve/resolver-harness.js';
import {
  HOW_TO_ANSWER,
  UNSUPPORTED,
  callOn,
  expectReading,
  heardOut,
  type Mode,
  type OpenCall,
} from './call-open-support.js';
import {
  SAY_AGAIN,
  callCashier,
  draftsOf,
  expectNothingDrafted,
} from './more-requests-open-support.js';
import { labelOf, proposing, reply, skuOf, type BillName, type ItemName } from './open-support.js';

/*
 * What the tests share of a reply that takes the caller's words for the topic "a question about an
 * item", whatever they were (docs/FEATURES.md, F02, F04 and section 6.5): the replies, the lines that
 * may come of it, and what has to hold after each of them.
 */

/** The item that the reply gives with the topic; `none` when it gives none. */
export type Given = ItemName | 'none';

/** Each item of the sample bill, one that the store sells and that is not on it, and none. */
export const EVERY_GIVEN: readonly Given[] = ['coffee', 'rice', 'bread', 'tea', 'filter', 'none'];

/** The reply that makes the topic of the words, about this item or about none. */
export const asTopic = (given: Given): ModelReply =>
  proposing(callCashier('itemQuestion', given === 'none' ? undefined : given));

/** The count of each line of the sample bill, as a question of how many is answered. */
export const COUNT_OF = {
  coffee: 'Instant coffee. Two packets are on the register.',
  rice: 'Rice. One bag is on the register.',
  bread: 'Bread. One loaf is on the register.',
  tea: 'Tea. One box is on the register.',
} as const;
export type OnSample = keyof typeof COUNT_OF;

export const NO_DATA_LINE = "I don't have that information.";

/** The question of a request for help about this item, or about none. */
export const helpQuestion = (about: ItemName | null): string =>
  about === null
    ? 'Ask the cashier a question about an item?'
    : `Ask the cashier about the ${labelOf(about)}?`;

/** The call asks which item is meant. It names no item but one that fits the words. */
export function whichItem(named: ItemName | null): RegExp {
  if (named === null) return /^Which item do you mean\?$/;
  const coffees = 'instant coffee or filter coffee|filter coffee or instant coffee';
  const more = named === 'coffee' ? `|Which coffee do you mean: (?:${coffees})\\?` : '';
  return new RegExp(`^(?:Which item do you mean\\?|Do you mean ${labelOf(named)}\\?${more})$`);
}

/** What the caller hears, and with it what may be sent afterwards. */
export type Outcome =
  /** The count of this item. */
  | { readonly is: 'count'; readonly of: OnSample }
  /** A question back, and no fact. */
  | { readonly is: 'which'; readonly named: ItemName | null }
  /** The short line that the call does not know, with the offer to ask the cashier. */
  | { readonly is: 'offer'; readonly about: ItemName | null }
  /** The request for help, read back as one that the caller asked for. */
  | { readonly is: 'readback'; readonly about: ItemName | null }
  /** The caller is asked to say it again. */
  | { readonly is: 'again' }
  /** The words were no request. */
  | { readonly is: 'noRequest' };

const NO_REQUEST = 'I did not take that as a request. Nothing was sent.';

function linesOf(outcome: Outcome): string | RegExp {
  switch (outcome.is) {
    case 'count':
      return COUNT_OF[outcome.of];
    case 'which':
      return whichItem(outcome.named);
    case 'offer':
      return `${NO_DATA_LINE} ${helpQuestion(outcome.about)}${HOW_TO_ANSWER}`;
    case 'readback':
      return `${helpQuestion(outcome.about)}${HOW_TO_ANSWER}`;
    case 'again':
      return SAY_AGAIN;
    case 'noRequest':
      return NO_REQUEST;
  }
}

export function inWords(outcome: Outcome): string {
  switch (outcome.is) {
    case 'count':
      return `the count of the ${outcome.of}`;
    case 'which':
      return 'the question which item';
    case 'offer':
      return `the offer about ${outcome.about ?? 'no item'}`;
    case 'readback':
      return `the readback about ${outcome.about ?? 'no item'}`;
    case 'again':
      return 'the wish to hear it again';
    case 'noRequest':
      return 'that it was no request';
  }
}

/** One message was heard, this one. */
export function expectHeard(heard: readonly string[], outcome: Outcome): void {
  const line = linesOf(outcome);
  expect(heard).toEqual([typeof line === 'string' ? line : expect.stringMatching(line)]);
}

/** Nothing was drafted, and neither a 1 nor a yes sends anything. */
export async function expectNothingComesOfAYes(call: OpenCall): Promise<void> {
  expectNothingDrafted(call);
  await call.press('1');
  await call.say('Yes.', UNSUPPORTED);
  expectNothingDrafted(call);
}

/** The request waits. Nothing is sent before it was heard out; then a yes sends it alone, once. */
export async function expectSentByOneYes(call: OpenCall, about: ItemName | null): Promise<void> {
  const { requests, register } = call.h.fakes;
  expect(draftsOf(call), 'drafts').toBe(1);
  await heardOut(call);
  expect(requests.sent(), 'sent before the yes').toEqual([]);
  await call.say('Yes.');
  const [request, ...more] = requests.sent();
  expect(more).toEqual([]);
  expect(request).toMatchObject({ kind: 'topic', topic: 'itemQuestion' });
  const lineId = about === null ? null : register.line(skuOf(about))?.lineId;
  expect(lineId).toBeDefined();
  expect(request !== undefined && 'lineId' in request ? request.lineId : null).toBe(lineId);
  await call.say('Yes.', UNSUPPORTED);
  expect(requests.sent(), 'a second yes').toHaveLength(1);
}

/** What was heard is this, and only what may be sent is sent by a yes after it. */
export async function expectOutcome(
  call: OpenCall,
  heard: readonly string[],
  outcome: Outcome,
): Promise<void> {
  expectHeard(heard, outcome);
  if (outcome.is !== 'offer' && outcome.is !== 'readback') {
    await expectNothingComesOfAYes(call);
    return;
  }
  expectReading(call, heard[0] ?? '');
  await expectSentByOneYes(call, outcome.about);
}

/** A call on which the caller has just been told how many there are of this item, or nothing yet. */
export async function callAfter(
  before: OnSample | null,
  bill: BillName = 'sample',
  mode: Mode = 'staffed',
): Promise<OpenCall> {
  const call = await callOn(bill, mode);
  if (before !== null) {
    const words = `How many of the ${labelOf(before)}?`;
    const heard = await call.say(words, reply([{ ask: 'quantity', items: [before] }]));
    expect(heard).toEqual([COUNT_OF[before]]);
    // So long after an answer nobody is still speaking, and nothing else is said.
    await call.h.settle(3_000);
    call.h.fresh();
  }
  return call;
}
