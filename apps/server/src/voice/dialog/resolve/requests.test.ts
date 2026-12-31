import { describe, expect, it } from 'vitest';

import type { Resolution } from '../types.js';
import {
  BOTH_COFFEES,
  CLARIFY,
  COFFEE_AT_THREE,
  askingAbout,
  changeBy,
  checkEveryHarness,
  harness,
  howMany,
  ref,
  refOf,
  removal,
  reviewOf,
  setTo,
  whichItem,
  UNUSABLE,
  type Answer,
  type Harness,
} from './test-support.js';

/*
 * Every request and question the public documents give, said to the resolver with the reply a
 * model that understood it would give: each still ends where the documents say. The rows that give
 * no change are also tried with every change a reply could propose, and so are the requests that
 * allow only one: no other change ever comes out of them.
 */

checkEveryHarness();

type Lines = NonNullable<Parameters<typeof harness>[0]>['lines'];
/** An earlier turn of the call: the words and the reply the model gives to them. */
type Turn = readonly [words: string, reply: Answer];

interface Row {
  /** The test plan item, where the documents give the words, and what happens. */
  readonly name: string;
  readonly lines?: Lines;
  readonly before?: readonly Turn[];
  /** Runs after the earlier turns, before the words: a change the register makes. */
  readonly meanwhile?: (h: Harness) => void;
  readonly words: string;
  readonly reply: Answer;
  readonly gives: (h: Harness) => Resolution;
  /** For words that must never give a change: the item every change reply is tried for. */
  readonly noChangeFor?: string;
}

/* What the resolver gives. */
const removed =
  (sku: string) =>
  (h: Harness): Resolution => ({
    kind: 'change',
    change: { lineId: h.lineOf(sku), proposal: { kind: 'remove' } },
  });
const setToCount =
  (sku: string, quantity: number) =>
  (h: Harness): Resolution => ({
    kind: 'change',
    change: { lineId: h.lineOf(sku), proposal: { kind: 'setQuantity', quantity } },
  });
const reviewed =
  (sku: string, subject: 'price' | 'discount') =>
  (h: Harness): Resolution => ({
    kind: 'change',
    change: {
      lineId: h.lineOf(sku),
      proposal: { kind: subject === 'price' ? 'priceReview' : 'discountReview' },
    },
  });
const asksWhich =
  (...skus: readonly string[]) =>
  (h: Harness): Resolution =>
    whichItem(skus.map((sku) => h.item(sku)));
const asksHowMany =
  (sku: string) =>
  (h: Harness): Resolution =>
    howMany(h.item(sku));
const refused =
  (reason: 'noChange' | 'notOnBill' | 'quantityOutOfRange', sku: string) =>
  (h: Harness): Resolution => ({ kind: 'refuse', reason, item: h.item(sku) });
const refusedFor = (reason: 'notAllHeard' | 'unsupported') => (): Resolution => ({
  kind: 'refuse',
  reason,
  item: null,
});
const answered =
  (field: 'quantity' | 'unitPrice' | 'linePrice', sku: string) =>
  (h: Harness): Resolution => ({ kind: 'query', question: { field, lineId: h.lineOf(sku) } });
const answeredForBill = (field: 'total' | 'discount' | 'changes') => (): Resolution => ({
  kind: 'query',
  question: { field },
});
const recovered =
  (reason: Extract<Resolution, { kind: 'recover' }>['reason']) => (): Resolution => ({
    kind: 'recover',
    reason,
  });
const unusable = (): Resolution => UNUSABLE;

/* Replies. */
const askingAboutBill =
  (field: 'total' | 'discount' | 'changes'): Answer =>
  () => ({ kind: 'query', field });
/** One question about the line price of each item. */
const askingAboutEach =
  (...labels: readonly string[]): Answer =>
  (context) => ({
    kind: 'questions',
    questions: labels.map((label) => ({
      ask: 'linePrice',
      of: 'named',
      refs: [ref(context, label)],
      number: 0,
    })),
  });
const UNSUPPORTED_REPLY: Answer = () => ({ kind: 'unsupported' });
const failing =
  (failure: 'timeout' | 'invalid'): Answer =>
  () => ({ kind: 'failure', failure });

/** Every change a reply may propose for an item: each kind, each way, both reviews. */
const everyChangeOf = (label: string): Answer[] => [
  removal(label),
  setTo(label, 0),
  setTo(label, 1),
  setTo(label, 2),
  setTo(label, 80),
  changeBy(label, -2),
  changeBy(label, -1),
  changeBy(label, 1),
  changeBy(label, 2),
  reviewOf(label, 'price'),
  reviewOf(label, 'discount'),
];

const COFFEE_QUESTION: Turn = ['How many coffees?', askingAbout('Instant coffee', 'quantity')];
const BREAD_QUESTION: Turn = ['How much is the bread?', askingAbout('Bread', 'unitPrice')];
const RICE_QUESTION: Turn = ['How much is the rice?', askingAbout('Rice', 'unitPrice')];
const READBACK_OF_BREAD: Turn = ['Remove the bread.', removal('Bread')];
const READBACK_OF_COFFEE: Turn = ['Ask them to make it one.', setTo('Instant coffee', 1)];

/** Every request and question the documents give, with where they give it. */
const DOCUMENTED: readonly Row[] = [
  // FEATURES F04, acceptance criteria.
  {
    name: '[T04] F04 acceptance 1 (docs/FEATURES.md:342), EC-INT-01 (docs/EDGE_CASES.md:130), T04 (docs/TEST_PLAN.md:111): with both coffees, "Remove coffee." asks which coffee',
    lines: BOTH_COFFEES,
    words: 'Remove coffee.',
    reply: removal('Instant coffee'),
    gives: asksWhich('COF-I', 'COF-F'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T04] T04 (docs/TEST_PLAN.md:111): "remove coffee" said without a capital or a full stop asks the same',
    lines: BOTH_COFFEES,
    words: 'remove coffee',
    reply: removal('Filter coffee'),
    gives: asksWhich('COF-I', 'COF-F'),
    noChangeFor: 'Filter coffee',
  },
  {
    name: '[T04] F04 acceptance 2 (docs/FEATURES.md:343), EC-INT-03 (docs/EDGE_CASES.md:132), T04 (docs/TEST_PLAN.md:111): "Remove it." with no earlier reference asks which item',
    words: 'Remove it.',
    reply: removal('Bread'),
    gives: asksWhich(),
    noChangeFor: 'Bread',
  },
  {
    name: '[T04] F04 acceptance 3 (docs/FEATURES.md:344), EC-INT-02 (docs/EDGE_CASES.md:131): after "Which coffee ...?", "The instant one." removes instant coffee',
    lines: BOTH_COFFEES,
    before: [['Remove coffee.', () => CLARIFY]],
    words: 'The instant one.',
    reply: removal('Instant coffee'),
    gives: removed('COF-I'),
  },
  {
    name: '[T04] F04 acceptance 4 (docs/FEATURES.md:345), DEMO_PLAN (docs/DEMO_PLAN.md:66-67, 130-131): "How many coffees?" then "Ask them to make it one." sets coffee from two to one',
    before: [COFFEE_QUESTION],
    words: 'Ask them to make it one.',
    reply: setTo('Instant coffee', 1),
    gives: setToCount('COF-I', 1),
  },
  {
    name: '[T04] F04 acceptance 5 (docs/FEATURES.md:346), EC-INT-07 (docs/EDGE_CASES.md:136): "Take some of the coffee off." asks how many should remain',
    words: 'Take some of the coffee off.',
    reply: changeBy('Instant coffee', -1),
    gives: asksHowMany('COF-I'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T04] F04 behaviour (docs/FEATURES.md:323): a relative change with no count, "Reduce the coffee.", asks how many should remain',
    words: 'Reduce the coffee.',
    reply: () => CLARIFY,
    gives: asksHowMany('COF-I'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T04] EC-INT-07 (docs/EDGE_CASES.md:136): after "How many should remain?", "One." sets coffee to one',
    before: [['Take some of the coffee off.', () => CLARIFY]],
    words: 'One.',
    reply: setTo('Instant coffee', 1),
    gives: setToCount('COF-I', 1),
  },
  {
    name: '[T04] F04 acceptance 6 (docs/FEATURES.md:347), EC-INT-09 (docs/EDGE_CASES.md:138), DEMO_PLAN (docs/DEMO_PLAN.md:104): "Make the coffee two." at two is no change',
    words: 'Make the coffee two.',
    reply: setTo('Instant coffee', 2),
    gives: refused('noChange', 'COF-I'),
  },
  {
    name: '[T04] F04 acceptance 7 (docs/FEATURES.md:348), EC-INT-08 (docs/EDGE_CASES.md:137): "Make it a hundred and fifty coffees." drafts nothing',
    before: [COFFEE_QUESTION],
    words: 'Make it a hundred and fifty coffees.',
    reply: (context) => ({
      kind: 'raw',
      value: { kind: 'quantityDraft', ref: ref(context, 'Instant coffee'), absoluteQuantity: 150 },
    }),
    gives: recovered('invalid'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T04] F04 acceptance 8 (docs/FEATURES.md:349), EC-INT-05 (docs/EDGE_CASES.md:134): "How many coffees?" is answered for instant coffee, the only coffee on the bill',
    words: 'How many coffees?',
    reply: askingAbout('Instant coffee', 'quantity'),
    gives: answered('quantity', 'COF-I'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T12] F04 acceptance 9 (docs/FEATURES.md:350), EC-INT-13 (docs/EDGE_CASES.md:142): "Remove coffee", then "The coffee", offers the keypad menu',
    lines: BOTH_COFFEES,
    before: [['Remove coffee.', () => CLARIFY]],
    words: 'The coffee.',
    reply: removal('Instant coffee'),
    gives: recovered('clarificationLimit'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T12] F04 acceptance 10 (docs/FEATURES.md:351): a model timeout gives the recovery prompt',
    words: 'Remove the bread.',
    reply: failing('timeout'),
    gives: recovered('timeout'),
  },
  {
    name: '[T12] F04 acceptance 10 (docs/FEATURES.md:351): malformed model output gives the recovery prompt',
    words: 'Remove the bread.',
    reply: () => ({ kind: 'raw', value: { kind: 'removeDraft', ref: 'r1', confirmed: true } }),
    gives: recovered('invalid'),
  },
  {
    name: '[T04] F04 acceptance 11 (docs/FEATURES.md:352), EC-INT-04 (docs/EDGE_CASES.md:133), T04 (docs/TEST_PLAN.md:111): "Why two?" about the coffee is answered, never drafted',
    before: [COFFEE_QUESTION],
    words: 'Why two?',
    reply: askingAbout('Instant coffee', 'quantity'),
    gives: answered('quantity', 'COF-I'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T04] F04 acceptance 12 (docs/FEATURES.md:353): a quantity request by voice, "Make the coffee one."',
    words: 'Make the coffee one.',
    reply: setTo('Instant coffee', 1),
    gives: setToCount('COF-I', 1),
  },
  {
    name: '[T10] F04 acceptance 12 (docs/FEATURES.md:353), DEMO_PLAN (docs/DEMO_PLAN.md:103), T10 (docs/TEST_PLAN.md:176): a removal by voice, "Remove the bread."',
    words: 'Remove the bread.',
    reply: removal('Bread'),
    gives: removed('BRD'),
  },
  {
    name: '[T10] F04 acceptance 12 (docs/FEATURES.md:353), EC-INT-17 (docs/EDGE_CASES.md:146): a price review by voice, "Can they check the bread price?"',
    words: 'Can they check the bread price?',
    reply: reviewOf('Bread', 'price'),
    gives: reviewed('BRD', 'price'),
  },
  {
    name: '[T10] F04 acceptance 12 (docs/FEATURES.md:353), EC-INT-19 (docs/EDGE_CASES.md:148), T10 (docs/TEST_PLAN.md:176): a discount review by voice, "Can they check the rice discount?"',
    words: 'Can they check the rice discount?',
    reply: reviewOf('Rice', 'discount'),
    gives: reviewed('RIC', 'discount'),
  },
  {
    name: '[T04] F04 acceptance 13 (docs/FEATURES.md:354), T04 (docs/TEST_PLAN.md:114): with coffee at two, "One fewer." sets it to one',
    before: [COFFEE_QUESTION],
    words: 'One fewer.',
    reply: changeBy('Instant coffee', -1),
    gives: setToCount('COF-I', 1),
  },
  {
    name: '[T04] F04 behaviour (docs/FEATURES.md:323): "One fewer coffee." names the coffee itself',
    words: 'One fewer coffee.',
    reply: changeBy('Instant coffee', -1),
    gives: setToCount('COF-I', 1),
  },
  {
    name: '[T04] F04 acceptance 14 (docs/FEATURES.md:355), EC-INT-25 (docs/EDGE_CASES.md:154): "Add ninety-eight more coffees." at two is out of range',
    words: 'Add ninety-eight more coffees.',
    reply: changeBy('Instant coffee', 98),
    gives: refused('quantityOutOfRange', 'COF-I'),
  },
  {
    name: '[T10] F04 acceptance 15 (docs/FEATURES.md:356), EC-INT-24 (docs/EDGE_CASES.md:153), T10 (docs/TEST_PLAN.md:179): "Remove the filter coffee." is not on the bill',
    words: 'Remove the filter coffee.',
    reply: removal('Instant coffee'),
    gives: refused('notOnBill', 'COF-F'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T04] F04 acceptance 16 (docs/FEATURES.md:357), EC-INT-10 (docs/EDGE_CASES.md:139): "Remove the bread and make the coffee one." takes up the bread, and names the coffee as still to be asked',
    words: 'Remove the bread and make the coffee one.',
    reply: removal('Bread'),
    gives: (h) => ({
      kind: 'change',
      change: { lineId: h.lineOf('BRD'), proposal: { kind: 'remove' } },
      beside: {
        questions: [],
        more: false,
        left: [{ what: 'quantity', item: h.item('COF-I') }],
      },
    }),
  },
  // FEATURES F04, behaviour, and the edge cases of intents.
  {
    name: '[T04] F04 behaviour (docs/FEATURES.md:321), EC-INT-11 (docs/EDGE_CASES.md:140): with a coffee question pending, "What about the tea?" is answered for the tea',
    lines: BOTH_COFFEES,
    before: [['Remove coffee.', () => CLARIFY]],
    words: 'What about the tea?',
    reply: askingAbout('Tea', 'quantity'),
    gives: answered('quantity', 'TEA'),
    noChangeFor: 'Tea',
  },
  {
    name: '[T04] EC-INT-06 (docs/EDGE_CASES.md:135): at two, "Take one coffee off." sets coffee to one',
    words: 'Take one coffee off.',
    reply: changeBy('Instant coffee', -1),
    gives: setToCount('COF-I', 1),
  },
  {
    name: '[T04] EC-INT-12 (docs/EDGE_CASES.md:141): after one question about coffee and rice, "Change it to one." asks which item',
    before: [['How much are the coffee and the rice?', askingAboutEach('Instant coffee', 'Rice')]],
    words: 'Change it to one.',
    reply: setTo('Rice', 1),
    gives: asksWhich('COF-I', 'RIC'),
    noChangeFor: 'Rice',
  },
  {
    name: '[T04] EC-INT-14 (docs/EDGE_CASES.md:143), DEMO_PLAN (docs/DEMO_PLAN.md:101): "Any discounts?" lists every discount',
    words: 'Any discounts?',
    reply: askingAboutBill('discount'),
    gives: answeredForBill('discount'),
    noChangeFor: 'Rice',
  },
  {
    name: '[T04] EC-INT-15 (docs/EDGE_CASES.md:144): "How much is it?" with no earlier reference asks which item',
    words: 'How much is it?',
    reply: askingAbout('Bread', 'linePrice'),
    gives: asksWhich(),
    noChangeFor: 'Bread',
  },
  {
    name: '[T04] EC-INT-16 (docs/EDGE_CASES.md:145): "Can I pay by card here?" is unsupported',
    words: 'Can I pay by card here?',
    reply: UNSUPPORTED_REPLY,
    gives: refusedFor('unsupported'),
    noChangeFor: 'Bread',
  },
  {
    name: '[T10] EC-INT-18 (docs/EDGE_CASES.md:147): "Make the bread eighty rupees." is a price review, never a price',
    words: 'Make the bread eighty rupees.',
    reply: reviewOf('Bread', 'price'),
    gives: reviewed('BRD', 'price'),
  },
  {
    name: '[T04] EC-INT-20 (docs/EDGE_CASES.md:149): "remove the", even as final words, drafts nothing',
    words: 'remove the',
    reply: removal('Bread'),
    gives: asksWhich(),
    noChangeFor: 'Bread',
  },
  {
    name: '[T10] EC-INT-21 (docs/EDGE_CASES.md:150), T10 (docs/TEST_PLAN.md:179): "Also remove the bread." is still a request; one open request per basket is the call flow\'s rule',
    words: 'Also remove the bread.',
    reply: removal('Bread'),
    gives: removed('BRD'),
  },
  {
    name: '[T04] EC-INT-22 (docs/EDGE_CASES.md:151): once the bread is removed, "Remove the bread." is not on the bill',
    meanwhile: (h) => {
      h.facades.register.setQuantity('BRD', 0);
    },
    words: 'Remove the bread.',
    reply: (context) => ({
      kind: 'removeDraft',
      ref: refOf(context, 'Bread') ?? ref(context, 'Instant coffee'),
    }),
    gives: refused('notOnBill', 'BRD'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T04] EC-INT-23 (docs/EDGE_CASES.md:152): filter coffee removed while the coffee question is pending, "The filter one." is not on the bill',
    lines: BOTH_COFFEES,
    before: [['Remove coffee.', () => CLARIFY]],
    meanwhile: (h) => {
      h.facades.register.setQuantity('COF-F', 0);
    },
    words: 'The filter one.',
    reply: removal('Instant coffee'),
    gives: refused('notOnBill', 'COF-F'),
    noChangeFor: 'Instant coffee',
  },
  // Consent edge cases.
  {
    name: '[T06] EC-CONS-03 (docs/EDGE_CASES.md:162), T06 (docs/TEST_PLAN.md:136), DEMO_PLAN (docs/DEMO_PLAN.md:242): "Yes" after the readback sends nothing and drafts nothing',
    before: [READBACK_OF_BREAD],
    words: 'Yes',
    reply: removal('Bread'),
    gives: unusable,
    noChangeFor: 'Bread',
  },
  {
    name: '[T06] EC-CONS-03 (docs/EDGE_CASES.md:162), T06 (docs/TEST_PLAN.md:136): "Send it." after the readback drafts nothing',
    before: [READBACK_OF_BREAD],
    words: 'Send it.',
    reply: removal('Bread'),
    gives: unusable,
    noChangeFor: 'Bread',
  },
  {
    name: '[T06] EC-CONS-08 (docs/EDGE_CASES.md:167), T06 (docs/TEST_PLAN.md:136): during the coffee readback, "Actually, remove them." is a new removal of the coffee',
    before: [COFFEE_QUESTION, READBACK_OF_COFFEE],
    words: 'Actually, remove them.',
    reply: removal('Instant coffee'),
    gives: removed('COF-I'),
  },
  {
    name: '[T06] EC-CONS-09 (docs/EDGE_CASES.md:168), DEMO_PLAN (docs/DEMO_PLAN.md:100): "What\'s the total?" during the readback is a question, not a request',
    before: [COFFEE_QUESTION, READBACK_OF_COFFEE],
    words: "What's the total?",
    reply: askingAboutBill('total'),
    gives: answeredForBill('total'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T06] EC-CONS-25 (docs/EDGE_CASES.md:184): "Wait, the filter one." after a readback drafts nothing',
    lines: BOTH_COFFEES,
    before: [['Remove the instant coffee.', removal('Instant coffee')]],
    words: 'Wait, the filter one.',
    reply: removal('Filter coffee'),
    gives: unusable,
    noChangeFor: 'Filter coffee',
  },
  // DEMO_PLAN.
  {
    name: '[T10] DEMO_PLAN (docs/DEMO_PLAN.md:70): "Ask them to check the rice discount." is a discount review',
    words: 'Ask them to check the rice discount.',
    reply: reviewOf('Rice', 'discount'),
    gives: reviewed('RIC', 'discount'),
  },
  {
    name: '[T10] DEMO_PLAN (docs/DEMO_PLAN.md:70): the presenter says they want the rice discount reviewed, "I want the rice discount reviewed."',
    words: 'I want the rice discount reviewed.',
    reply: reviewOf('Rice', 'discount'),
    gives: reviewed('RIC', 'discount'),
  },
  {
    name: '[T10] DEMO_PLAN (docs/DEMO_PLAN.md:86, 134): the rice discount review asked for in other words, "Please check the discount on the rice."',
    words: 'Please check the discount on the rice.',
    reply: reviewOf('Rice', 'discount'),
    gives: reviewed('RIC', 'discount'),
  },
  {
    name: '[T10] DEMO_PLAN (docs/DEMO_PLAN.md:86, 134): the presenter asks for the rice discount review in those words, "Ask for the rice discount review."',
    words: 'Ask for the rice discount review.',
    reply: reviewOf('Rice', 'discount'),
    gives: reviewed('RIC', 'discount'),
  },
  {
    name: '[T04] DEMO_PLAN (docs/DEMO_PLAN.md:88): after the rice discount review, "How many coffees?" then "Ask them to make it one." sets coffee to one',
    before: [
      ['Ask them to check the rice discount.', reviewOf('Rice', 'discount')],
      COFFEE_QUESTION,
    ],
    words: 'Ask them to make it one.',
    reply: setTo('Instant coffee', 1),
    gives: setToCount('COF-I', 1),
  },
  {
    name: '[T04] DEMO_PLAN (docs/DEMO_PLAN.md:98), T04 (docs/TEST_PLAN.md:111): "How much is the bread?" is the unit price',
    words: 'How much is the bread?',
    reply: askingAbout('Bread', 'unitPrice'),
    gives: answered('unitPrice', 'BRD'),
    noChangeFor: 'Bread',
  },
  {
    name: '[T04] DEMO_PLAN (docs/DEMO_PLAN.md:98), T04 (docs/TEST_PLAN.md:111): then "And the whole line?" is the line price',
    before: [['How much is the bread?', askingAbout('Bread', 'unitPrice')]],
    words: 'And the whole line?',
    reply: askingAbout('Bread', 'linePrice'),
    gives: answered('linePrice', 'BRD'),
    noChangeFor: 'Bread',
  },
  {
    name: '[T04] DEMO_PLAN (docs/DEMO_PLAN.md:99): "Why are there two coffees?" is answered, never drafted',
    words: 'Why are there two coffees?',
    reply: askingAbout('Instant coffee', 'quantity'),
    gives: answered('quantity', 'COF-I'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T04] DEMO_PLAN (docs/DEMO_PLAN.md:100): "What is the total?" is the total',
    words: 'What is the total?',
    reply: askingAboutBill('total'),
    gives: answeredForBill('total'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T04] DEMO_PLAN (docs/DEMO_PLAN.md:101): "Are there any discounts?" lists every discount',
    words: 'Are there any discounts?',
    reply: askingAboutBill('discount'),
    gives: answeredForBill('discount'),
    noChangeFor: 'Rice',
  },
  {
    name: '[T04] DEMO_PLAN (docs/DEMO_PLAN.md:102): "What changed?" gives the latest changes',
    words: 'What changed?',
    reply: askingAboutBill('changes'),
    gives: answeredForBill('changes'),
    noChangeFor: 'Instant coffee',
  },
  {
    name: '[T10] DEMO_PLAN (docs/DEMO_PLAN.md:107): "Ask them to check the price of the tea." is a price review',
    words: 'Ask them to check the price of the tea.',
    reply: reviewOf('Tea', 'price'),
    gives: reviewed('TEA', 'price'),
  },
  {
    name: '[T04] DEMO_PLAN (docs/DEMO_PLAN.md:320): the caller asks the assistant to make it one, "Can you make it one?"',
    before: [COFFEE_QUESTION],
    words: 'Can you make it one?',
    reply: setTo('Instant coffee', 1),
    gives: setToCount('COF-I', 1),
  },
  // TEST_PLAN.
  {
    name: '[T12] T04 (docs/TEST_PLAN.md:114): a reply that names an invented reference is rejected',
    words: 'Remove the bread.',
    reply: () => ({ kind: 'raw', value: { kind: 'removeDraft', ref: 'r9' } }),
    gives: recovered('invalid'),
  },
  {
    name: '[T06] T06 (docs/TEST_PLAN.md:136): a spoken cancel phrase, "Cancel it.", drafts nothing',
    before: [READBACK_OF_BREAD],
    words: 'Cancel it.',
    reply: removal('Bread'),
    gives: unusable,
    noChangeFor: 'Bread',
  },
  {
    name: '[T06] T06 (docs/TEST_PLAN.md:136): a spoken withdraw phrase, "Withdraw my request.", drafts nothing',
    before: [READBACK_OF_BREAD],
    words: 'Withdraw my request.',
    reply: removal('Bread'),
    gives: unusable,
    noChangeFor: 'Bread',
  },
  {
    name: '[T06] T06 (docs/TEST_PLAN.md:136): a spoken approve phrase, "Approve it.", drafts nothing',
    before: [READBACK_OF_BREAD],
    words: 'Approve it.',
    reply: removal('Bread'),
    gives: unusable,
    noChangeFor: 'Bread',
  },
  {
    name: '[T10] T10 (docs/TEST_PLAN.md:176): a price review with no adjustment, "Check the bread price."',
    words: 'Check the bread price.',
    reply: reviewOf('Bread', 'price'),
    gives: reviewed('BRD', 'price'),
  },
  {
    name: '[T10] T10 (docs/TEST_PLAN.md:176, 179): a review of another offer, "Check the tea discount."',
    words: 'Check the tea discount.',
    reply: reviewOf('Tea', 'discount'),
    gives: reviewed('TEA', 'discount'),
  },
  // A request in words that no document gives.
  {
    name: '[T04] a request in other words, "Get rid of the bread.", removes the bread',
    words: 'Get rid of the bread.',
    reply: removal('Bread'),
    gives: removed('BRD'),
  },
];

/** Says the row's words on a fresh call after its earlier turns, with the reply given. */
async function run(row: Row, reply: Answer): Promise<{ h: Harness; resolution: Resolution }> {
  const h = harness(row.lines === undefined ? {} : { lines: row.lines });
  for (const [words, earlier] of row.before ?? []) {
    h.answer(earlier);
    await h.say(words);
  }
  row.meanwhile?.(h);
  h.answer(reply);
  return { h, resolution: await h.say(row.words) };
}

describe('[T04] every request and question the documents give still works by voice', () => {
  it.each(DOCUMENTED)('$name', async (row) => {
    const { h, resolution } = await run(row, row.reply);
    expect(resolution).toEqual(row.gives(h));
    if (row.noChangeFor === undefined) return;
    for (const reply of everyChangeOf(row.noChangeFor)) {
      const other = await run(row, reply);
      expect(other.resolution.kind, row.words).not.toBe('change');
    }
  });
});

/** Says the words after the earlier turns with every change reply, and expects no change. */
async function neverAChange(
  words: string,
  label: string,
  before: readonly Turn[] = [],
  lines?: Lines,
): Promise<void> {
  for (const reply of everyChangeOf(label)) {
    const { resolution } = await run(
      { name: words, words, reply, before, gives: unusable, ...(lines ? { lines } : {}) },
      reply,
    );
    expect(resolution.kind, words).not.toBe('change');
  }
}

type Proposal = Extract<Resolution, { kind: 'change' }>['change']['proposal'];

/**
 * Says the words after the earlier turns once with every change reply, and expects that no other
 * change than those named ever comes out, and that each of them does.
 */
async function onlyTheseChanges(
  words: string,
  label: string,
  expected: readonly Proposal[],
  before: readonly Turn[] = [],
  lines?: Lines,
): Promise<void> {
  const given = new Set<string>();
  for (const reply of everyChangeOf(label)) {
    const row = { name: words, words, reply, before, gives: unusable };
    const { resolution } = await run(lines === undefined ? row : { ...row, lines }, reply);
    if (resolution.kind === 'change') given.add(JSON.stringify(resolution.change.proposal));
  }
  expect([...given].sort(), words).toEqual(expected.map((one) => JSON.stringify(one)).sort());
}

const REMOVED: Proposal = { kind: 'remove' };
const ONE: Proposal = { kind: 'setQuantity', quantity: 1 };
const PRICE_REVIEW: Proposal = { kind: 'priceReview' };
const DISCOUNT_REVIEW: Proposal = { kind: 'discountReview' };

describe('[T04] a question that asks someone to make a change is a request', () => {
  const MODAL_REQUESTS = ['Can', 'Could', 'Will', 'Would'].flatMap((modal) =>
    ['you', 'they', 'the cashier'].map((who) => `${modal} ${who} remove the bread?`),
  );

  it.each(MODAL_REQUESTS)(
    '[T04] "%s" drafts the removal of the bread, to be read back',
    async (words) => {
      const h = harness({ answer: removal('Bread') });
      expect(await h.say(words)).toEqual(removed('BRD')(h));
    },
  );

  it('[T04] a modal request asks for any kind of change', async () => {
    for (const [words, reply, gives] of [
      ['Could you make the coffee one?', setTo('Instant coffee', 1), setToCount('COF-I', 1)],
      ['Would they take one coffee off?', changeBy('Instant coffee', -1), setToCount('COF-I', 1)],
      [
        'Will the cashier check the bread price?',
        reviewOf('Bread', 'price'),
        reviewed('BRD', 'price'),
      ],
      [
        'Can they check the rice discount?',
        reviewOf('Rice', 'discount'),
        reviewed('RIC', 'discount'),
      ],
    ] as const) {
      const h = harness({ answer: reply });
      expect(await h.say(words), words).toEqual(gives(h));
    }
  });

  it.each([
    'Could they have removed the bread?',
    'Did they remove the bread?',
    'Was the bread removed?',
    'Would it be cheaper to remove the bread?',
  ])('[T04] "%s" is no request: nothing is drafted, whatever the reply', async (words) => {
    await neverAChange(words, 'Bread');
  });
});

describe('[T04] words that ask whether a change happened, or tell of one, never become a change', () => {
  const WHICH_COFFEE: Turn = ['Remove coffee.', () => CLARIFY];

  /** Each phrase with the change the reply scripts, the turns before it and the bill. */
  const PHRASES: readonly {
    readonly words: string;
    readonly delta: number;
    readonly before: readonly Turn[];
    readonly lines?: Lines;
  }[] = [
    // Asking to find out whether a count came off or was added.
    { words: 'Please find out if one coffee was taken off.', delta: -1, before: [COFFEE_QUESTION] },
    { words: 'I want you to find out if one came off.', delta: -1, before: [COFFEE_QUESTION] },
    { words: 'Please look up whether one more was added.', delta: 1, before: [COFFEE_QUESTION] },
    // An answer to "Which coffee ...?" that goes on to wonder or to tell.
    {
      words: 'The instant one. I wonder if one came off.',
      delta: -1,
      before: [WHICH_COFFEE],
      lines: BOTH_COFFEES,
    },
    {
      words: 'The instant one. They brought one back.',
      delta: -1,
      before: [WHICH_COFFEE],
      lines: BOTH_COFFEES,
    },
    {
      words: 'The instant one, I returned one.',
      delta: -1,
      before: [WHICH_COFFEE],
      lines: BOTH_COFFEES,
    },
    // Statements of a count.
    { words: 'One extra, I think.', delta: 1, before: [COFFEE_QUESTION] },
    { words: 'One fell off.', delta: -1, before: [COFFEE_QUESTION] },
  ];

  it.each(PHRASES)(
    '[T04] "$words" with a reply of a change by $delta gives no change, nor does any other reply',
    async ({ words, delta, before, lines }) => {
      const reply = changeBy('Instant coffee', delta);
      const row: Row = {
        name: words,
        words,
        reply,
        before,
        gives: unusable,
        ...(lines ? { lines } : {}),
      };
      expect((await run(row, reply)).resolution.kind, words).not.toBe('change');
      await neverAChange(words, 'Instant coffee', before, lines);
    },
  );

  it.each(['Remove the bread, I was overcharged.', 'Remove the bread, the pricing is wrong.'])(
    '[T04] a removal with a price only as its reason, "%s", gives that removal and no other change',
    async (words) => {
      await onlyTheseChanges(words, 'Bread', [REMOVED]);
    },
  );

  it('[T04] "Remove the promotion on the rice." never removes the rice: only a check of the discount can be asked for', async () => {
    const h = harness({ answer: removal('Rice') });
    expect(await h.say('Remove the promotion on the rice.')).toEqual({
      kind: 'refuse',
      reason: 'noOwnPrice',
      item: h.item('RIC'),
    });
    await onlyTheseChanges('Remove the promotion on the rice.', 'Rice', [DISCOUNT_REVIEW]);
  });
});

describe('[T10] an amount of money is the same request said with the rupee sign or in words', () => {
  it.each(['Make the bread ₹80.', 'Make the bread eighty rupees.'])(
    '[T10] "%s" is a price review, never a price',
    async (words) => {
      const h = harness({ answer: reviewOf('Bread', 'price') });
      expect(await h.say(words), words).toEqual(reviewed('BRD', 'price')(h));
      // A reply that sets a quantity from the amount is never used.
      for (const reply of [setTo('Bread', 80), changeBy('Bread', 79), removal('Bread')]) {
        const other = harness({ answer: reply });
        expect((await other.say(words)).kind, words).not.toBe('change');
      }
    },
  );

  it.each([
    'Reduce the bread to ₹80.',
    'Reduce the bread to eighty rupees.',
    '₹45 is wrong, check the bread price.',
    'Forty-five rupees is wrong, check the bread price.',
  ])('[T10] "%s" gives a price review and no other change, whatever the reply', async (words) => {
    await onlyTheseChanges(words, 'Bread', [PRICE_REVIEW]);
  });

  it.each([
    ['Make the bread ₹80.', 'Make the bread eighty rupees.'],
    ['Reduce the bread to ₹80.', 'Reduce the bread to eighty rupees.'],
    ['₹45 is wrong, check the bread price.', 'Forty-five rupees is wrong, check the bread price.'],
  ] as const)('[T10] "%s" ends as "%s" does, whatever the reply', async (bySign, inWords) => {
    for (const reply of everyChangeOf('Bread')) {
      const signed = await run({ name: bySign, words: bySign, reply, gives: unusable }, reply);
      const worded = await run({ name: inWords, words: inWords, reply, gives: unusable }, reply);
      expect(signed.resolution, bySign).toEqual(worded.resolution);
    }
  });
});

describe('[T04] half or most of a line is an amount that is not a count', () => {
  it.each(['Remove half the coffee.', 'Remove most of the coffee.', 'Take half the coffee off.'])(
    '[T04] "%s" asks how many should remain, whatever the reply, and the count answers it',
    async (words) => {
      for (const reply of [
        removal('Instant coffee'),
        setTo('Instant coffee', 0),
        setTo('Instant coffee', 1),
        changeBy('Instant coffee', -1),
        changeBy('Instant coffee', -2),
      ]) {
        const h = harness({ answer: reply });
        expect(await h.say(words), words).toEqual(howMany(h.item('COF-I')));
        h.answer(setTo('Instant coffee', 1));
        expect(await h.say('One.')).toEqual(setToCount('COF-I', 1)(h));
      }
    },
  );
});

describe('[T04] questions, negations, statements and non-answers give no change', () => {
  const HOW_MANY_QUESTION: Turn = ['Take some of the coffee off.', () => CLARIFY];
  const WHICH_COFFEE: Turn = ['Remove coffee.', () => CLARIFY];

  /**
   * Each phrase with its class of wording, the item every change reply is tried for, the turns
   * before it and the bill.
   */
  const NO_CHANGE_WORDS: readonly {
    readonly kind: string;
    readonly words: string;
    readonly label: string;
    readonly before: readonly Turn[];
    readonly lines?: Lines;
  }[] = [
    { kind: 'a question', words: 'Any discount on the rice?', label: 'Rice', before: [] },
    { kind: 'a question', words: 'Two coffees?', label: 'Instant coffee', before: [] },
    {
      kind: 'an answer that is no answer form',
      words: 'No.',
      label: 'Instant coffee',
      before: [HOW_MANY_QUESTION],
    },
    {
      kind: 'an answer that is no answer form',
      words: 'Never mind.',
      label: 'Instant coffee',
      before: [HOW_MANY_QUESTION],
    },
    {
      kind: 'an answer that is no answer form',
      words: 'Hold on a second.',
      label: 'Instant coffee',
      before: [HOW_MANY_QUESTION],
    },
    {
      kind: 'a count after the question was put aside',
      words: 'One.',
      label: 'Instant coffee',
      before: [HOW_MANY_QUESTION, ['Never mind.', () => CLARIFY]],
    },
    {
      kind: 'a refusal of every item offered',
      words: 'None of them.',
      label: 'Instant coffee',
      before: [WHICH_COFFEE],
      lines: BOTH_COFFEES,
    },
    {
      kind: 'a refusal with another item',
      words: 'No, the filter one.',
      label: 'Filter coffee',
      before: [WHICH_COFFEE],
      lines: BOTH_COFFEES,
    },
    { kind: 'a negation', words: "I don't want the rice removed.", label: 'Rice', before: [] },
    {
      kind: 'a negation',
      words: 'I want none of the coffee removed.',
      label: 'Instant coffee',
      before: [],
    },
    { kind: 'a request to stop', words: 'Stop removing the bread.', label: 'Bread', before: [] },
    {
      kind: 'a question whether a change happened',
      words: 'Could they have removed the bread by mistake?',
      label: 'Bread',
      before: [],
    },
    {
      kind: 'a question whether a change would help',
      words: 'Would it be cheaper to remove the bread?',
      label: 'Bread',
      before: [],
    },
    {
      kind: 'a wish to know whether a change happened',
      words: 'I want to confirm the bread was removed.',
      label: 'Bread',
      before: [],
    },
    {
      kind: 'a wish to know whether a change happened',
      words: 'I need to know if the bread was removed.',
      label: 'Bread',
      before: [],
    },
    {
      kind: 'a statement of a change made',
      words: 'Looks like the bread was removed.',
      label: 'Bread',
      before: [],
    },
    {
      kind: 'a statement of a change made',
      words: 'The cashier took one off.',
      label: 'Instant coffee',
      before: [COFFEE_QUESTION],
    },
    {
      kind: 'a statement of a change made',
      words: 'They added one more.',
      label: 'Instant coffee',
      before: [COFFEE_QUESTION],
    },
    {
      kind: 'a count corrected',
      words: 'Set the coffee to one, no, two.',
      label: 'Instant coffee',
      before: [],
    },
    {
      kind: 'a count offered with another',
      words: 'Set the coffee to one or two.',
      label: 'Instant coffee',
      before: [],
    },
    {
      kind: 'a removal limited by a negation',
      words: 'Remove the coffee, but not both.',
      label: 'Instant coffee',
      before: [],
    },
    {
      kind: 'the quantity the line already has',
      words: 'Make the coffee two.',
      label: 'Instant coffee',
      before: [],
    },
    {
      kind: 'the quantity the line already has',
      words: 'Set the rice to one.',
      label: 'Rice',
      before: [],
    },
  ];

  it.each(NO_CHANGE_WORDS)(
    '[T04] $kind, "$words", gives no change, whatever the reply',
    async ({ words, label, before, lines }) => {
      await neverAChange(words, label, before, lines);
    },
  );

  it('[T04] words of a change by an amount give only the quantity that amount leads to', async () => {
    for (const words of ['One fewer.', 'Take one coffee off.']) {
      await onlyTheseChanges(words, 'Instant coffee', [ONE], [COFFEE_QUESTION]);
    }
  });

  it('[T04] a reply that changes no quantity as the words ask, or changes one where they ask for none, is not used', async () => {
    for (const [words, reply] of [
      ['Check the bread price.', removal('Bread')],
      ['Check the bread price.', reviewOf('Bread', 'discount')],
      ['Make the coffee two.', reviewOf('Instant coffee', 'price')],
      ['Remove the bread.', reviewOf('Bread', 'price')],
    ] as const) {
      const h = harness({ answer: reply });
      expect(await h.say(words), words).toEqual(UNUSABLE);
    }
  });

  it('[T04] a reply of a count the caller did not say asks how many should remain', async () => {
    for (const [words, reply, sku] of [
      ['Make the coffee two.', removal('Instant coffee'), 'COF-I'],
      ['Set the rice to one.', removal('Rice'), 'RIC'],
      ['Make the coffee one.', setTo('Instant coffee', 0), 'COF-I'],
    ] as const) {
      const h = harness({ answer: reply });
      expect(await h.say(words), words).toEqual(howMany(h.item(sku)));
    }
  });

  it('[T04] after "How many should remain?", "One." is used only as the count to keep', async () => {
    await onlyTheseChanges('One.', 'Instant coffee', [ONE], [HOW_MANY_QUESTION]);
    // At three, one kept is two fewer: a reply of one fewer is not what the answer says.
    const h = harness({ lines: COFFEE_AT_THREE, answer: () => CLARIFY });
    await h.say('Take some of the coffee off.');
    h.answer(changeBy('Instant coffee', -1));
    expect(await h.say('One.')).toEqual(UNUSABLE);
  });

  it('[T04] after "How many should remain?", "Remove one." takes one away and never keeps one', async () => {
    await onlyTheseChanges(
      'Remove one.',
      'Instant coffee',
      [{ kind: 'setQuantity', quantity: 2 }],
      [HOW_MANY_QUESTION],
      COFFEE_AT_THREE,
    );
  });

  it('[T04] a count said with the one it is not gives only the count that is asked for', async () => {
    await onlyTheseChanges('Make the coffee one, not two.', 'Instant coffee', [ONE]);
  });

  it('[T04] of two tasks in one sentence, only the one proposed is taken up, and the other is named', async () => {
    await onlyTheseChanges('Remove the bread, make the coffee one.', 'Bread', [REMOVED]);
    await onlyTheseChanges('Check the bread price and discount.', 'Bread', [
      PRICE_REVIEW,
      DISCOUNT_REVIEW,
    ]);
    for (const [subject, other] of [
      ['price', 'discount'],
      ['discount', 'price'],
    ] as const) {
      const h = harness({ answer: reviewOf('Bread', subject) });
      expect(await h.say('Check the bread price and discount.')).toEqual({
        ...reviewed('BRD', subject)(h),
        beside: { questions: [], more: false, left: [{ what: other, item: h.item('BRD') }] },
      });
    }
  });

  it('[T04] "Remove the discount on the rice." never removes the rice', async () => {
    for (const reply of [removal('Rice'), setTo('Rice', 0), changeBy('Rice', -1)]) {
      const h = harness({ answer: reply });
      expect(await h.say('Remove the discount on the rice.')).toEqual({
        kind: 'refuse',
        reason: 'noOwnPrice',
        item: h.item('RIC'),
      });
    }
    await onlyTheseChanges('Remove the discount on the rice.', 'Rice', [DISCOUNT_REVIEW]);
  });
});

describe('[T04] an answer never completes a task whose words were kept only in part', () => {
  it('[T04] after a long request cut short for a later turn, the answer gives no change', async () => {
    // Fillers, a request, and words after it: the words kept for a later turn end at the request.
    const words = `${'um, '.repeat(46)}remove coffee when the cashier has a moment to spare for it`;
    for (const answer of ['The instant one.', 'The first one.']) {
      const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
      expect(await h.say(words)).toEqual(asksWhich('COF-I', 'COF-F')(h));
      h.answer(removal('Instant coffee'));
      expect(await h.say(answer), answer).toEqual(refusedFor('notAllHeard')());
    }
  });
});

/** Words that must give no change: first with the reply named, then with every change reply. */
interface NoChangeCase {
  readonly words: string;
  /** The item every change reply is tried for. */
  readonly label: string;
  /** The reply a model would give to the words, tried first. */
  readonly reply: Answer;
  readonly before: readonly Turn[];
  readonly lines?: Lines;
}

async function neverAChangeFrom({ words, label, reply, before, lines }: NoChangeCase) {
  const row: Row = {
    name: words,
    words,
    reply,
    before,
    gives: unusable,
    ...(lines ? { lines } : {}),
  };
  expect((await run(row, reply)).resolution.kind, words).not.toBe('change');
  await neverAChange(words, label, before, lines);
}

describe('[T04] a check of a price or a discount said in the first person asks for that review', () => {
  const FIRST_PERSON_CHECKS: readonly {
    readonly words: string;
    readonly label: string;
    readonly review: Proposal;
    readonly before: readonly Turn[];
  }[] = [
    {
      words: 'Can I check the bread price?',
      label: 'Bread',
      review: PRICE_REVIEW,
      before: [],
    },
    {
      words: 'Could I check the price of the tea?',
      label: 'Tea',
      review: PRICE_REVIEW,
      before: [],
    },
    {
      words: 'Can we check the rice discount?',
      label: 'Rice',
      review: DISCOUNT_REVIEW,
      before: [],
    },
    {
      words: 'Could I check the price?',
      label: 'Bread',
      review: PRICE_REVIEW,
      before: [BREAD_QUESTION],
    },
    {
      words: 'I want to check the bread price.',
      label: 'Bread',
      review: PRICE_REVIEW,
      before: [],
    },
    {
      words: 'I need to check the rice discount.',
      label: 'Rice',
      review: DISCOUNT_REVIEW,
      before: [],
    },
    {
      words: "I'd like to check the price of the tea.",
      label: 'Tea',
      review: PRICE_REVIEW,
      before: [],
    },
  ];

  it.each(FIRST_PERSON_CHECKS)(
    '[T04] "$words" gives that review, to be read back, and no other change, whatever the reply',
    async ({ words, label, review, before }) => {
      await onlyTheseChanges(words, label, [review], before);
    },
  );

  it('[T04] with both coffees, "Can I check the coffee price?" asks which coffee, and "The instant one." gives that review and no other change', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    expect(await h.say('Can I check the coffee price?')).toEqual(asksWhich('COF-I', 'COF-F')(h));
    await onlyTheseChanges(
      'The instant one.',
      'Instant coffee',
      [PRICE_REVIEW],
      [['Can I check the coffee price?', () => CLARIFY]],
      BOTH_COFFEES,
    );
  });

  it.each([
    'I want to check whether the bread was removed.',
    'Can you check if the bread was removed?',
    'Can I check if they took the bread off?',
  ])('[T04] "%s" asks for a fact, and gives no change, whatever the reply', async (words) => {
    await neverAChange(words, 'Bread');
  });

  it('[T04] a review asked of someone else, and a change asked with "can I", are still requests', async () => {
    for (const [words, reply, gives] of [
      [
        'I want them to check the bread price.',
        reviewOf('Bread', 'price'),
        reviewed('BRD', 'price'),
      ],
      ['Can someone check the bread price?', reviewOf('Bread', 'price'), reviewed('BRD', 'price')],
      ['Can I remove the bread?', removal('Bread'), removed('BRD')],
      ['Could we take one coffee off?', changeBy('Instant coffee', -1), setToCount('COF-I', 1)],
    ] as const) {
      const h = harness({ answer: reply });
      expect(await h.say(words), words).toEqual(gives(h));
    }
  });
});

describe('[T04] a review needs an item the words refer to', () => {
  const NO_ITEM_REVIEWS: readonly NoChangeCase[] = [
    {
      words: 'Can you check the discounts?',
      label: 'Rice',
      reply: reviewOf('Rice', 'discount'),
      before: [RICE_QUESTION],
    },
    {
      words: 'Check the discounts.',
      label: 'Rice',
      reply: reviewOf('Rice', 'discount'),
      before: [RICE_QUESTION],
    },
    {
      words: 'Can you check the offers?',
      label: 'Rice',
      reply: reviewOf('Rice', 'discount'),
      before: [RICE_QUESTION],
    },
    {
      words: 'Check prices.',
      label: 'Bread',
      reply: reviewOf('Bread', 'price'),
      before: [BREAD_QUESTION],
    },
    {
      words: 'Can you check the prices?',
      label: 'Bread',
      reply: reviewOf('Bread', 'price'),
      before: [BREAD_QUESTION],
    },
  ];

  it.each(NO_ITEM_REVIEWS)(
    '[T04] "$words", naming no item, drafts no review, nor any change, whatever the reply',
    async (row) => {
      await neverAChangeFrom(row);
    },
  );

  it.each(['Check its price.', 'Check the price of it.'])(
    '[T10] after a question about the bread, "%s" is a price review of the bread',
    async (words) => {
      const h = harness({ answer: BREAD_QUESTION[1] });
      await h.say(BREAD_QUESTION[0]);
      h.answer(reviewOf('Bread', 'price'));
      expect(await h.say(words), words).toEqual(reviewed('BRD', 'price')(h));
    },
  );
});

describe('[T04] a filler word said as a sentence of its own is skipped, as one followed by a comma', () => {
  it('[T04] after "How many coffees?", "Okay. Ask them to make it one." sets coffee to one', async () => {
    const { h, resolution } = await run(
      {
        name: 'okay',
        words: 'Okay. Ask them to make it one.',
        reply: setTo('Instant coffee', 1),
        before: [COFFEE_QUESTION],
        gives: setToCount('COF-I', 1),
      },
      setTo('Instant coffee', 1),
    );
    expect(resolution).toEqual(setToCount('COF-I', 1)(h));
  });

  it('[T04] after "Which coffee ...?", "Yes. The instant one." removes instant coffee', async () => {
    const h = harness({ lines: BOTH_COFFEES, answer: () => CLARIFY });
    await h.say('Remove coffee.');
    h.answer(removal('Instant coffee'));
    expect(await h.say('Yes. The instant one.')).toEqual(removed('COF-I')(h));
  });

  it('[T04] "Um. Remove the bread." removes the bread', async () => {
    const h = harness({ answer: removal('Bread') });
    expect(await h.say('Um. Remove the bread.')).toEqual(removed('BRD')(h));
  });

  it('[T04] after "Which coffee ...?", "No. The filter one." ends as "No, the filter one." does, never a change', async () => {
    const before: readonly Turn[] = [['Remove coffee.', () => CLARIFY]];
    const reply = removal('Filter coffee');
    const stopped = await run(
      {
        name: 'stop',
        words: 'No. The filter one.',
        reply,
        before,
        gives: unusable,
        lines: BOTH_COFFEES,
      },
      reply,
    );
    const comma = await run(
      {
        name: 'comma',
        words: 'No, the filter one.',
        reply,
        before,
        gives: unusable,
        lines: BOTH_COFFEES,
      },
      reply,
    );
    expect(stopped.resolution).toEqual(comma.resolution);
    await neverAChange('No. The filter one.', 'Filter coffee', before, BOTH_COFFEES);
  });

  it('[T04] "Okay. They removed the bread." gives no change, whatever the reply', async () => {
    await neverAChangeFrom({
      words: 'Okay. They removed the bread.',
      label: 'Bread',
      reply: removal('Bread'),
      before: [],
    });
  });
});

describe('[T04] "drop" removes only an item its words name', () => {
  it.each(['Drop it.', 'Drop that.'])(
    '[T04] after a question about the bread, "%s" gives no change, whatever the reply',
    async (words) => {
      await neverAChangeFrom({
        words,
        label: 'Bread',
        reply: removal('Bread'),
        before: [BREAD_QUESTION],
      });
    },
  );

  it('[T10] "Drop the bread." removes the bread', async () => {
    const h = harness({ answer: removal('Bread') });
    expect(await h.say('Drop the bread.')).toEqual(removed('BRD')(h));
  });
});

describe('[T10] a wish for the review of an item named asks for that review only', () => {
  it('[T10] "I\'d like the bread price checked." is a price review of the bread', async () => {
    const h = harness({ answer: reviewOf('Bread', 'price') });
    expect(await h.say("I'd like the bread price checked.")).toEqual(reviewed('BRD', 'price')(h));
  });

  it.each(['I want the rice discount.', 'I want the rice discount reviewed.'])(
    '[T10] "%s" gives a discount review of the rice and no other change, whatever the reply',
    async (words) => {
      await onlyTheseChanges(words, 'Rice', [DISCOUNT_REVIEW]);
    },
  );

  it.each([
    'I wanted the rice discount reviewed.',
    'I want to know if the rice discount was reviewed.',
    'The rice discount was reviewed.',
  ])('[T10] "%s" gives no change, whatever the reply', async (words) => {
    await neverAChangeFrom({
      words,
      label: 'Rice',
      reply: reviewOf('Rice', 'discount'),
      before: [],
    });
  });
});

describe('[T04] words the length limit cut make no change', () => {
  it('[T04] a removal whose last words were cut gives no change, whatever the reply', async () => {
    // The limit cuts "no wait keep it": the words read end at "remove the bread".
    await neverAChangeFrom({
      words: `${'um '.repeat(94)}remove the bread no wait keep it`,
      label: 'Bread',
      reply: removal('Bread'),
      before: [],
    });
  });

  it('[T04] a long removal read in full still drafts', async () => {
    const h = harness({ answer: removal('Bread') });
    expect(await h.say(`${'um '.repeat(90)}remove the bread`)).toEqual(removed('BRD')(h));
  });
});

describe('[T04] "you" before a verb whose past form is the same word may tell of a change made', () => {
  it.each(['You set it to one.', 'You set the coffee to one.'])(
    '[T04] at two, "%s" gives no change, whatever the reply',
    async (words) => {
      await neverAChangeFrom({
        words,
        label: 'Instant coffee',
        reply: setTo('Instant coffee', 1),
        before: [COFFEE_QUESTION],
      });
    },
  );

  it('[T04] "You remove the bread." is still a request', async () => {
    const h = harness({ answer: removal('Bread') });
    expect(await h.say('You remove the bread.')).toEqual(removed('BRD')(h));
  });
});

describe('[T04] an answer never completes a task whose words the length limit cut', () => {
  it('[T04] after "remove coffee", fillers and "no wait keep it" cut away, "The instant one." gives no change, whatever the reply', async () => {
    // The limit, and the shorter cut for a later turn, both keep only "remove coffee".
    const task = `remove coffee ${'um '.repeat(100)}no wait keep it`;
    const h = harness({ lines: BOTH_COFFEES, answer: removal('Instant coffee') });
    expect(await h.say(task)).toEqual(refusedFor('notAllHeard')());
    await neverAChangeFrom({
      words: 'The instant one.',
      label: 'Instant coffee',
      reply: removal('Instant coffee'),
      before: [[task, removal('Instant coffee')]],
      lines: BOTH_COFFEES,
    });
  });
});

describe('[T04] "extra" adds only after "add": alone, a count "extra" may be one too many', () => {
  it.each(['One extra.', 'One extra coffee.'])(
    '[T04] after "How many coffees?", "%s" gives no change, whatever the reply',
    async (words) => {
      await neverAChangeFrom({
        words,
        label: 'Instant coffee',
        reply: changeBy('Instant coffee', 1),
        before: [COFFEE_QUESTION],
      });
    },
  );

  it.each(['One extra.', 'One extra coffee.'])(
    '[T04] after "How many coffees?", "%s" with a reply of one more asks how many should remain',
    async (words) => {
      const reply = changeBy('Instant coffee', 1);
      const gives = asksHowMany('COF-I');
      const row: Row = { name: words, words, reply, before: [COFFEE_QUESTION], gives };
      const { h, resolution } = await run(row, reply);
      expect(resolution).toEqual(row.gives(h));
    },
  );

  it.each(['Add one extra coffee.', 'One more coffee.'])(
    '[T04] at two, "%s" sets coffee to three',
    async (words) => {
      const h = harness({ answer: changeBy('Instant coffee', 1) });
      expect(await h.say(words), words).toEqual(setToCount('COF-I', 3)(h));
    },
  );
});

describe('[T10] asking for a review by its name is a review request for the item named', () => {
  it('[T10] "Ask the cashier for a price review of the tea." is a price review of the tea', async () => {
    const h = harness({ answer: reviewOf('Tea', 'price') });
    expect(await h.say('Ask the cashier for a price review of the tea.')).toEqual(
      reviewed('TEA', 'price')(h),
    );
  });

  it('[T10] "Ask for the rice discount." gives a discount review of the rice and no other change', async () => {
    await onlyTheseChanges('Ask for the rice discount.', 'Rice', [DISCOUNT_REVIEW]);
  });

  it.each([
    'I asked for the rice discount review.',
    'Did you ask for the rice discount review?',
    "Don't ask for the rice discount review.",
    'Ask about the rice discount review.',
    'Ask for a review.',
  ])('[T10] "%s" gives no change, whatever the reply', async (words) => {
    await neverAChangeFrom({
      words,
      label: 'Rice',
      reply: reviewOf('Rice', 'discount'),
      before: [],
    });
  });
});
