import { describe, expect, it } from 'vitest';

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
 * (docs/TRD.md, section 20); whether the end of a question is reported by itself when a sentence
 * follows it was not seen yet, so everything runs in both ways. Nothing here is evidence for a phone
 * call.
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

/** The request was sent just now. It is received while "Sending your request." plays, and reviewed by itself. */
async function expectReviewedByItself(call: Demo, outcome: string): Promise<void> {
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
  expect(await listenUntil(call, ASK_ANOTHER)).toEqual([outcome, ASK_ANOTHER]);
  expect(demo.cards.at(-1)?.status).toBe('VERIFIED');
  expect(reviewsOf(demo), 'reviewed once').toBe(before + 1);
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
