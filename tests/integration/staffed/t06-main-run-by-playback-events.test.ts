import { describe, expect, it } from 'vitest';

import { openShop } from '../solo/helpers/index.js';
import {
  APPLIED,
  ITEMS,
  NUMBER_A,
  aboutItem,
  type Caller,
  type Cashier,
  type DemoItem,
  type ModelAnswer,
  type World,
} from './helpers/index.js';
import { byItsWords } from './more-requests-call-support.js';
import { Ear, timeline } from './reading-support.js';
import { expectNoKey, expectNoProductBeforeLink, inWords, received } from './spoken-support.js';

/*
 * The staffed main run of docs/DEMO_PLAN.md, section 3, steps 1 to 15, in one piece and in its order,
 * on the event tracker. Every line that the plan prints is written out here as it stands there, and at
 * the end the whole call is compared with them: no line is missing, added or in another place.
 *
 * The server is given nothing but the platform's messages. A voice of some four words a second says
 * the lines one after another, and each sentence is reported as played when it ends. The platform
 * reports that the caller speaks only together with the words, but for the interruption, where the
 * caller's voice cuts off what plays before the words are there. No key is pressed. Nothing here is
 * evidence for a phone call.
 */

const { coffee, rice, bread, tea } = ITEMS;

/* ------------------------------------------------------------------------------------------ *
 * What the plan prints
 * ------------------------------------------------------------------------------------------ */

/** The end of the welcome is step 2; the whole of it is step 1 of the solo path. */
const WELCOME =
  'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. ' +
  'Please do not say personal or payment details on this call. ' +
  'To try the demo, say demo. If you have a code from the cashier, say code.';
const SAY_THE_CODE = 'Please say the six-digit code from the cashier.';
const laneQuestion = (lane: string): string =>
  `That is ${lane} at Hear My Cart Demo Store. Shall I connect you?`;
const WAITING = 'Waiting for the cashier to accept.';
const CONNECTED = 'Connected.';
const NOTHING_YET = 'Nothing is scanned yet. I will read each item as it is scanned.';

/** Step 7: what is scanned, and what is heard of it. */
const SCANS: readonly (readonly [DemoItem, string])[] = [
  [coffee, 'Instant coffee, two hundred grams, two hundred forty rupees.'],
  [rice, 'Rice, five kilos, four hundred rupees.'],
  [coffee, 'Instant coffee again. Two packets now, four hundred eighty rupees.'],
  [bread, 'Bread, four hundred grams, one hundred rupees.'],
  [tea, 'Tea, two hundred fifty grams, one hundred sixty rupees.'],
];
const SCANNED = SCANS.map(([, line]) => line);
const TEA_LINE = SCANNED.at(-1) ?? '';

/** Step 8, with the words of the total from the list in section 2. */
const TWO_PACKETS = 'Instant coffee. Two packets are on the register.';
const TOTAL_AND_OFFER =
  'Your current total is one thousand one hundred forty rupees. ' +
  'Rice has an offer of forty rupees off, which is not on your bill yet. ' +
  'You can ask the cashier for it.';
const ASK_ANYTHING = 'You can ask me anything about it, or say only totals, or stop reading.';

const ONE_COFFEE_QUESTION =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to one? ' +
  'Please say yes to send it, or no to cancel it.';
const SENDING = 'Sending your request.';
const ON_SCREEN = 'Your request is on the cashier’s screen.';
const ONE_PACKET = 'Your bill now shows one packet. Your current total is nine hundred rupees.';
const BAG_QUESTION = 'Ask the cashier for a bag? Please say yes to send it, or no to cancel it.';
const DONE = 'The cashier marked your request as done.';
const REVIEW =
  'Your basket is marked ready for checkout. ' +
  'Four different items are on your bill, one of each. ' +
  'Your current total is nine hundred rupees. Shall I read every item?';
const ALL_RIGHT = 'All right.';
const GOODBYE =
  'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.';

/* ------------------------------------------------------------------------------------------ *
 * The caller and the cashier
 * ------------------------------------------------------------------------------------------ */

const WORD_MS = 250;
/** A caller who answers, or goes on, without hurry. */
const PAUSE_MS = 1_500;
/** "Wait until the voice has stopped, count to three, and say yes": the words are there by then. */
const COUNT_TO_THREE_MS = 3_600;
/** A code on the page is valid this long, and the cashier accepts a caller within the other time. */
const CODE_VALID_MS = 90_000;
const ACCEPT_WITHIN_MS = 30_000;

const HOW_MANY = 'How many coffees?';
const BAG = 'I need a bag.';

interface OnCall {
  readonly world: World;
  readonly cashier: Cashier;
  readonly caller: Caller;
  readonly ear: Ear;
}

/** The caller speaks in the quiet, and the sign of it comes only together with the words. */
async function says(
  { world, caller, ear }: OnCall,
  words: string,
  afterMs = PAUSE_MS,
): Promise<void> {
  expect(ear.playing(), 'the voice has stopped').toEqual([]);
  await ear.pass(afterMs);
  await caller.relay.speak(words, { pass: (ms) => ear.pass(ms), reportedLate: true });
  await world.settle();
  ear.take();
}

/** The next line of the call is this one, and it is heard to its end. */
async function hears({ ear }: OnCall, line: string): Promise<void> {
  await ear.heardOut(await ear.until(line));
}

/** What the register holds: how many of each item, in the order of the bill, and the total. */
const shown = ({ cashier }: OnCall) => {
  const { lines, totalPaise } = cashier.bill();
  return {
    items: lines.filter(({ quantity }) => quantity > 0).map(({ sku, quantity }) => [sku, quantity]),
    totalPaise,
  };
};
const billOf = (coffees: number, totalPaise: number) => ({
  items: [
    [coffee.sku, coffees],
    [rice.sku, 1],
    [bread.sku, 1],
    [tea.sku, 1],
  ],
  totalPaise,
});

/** The yes after a readback: one new card, marked as new, and the two lines of step 10. */
async function sendsIt(call: OnCall, card: Readonly<Record<string, unknown>>): Promise<void> {
  const { cashier, ear } = call;
  const cards = cashier.cards().length;
  const before = shown(call);
  const from = ear.count;
  await says(call, 'Yes.', COUNT_TO_THREE_MS);
  expect(ear.since(from)[0], timeline(ear)).toBe(SENDING);
  expect(cashier.cards(), 'one yes, one card').toHaveLength(cards + 1);
  // "New request" stands on a card that waits for its first decision.
  expect(cashier.card()).toMatchObject({ ...card, status: 'DELIVERED' });
  await hears(call, ON_SCREEN);
  expect(shown(call), 'the request alone changes nothing').toEqual(before);
}

/* ------------------------------------------------------------------------------------------ *
 * The run
 * ------------------------------------------------------------------------------------------ */

interface Run {
  /** What the phone reads as the caller interrupts it. */
  readonly over: 'the tea' | 'the total';
  /** Step 9: the caller's own words, or those that the plan gives for a call that does not follow. */
  readonly words: string;
  readonly answer: ModelAnswer;
}

const RUNS: readonly Run[] = [
  { over: 'the tea', words: 'Ask them to make the instant coffee one.', answer: byItsWords },
  {
    over: 'the total',
    words: 'I only want one packet of instant coffee, not two.',
    answer: aboutItem('instant coffee', (ref) => ({
      kind: 'quantityDraft',
      ref,
      absoluteQuantity: 1,
    })),
  },
];

describe('[T06] the staffed main run by voice on the event tracker', () => {
  it.each(RUNS)(
    '[T02][T05][T06][T10] steps 1 to 15 with the interruption over $over and "$words": every printed line in its order, 1,140 and 900 rupees, two cards, and the goodbye',
    async ({ over, words, answer }) => {
      const { world } = await openShop({}, { tracker: 'event' });
      expect(world.config.playbackTracker).toBe('event');
      expect(world.trackers(), 'the test can finish no line itself').toBeNull();
      world.model.whenAsked(HOW_MANY, byItsWords);
      world.model.whenAsked(words, answer);
      world.model.whenAsked(BAG, byItsWords);

      // 1. Start empty. A lane label, and nothing on the bill.
      const cashier = await world.openLane('empty');
      expect(cashier.lane).toMatch(/^Lane \d{4}$/);
      expect(cashier.bill()).toMatchObject({ state: 'SCANNING', lines: [], totalPaise: 0 });

      // 2. The caller hears the welcome out and says "code". There is no code yet, and no hurry.
      const caller = await world.dial(NUMBER_A);
      const ear = new Ear(world, caller, () => cashier.bill(), { wordMs: WORD_MS });
      const call: OnCall = { world, cashier, caller, ear };
      await hears(call, WELCOME);
      await says(call, 'Code.');
      await hears(call, SAY_THE_CODE);
      expect(cashier.pairing()?.code ?? null, 'no code yet').toBeNull();
      await ear.pass(45_000);
      expect(ear.since(0), 'the phone waits').toEqual([WELCOME, SAY_THE_CODE]);

      // 3 and 4. The code is on the page only, and the caller says its six digits.
      expect(await ear.during(cashier.issueCode())).toEqual(APPLIED);
      const issuedAt = world.now();
      const code = cashier.code();
      expect(code).toMatch(/^\d{6}$/);
      expect(cashier.pairing()?.codeExpiresAt).toBe(issuedAt + CODE_VALID_MS);
      await says(call, `${inWords(code)}.`, 8_000);
      await hears(call, laneQuestion(cashier.lane));
      expect(cashier.offer(), 'no caller waits before the yes').toBeNull();

      // 5. "Yes" to the lane: the page shows a pending caller.
      await says(call, 'Yes.');
      await hears(call, WAITING);
      expect(cashier.offer(), 'a pending caller').not.toBeNull();
      expect(world.now() - issuedAt, 'steps 4 and 5').toBeLessThan(CODE_VALID_MS);

      // 6. Accept caller, and both sentences are heard.
      await ear.pass(5_000);
      expect(world.now() - (ear.said.at(-1)?.at ?? 0)).toBeLessThan(ACCEPT_WITHIN_MS);
      expect(await ear.during(cashier.acceptPair())).toEqual(APPLIED);
      await hears(call, CONNECTED);
      expectNoProductBeforeLink(world, caller, cashier);
      await hears(call, NOTHING_YET);

      // 7. Five scans, each as the phone begins to read the one before.
      await ear.pass(PAUSE_MS);
      for (const [item, line] of SCANS) {
        expect(await ear.during(cashier.scan(item))).toEqual(APPLIED);
        await ear.until(line);
      }
      expect(shown(call)).toEqual(billOf(2, 114_000));

      // 8. The caller interrupts: the answer, what was cut off again, and the rest to its end.
      const cutOff = await ear.until(over === 'the tea' ? TEA_LINE : TOTAL_AND_OFFER);
      await ear.pass(1_750);
      expect(ear.playing(), 'it still plays').toEqual([cutOff]);
      await ear.say(HOW_MANY);
      expect(cutOff.cut).toBe(true);
      await hears(call, TWO_PACKETS);
      if (over === 'the tea') await hears(call, TEA_LINE);
      await hears(call, TOTAL_AND_OFFER);
      await hears(call, ASK_ANYTHING);

      // 9. One instant coffee in place of two. Asking sends nothing.
      await says(call, words);
      await hears(call, ONE_COFFEE_QUESTION);
      expect(cashier.cards(), 'nothing is sent by asking').toEqual([]);

      // 10. The yes: the card says 2 and 1, and the basket still shows two.
      await sendsIt(call, {
        kind: 'setQuantity',
        itemName: 'Instant coffee',
        size: '200 g',
        existingQuantity: 2,
        requestedQuantity: 1,
      });
      expect(shown(call)).toEqual(billOf(2, 114_000));

      // 11. "Change to 1": the basket shows one first, and then the phone says so.
      await ear.pass(PAUSE_MS);
      expect(cashier.card().actions).toContain('ApplyRequest');
      const approvedAt = ear.count;
      expect(await ear.during(cashier.approve())).toEqual(APPLIED);
      expect(shown(call), 'the basket first').toEqual(billOf(1, 90_000));
      expect(ear.since(approvedAt), 'the phone after it').toEqual([]);
      await hears(call, ONE_PACKET);
      expect(cashier.card()).toMatchObject({ status: 'VERIFIED', actions: [] });

      // 12. A bag: a card of its own kind with its three buttons.
      await says(call, BAG);
      await hears(call, BAG_QUESTION);
      await sendsIt(call, { kind: 'topic', topic: 'bag' });
      // On such a card the button for a review that is over reads "Done".
      expect([...cashier.card().actions].sort()).toEqual(['CloseReview', 'Decline', 'Discuss']);

      // 13. Done. The bill has not changed.
      await ear.pass(PAUSE_MS);
      expect(await ear.during(cashier.closeReview())).toEqual(APPLIED);
      await hears(call, DONE);
      expect(shown(call)).toEqual(billOf(1, 90_000));

      // 14. Ready for review, the line to its end, and a no.
      await ear.pass(PAUSE_MS);
      expect(await ear.during(cashier.ready())).toEqual(APPLIED);
      await hears(call, REVIEW);
      expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: 90_000 });
      await says(call, 'No.');
      await hears(call, ALL_RIGHT);

      // 15. The phone is silent, and the cashier completes the checkout.
      await ear.pass(PAUSE_MS);
      expect(ear.playing()).toEqual([]);
      expect(caller.ended()).toBe(false);
      expect(await ear.during(cashier.end())).toEqual(APPLIED);
      expect(caller.ended(), 'the call ends').toBe(true);
      await hears(call, GOODBYE);
      await ear.pass(10_000);
      expect(cashier.bill()).toMatchObject({ state: 'CLOSED', totalPaise: 90_000 });

      const again = over === 'the tea' ? [TEA_LINE, TOTAL_AND_OFFER] : [TOTAL_AND_OFFER];
      const cutShort = over === 'the tea' ? [] : [TOTAL_AND_OFFER];
      expect(ear.since(0), timeline(ear)).toEqual([
        WELCOME,
        SAY_THE_CODE,
        laneQuestion(cashier.lane),
        WAITING,
        CONNECTED,
        NOTHING_YET,
        ...SCANNED,
        ...cutShort,
        TWO_PACKETS,
        ...again,
        ASK_ANYTHING,
        ONE_COFFEE_QUESTION,
        SENDING,
        ON_SCREEN,
        ONE_PACKET,
        BAG_QUESTION,
        SENDING,
        ON_SCREEN,
        DONE,
        REVIEW,
        ALL_RIGHT,
        GOODBYE,
      ]);
      expect(
        ear.said.filter(({ cut }) => cut),
        'cut off once',
      ).toEqual([cutOff]);
      expect(cashier.cards(), 'requests').toHaveLength(2);
      expect(received(world, caller, 'dtmf'), 'keys pressed').toBe(0);
      expectNoKey(ear.since(0), 'no line names a key');
    },
  );
});
