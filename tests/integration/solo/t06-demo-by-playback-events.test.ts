import { describe, expect, it } from 'vitest';

import { aboutStoreItem, byItsWords } from '../staffed/more-requests-call-support.js';
import { expectNoKey, received } from '../staffed/spoken-support.js';
import { KEYS_OF_ANSWER, YES_TOO_EARLY, speakUp, withKeys } from '../staffed/t06-spoken-support.js';
import { FRAMES, YES_COUNTS_MS, type Reported } from '../staffed/t06-yes-by-time-support.js';
import { Playing } from '../staffed/t06-yes-over-message-support.js';
import {
  ASK_ANOTHER,
  DEMO_READ,
  HOW_MANY_COFFEES,
  ITEMS,
  NUMBER_A,
  ONE_COFFEE,
  RECEIVED,
  RICE_DISCOUNT,
  SAMPLE,
  SCANNED,
  SENDING,
  TWO_COFFEES,
  amountsIn,
  billNowShows,
  expectClosingWords,
  expectDemoStarted,
  openShop,
  plainAnswer,
  reviewTotal,
  riceDiscountApplied,
  scriptCoffeeQuestion,
  totalLine,
  type Caller,
  type SpokenRequest,
  type WatchedDemo,
  type World,
} from './helpers/index.js';
import { latestEndMs } from './helpers/quiet.js';
import { reviewsOf } from './spoken-support.js';

/*
 * The whole solo demo by voice on the event tracker (docs/TEST_PLAN.md, T02, T03 and T06;
 * docs/FEATURES.md, F06 "Solo mode" and section 6.5). The server is given nothing but the platform's
 * messages: when the call speaks, each piece that was played, and the caller's words. A line that is
 * sent while another plays is played with it. The messages come in the order seen on live calls
 * (docs/TRD.md, section 20). That the end of a question is reported by itself when a sentence follows
 * it shows only in the times of six answers on live calls and in no log line, so everything runs in
 * both ways. Nothing here is evidence for a phone call.
 */

const TOTAL = 'What is my total?';
/** The review begins by itself and its outcome is said within this long. */
const REVIEW_WITHIN_MS = 45_000;
/** By then every item was scanned and read, and the total after them. */
const SCANNED_WITHIN_MS = 90_000;
const STEP_MS = 250;
const MOST_ROUNDS = 400;

/**
 * How long after the end of the message the words of a plain yes come. One that is begun just after
 * the end has its words about 1.5 seconds after it: that is late enough after a question whose end is
 * known, and too soon when only the end of the whole message is.
 */
const PLAIN_YES_MS = 3_600;
const STRAIGHT_AFTER_MS = 1_550;
const AT_ONCE_MS = 900;

interface Demo {
  readonly world: World;
  readonly caller: Caller;
  readonly demo: WatchedDemo;
  readonly playing: Playing;
}

const passOf =
  (world: World) =>
  (ms: number): Promise<void> =>
    world.pass(ms);

/**
 * The caller stays quiet while the items are scanned one by one, and hears each of them read, and the
 * total after them, played as they come. Gives what was read.
 */
async function hearTheScans(world: World, caller: Caller): Promise<string[]> {
  const from = world.now();
  const read = caller.read();
  while (read.at(-1) !== DEMO_READ.at(-1)) {
    if (world.now() - from > SCANNED_WITHIN_MS) throw new Error(`Read so far: ${read.join(' ')}`);
    if (caller.relay.unheard().length > 0) await caller.relay.playOut({ pass: passOf(world) });
    else await world.pass(STEP_MS);
    read.push(...caller.read());
  }
  await caller.relay.playOut({ pass: passOf(world) });
  await world.settle();
  return read;
}

/** From the welcome to the last scan of the demo and the total, with every line heard to its end. */
async function startBySpeech(reported: Reported): Promise<Demo> {
  const shop = await openShop({}, { tracker: 'event' });
  const { world } = shop;
  expect(world.config.playbackTracker).toBe('event');
  expect(world.trackers(), 'the test can finish no line itself').toBeNull();
  const caller = await world.dial(NUMBER_A);
  const playing = new Playing({ world, caller }, reported);
  await caller.relay.playOut({ pass: passOf(world) });
  expectDemoStarted(await speakUp(world, caller, 'The demo.'));
  await caller.relay.playOut({ pass: passOf(world) });
  expect(await hearTheScans(world, caller), 'the bill, read by itself').toEqual(DEMO_READ);
  const demo = shop.demoOf(caller);
  expect(demo.scans, 'the whole list, in order').toEqual(SCANNED);
  expect(demo.bill()?.totalPaise).toBe(SAMPLE);
  expect(caller.heard(), 'nothing more by itself').toEqual([]);
  return { world, caller, demo, playing };
}

/** The caller asks for a change, and hears it read back to the end of the message. */
async function hearReadBack(call: Demo, request: SpokenRequest): Promise<void> {
  const { world, caller, demo, playing } = call;
  world.model.whenAsked(request.words, request.answer);
  const cards = demo.cards.length;
  expect(await caller.say(request.words)).toEqual([request.readback]);
  await playing.toTheEnd();
  expect(caller.heard(), 'nothing more by itself').toEqual([]);
  expect(demo.cards, 'a readback sends nothing').toHaveLength(cards);
}

/**
 * "Yes." so long after the end of the message. As with most short answers on live calls, the platform
 * reports that the caller speaks only together with the words.
 */
async function yesAfter({ world, caller }: Demo, afterMs: number): Promise<string[]> {
  await world.pass(afterMs - 2);
  await caller.relay.speak('Yes.', { pass: passOf(world), reportedLate: true });
  await world.settle();
  return caller.heard();
}

/** What is said from here on is played as it comes, until this line was heard to its end. */
async function listenUntil({ world, caller }: Demo, last: string): Promise<string[]> {
  const said = caller.heard();
  const from = world.now();
  for (let round = 0; ; round += 1) {
    if (caller.relay.unheard().length > 0) {
      await caller.relay.playOut({ pass: passOf(world) });
      await world.settle();
    } else if (said.includes(last)) {
      return said;
    } else {
      await world.pass(STEP_MS);
    }
    said.push(...caller.heard());
    if (round > MOST_ROUNDS || world.now() - from > REVIEW_WITHIN_MS) {
      throw new Error(`Not said in time: "${last}". Said: ${said.join(' ')}`);
    }
  }
}

/**
 * The request was sent just now. It is received while "Sending your request." plays, and reviewed by
 * itself. Gives how long the call was quiet between the receipt and the outcome.
 */
async function expectReviewedByItself(call: Demo, outcome: string): Promise<number> {
  const { world, caller, demo } = call;
  const before = reviewsOf(demo);
  const pass = passOf(world);
  await caller.relay.startPlaying({ pass });
  for (let round = 0; caller.unobserved().length === 0; round += 1) {
    if (round === 20) throw new Error('No line said that the request was received.');
    await world.pass(100);
  }
  expect(caller.relay.unheard(), 'it joins the line that still plays').toEqual([SENDING, RECEIVED]);
  expect(caller.heard()).toEqual([RECEIVED]);
  await caller.relay.playOut({ pass });
  expect(demo.cards.at(-1)?.status).toBe('DELIVERED');
  expect(reviewsOf(demo), 'not reviewed yet').toBe(before);
  const from = world.now();
  while (caller.relay.unheard().length === 0) {
    if (world.now() - from > REVIEW_WITHIN_MS) throw new Error('The review brought no line.');
    await world.pass(STEP_MS);
  }
  const quietMs = world.now() - from;
  expect(await listenUntil(call, ASK_ANOTHER)).toEqual([outcome, ASK_ANOTHER]);
  expect(demo.cards.at(-1)?.status).toBe('VERIFIED');
  expect(reviewsOf(demo), 'reviewed once').toBe(before + 1);
  return quietMs;
}

const requestsOf = (demo: WatchedDemo): number =>
  new Set(demo.cards.map(({ requestId }) => requestId)).size;
const sentOf = (caller: Caller): number => caller.lines().filter((line) => line === SENDING).length;

/** The review total was said just now. The caller stays quiet: the call says goodbye and ends. */
async function expectGoodbye({ world, caller }: Demo, total: string): Promise<void> {
  const from = world.now();
  const pass = passOf(world);
  await caller.relay.playOut({ pass });
  const heardAt = world.now();
  for (let round = 0; !caller.ended(); round += 1) {
    if (round > MOST_ROUNDS || world.now() - from > latestEndMs(world, total)) {
      throw new Error('The call does not end by itself.');
    }
    expect(caller.unobserved(), 'the quiet is quiet').toEqual([]);
    await world.pass(STEP_MS);
  }
  expect(world.now() - heardAt, 'the whole quiet after the total was heard').toBeGreaterThanOrEqual(
    world.config.timing.soloEndQuietMs,
  );
  expect(caller.lines().at(-1), 'the last line').toMatch(/\bgoodbye\b/i);
  await caller.relay.playOut({ pass });
  await expectClosingWords(world, caller);
}

const WAYS = Object.keys(YES_COUNTS_MS) as Reported[];

describe.each(WAYS)('[T06] a solo demo by voice on the event tracker, %s reported', (reported) => {
  it('[T02][T03][T06] welcome to goodbye with no key pressed and none named: 1,140, 900 and 860 rupees, each request sent once by a plain yes and reviewed by itself, and "I\'m finished" gives the review total', async () => {
    const call = await startBySpeech(reported);
    const { world, caller, demo } = call;
    const pass = passOf(world);

    scriptCoffeeQuestion(world);
    expect(await caller.say(HOW_MANY_COFFEES)).toEqual([TWO_COFFEES]);
    await caller.relay.playOut({ pass });
    world.model.whenAsked(TOTAL, plainAnswer({ kind: 'query', field: 'total' }));
    expect(await speakUp(world, caller, TOTAL)).toEqual([totalLine(SAMPLE)]);
    await caller.relay.playOut({ pass });

    await hearReadBack(call, ONE_COFFEE);
    expect(await yesAfter(call, PLAIN_YES_MS)).toEqual([SENDING]);
    expect(demo.bill()?.totalPaise, 'the request alone changes nothing').toBe(SAMPLE);
    await expectReviewedByItself(call, billNowShows('one packet', 90_000));
    expect(demo.bill()?.totalPaise).toBe(90_000);

    await hearReadBack(call, RICE_DISCOUNT);
    expect(await yesAfter(call, PLAIN_YES_MS)).toEqual([SENDING]);
    await expectReviewedByItself(call, riceDiscountApplied(86_000));

    expect(await speakUp(world, caller, "I'm finished.")).toEqual([reviewTotal(86_000)]);
    expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: 86_000 });
    expect(demo.bill()?.lines.find(({ sku }) => sku === ITEMS.coffee.sku)?.quantity).toBe(1);
    await expectGoodbye(call, reviewTotal(86_000));

    expect(requestsOf(demo), 'requests sent').toBe(2);
    expect(sentOf(caller), 'each sent once').toBe(2);
    expect(received(world, caller, 'dtmf'), 'keys pressed').toBe(0);
    expectNoKey(caller.lines(), 'no line names a key');
    expect(amountsIn(caller.said())).toEqual([
      'one thousand one hundred forty rupees',
      'nine hundred rupees',
      'forty rupees',
      'eight hundred sixty rupees',
      'eight hundred sixty rupees',
    ]);
    expect(caller.read(), 'nothing that was told so is read as well').toEqual([]);
  });

  it('[T02][T06] a yes straight after the message, with its words 1.55 seconds after the end: it is sent once when the end of the question is known, and otherwise the caller hears that it came too early and the question again, and the next yes is sent once', async () => {
    const call = await startBySpeech(reported);
    const { caller, demo, playing } = call;
    await hearReadBack(call, ONE_COFFEE);
    const said = await yesAfter(call, STRAIGHT_AFTER_MS);
    if (reported === 'every sentence') {
      expect(said).toEqual([SENDING]);
    } else {
      expect(said).toEqual([YES_TOO_EARLY.draft, ONE_COFFEE.readback]);
      expect(demo.cards, 'nothing was sent').toEqual([]);
      await playing.toTheEnd();
      expect(await yesAfter(call, PLAIN_YES_MS)).toEqual([SENDING]);
    }
    await expectReviewedByItself(call, billNowShows('one packet', 90_000));
    expect(requestsOf(demo)).toBe(1);
    expect(sentOf(caller)).toBe(1);
  });

  it('[T02][T06] a yes over the message, which goes on playing, came too early every time, and the yes after a whole reading is sent once', async () => {
    const call = await startBySpeech(reported);
    const { world, caller, demo, playing } = call;
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    expect(await caller.say(ONE_COFFEE.words)).toEqual([ONE_COFFEE.readback]);
    // The second failure in a row brings the keys, in place of the sentence on how to answer.
    for (const [time, question] of [
      ['first', ONE_COFFEE.readback],
      ['second', withKeys(ONE_COFFEE.readback, KEYS_OF_ANSWER)],
      ['third', withKeys(ONE_COFFEE.readback, KEYS_OF_ANSWER)],
    ] as const) {
      await playing.upTo('over the sentence after it');
      const said = await playing.caller([0, FRAMES.yes]);
      expect(said, `the ${time} yes`).toEqual([YES_TOO_EARLY.draft, question]);
    }
    await playing.toTheEnd();
    expect(demo.cards, 'nothing was sent').toEqual([]);
    expect(await yesAfter(call, PLAIN_YES_MS)).toEqual([SENDING]);
    await expectReviewedByItself(call, billNowShows('one packet', 90_000));
    expect(requestsOf(demo)).toBe(1);
    expect(sentOf(caller)).toBe(1);
  });

  it('[T02][T06] a yes said so quickly that its words come 0.9 seconds after the end of the message is asked for again in either way, and the next yes is sent once', async () => {
    const call = await startBySpeech(reported);
    const { caller, demo, playing } = call;
    await hearReadBack(call, ONE_COFFEE);
    expect(await yesAfter(call, AT_ONCE_MS)).toEqual([YES_TOO_EARLY.draft, ONE_COFFEE.readback]);
    expect(demo.cards, 'nothing was sent').toEqual([]);
    await playing.toTheEnd();
    expect(demo.cards, 'nor later').toEqual([]);
    expect(await yesAfter(call, PLAIN_YES_MS)).toEqual([SENDING]);
    await expectReviewedByItself(call, billNowShows('one packet', 90_000));
    expect(requestsOf(demo)).toBe(1);
    expect(sentOf(caller)).toBe(1);
  });
});

/*
 * The judge path of docs/DEMO_PLAN.md, section 2, steps 1 to 10, in one piece. Every line that the
 * plan prints is written out here as it stands there, and at the end the whole call is compared with
 * them: no line is missing, added or in another place. Each sentence is reported as played when it
 * ends. The sign that the caller speaks comes only together with the words of a "yes". For a longer
 * sentence it mostly came as the sentence began (docs/TRD.md, section 20). When it comes with the
 * words there too, the call cannot tell that the first sentence after "demo" was begun after the demo
 * had started (docs/FEATURES.md, F01). Then the caller is asked once to say it again, as the plan
 * tells under "If something goes differently", and the rest is as printed.
 */
const PRINTED = {
  welcome:
    'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. ' +
    'Please do not say personal or payment details on this call. ' +
    'To try the demo, say demo. If you have a code from the cashier, say code.',
  bill: [
    'This is a solo demo, and the cashier is simulated.',
    'Nothing is scanned yet. I will read each item as it is scanned.',
    'Instant coffee, two hundred grams, two hundred forty rupees.',
    'Rice, five kilos, four hundred rupees.',
    'Instant coffee again. Two packets now, four hundred eighty rupees.',
    'Bread, four hundred grams, one hundred rupees.',
    'Tea, two hundred fifty grams, one hundred sixty rupees.',
    'Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
    'You can ask me anything about it, or say only totals, or stop reading.',
  ],
  sayAgain: 'I did not catch that. Please say it again.',
  twoPackets: 'Instant coffee. Two packets are on the register.',
  makeItOne:
    'Instant coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.',
  sending: 'Sending your request.',
  received: 'The simulated cashier received your request and is checking it.',
  onePacket: 'Your bill now shows one packet. Your current total is nine hundred rupees.',
  askAnother: "Ask about another item, or say, I'm finished.",
  whichCoffee: 'Which coffee do you mean: instant coffee or filter coffee?',
  addOne:
    'Ask the cashier to add one packet of filter coffee, two hundred grams, at two hundred sixty rupees? Please say yes to send it, or no to cancel it.',
  added:
    'Your bill now shows one packet of filter coffee, two hundred sixty rupees. Your current total is one thousand one hundred sixty rupees.',
  review:
    'Your basket is marked ready for checkout. Five different items are on your bill, one of each. Your current total is one thousand one hundred sixty rupees. Shall I read every item?',
  goodbye: 'The solo demo is finished, so this call will end now. Thank you, and goodbye.',
} as const;

/** How long the caller waits after the voice, where the plan asks for no count. */
const PAUSE_MS = 1_500;
/** "After about 5 seconds": with the step of the clock, and the time a change waits to be told. */
const ABOUT_FIVE_SECONDS = { least: 4_500, most: 6_500 } as const;

const MAKE_IT_ONE = 'Ask them to make it one.';
const ADD_ONE = 'Add a filter coffee.';
/** The same sentence with a word of it lost on the line. */
const ADD_ONE_MISHEARD = 'Add a coffee.';
const THE_FILTER_ONE = 'The filter one.';

interface JudgePath {
  readonly how: string;
  /** True when also the sign of a longer sentence comes only together with its words. */
  readonly signsLate: boolean;
  /** What is said to the question of step 3 before its answer. */
  readonly first: readonly string[];
  /** Step 7: what the caller says, and what the call asks back before it reads the request back. */
  readonly adding: readonly string[];
  readonly asked: readonly string[];
}

const JUDGE_PATHS: readonly JudgePath[] = [
  { how: 'as printed', signsLate: false, first: [], adding: [ADD_ONE], asked: [] },
  {
    how: 'with the question which coffee in step 7',
    signsLate: false,
    first: [],
    adding: [ADD_ONE_MISHEARD, THE_FILTER_ONE],
    asked: [PRINTED.whichCoffee],
  },
  {
    how: 'with every sign of speech as late as its words, so that the question of step 3 is said twice',
    signsLate: true,
    first: [PRINTED.sayAgain],
    adding: [ADD_ONE],
    asked: [],
  },
];

describe('[T06] the judge path of a solo demo by voice on the event tracker', () => {
  it.each(JUDGE_PATHS)(
    '[T02][T04][T06] steps 1 to 10, $how: every line in its order, 1,140, 900 and 1,160 rupees, and the goodbye',
    async ({ signsLate, first, adding, asked }) => {
      const shop = await openShop({}, { tracker: 'event' });
      const { world } = shop;
      const pass = passOf(world);
      const sayInTheQuiet = async (words: string): Promise<string[]> => {
        await world.pass(PAUSE_MS);
        await caller.relay.speak(words, { pass, reportedLate: signsLate });
        await world.settle();
        return caller.heard();
      };
      expect(world.config.playbackTracker).toBe('event');
      for (const words of [HOW_MANY_COFFEES, MAKE_IT_ONE, ADD_ONE, ADD_ONE_MISHEARD]) {
        world.model.whenAsked(words, byItsWords);
      }
      // Written out, because the built-in mock provider reads "Add a coffee." as one more of the coffee
      // on the bill, and so finds no addition that this answer could complete.
      world.model.whenAsked(
        THE_FILTER_ONE,
        aboutStoreItem('filter coffee', (ref) => ({ kind: 'addDraft', ref, quantity: 1 })),
      );

      // 1. Dial, and listen.
      const caller = await world.dial(NUMBER_A);
      expect(caller.lines()).toEqual([PRINTED.welcome]);
      await caller.relay.playOut({ pass });

      // 2. "Demo", and then only listen. The bill begins empty.
      expect(await sayInTheQuiet('Demo.')).toEqual([PRINTED.bill[0]]);
      const demo = shop.demoOf(caller);
      expect(demo.bill()?.totalPaise).toBe(0);
      await caller.relay.playOut({ pass });
      await hearTheScans(world, caller);
      expect(caller.lines().slice(1)).toEqual(PRINTED.bill);
      expect(demo.scans).toEqual(SCANNED);
      expect(demo.bill()?.totalPaise).toBe(114_000);
      const call: Demo = { world, caller, demo, playing: new Playing({ world, caller }) };

      // 3. The question, and its answer.
      for (const line of first) {
        expect(await sayInTheQuiet(HOW_MANY_COFFEES)).toEqual([line]);
        await caller.relay.playOut({ pass });
      }
      expect(await sayInTheQuiet(HOW_MANY_COFFEES)).toEqual([PRINTED.twoPackets]);
      await caller.relay.playOut({ pass });

      // 4. The request is read back. Nothing has been sent.
      expect(await sayInTheQuiet(MAKE_IT_ONE)).toEqual([PRINTED.makeItOne]);
      await call.playing.toTheEnd();
      expect(demo.cards).toEqual([]);

      // 5 and 6. Count to three, "yes", and wait.
      expect(await yesAfter(call, PLAIN_YES_MS)).toEqual([PRINTED.sending]);
      expect(demo.bill()?.totalPaise, 'the bill has not changed yet').toBe(114_000);
      const quietMs = await expectReviewedByItself(call, PRINTED.onePacket);
      expect(quietMs, 'about 5 seconds').toBeGreaterThanOrEqual(ABOUT_FIVE_SECONDS.least);
      expect(quietMs, 'about 5 seconds').toBeLessThanOrEqual(ABOUT_FIVE_SECONDS.most);
      expect(demo.bill()?.totalPaise).toBe(90_000);

      // 7. The filter coffee is read back, at once or after the question which one is meant.
      for (const [index, line] of [...asked, PRINTED.addOne].entries()) {
        if (index > 0) await caller.relay.playOut({ pass });
        expect(await sayInTheQuiet(adding[index] ?? '')).toEqual([line]);
      }
      await call.playing.toTheEnd();
      expect(requestsOf(demo), 'a readback sends nothing').toBe(1);

      // 8 and 9. Count to three, "yes", and wait.
      expect(await yesAfter(call, PLAIN_YES_MS)).toEqual([PRINTED.sending]);
      expect(demo.bill()?.totalPaise, 'the bill has not changed yet').toBe(90_000);
      await expectReviewedByItself(call, PRINTED.added);
      expect(demo.bill()?.totalPaise).toBe(116_000);

      // 10. "I'm finished", and then nothing: after the quiet the call says goodbye and ends.
      expect(await sayInTheQuiet("I'm finished.")).toEqual([PRINTED.review]);
      expect(demo.bill()).toMatchObject({ state: 'READY', totalPaise: 116_000 });
      await expectGoodbye(call, PRINTED.review);

      expect(caller.lines()).toEqual([
        PRINTED.welcome,
        ...PRINTED.bill,
        ...first,
        PRINTED.twoPackets,
        PRINTED.makeItOne,
        PRINTED.sending,
        PRINTED.received,
        PRINTED.onePacket,
        PRINTED.askAnother,
        ...asked,
        PRINTED.addOne,
        PRINTED.sending,
        PRINTED.received,
        PRINTED.added,
        PRINTED.askAnother,
        PRINTED.review,
        PRINTED.goodbye,
      ]);
      expect(requestsOf(demo), 'requests sent').toBe(2);
      expect(received(world, caller, 'dtmf'), 'keys pressed').toBe(0);
      expectNoKey(caller.lines(), 'no line names a key');
    },
  );
});
