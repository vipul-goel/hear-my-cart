import type { Intent } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { buildIntentContext } from '../context/index.js';
import { defaultFakeIntent } from './index.js';

/*
 * The answers of the built-in rules that whole calls in other suites lean on: those tests speak a
 * sentence and take whatever the rules make of it. They are written down here so that a change of the
 * rules which moves one of them is seen beside the rules.
 */

const BILL = ['Instant coffee 200 g', 'Rice 5 kg', 'Bread 400 g', 'Tea 250 g'];
const NAMES = ['coffee', 'rice', 'bread', 'tea'];

const nameOf = (ref: string | undefined): string =>
  ref === undefined ? '' : ` ${NAMES[Number(ref.slice(1)) - 1] ?? ref}`;

/** An intent in a few words, for the tables below. */
function told(intent: Intent): string {
  switch (intent.kind) {
    case 'query':
      return `${intent.field}${nameOf(intent.ref)}`;
    case 'quantityDraft':
      return `set${nameOf(intent.ref)} to ${String(intent.absoluteQuantity)}`;
    case 'relativeQuantityDraft':
      return `change${nameOf(intent.ref)} by ${String(intent.delta)}`;
    case 'removeDraft':
      return `remove${nameOf(intent.ref)}`;
    case 'reviewDraft':
      return `check${nameOf(intent.ref)} ${intent.subject}`;
    case 'help':
    case 'repeat':
    case 'finish':
    case 'unsupported':
      expect(intent).toEqual({ kind: intent.kind });
      return intent.kind;
    case 'clarify':
      return intent.change === undefined ? 'clarify' : `clarify ${intent.change}`;
    default:
      return JSON.stringify(intent);
  }
}

const answerTo = (utterance: string, earlier: readonly string[] = []): string =>
  told(
    defaultFakeIntent(
      buildIntentContext({
        utterance,
        candidates: BILL.map((label) => ({ key: label, label })),
        recentTurns: earlier.map((text) => ({ speaker: 'caller' as const, text })),
        pendingClarification: null,
      }).context,
    ),
  );

describe('the built-in rules: how much is read', () => {
  const level = (to: string): string => JSON.stringify({ kind: 'reading', level: to });

  it.each([
    ['Can you read every item?', 'items'],
    ['Keep reading.', 'items'],
    ['Read all items as they are scanned.', 'items'],
    ['Could you read only the totals, please?', 'totals'],
    ['Just the total.', 'totals'],
    ['Totals only.', 'totals'],
    ['Can you stop reading?', 'nothing'],
    ["Please don't read the items.", 'nothing'],
    ['Be quiet.', 'nothing'],
  ])('[F03] "%s" sets it', (utterance, to) => {
    expect(answerTo(utterance)).toBe(level(to));
  });

  it.each([
    'Read the whole bill.',
    'What is the total now?',
    'Only the rice.',
    'Read the rice.',
    'Is that the total?',
    "Don't stop reading.",
    'Stop reading the rice.',
    'Stop.',
    'Stop listening.',
    'How many of each item do I have?',
    'Remove the tea.',
    'Tell me the size of every item.',
  ])('[F03] "%s" does not', (utterance) => {
    expect(answerTo(utterance)).not.toContain('reading');
  });
});

describe('the built-in rules: sentences of whole calls', () => {
  it.each([
    ['What is the total?', 'total'],
    ['What is my total?', 'total'],
    ['And the total?', 'total'],
    ['what is the total for the marmalade', 'total'],
    ['what is the total for the pineapple marmalade', 'total'],
    ['Are there any discounts?', 'discount'],
    ['Any discounts?', 'discount'],
    ['Any discount on the rice?', 'discount rice'],
    ['Is there a discount on the tea?', 'discount tea'],
    ['Can they check the rice discount?', 'discount rice'],
    ['How many coffees?', 'quantity coffee'],
    ['how many instant coffees', 'quantity coffee'],
    ['zebra marmalade how many instant coffees', 'quantity coffee'],
    ['How much is the tea?', 'linePrice tea'],
    ['How much is the bread?', 'linePrice bread'],
    ['Can they check the coffee price?', 'linePrice coffee'],
    ['How much is one packet of coffee?', 'linePrice coffee'],
  ])('[F04] "%s" is a question about one fact', (utterance, expected) => {
    expect(answerTo(utterance)).toBe(expected);
  });

  it.each([
    ['Ask them to remove the bread.', 'remove bread'],
    ['Remove the tea', 'remove tea'],
    ['Um, remove the tea.', 'remove tea'],
    ['Drop the bread.', 'remove bread'],
    ['make the instant coffee one', 'set coffee to 1'],
    ['ask them to make the coffee one', 'set coffee to 1'],
    ['Make the bread two', 'set bread to 2'],
    ['One fewer coffee.', 'change coffee by -1'],
    ['Ask them to check the rice discount.', 'check rice discount'],
    ['Ask them to check the discount on the rice.', 'check rice discount'],
  ])('[F04] "%s" is a request', (utterance, expected) => {
    expect(answerTo(utterance)).toBe(expected);
  });

  it.each([
    ['How many are there?', 'quantity coffee'],
    ['How much is it?', 'linePrice coffee'],
    ['Is there a discount on it?', 'discount coffee'],
    ['Ask them to make it one.', 'set coffee to 1'],
    ['Remove it.', 'remove coffee'],
  ])('[F04] after a question about the coffee, "%s" is about the coffee', (utterance, expected) => {
    expect(answerTo(utterance, ['How many coffees?'])).toBe(expected);
  });

  it.each([
    ['Help.', 'help'],
    ['What can I say?', 'help'],
    ['Please say that again.', 'repeat'],
    ['Say that again.', 'repeat'],
    ['Repeat.', 'repeat'],
    ['Pardon?', 'repeat'],
    ['turn on repeat alerts', 'repeat'],
    ['turn off repeat alerts', 'repeat'],
    ['Turn on repeat and discount alerts.', 'repeat'],
    ["I'm finished.", 'finish'],
    // A request that lacks its item.
    ['Remove it.', 'clarify item'],
    ['and the trombone costs more', 'clarify'],
    ['No, I have no more questions.', 'clarify'],
  ])('[F04] "%s" is read as before', (utterance, expected) => {
    expect(answerTo(utterance)).toBe(expected);
  });

  it.each([
    'What about that one?',
    'What about the tea?',
    'Sing me a song.',
    'follow the coffee',
    'Follow the instant coffee.',
    'hello are you there',
    'Is anybody there?',
    'Is the pineapple marmalade dearer than the instant coffee?',
    'Is the tea from the second shelf?',
    'and a trombone for',
    'is the marmalade',
    'is the marmalade next to the trombone',
    'is the marmalade next to the trombone cheaper than the one I had before',
    'marmalade with two gherkins',
    'frobnicate quuxly',
    'It is 121',
    'Have I paid?',
    'The instant one.',
    'yes',
    'yes send it',
    'yes send it press one',
    'Yes, one coffee.',
    'Yes, withdraw it.',
    'No.',
    'One.',
    'Hold on a moment.',
    'Something.',
  ])('[F04] "%s" keeps its answer', (utterance) => {
    expect(answerTo(utterance)).toBe('unsupported');
  });
});
