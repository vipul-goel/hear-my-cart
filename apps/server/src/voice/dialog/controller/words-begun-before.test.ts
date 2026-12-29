import { afterEach, describe, expect, it } from 'vitest';

import { WAITING_FOR_CASHIER, codePrompt } from '../../templates/pairing/index.js';
import { welcome } from '../../templates/welcome.js';
import { CODE, LANE, QUESTION, SPOKEN_CODE } from '../pairing/test-support.js';
import {
  conversationHarness,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';
import { CONNECTED, SAY_AGAIN, SOLO_STARTED } from './words.js';

/*
 * Words that the caller began before the call reached its basket and ended after it
 * (docs/FEATURES.md, section 8 "Before pairing"; docs/TEST_PLAN.md, T15), through the real
 * conversation, its real dialogs and a real call session over fake facades. The words are read by
 * nothing: the caller is asked to say them again.
 */

/** Speech that no fixed line of a log holds. */
const CHATTER = 'marmalade with gherkins';
const CHATTER_WORDS = /marmalade|gherkins/i;
const FINISHED = "I'm finished.";

const callsOfThisTest: ConversationHarness[] = [];

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    expect(h.capture.textWithoutLoggerNumbers(), 'a log line holds the words').not.toMatch(
      CHATTER_WORDS,
    );
  }
});

function newCall(options: ConversationHarnessOptions = {}): ConversationHarness {
  const h = conversationHarness({ pairing: { code: CODE, lane: LANE }, ...options });
  callsOfThisTest.push(h);
  return h;
}

async function heard(h: ConversationHarness, ms = 0): Promise<string[]> {
  await h.settle(ms);
  return h.fresh();
}

function says(h: ConversationHarness, words: string): Promise<string[]> {
  h.speak(words);
  return heard(h);
}

async function atWelcome(options?: ConversationHarnessOptions): Promise<ConversationHarness> {
  const h = newCall(options);
  expect(await heard(h)).toEqual([welcome()]);
  return h;
}

/** A call that said the code and yes, and waits for the cashier. */
async function inWait(options?: ConversationHarnessOptions): Promise<ConversationHarness> {
  const h = await atWelcome(options);
  expect(await says(h, 'Code.')).toEqual([codePrompt()]);
  expect(await says(h, SPOKEN_CODE)).toEqual([QUESTION]);
  expect(await says(h, 'Yes.')).toEqual([WAITING_FOR_CASHIER]);
  return h;
}

/** The cashier accepts: the call is linked. */
async function accepted(h: ConversationHarness): Promise<void> {
  h.fakes.pairing.accept();
  expect(await heard(h)).toEqual([CONNECTED]);
}

/**
 * A sentence after the words that were not used. No closed list of the call reads it, so it goes
 * to the resolver; a command such as "Repeat." is settled without it.
 */
const NEXT_WORDS = 'What is my total?';

/** How many utterances the resolver was handed. */
const resolved = (h: ConversationHarness): number =>
  h.trace.filter((entry) => entry === 'resolver.resolve').length;

/** Nothing the caller has said so far was handed to the resolver or sent to the language model. */
function expectNothingRead(h: ConversationHarness): void {
  expect(resolved(h), 'utterances handed to the resolver').toBe(0);
  expect(h.intents.calls, 'requests to the language model').toBe(0);
}

/** The log lines about words that were not used, without the fields every line has. */
const notUsed = (h: ConversationHarness): unknown[] =>
  h.capture
    .records()
    .filter(({ event }) => event === 'speechBegunBefore')
    .map(({ level, msg, event, ...rest }) => ({
      level,
      msg,
      event,
      more: Object.keys(rest).filter((field) => !['time', 'call'].includes(field)),
    }));

/** The level of a line that reports no fault. */
const INFO = 30;
const NOT_USED = {
  level: INFO,
  msg: 'words begun before the basket were not used',
  event: 'speechBegunBefore',
  more: [],
};

describe('[T15] words begun before the link, on a staffed call', () => {
  it('[T15][F01] begun in the wait and ended after the cashier’s accept: the caller is asked to say them again, the resolver is not handed them, and one line of fixed words is logged', async () => {
    const h = await inWait();
    h.speak('marmalade', false);
    expect(await heard(h)).toEqual([]);
    await accepted(h);
    expect(await says(h, CHATTER)).toEqual([SAY_AGAIN]);
    expectNothingRead(h);
    expect(notUsed(h)).toEqual([NOT_USED]);
    expect(h.turns.at(-1)?.begunBefore, 'the session marked the turn').toBe(true);
  });

  it('[T15][T12][F04] the line that asks to say them again, queued as a first failure and not sent yet, is not said once the hash key has opened the keypad menu: "Please say it again." is not true there', async () => {
    const h = await inWait();
    h.speak('marmalade', false);
    expect(await heard(h)).toEqual([]);
    await accepted(h);
    h.speak(CHATTER);
    expect(h.fresh(), 'not sent yet').toEqual([]);
    h.press('#');
    const said = await heard(h, 5_000);
    expect(said, 'the keypad menu alone').toEqual([expect.stringMatching(/^Keypad menu\./)]);
    expect(h.inputMode()).toBe('menu');
    expect(notUsed(h), 'the words were still not used').toEqual([NOT_USED]);
    expectNothingRead(h);
  });

  it('[T15][F01] only those words: the sentence after them goes to the resolver, and nothing more is logged of it', async () => {
    const h = await inWait();
    h.interrupt();
    await accepted(h);
    expect(await says(h, CHATTER)).toEqual([SAY_AGAIN]);
    h.speak(NEXT_WORDS);
    await h.settle();
    expect(resolved(h)).toBe(1);
    expect(notUsed(h)).toEqual([NOT_USED]);
    expect(h.turns.map((turn) => turn.begunBefore === true)).toEqual([
      false,
      false,
      false,
      true,
      false,
    ]);
  });

  it('[T15][F01] the gate is told that the turn was worked out, as for every turn answered at once', async () => {
    const h = await inWait();
    h.speak('marmalade', false);
    await accepted(h);
    const before = h.understood.length;
    expect(await says(h, CHATTER)).toEqual([SAY_AGAIN]);
    expect(h.understood.slice(before)).toEqual([h.turns.at(-1)?.turn]);
  });

  it('[T15][F01] the log line is the same whatever the words were, digits among them or not', async () => {
    const lines: unknown[][] = [];
    for (const words of [CHATTER, 'Seven three nine.', SPOKEN_CODE, 'Yes.', FINISHED]) {
      const h = await inWait();
      h.speak('marmalade', false);
      await accepted(h);
      const before = h.capture.records().length;
      expect(await says(h, words), words).toEqual([SAY_AGAIN]);
      lines.push(
        h.capture
          .records()
          .slice(before)
          .map((record) =>
            Object.fromEntries(Object.entries(record).filter(([field]) => field !== 'time')),
          ),
      );
      expectNothingRead(h);
      expect(h.fakes.calls.filter(({ method }) => method === 'session.enterCode')).toHaveLength(1);
    }
    for (const other of lines.slice(1)) expect(other).toEqual(lines[0]);
  });

  it('[T15][F01] a sentence that ended in the wait, and a key pressed there, mark nothing: the first sentence after the link goes to the resolver', async () => {
    const h = await inWait();
    h.speak('marmalade', false);
    expect(await says(h, CHATTER)).toEqual([WAITING_FOR_CASHIER]);
    h.press('5');
    await heard(h);
    await accepted(h);
    h.speak(NEXT_WORDS);
    await h.settle();
    expect(resolved(h)).toBe(1);
    expect(notUsed(h)).toEqual([]);
    expect(h.fresh()).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^I did not catch that\./)]),
    );
  });

  it('[T15][F01] a session that fails as it is told that speech starts afresh: the first sentence after the link is not used, whatever came before it, and the next one is', async () => {
    const h = await inWait({ afreshThrows: () => true });
    await accepted(h);
    expect(await says(h, CHATTER)).toEqual([SAY_AGAIN]);
    expectNothingRead(h);
    expect(
      h.capture
        .records()
        .filter(({ event }) => event === 'conversationFailed')
        .map(({ step }) => step),
    ).toEqual(['speechStartsAfresh']);
    h.speak(NEXT_WORDS);
    await h.settle();
    expect(resolved(h)).toBe(1);
    expect(notUsed(h)).toEqual([NOT_USED]);
  });
});

describe('[T15] words begun before the demo started', () => {
  it.each([
    ['a partial prompt', (h: ConversationHarness) => h.speak("I'm", false)],
    ['an interruption by the caller’s voice', (h: ConversationHarness) => h.interrupt()],
  ] as const)(
    '[T15][F06] with %s at the welcome and then 1: "I\'m finished" ended in the demo finishes nothing, and said again it does',
    async (_name, sign) => {
      const h = await atWelcome();
      sign(h);
      h.press('1');
      expect(await heard(h)).toEqual([SOLO_STARTED]);
      expect(await says(h, FINISHED)).toEqual([SAY_AGAIN]);
      expectNothingRead(h);
      expect(h.trace).not.toContain('facade session.soloSignal');
      expect(notUsed(h)).toEqual([NOT_USED]);

      expect((await says(h, FINISHED)).length).toBeGreaterThan(0);
      expect(h.trace).toContain('facade session.soloSignal');
      expect(notUsed(h), 'nothing more is logged of it').toEqual([NOT_USED]);
    },
  );

  it('[T15][F01] "Demo." starts the demo with its own words, and the first sentence in the demo goes to the resolver', async () => {
    const h = await atWelcome();
    h.interrupt();
    h.speak('De', false);
    expect(await says(h, 'Demo.')).toEqual([SOLO_STARTED]);
    h.speak(NEXT_WORDS);
    await h.settle();
    expect(resolved(h)).toBe(1);
    expect(notUsed(h)).toEqual([]);
  });

  it('[T15][F01] a session that fails as it is told that speech starts afresh: the first sentence in the demo is not used', async () => {
    const h = await atWelcome({ afreshThrows: () => true });
    h.press('1');
    expect(await heard(h)).toEqual([SOLO_STARTED]);
    expect(await says(h, FINISHED)).toEqual([SAY_AGAIN]);
    expectNothingRead(h);
    expect(h.trace).not.toContain('facade session.soloSignal');
  });
});
