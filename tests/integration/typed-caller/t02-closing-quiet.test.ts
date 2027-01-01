import { PLAYBACK_TRACKERS } from '@hear-my-cart/contracts';
import { estimatedSpeakingMs } from '@hear-my-cart/server/voice/dialog';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';

import {
  closeAll,
  dial,
  pass,
  settle,
  startListening,
} from '../../../apps/server/src/dev/typed-call/test-support.js';
import { expectClosingWords } from '../solo/helpers/quiet.js';
import {
  ASK_ANOTHER,
  DEMO_READ,
  KEPT_OPEN,
  RECEIVED,
  REVIEW_TOTAL_WAITS,
  TWO_COFFEES,
} from '../solo/helpers/words.js';
import {
  expectCleanServerLog,
  expectEveryLineObserved,
  expectFramesInOrder,
} from '../staffed/helpers/checks.js';
import {
  COFFEE_READBACK,
  NOTHING_HERE,
  REVIEW_WITHDRAWN,
  RICE_READBACK,
  SENDING,
  WELCOME,
  billNowShows,
  reviewTotal,
  riceDiscountApplied,
  totalLine,
  withdrawOffer,
} from '../staffed/helpers/words.js';
import { NUMBER_A, startWorld, takeWorlds, type World } from '../staffed/helpers/world.js';
import { SAY_YES_OR_NO } from '../staffed/t06-spoken-support.js';
import {
  AGENT_ENDED,
  CHECK_RICE,
  HOW_MANY,
  MAKE_IT_ONE,
  SOLO_FINISHED,
  SOLO_STARTED,
  agent,
  pressed,
  pressedEarly,
  said,
} from './helpers/screen-words.js';
import { SAMPLE_TOTAL, openShop, startDemo, type Person, type Shop } from './helpers/shop.js';

/*
 * The end of a solo demo by itself (docs/FEATURES.md, F06 "Solo mode" and criterion 25): after the
 * review total, about 10 seconds of quiet. A typed call knows when a line was shown to its end, so
 * there the quiet counts from that moment. A line that was not reported as shown, and every line of
 * a phone call, counts by the server's estimate of the time it takes to say it.
 *
 * What a caller does in the quiet of a phone call is in tests/integration/solo/t02-closing-quiet.
 */

/** The quiet, by default. */
const QUIET_MS = 10_000;
/** How long after its receipt line a request waits before its review begins by itself. */
const REVIEW_BY_ITSELF_MS = 5_000;
/** Longer than any quiet, and than the estimate of everything said before it. */
const LONG_MS = 120_000;
/**
 * By then every item of a demo is scanned and read out, with the total, also when no line was
 * reported and all go by estimate.
 */
const SCANNED_BY_MS = 120_000;
/** How often a demo is looked at while its items are scanned. */
const LOOK_MS = 250;
/** How long after a question to say yes or no to the call asks for an answer. */
const ASKED_AGAIN_AFTER_MS = 5_000;

const REVIEW_TOTAL = reviewTotal(SAMPLE_TOTAL);
const TOTAL = totalLine(SAMPLE_TOTAL);

/**
 * The last line was shown to its end just now: the closing words come 10 seconds later, and not
 * before. The terminal prints a sentence once there was time to read it, on a timer of its own,
 * which it has from the moment a line comes; with nothing to show it has none.
 */
async function expectEndAfterTheQuiet(shop: Shop, person: Person): Promise<void> {
  await person.seesNothingFor(QUIET_MS - 1);
  expect(person.terminal.timers(), 'no line has come one millisecond before').toBe(0);
  expect(person.terminal.code()).toBeNull();
  await shop.pass(1);
  expect(person.terminal.timers(), 'a line has come after 10 seconds').toBe(1);
  await person.sees(...agent(SOLO_FINISHED), AGENT_ENDED);
  await person.isOver();
}

/** However long nothing is typed, nothing is printed and the call is up. */
async function expectNoEnd(person: Person): Promise<void> {
  await person.seesNothingFor(LONG_MS);
  expect(person.terminal.code(), 'the call goes on').toBeNull();
}

/**
 * A question was shown to its end just now, and nothing is typed for this long. The call asks for an
 * answer about 5 seconds after the question, once, and prints nothing else.
 */
async function thinksAtAQuestion(shop: Shop, person: Person, ms: number): Promise<void> {
  if (ms < ASKED_AGAIN_AFTER_MS) {
    await person.seesNothingFor(ms);
    return;
  }
  const from = shop.now();
  await person.sees(...agent(SAY_YES_OR_NO));
  const passed = shop.now() - from;
  expect(passed, 'not sooner').toBeGreaterThanOrEqual(ASKED_AGAIN_AFTER_MS);
  expect(passed, 'within the wait').toBeLessThan(ms);
  await person.seesNothingFor(ms - passed);
}

/** A demo whose bill was scanned to the end. */
async function openScanned(shop: Shop): Promise<Person> {
  const person = await shop.dial();
  await startDemo(person);
  return person;
}

/**
 * The server's estimate of the time it takes to say a line. The exact ends below are counted with
 * it, so it is held between bounds of their own, those of solo/helpers/quiet.ts: no voice says more
 * than four words a second, and at one word a second with five seconds to start the line is over.
 */
function speakingMs(line: string): number {
  const words = line.trim().split(/\s+/u).length;
  const estimate = estimatedSpeakingMs(line);
  expect(estimate, 'no voice is faster').toBeGreaterThanOrEqual(words * 250);
  expect(estimate, 'no voice is slower').toBeLessThanOrEqual(5_000 + words * 1_000);
  return estimate;
}

/** When everything said so far is over, by the server's estimate alone. */
class Estimate {
  #over = 0;

  /** A line was sent at this time. It begins when the lines before it are over. */
  sent(line: string, at: number): void {
    this.#over = Math.max(this.#over, at) + speakingMs(line);
  }

  /** The moment at which the quiet after all of it is over. */
  endsAt(): number {
    return this.#over + QUIET_MS;
  }
}

describe('[T02] [F06] the closing quiet of a solo demo typed at a terminal', () => {
  it.each([300, 500, 2_000, 8_000, 20_000])(
    '[T02] [F06] [F10] with %i ms before each line typed, the closing words come 10 seconds after the review total was shown to its end, to the millisecond',
    async (pace) => {
      const shop = await openShop();
      const person = await shop.dial();
      const wait = () => person.seesNothingFor(pace);
      /** The review: with 9 when that is typed in time, and else it has begun by itself before. */
      const isReviewed = async (outcome: string): Promise<void> => {
        if (pace < REVIEW_BY_ITSELF_MS) {
          await wait();
          await person.presses('9', outcome, ASK_ANOTHER);
        } else {
          await person.sees(...agent(outcome, ASK_ANOTHER));
        }
      };
      await wait();
      await startDemo(person);
      await wait();
      await person.says(HOW_MANY, TWO_COFFEES);
      await wait();
      await person.says(MAKE_IT_ONE, COFFEE_READBACK);
      await thinksAtAQuestion(shop, person, pace);
      await person.presses('1', SENDING, RECEIVED);
      await isReviewed(billNowShows('one packet', 90_000));
      await wait();
      await person.says(CHECK_RICE, RICE_READBACK);
      await thinksAtAQuestion(shop, person, pace);
      await person.presses('1', SENDING, RECEIVED);
      await isReviewed(riceDiscountApplied(86_000));
      await wait();
      await person.presses('8', reviewTotal(86_000));
      await expectEndAfterTheQuiet(shop, person);
    },
  );

  it('[T02] [F06] [F10] with 8 typed while three lines are still to be shown, the 10 seconds count from the end of the review total, which is shown last', async () => {
    const shop = await openShop();
    const person = await openScanned(shop);
    for (const line of ['/3', '/3', '/3', '/8']) await person.types(line);
    const keys = [pressed('3'), pressedEarly('3'), pressedEarly('3'), pressedEarly('8')];
    await person.sees(...keys, ...agent(TOTAL, TOTAL, TOTAL, REVIEW_TOTAL));
    await expectEndAfterTheQuiet(shop, person);
  });
});

describe('[T02] [F06] a typed solo demo goes on after something was typed in the quiet', () => {
  it.each([
    { what: 'a key that is answered, 3', typed: '/3', echo: pressed('3'), answer: TOTAL },
    { what: 'a key that does nothing, 2', typed: '/2', echo: pressed('2'), answer: NOTHING_HERE },
    { what: 'a sentence', typed: HOW_MANY, echo: said(HOW_MANY), answer: TWO_COFFEES },
  ])(
    '[T02] [F06] [F10] $what in its last moment: the answer is shown to its end and the call does not end, nor after more lines, until 8 is pressed again',
    async ({ typed, echo, answer }) => {
      const shop = await openShop();
      const person = await openScanned(shop);
      await person.presses('8', REVIEW_TOTAL);
      await person.seesNothingFor(QUIET_MS - 1);
      await person.types(typed);
      await person.sees(echo, ...agent(answer));
      await expectNoEnd(person);
      await person.presses('3', TOTAL);
      await expectNoEnd(person);
      await person.presses('8', REVIEW_TOTAL);
      await expectEndAfterTheQuiet(shop, person);
    },
  );

  it('[T02] [F06] [F10] a key typed while the review total is still being shown: the total is then shown to its end, and that starts no quiet', async () => {
    const shop = await openShop();
    const person = await openScanned(shop);
    const [first = '', ...rest] = agent(REVIEW_TOTAL);
    await person.types('/8');
    await person.sees(pressed('8'), first);
    await person.types('/3');
    await person.sees(pressedEarly('3'), ...rest, ...agent(TOTAL));
    await expectNoEnd(person);
    await person.presses('8', REVIEW_TOTAL);
    await expectEndAfterTheQuiet(shop, person);
  });

  it('[T02] [F06] [F10] a request asked for while the review total is still being shown: the call ends neither while the readback waits for its key nor while the request is open, nor after its outcome, until 8 is pressed again', async () => {
    const shop = await openShop();
    const person = await openScanned(shop);
    const [first = '', ...rest] = agent(REVIEW_TOTAL);
    // So long after the start of the demo the first sentence on it can be typed at once.
    await person.types('/8');
    await person.sees(pressed('8'), first);
    await person.types(HOW_MANY);
    await person.types(MAKE_IT_ONE);
    const answers = agent(TWO_COFFEES, COFFEE_READBACK);
    await person.sees(said(HOW_MANY), said(MAKE_IT_ONE), ...rest, ...answers);
    // Both waits are longer than the quiet, and shorter than the 45 seconds a key is waited for.
    // The offer to withdraw keeps the request open all through the second, as no review begins
    // before it is answered. By then the request has waited so long that its review begins right
    // after the 2.
    await thinksAtAQuestion(shop, person, 2 * QUIET_MS);
    await person.presses('1', SENDING, RECEIVED);
    await person.presses('8', REVIEW_TOTAL_WAITS);
    await person.presses('6', RECEIVED, withdrawOffer('instant coffee'));
    await thinksAtAQuestion(shop, person, 2 * QUIET_MS);
    const reviewed = [REVIEW_WITHDRAWN, billNowShows('one packet', 90_000), ASK_ANOTHER];
    await person.presses('2', KEPT_OPEN, ...reviewed);
    await expectNoEnd(person);
    await person.presses('8', reviewTotal(90_000));
    await expectEndAfterTheQuiet(shop, person);
  });
});

/*
 * The terminal reports every line it shows. Here a client that speaks the same protocol reports
 * each line when the test says so, or never.
 */
describe('[T02] [F06] the closing quiet when a line is reported late or never', () => {
  afterEach(closeAll);

  /** A demo whose first line was reported or not and whose items are scanned, and how it goes on. */
  async function openDemo({ reports }: { readonly reports: boolean }) {
    const world = await startListening();
    const client = await dial(world);
    const estimate = new Estimate();
    const now = (): number => world.scheduler.now();
    const wait = (ms: number): Promise<void> => pass(world, ms, client);
    const hears = (...lines: readonly string[]): void => {
      expect(client.fresh()).toEqual(lines);
      for (const line of lines) estimate.sent(line, now());
    };
    const press = async (key: string, line: string): Promise<void> => {
      client.press(key);
      await settle(world, client);
      hears(line);
    };
    const report = async (line: string): Promise<void> => {
      client.shown(client.numberOf(line));
      await settle(world, client);
    };
    /** Nothing is said before this time, and at this time the closing words and the end come. */
    const expectEndAt = async (time: number): Promise<void> => {
      await wait(time - 1 - now());
      expect(client.fresh(), 'one millisecond before the end').toEqual([]);
      expect(client.isOpen()).toBe(true);
      await wait(1);
      expect(client.fresh()).toEqual([SOLO_FINISHED]);
      expect(client.messages.at(-1)).toMatchObject({ type: 'end' });
    };

    await settle(world, client);
    hears(WELCOME);
    if (reports) await report(WELCOME);
    await press('1', SOLO_STARTED);
    if (reports) await report(SOLO_STARTED);
    // The items are scanned one by one, each once the lines before it are over, by their reports or
    // by the estimate. Each is read by itself, and then the total.
    const read: string[] = [];
    for (const began = now(); read.length < DEMO_READ.length && now() < began + SCANNED_BY_MS;) {
      await wait(LOOK_MS);
      for (const line of client.fresh()) {
        estimate.sent(line, now());
        read.push(line);
        if (reports) await report(line);
      }
    }
    expect(read, 'what is read by itself').toEqual(DEMO_READ);
    // By then the total is over as well, and nothing more comes.
    await wait(LONG_MS);
    hears();
    return { estimate, now, wait, press, report, expectEndAt };
  }

  it('[T02] [F06] the review total is reported long after its estimate, in the quiet that followed it: 10 seconds count again from the report', async () => {
    const demo = await openDemo({ reports: true });
    await demo.press('8', REVIEW_TOTAL);
    await demo.wait(speakingMs(REVIEW_TOTAL) + QUIET_MS - 1);
    await demo.report(REVIEW_TOTAL);
    await demo.expectEndAt(demo.now() + QUIET_MS);
  });

  it.each([
    { when: 'sooner than its estimate', shownAfter: () => 1_000 },
    { when: 'later than its estimate', shownAfter: () => speakingMs(TOTAL) + 5_000 },
  ])(
    '[T02] [F06] the line before the review total is reported $when, and the review total never: the estimate of the total counts from that report, and the 10 seconds after it',
    async ({ shownAfter }) => {
      const demo = await openDemo({ reports: true });
      await demo.press('3', TOTAL);
      await demo.press('8', REVIEW_TOTAL);
      await demo.wait(shownAfter());
      await demo.report(TOTAL);
      await demo.expectEndAt(demo.now() + speakingMs(REVIEW_TOTAL) + QUIET_MS);
    },
  );

  it('[T02] [F06] every line before the review total is reported before 8 is pressed, and the review total never: the call ends when its estimate and 10 seconds are over', async () => {
    const demo = await openDemo({ reports: true });
    await demo.wait(5_000);
    await demo.press('8', REVIEW_TOTAL);
    await demo.expectEndAt(demo.now() + speakingMs(REVIEW_TOTAL) + QUIET_MS);
  });

  it('[T02] [F06] no line is ever reported: the call still ends, once every line has had its estimated time and 10 seconds are over', async () => {
    const demo = await openDemo({ reports: false });
    // The keys come sooner than any voice could say the lines before them.
    for (let times = 0; times < 3; times += 1) {
      await demo.wait(1_000);
      await demo.press('3', TOTAL);
    }
    await demo.press('8', REVIEW_TOTAL);
    await demo.expectEndAt(demo.estimate.endsAt());
  });
});

/** The real server for phone calls, closed and checked after the test as every solo call is. */
async function openForPhones(env: Readonly<Record<string, string>>): Promise<World> {
  onTestFinished(async ({ task }) => {
    for (const world of takeWorlds()) {
      await world.close();
      if (task.result?.state === 'fail') continue;
      expectEveryLineObserved(world);
      expectFramesInOrder(world);
      expectCleanServerLog(world);
    }
  });
  return startWorld({ app: 'failClosed', env });
}

describe('[T02] [F06] the closing quiet of a solo demo on a phone call', () => {
  it.each(PLAYBACK_TRACKERS)(
    '[T02] [F06] with the %s playback tracker the end comes when the estimate of every line and 10 seconds are over, also when the platform sends events that name playback',
    async (tracker) => {
      const world = await openForPhones({ PLAYBACK_TRACKER: tracker });
      expect(world.config.playbackTracker).toBe(tracker);
      const estimate = new Estimate();
      const caller = await world.dial(NUMBER_A);
      const hears = (heard: readonly string[], line: string): void => {
        expect(heard).toEqual([line]);
        estimate.sent(line, world.scheduler.now());
      };
      hears(caller.lines(), WELCOME);
      await world.pass(1_000);
      hears(await caller.press('1'), SOLO_STARTED);
      // The items are scanned while the caller is quiet, and read by themselves, with the total.
      await world.pass(SCANNED_BY_MS);
      expect(caller.read()).toEqual(DEMO_READ);
      expect(caller.heard(), 'nothing more by itself').toEqual([]);
      // The keys come sooner than any voice could say the lines before them.
      for (const [key, line] of [
        ['3', TOTAL],
        ['3', TOTAL],
        ['8', REVIEW_TOTAL],
      ] as const) {
        await world.pass(1_000);
        hears(await caller.press(key), line);
      }
      await world.pass(1_000);
      caller.relay.sendInfo({ name: 'agentSpeaking', value: 'off' });
      caller.relay.sendInfo({ name: 'tokensPlayed', value: REVIEW_TOTAL });
      await world.settle();

      await world.pass(estimate.endsAt() - 1 - world.scheduler.now());
      expect(caller.ended(), 'one millisecond before the end').toBe(false);
      expect(caller.heard()).toEqual([]);
      await world.pass(1);
      await expectClosingWords(world, caller);
    },
  );
});
