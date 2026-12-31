import { describe, expect, it } from 'vitest';

import {
  ITEMS,
  SAMPLE,
  expectDemoStarted,
  openShop,
  reviewTotal,
  untilScanned,
  type Shop,
} from '../solo/helpers/index.js';
import {
  APPLIED,
  CONNECTED,
  NUMBER_A,
  SPEECH_PAUSED,
  SPEECH_RESUMED,
  TOTAL_A,
  WAITING_FOR_CASHIER,
  plainAnswer,
  totalLine,
  type Caller,
  type World,
} from '../staffed/helpers/index.js';
import {
  atLaneQuestion,
  expectNoKey,
  nextLine,
  speak,
  type AtLane,
} from '../staffed/spoken-support.js';
import { expectNoKeypadCharacter } from './voice-call.js';
import { expectModelNeverAsked, wordsIn } from './spoken-support.js';

/*
 * A sentence that a caller begins before the call is linked, or before its demo starts, and ends
 * after that (docs/TEST_PLAN.md, T15; docs/FEATURES.md, section 9). Its words were for the welcome
 * or for the wait, and there may be a code or a name in them. So they are never sent to the
 * language model and do nothing else either: the caller is asked to say it again. In the tests here
 * its words come after the line of the link was heard out, so more than the guard window after the
 * link, and then the next sentence is answered as any other. How it is when words come sooner is
 * tested in t15-start-of-speech.test.ts.
 */

/** What the caller hears in place of an answer. */
const SAY_AGAIN = 'I did not catch that. Please say it again.';

/** Unusual words on purpose: no fixed line of a log has them. */
const BEGUN = 'is the marmalade';
const WORDS = 'is the marmalade next to the trombone';
const UNUSUAL = ['marmalade', 'trombone'];
const FINISHED = "I'm finished";
const TOTAL_QUESTION = 'What is my total?';

/** The longest that a line waits for the caller to be quiet. */
const QUIET_MS = 5_000;

interface OnCall {
  readonly world: World;
  readonly caller: Caller;
}

/** Each sign of a sentence that has begun, given alone. Nothing is said for any of them. */
const SIGNS: readonly { readonly sign: string; readonly give: (on: OnCall) => Promise<void> }[] = [
  {
    sign: 'a partial prompt',
    give: async ({ caller }) => {
      expect(await caller.sayUnfinished(BEGUN)).toEqual([]);
    },
  },
  {
    sign: 'only an interruption by the caller’s voice',
    give: async ({ caller }) => {
      expect(await caller.interrupt()).toEqual([]);
    },
  },
  {
    sign: 'only the event that the caller began to speak',
    give: async ({ world, caller }) => {
      caller.relay.sendInfo({ name: 'clientSpeaking', value: 'on' });
      await world.settle();
    },
  },
  {
    sign: 'only the event that the caller stopped speaking',
    give: async ({ world, caller }) => {
      caller.relay.sendInfo({ name: 'clientSpeaking', value: 'off' });
      await world.settle();
    },
  },
];

/** The lines of a step, or what the call says once the caller has been quiet for long enough. */
async function said(
  { world, caller }: OnCall,
  lines: readonly string[],
): Promise<readonly string[]> {
  return lines.length > 0 ? lines : nextLine(world, caller, QUIET_MS);
}

/** The caller is asked to say it again, with no key named, and nothing of the sentence went anywhere. */
function expectAskedAgain(world: World, lines: readonly string[], sentence: string): void {
  expect(lines).toEqual([SAY_AGAIN]);
  expectNoKey(lines);
  expectModelNeverAsked(world);
  expectNoKeypadCharacter(world.capture);
  expect(world.capture.lines.join(''), 'the sentence in the log').not.toContain(sentence);
  const logged = wordsIn(world);
  expect(
    UNUSUAL.filter((word) => logged.has(word)),
    'its words in the log',
  ).toEqual([]);
}

/* ------------------------------------------------------------------------------------------ *
 * A staffed call
 * ------------------------------------------------------------------------------------------ */

/** A caller who said the code and yes, and has heard that the call waits for the cashier. */
async function inWait(): Promise<AtLane> {
  const at = await atLaneQuestion(NUMBER_A);
  expect(await speak(at.world, at.caller, 'Yes.')).toEqual([WAITING_FOR_CASHIER]);
  await at.caller.hearEverythingOut();
  expect(at.caller.heard()).toEqual([]);
  return at;
}

/** The cashier accepts, and the caller hears that the call is connected, to its end. */
async function accepted(at: AtLane): Promise<void> {
  const { world, cashier, caller } = at;
  expect(await cashier.acceptPair()).toEqual(APPLIED);
  expect(await said(at, caller.heard())).toEqual([CONNECTED]);
  expect(world.services.pairing.linkOf(caller.handle)?.lane).toBe(cashier.lane);
  await caller.hearEverythingOut();
}

/** The next sentence is answered as any other: the total of the caller's own lane. */
async function expectTotalAnswered({ world, caller }: OnCall, totalPaise: number): Promise<void> {
  await caller.hearEverythingOut();
  world.model.whenAsked(TOTAL_QUESTION, plainAnswer({ kind: 'query', field: 'total' }));
  expect(await speak(world, caller, TOTAL_QUESTION)).toEqual([totalLine(totalPaise)]);
  expect(world.model.asked(), 'the model was asked this, and nothing before it').toEqual([
    TOTAL_QUESTION,
  ]);
}

describe('[T15] a sentence begun in the wait for the cashier and ended after the link', () => {
  it.each(SIGNS)(
    '[T15][F01] with $sign in the wait, the cashier’s accept, then the words: the model is never asked, the log holds none of the words, the caller is asked to say it again with no key named, and the next question is answered',
    async ({ give }) => {
      const at = await inWait();
      const { world, caller } = at;
      await give(at);
      await accepted(at);
      expectAskedAgain(world, await speak(world, caller, WORDS), WORDS);
      await expectTotalAnswered(at, TOTAL_A);
    },
  );

  it('[T15][F06] "I\'m finished" begun in the wait finishes nothing and is answered by no line about the checkout', async () => {
    const at = await inWait();
    const { world, cashier, caller } = at;
    expect(await caller.sayUnfinished("I'm")).toEqual([]);
    await accepted(at);
    const bill = JSON.stringify(cashier.bill());
    expect(await speak(world, caller, FINISHED)).toEqual([SAY_AGAIN]);
    expectModelNeverAsked(world);
    expect(JSON.stringify(cashier.bill()), 'the bill').toBe(bill);
    expect(cashier.bill().state).toBe('SCANNING');
    await expectTotalAnswered(at, TOTAL_A);
  });

  it('[T15][F01] when the words of the first sentence come after the guard window, the second is answered, whatever signs came before the first', async () => {
    const at = await inWait();
    const { world, caller } = at;
    for (const { give } of SIGNS) await give(at);
    await accepted(at);
    expectAskedAgain(world, await speak(world, caller, WORDS), WORDS);
    await expectTotalAnswered(at, TOTAL_A);
    expect(await caller.press('3'), 'and keys answer as ever').toEqual([totalLine(TOTAL_A)]);
  });

  it('[T15][F01] a sentence that ended in the wait leaves nothing behind: the first question after the link is answered', async () => {
    const at = await inWait();
    const { world, caller } = at;
    await SIGNS[0]?.give(at);
    expect(await speak(world, caller, WORDS)).toEqual([WAITING_FOR_CASHIER]);
    await caller.hearEverythingOut();
    await accepted(at);
    await expectTotalAnswered(at, TOTAL_A);
  });

  it('[T15][F01] a key in the wait is no sign of speech: the first question after the link is answered', async () => {
    const at = await inWait();
    await at.caller.press('5');
    at.caller.heard();
    await at.caller.hearEverythingOut();
    await accepted(at);
    await expectTotalAnswered(at, TOTAL_A);
  });

  it('[T15][F01] speech paused and resumed between the beginning and the end of the sentence changes nothing: the words are not used', async () => {
    const at = await inWait();
    const { world, caller } = at;
    expect(await caller.sayUnfinished(BEGUN)).toEqual([]);
    await accepted(at);
    expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
    await caller.hearEverythingOut();
    expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
    await caller.hearEverythingOut();
    expectAskedAgain(world, await speak(world, caller, WORDS), WORDS);
    await expectTotalAnswered(at, TOTAL_A);
  });

  it('[T15][F01] a sentence begun in the wait that ends while speech is paused goes nowhere, and the question after the pause is answered', async () => {
    const at = await inWait();
    const { world, caller } = at;
    expect(await caller.sayUnfinished(BEGUN)).toEqual([]);
    await accepted(at);
    expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
    await caller.hearEverythingOut();
    expect(await speak(world, caller, WORDS), 'nothing is said for words while paused').toEqual([]);
    expectModelNeverAsked(world);
    expect(wordsIn(world).has('marmalade'), 'its words in the log').toBe(false);
    expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
    await expectTotalAnswered(at, TOTAL_A);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A demo
 * ------------------------------------------------------------------------------------------ */

interface AtWelcome extends OnCall {
  readonly shop: Shop;
}

/** A caller who has heard the welcome out. */
async function atWelcome(): Promise<AtWelcome> {
  const shop = await openShop();
  const { world } = shop;
  const caller = await world.dial(NUMBER_A);
  await caller.hearEverythingOut();
  expect(caller.heard()).toEqual([]);
  return { shop, world, caller };
}

/** 1 at the welcome: the demo starts, its first line is heard out, and every item is scanned. */
async function startByKey(on: AtWelcome): Promise<void> {
  expectDemoStarted([...(await said(on, await on.caller.press('1')))]);
  expect(on.shop.demoOf(on.caller).bill()).toMatchObject({ state: 'SCANNING', lines: [] });
  await on.caller.hearEverythingOut();
  await untilScanned(on.shop, on.caller);
  expect(on.shop.demoOf(on.caller).bill()).toMatchObject({ state: 'SCANNING', totalPaise: SAMPLE });
}

describe('[T15] a sentence begun at the welcome and ended after the demo started', () => {
  it.each(SIGNS)(
    '[T15][F01] with $sign at the welcome, 1 for the demo, then the words: the model is never asked, the log holds none of the words, the caller is asked to say it again with no key named, and the next question is answered',
    async ({ give }) => {
      const on = await atWelcome();
      const { world, caller } = on;
      await give(on);
      await startByKey(on);
      expectAskedAgain(world, await speak(world, caller, WORDS), WORDS);
      await expectTotalAnswered(on, SAMPLE);
    },
  );

  it('[T15][F06] "I\'m finished" begun at the welcome marks nothing ready; said again, it does', async () => {
    const on = await atWelcome();
    const { shop, world, caller } = on;
    expect(await caller.sayUnfinished("I'm")).toEqual([]);
    await startByKey(on);
    const demo = shop.demoOf(caller);
    expect(await speak(world, caller, FINISHED)).toEqual([SAY_AGAIN]);
    expectModelNeverAsked(world);
    expect(demo.bill()).toMatchObject({ state: 'SCANNING', totalPaise: SAMPLE });
    expect(demo.cards).toEqual([]);
    expect(demo.actions).toEqual([]);
    await caller.hearEverythingOut();
    expect(await speak(world, caller, FINISHED)).toEqual([reviewTotal(SAMPLE)]);
    expect(demo.bill()?.state).toBe('READY');
    expectModelNeverAsked(world);
  });

  it('[T15][F01] a request begun at the welcome is not prepared: nothing is read back and no draft waits for a key', async () => {
    const on = await atWelcome();
    const { shop, world, caller } = on;
    const words = `remove the ${ITEMS.coffee.name.toLowerCase()} and the marmalade`;
    expect(await caller.sayUnfinished('remove the')).toEqual([]);
    await startByKey(on);
    expectAskedAgain(world, await speak(world, caller, words), words);
    await caller.hearEverythingOut();
    expect(await caller.press('1'), 'a 1 consents to nothing').not.toContain(
      'Sending your request.',
    );
    caller.heard();
    expect(shop.demoOf(caller).cards, 'nothing was sent').toEqual([]);
    expectModelNeverAsked(world);
  });

  it('[T15][F01] "the demo" with its own signs before it starts the demo, and the first question in it is answered', async () => {
    const on = await atWelcome();
    const { shop, world, caller } = on;
    for (const { give } of SIGNS) await give(on);
    caller.relay.say('the demo', { partials: ['the'] });
    await world.settle();
    expectDemoStarted([...(await said(on, caller.heard()))]);
    await caller.hearEverythingOut();
    await untilScanned(shop, caller);
    expect(shop.demoOf(caller).bill()?.totalPaise).toBe(SAMPLE);
    await expectTotalAnswered(on, SAMPLE);
  });

  it('[T15][F01] speech paused and resumed between the beginning and the end of the sentence changes nothing: the words are not used', async () => {
    const on = await atWelcome();
    const { world, caller } = on;
    expect(await caller.sayUnfinished(BEGUN)).toEqual([]);
    await startByKey(on);
    expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
    await caller.hearEverythingOut();
    expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
    await caller.hearEverythingOut();
    expectAskedAgain(world, await speak(world, caller, WORDS), WORDS);
    await expectTotalAnswered(on, SAMPLE);
  });
});
