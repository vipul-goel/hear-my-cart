import { describe, expect, it } from 'vitest';

import {
  NAMES_A_KEY,
  QuestionCall,
  SAY_YES_OR_NO,
  TOTAL_QUESTION,
  answerWith,
  asking,
  type Kind,
  type Mode,
  type Tracker,
} from '../draft/spoken-consent-support.js';

/*
 * The short sentences the call understands by itself: help, which keys, repeat, the status and stop
 * listening (docs/FEATURES.md, sections 6.2 and 6.8; docs/TEST_PLAN.md, T12). Whatever a line tells
 * the caller to say works with the playback tracker a server has by default, which never says that a
 * line has finished, and with the language model out of reach: it is not even asked.
 */

const TRACKERS: readonly Tracker[] = ['fail-closed', 'event', 'scripted'];
const PLACES = (['staffed', 'solo'] as const).flatMap((mode) =>
  TRACKERS.map((tracker) => [mode, tracker] as const),
);

/** What "help" gets, word for word. */
const HELP = {
  staffed:
    'You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask the cashier for a change, for example, remove the bread. To hear less, say, only totals, or, stop reading. To hear the keys, say, which keys.',
  solo: "You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask the cashier for a change, for example, remove the bread. When you are done, say, I'm finished. To hear the keys, say, which keys.",
  requestOpen:
    'You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask how your request stands. To hear less, say, only totals, or, stop reading. To hear the keys, say, which keys.',
  questionWaits:
    'You can say yes or no, or ask about your bill. To hear the keys, say, which keys.',
} as const;
const NO_REQUEST = 'You have not sent a request on this call.';
const OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';

const SAID_FOR_HELP = ['Help.', 'help', 'What can I say?'] as const;
const SAID_FOR_KEYS = ['Which keys?', 'which keys'] as const;
const SAID_FOR_STATUS = [
  'Status.',
  'The status.',
  'What is the status of my request?',
  "What's the status?",
  'Tell me the status.',
  'How is my request?',
] as const;

/**
 * With a tracker that never says that a line has finished, a solo demo goes by the longer time that
 * its lines are estimated to take. So long after the bill was heard, the reading is over by that time
 * too, and the simulated cashier, asked for the next item, has answered that none is left.
 */
const ALL_SCANNED_MS = 60_000;

/** A linked call on which every question to the model fails. Everything so far was heard. */
async function onCall(mode: Mode, tracker: Tracker): Promise<QuestionCall> {
  const call = new QuestionCall({ kind: 'draft', mode, tracker });
  await call.linked();
  if (mode === 'solo' && tracker === 'fail-closed') await call.pass(ALL_SCANNED_MS);
  call.heard();
  return call;
}

/** What the call says to these words, or to this key, before anything else happens. */
async function answerTo(call: QuestionCall, act: string | { key: string }): Promise<string[]> {
  await call.pass(2_000);
  if (typeof act === 'string') await call.speak(act);
  else await call.press(act.key);
  await call.pass(0);
  return call.heard();
}

/** Within this long the caller hears the answer to words said while a question waits. */
const ANSWER_MS = 3_000;

/**
 * The same while a question waits, up to the question itself. A call that cannot tell whether its
 * reading was over waits a moment before it reads again, as after an interruption.
 */
async function answerAtQuestion(call: QuestionCall, words: string): Promise<string[]> {
  const said = await answerTo(call, words);
  for (let passed = 0; passed < ANSWER_MS; passed += 250) {
    if (said.at(-1)?.includes(call.asks) === true) break;
    await call.pass(250);
    said.push(...call.heard());
  }
  return said;
}

/** The model was asked nothing while this ran. */
async function withoutTheModel<T>(call: QuestionCall, act: () => Promise<T>): Promise<T> {
  const before = [...call.asked];
  const result = await act();
  expect(call.asked, 'the model was not asked').toEqual(before);
  return result;
}

describe.each(PLACES)('[T12][F08] a %s call, %s tracker, nothing waiting', (mode, tracker) => {
  it.each(SAID_FOR_HELP)('[T12][F08] "%s": what the caller can say, and no key', async (words) => {
    const call = await onCall(mode, tracker);
    const said = await withoutTheModel(call, () => answerTo(call, words));
    expect(said).toEqual([HELP[mode]]);
    expect(said.join(' ')).not.toMatch(/\bpress\b/i);
  });

  it.each(SAID_FOR_KEYS)('[T12][F08] "%s": what 0 says, word for word', async (words) => {
    const keyed = await answerTo(await onCall(mode, tracker), { key: '0' });
    expect(keyed.join(' ')).toMatch(NAMES_A_KEY);
    const call = await onCall(mode, tracker);
    expect(await withoutTheModel(call, () => answerTo(call, words))).toEqual(keyed);
  });

  it('[T12][F08] "Repeat": the last answer again, as 7 gives it', async () => {
    const call = await onCall(mode, tracker);
    const total = await answerTo(call, { key: '3' });
    expect(total).toHaveLength(1);
    await call.hearOut();
    expect(await withoutTheModel(call, () => answerTo(call, 'Repeat.'))).toEqual(total);
    await call.hearOut();
    expect(await answerTo(call, { key: '7' })).toEqual(total);
  });

  it.each(SAID_FOR_STATUS)('[T12][F06] "%s" with no request sent: what 6 says', async (words) => {
    const call = await onCall(mode, tracker);
    expect(await withoutTheModel(call, () => answerTo(call, words))).toEqual([NO_REQUEST]);
    await call.hearOut();
    expect(await answerTo(call, { key: '6' })).toEqual([NO_REQUEST]);
  });

  it('[T12][F08] "Stop listening": pauses as star does, and only star starts it again', async () => {
    const starred = await answerTo(await onCall(mode, tracker), { key: '*' });
    const call = await onCall(mode, tracker);
    expect(await withoutTheModel(call, () => answerTo(call, 'Stop listening.'))).toEqual(starred);
    await call.hearOut();
    expect(await answerTo(call, TOTAL_QUESTION), 'not heard').toEqual([]);
    expect(await answerTo(call, { key: '*' })).toEqual(['Speech is on again.']);
    await call.hearOut();
    expect(await answerTo(call, TOTAL_QUESTION)).toHaveLength(1);
  });

  it('[T12][F08] the same wishes in other words, which the model reads, get the same answers', async () => {
    for (const [words, intent, own] of [
      ['I am a bit lost here.', { kind: 'help' }, 'Help.'],
      ['Come again, would you?', { kind: 'repeat' }, 'Repeat.'],
      ['Is there any news of it?', { kind: 'query', field: 'status' }, 'Status.'],
    ] as const) {
      const direct = await onCall(mode, tracker);
      await answerTo(direct, { key: '3' });
      await direct.hearOut();
      const expected = await answerTo(direct, own);
      const call = await onCall(mode, tracker);
      call.reply(words, answerWith(intent));
      await answerTo(call, { key: '3' });
      await call.hearOut();
      expect(await answerTo(call, words), words).toEqual(expected);
      expect(call.asked).toEqual([words]);
    }
  });
});

describe.each(PLACES)('[T12][F08] a %s call, %s tracker, a request open', (mode, tracker) => {
  /** The offer to withdraw it was refused, so that nothing waits. */
  async function withRequestOpen(): Promise<QuestionCall> {
    const call = await asking({ kind: 'withdrawal', mode, tracker });
    await call.press('2');
    await call.hearOut();
    call.heard();
    return call;
  }

  it('[T12][F06] "Help." names the status of the request', async () => {
    const call = await withRequestOpen();
    expect(await withoutTheModel(call, () => answerTo(call, 'Help.'))).toEqual([HELP.requestOpen]);
  });

  it.each(SAID_FOR_STATUS)(
    '[T12][F06] "%s": the status, then the offer to withdraw, as 6 gives them; nothing is withdrawn',
    async (words) => {
      const call = await withRequestOpen();
      const said = await withoutTheModel(call, () => answerTo(call, words));
      expect(said).toHaveLength(2);
      expect(said[1]).toBe(OFFER);
      expect(call.withdrawn()).toBe(0);
      const other = await withRequestOpen();
      expect(await answerTo(other, { key: '6' })).toEqual(said);
    },
  );
});

const WAITING = PLACES.flatMap(([mode, tracker]) =>
  (['draft', 'withdrawal'] as const).map((kind) => [kind, mode, tracker] as const),
);

describe.each(WAITING)('[T12][F05] a %s waits, %s call, %s tracker', (kind, mode, tracker) => {
  /**
   * The question was heard, with silence after it for less than the call waits. With the default
   * tracker the call cannot tell that, so it is still the same reading.
   */
  async function waiting(): Promise<QuestionCall> {
    const call = await asking({ kind: kind satisfies Kind, mode, tracker });
    await call.hearOut();
    await call.pass(500);
    call.heard();
    return call;
  }

  it('[T12][F05] "Help.": what the caller can say, then the question, once and with no reminder', async () => {
    const call = await waiting();
    const said = await withoutTheModel(call, () => answerAtQuestion(call, 'Help.'));
    expect(said).toEqual([HELP.questionWaits, call.question]);
    call.expectNothing();
  });

  it('[T12][F05] "Which keys?": the question with its keys', async () => {
    const call = await waiting();
    const said = await withoutTheModel(call, () => answerAtQuestion(call, 'Which keys?'));
    expect(said).toEqual([call.withKeys]);
    call.expectNothing();
  });

  it('[T12][F05] "Repeat.": the question again', async () => {
    const call = await waiting();
    const said = await withoutTheModel(call, () => answerAtQuestion(call, 'Repeat.'));
    expect(said).toEqual([call.question]);
    expect(said).not.toContain(SAY_YES_OR_NO);
    call.expectNothing();
  });

  it('[T12][F05] "What is the status of my request?": the status, then a question, and nothing is sent or withdrawn', async () => {
    const call = await waiting();
    const words = 'What is the status of my request?';
    const said = await withoutTheModel(call, () => answerAtQuestion(call, words));
    expect(said).toHaveLength(2);
    expect(said[1]).toBe(call.question);
    if (kind === 'draft') expect(said[0]).toBe(NO_REQUEST);
    call.expectNothing();
  });

  it('[T12][F05] "Stop listening.": the question ends as with star, and a 1 after it does nothing', async () => {
    const starred = await waiting();
    const expected = await answerTo(starred, { key: '*' });
    const call = await waiting();
    expect(await withoutTheModel(call, () => answerTo(call, 'Stop listening.'))).toEqual(expected);
    expect(call.gate()).toBe('none');
    await call.hearOut();
    await call.press('1');
    call.expectNothing();
  });

  it('[T12][F05] "No.": refuses, though the model is out of reach', async () => {
    const call = await waiting();
    await withoutTheModel(call, () => answerTo(call, 'No.'));
    expect(call.gate()).toBe('none');
    call.expectNothing();
  });
});
