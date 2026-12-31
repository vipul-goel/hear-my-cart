import { describe, expect, it } from 'vitest';

import type { FakeIntentStep } from '../../../../src/ai/index.js';
import {
  NAMES_A_KEY,
  QuestionCall,
  TOTAL_QUESTION,
  answerWith,
  type Mode,
  type Setting,
} from '../draft/spoken-consent-support.js';

/*
 * What the caller hears when the call does not get what they said (docs/FEATURES.md, F04, F08 and
 * sections 6.7 and 6.8; docs/TEST_PLAN.md, T12). The first time it asks to say it again and names no
 * key. From the second time in a row on it names the keys, whatever went wrong before. Anything that
 * was understood in between, and any key that did something, makes the next failure a first one again.
 *
 * A request that waits for its answer counts its own failures. It neither takes over those of the
 * call nor leaves its own to it.
 */

const HASH_OR_HELP = 'Press the hash key for the keypad menu, or 0 for help.';
/** With nothing waiting and no request open, the call also says what it can do. */
const HELP_AT_FIRST =
  'I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.';

const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const ONE_MOMENT = 'One moment.';
const NO_REQUEST = 'You have not sent a request on this call.';
const NOTHING_HERE = 'That key does nothing here.';

/** One way in which the call does not get what the caller said. */
interface Failure {
  readonly title: string;
  readonly act: (call: QuestionCall) => Promise<void>;
  readonly first: string;
  readonly second: string;
  /** What is said when a question waits: it comes right after. */
  readonly waiting: string;
}

/** Words that are on no list of the call's own, which the model answers this way now. */
const WORDS = 'What about the blue one over there?';
async function sayTo(call: QuestionCall, step: FakeIntentStep): Promise<void> {
  call.reply(WORDS, step);
  await call.answer(WORDS);
}

const MODEL = {
  first: "Sorry, I didn't catch that. Please say it again.",
  second: `Sorry, I didn't catch that. ${HASH_OR_HELP}`,
  waiting: "Sorry, I didn't catch that.",
} as const;

const TIMEOUT: Failure = {
  title: 'the model does not answer in time',
  act: async (call) => {
    await sayTo(call, answerWith({ kind: 'unsupported' }, 60_000));
    // As long as the longest time limit that can be set, and in steps as on a phone.
    for (let second = 0; second < 10 && saidSince(call).length === 0; second += 1) {
      await call.pass(1_000);
    }
  },
  ...MODEL,
};
const MALFORMED: Failure = {
  title: 'the model gives malformed output',
  act: (call) => sayTo(call, { kind: 'raw', value: '{"kind":"quantityDraft","absolute' }),
  ...MODEL,
};
const UNREACHABLE: Failure = {
  title: 'the model is out of reach',
  act: (call) => sayTo(call, { kind: 'failure', failure: 'unavailable' }),
  ...MODEL,
};
const UNSUPPORTED: Failure = {
  title: 'the caller asks for what the call cannot do',
  act: (call) => sayTo(call, answerWith({ kind: 'unsupported' })),
  first: `I can't help with that. ${HELP_AT_FIRST}`,
  second: "I can't help with that. Press 0 for help.",
  waiting: "I can't help with that.",
};
const FAILURES: readonly Failure[] = [TIMEOUT, MALFORMED, UNREACHABLE, UNSUPPORTED];

/** The lines of the last step but "One moment.", which a slow answer brings first. */
const pending = new WeakMap<QuestionCall, number>();
function saidSince(call: QuestionCall): string[] {
  return call
    .lines()
    .slice(pending.get(call) ?? 0)
    .filter((line) => line !== ONE_MOMENT);
}

/** One step of the call, and everything said to it. What was said before was heard out. */
async function step(
  call: QuestionCall,
  act: (call: QuestionCall) => Promise<void>,
): Promise<string[]> {
  await call.hearOut();
  pending.set(call, call.lines().length);
  await act(call);
  await call.pass(0);
  const said = saidSince(call);
  await call.hearOut();
  await call.pass(1_000);
  return said;
}

const MODES: readonly Mode[] = ['staffed', 'solo'];

/** A call with its bill, on which nothing waits. */
async function onCall(
  mode: Mode = 'staffed',
  tracker: Setting['tracker'] = 'event',
): Promise<QuestionCall> {
  const call = new QuestionCall({ kind: 'draft', mode, tracker });
  await call.linked();
  return call;
}

/** Nothing was read back, sent or withdrawn. */
function expectNoRequest(call: QuestionCall): void {
  expect(call.gate(), 'no draft').toBe('none');
  expect([call.sent(), call.withdrawn()], 'no card').toEqual([0, 0]);
  expect(call.fakes.requests.sent()).toEqual([]);
  expect(call.fakes.calls.filter(({ method }) => method === 'draft.create')).toEqual([]);
}

describe('[F04][T12] a timeout and malformed output, each on its own', () => {
  describe.each(MODES)('[F04][T12] on a %s call', (mode) => {
    it.each([TIMEOUT, MALFORMED])(
      '[F04][T12] $title: the first time the caller is asked to say it again, and no key is named; there is no draft and no card',
      async ({ act, first }) => {
        const call = await onCall(mode);
        const said = await step(call, act);
        expect(said).toEqual([first]);
        expect(said[0]).not.toMatch(NAMES_A_KEY);
        expectNoRequest(call);
      },
    );

    it.each([TIMEOUT, MALFORMED])(
      '[F04][T12] $title, twice in a row: the second time the caller hears of the keypad, and so the third time; there is no draft and no card',
      async ({ act, first, second }) => {
        const call = await onCall(mode);
        expect(await step(call, act)).toEqual([first]);
        expect(await step(call, act)).toEqual([second]);
        expect(await step(call, act)).toEqual([second]);
        expectNoRequest(call);
      },
    );

    it.each([TIMEOUT, MALFORMED])(
      '[F04][T12] $title, and again after a question that was answered: the first line again; there is no draft and no card',
      async ({ act, first, second }) => {
        const call = await onCall(mode);
        expect(await step(call, act)).toEqual([first]);
        expect(await step(call, (on) => on.answer(TOTAL_QUESTION))).toEqual([TOTAL]);
        expect(await step(call, act)).toEqual([first]);
        expect(await step(call, act), 'and then two in a row').toEqual([second]);
        expect(await step(call, (on) => on.answer(TOTAL_QUESTION))).toEqual([TOTAL]);
        expect(await step(call, act)).toEqual([first]);
        expectNoRequest(call);
      },
    );
  });
});

describe('[T12] the second failure in a row, whatever the first was', () => {
  it.each(
    FAILURES.flatMap((one) =>
      FAILURES.map((other) => ({
        one: one.title,
        other: other.title,
        pair: [one, other] as const,
      })),
    ),
  )('[T12] $one, and then $other: the line for that with its keys', async ({ pair }) => {
    const [one, other] = pair;
    const call = await onCall();
    expect(await step(call, one.act)).toEqual([one.first]);
    expect(await step(call, other.act)).toEqual([other.second]);
    expectNoRequest(call);
  });

  it.each(FAILURES)(
    '[T12] $title on a call that cannot tell when a line has ended: the same two lines',
    async ({ act, first, second }) => {
      const call = await onCall('staffed', 'fail-closed');
      expect(await step(call, act)).toEqual([first]);
      expect(await step(call, act)).toEqual([second]);
    },
  );

  it('[T12] the second question back on one task gives the keypad in its place and counts as the second failure, though nothing failed before; the next failure names the keys too', async () => {
    const call = await onCall();
    const clarify = answerWith({ kind: 'clarify' });
    const [first = '', ...more] = await step(call, (on) => sayTo(on, clarify));
    expect(first, 'the first question back').toMatch(/\?$/);
    expect(first).not.toMatch(NAMES_A_KEY);
    expect(more).toEqual([]);
    expect(await step(call, (on) => sayTo(on, clarify))).toEqual([
      `You can use the keypad instead. ${HASH_OR_HELP}`,
    ]);
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.second]);
  });

  it('[T12] a sound that ends a question and brings no words is a failure as any other', async () => {
    const again = 'I did not catch that. Please say it again.';
    const cutOff = async (call: QuestionCall): Promise<void> => {
      await sayTo(call, answerWith({ kind: 'query', field: 'total' }, 2_500));
      await call.pass(300);
      await call.frame('callerSpeaking', { state: 'on' });
      await call.frame('interrupt', { spokenSoFar: '' });
      await call.silence(8_000);
    };
    const call = await onCall();
    expect(await step(call, cutOff)).toEqual([again]);
    expect(await step(call, cutOff)).toEqual([`I did not catch that. ${HASH_OR_HELP}`]);
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.second]);
    expect(await step(call, (on) => on.answer(TOTAL_QUESTION))).toEqual([TOTAL]);
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.first]);
    expect(await step(call, cutOff)).toEqual([`I did not catch that. ${HASH_OR_HELP}`]);
  });
});

/** Between two failures: what makes the next one a first one again. */
const UNDERSTOOD: readonly {
  readonly title: string;
  readonly act: (call: QuestionCall) => Promise<void>;
  readonly said?: string | RegExp;
}[] = [
  { title: 'an answer', act: (call) => call.answer(TOTAL_QUESTION), said: TOTAL },
  {
    title: 'a question back of the call',
    act: (call) => sayTo(call, answerWith({ kind: 'clarify' })),
    said: /\?$/,
  },
  { title: '"help"', act: (call) => call.answer('Help.'), said: /^You can ask\b/ },
  { title: '"which keys"', act: (call) => call.answer('Which keys?'), said: /\bpress\b/i },
  { title: '"repeat"', act: (call) => call.answer('Repeat.') },
  { title: '"status"', act: (call) => call.answer("What's the status?"), said: NO_REQUEST },
  { title: 'the key 3', act: (call) => call.press('3'), said: TOTAL },
  { title: 'the key 6', act: (call) => call.press('6'), said: NO_REQUEST },
  { title: 'the key 0', act: (call) => call.press('0'), said: /\bpress\b/i },
  { title: 'star, twice', act: (call) => call.press('**') },
  { title: 'the keypad menu, opened and left', act: (call) => call.press('#0') },
];

describe('[T12] between two failures', () => {
  it.each(UNDERSTOOD)('[T12] $title: the second is a first one again', async ({ act, said }) => {
    for (const failure of [MALFORMED, UNSUPPORTED]) {
      const call = await onCall();
      expect(await step(call, failure.act)).toEqual([failure.first]);
      const between = await step(call, act);
      if (said !== undefined) expect(between[0]).toMatch(said);
      expect(await step(call, failure.act)).toEqual([failure.first]);
      expect(await step(call, failure.act)).toEqual([failure.second]);
    }
  });

  it('[T12] a key that does nothing there: the second is the second in a row', async () => {
    const call = await onCall();
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.first]);
    expect((await step(call, (on) => on.press('1')))[0]).toContain(NOTHING_HERE);
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.second]);
  });

  it('[T12] a long silence, and words the caller took back: the second is the second in a row', async () => {
    const call = await onCall();
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.first]);
    await call.silence(60_000);
    const dropped = await step(call, async (on) => {
      await sayTo(on, answerWith({ kind: 'query', field: 'total' }, 2_000));
      await on.pass(200);
      // The next words come before the first were answered.
      await MALFORMED.act(on);
    });
    expect(dropped).toEqual([MALFORMED.second]);
  });

  it('[T12] the outcome of a request does not set the count back: the cashier did something, not the caller', async () => {
    const call = new QuestionCall({ kind: 'draft', mode: 'staffed', tracker: 'event' });
    await call.ask();
    await call.untilArmed();
    await call.press('1');
    await call.hearOutcome();
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.first]);
    await call.declineOpen();
    await call.hearOut();
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.second]);
  });
});

describe('[T12] a failure before a request is read back, and one while it waits', () => {
  it.each(FAILURES)(
    '[T12] $title before it: the first failure in it brings the question without its keys, and the second with them',
    async ({ act, first, waiting }) => {
      const call = await onCall();
      expect(await step(call, act)).toEqual([first]);
      await call.draftRead();
      await call.untilArmed();
      expect(await step(call, act)).toEqual([waiting, call.question]);
      await call.untilArmed();
      expect(await step(call, act)).toEqual([waiting, call.withKeys]);
      call.expectNothing();
    },
  );

  it.each(FAILURES)(
    '[T12] $title in it, and again once it was cancelled: that one is a first one',
    async ({ act, first, second, waiting }) => {
      const call = await onCall();
      await call.draftRead();
      await call.untilArmed();
      expect(await step(call, act)).toEqual([waiting, call.question]);
      await call.untilArmed();
      expect(await step(call, act)).toEqual([waiting, call.withKeys]);
      await call.untilArmed();
      expect(await step(call, (on) => on.answer('No.'))).toEqual([
        'Request cancelled. Nothing was sent.',
      ]);
      expect(await step(call, act)).toEqual([first]);
      expect(await step(call, act)).toEqual([second]);
      call.expectNothing();
    },
  );

  it('[T12] one in it that ended by itself: the next is a first one', async () => {
    const call = await onCall();
    await call.draftRead();
    await call.untilArmed();
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.waiting, call.question]);
    await call.silence(90_000);
    expect(call.gate()).toBe('none');
    call.heard();
    expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.first]);
  });
});

describe('[T12] the keys right after a first failure, whose line did not name them', () => {
  it.each(MODES)(
    '[T12][F04] on a %s call: hash opens the menu, and the correction is read back and sent with the keys alone',
    async (mode) => {
      for (const { act, first } of [TIMEOUT, MALFORMED, UNREACHABLE]) {
        const call = await onCall(mode);
        const asked = async (keys: string) => step(call, (on) => on.press(keys));
        expect(await step(call, act)).toEqual([first]);
        const known = call.asked.length;
        expect(await asked('#')).toHaveLength(1);
        expect(await asked('1')).toHaveLength(1);
        expect(await asked('1')).toHaveLength(1);
        expect(await asked('1#')).toEqual([call.question]);
        await call.untilArmed();
        expect([call.sent(), call.withdrawn()], 'nothing before the 1').toEqual([0, 0]);
        await call.press('1');
        expect([call.sent(), call.withdrawn()]).toEqual([1, 0]);
        expect(call.asked, 'no more questions to the model').toHaveLength(known);
      }
    },
  );
});

/** What the caller hears for words or a sound that the call could not take up, first and then again. */
const CAUGHT_NOTHING = {
  first: 'I did not catch that. Please say it again.',
  second: `I did not catch that. ${HASH_OR_HELP}`,
} as const;
const MENU_OPENED = /^Keypad menu\./;

/**
 * "I did not catch that." is ready to be said, and in the same instant, before it goes out, keys
 * come. In the menu neither of its forms would be true: speech is not taken there, and the hash key
 * and 0 do something else.
 */
describe('[T12] "I did not catch that.", not yet sent when the caller presses keys', () => {
  const FORMS = ['first', 'second'] as const;

  /** Words right after the link, which may have been begun before it, and the keys with them. */
  async function wordsWithKeys(mode: Mode, form: (typeof FORMS)[number], keys: string) {
    const call = new QuestionCall({ kind: 'draft', mode, tracker: 'event' });
    call.session.start();
    await call.pass(0);
    // The demo starts here with 1. A linked call goes on to its bill with 2.
    await call.press(mode === 'solo' ? '1' : '2');
    call.heard();
    const words = ['promptFinal', { text: 'marmalade with two gherkins' }] as const;
    if (form === 'second') {
      await call.together(words);
      expect(call.heard(), 'the first time').toEqual([CAUGHT_NOTHING.first]);
    }
    await call.together(words, ...[...keys].map((digit) => ['dtmf', { digit }] as const));
    expect(call.asked, 'the words are not used').toEqual([]);
    return call;
  }

  /** A sound that ends a question and brings no words. */
  async function sound(form: (typeof FORMS)[number]): Promise<QuestionCall> {
    const call = await onCall();
    if (form === 'second') expect(await step(call, MALFORMED.act)).toEqual([MALFORMED.first]);
    await call.hearOut();
    await sayTo(call, answerWith({ kind: 'query', field: 'total' }, 2_500));
    await call.pass(300);
    call.heard();
    await call.frame('callerSpeaking', { state: 'on' });
    await call.frame('interrupt', { spokenSoFar: '' });
    return call;
  }

  /** How long after such a sound the line comes when no key does. */
  async function lineAfter(form: (typeof FORMS)[number]): Promise<number> {
    const call = await sound(form);
    const from = call.now();
    while (call.lines().at(-1) !== CAUGHT_NOTHING[form] && call.now() < from + 20_000) {
      await call.pass(1);
    }
    expect(call.heard(), 'the line alone').toEqual([CAUGHT_NOTHING[form]]);
    return call.now() - from;
  }

  describe.each(MODES)('[T12] for words right after the link, on a %s call', (mode) => {
    it.each(FORMS)(
      '[T12] the line of a %s failure is dropped when the hash key opens the menu, also when the menu is left at once',
      async (form) => {
        for (const keys of ['#', '#0']) {
          const call = await wordsWithKeys(mode, form, keys);
          await call.silence(5_000);
          const said = call.heard();
          expect(said.join(' '), keys).not.toContain('I did not catch that.');
          if (keys === '#') {
            expect(said).toHaveLength(1);
            expect(said[0]).toMatch(MENU_OPENED);
          }
        }
      },
    );

    it.each(FORMS)(
      '[T12] the line of a %s failure is said when no key comes, and before the answer to a key that does not open the menu',
      async (form) => {
        const alone = await wordsWithKeys(mode, form, '');
        expect(alone.heard()).toEqual([CAUGHT_NOTHING[form]]);
        const withKey = await wordsWithKeys(mode, form, '3');
        expect(withKey.heard()).toEqual([CAUGHT_NOTHING[form], TOTAL]);
      },
    );
  });

  it.each(FORMS)(
    '[T12] for a sound with no words: the line of a %s failure is dropped when the hash key opens the menu, and said with a key that does not',
    async (form) => {
      const after = await lineAfter(form);

      const inMenu = await sound(form);
      inMenu.later(after, 'dtmf', { digit: '#' });
      await inMenu.pass(after);
      const said = inMenu.heard();
      expect(said).toHaveLength(1);
      expect(said[0]).toMatch(MENU_OPENED);
      await inMenu.silence(5_000);
      expect(inMenu.heard(), 'nor later').toEqual([]);

      const withKey = await sound(form);
      withKey.later(after, 'dtmf', { digit: '3' });
      await withKey.pass(after);
      expect(withKey.heard()).toEqual([CAUGHT_NOTHING[form], TOTAL]);
    },
  );
});

describe('[T12] the test itself', () => {
  it('[T12] the first lines name no key and the second ones do', () => {
    for (const { first, second, waiting } of FAILURES) {
      expect(first).not.toMatch(NAMES_A_KEY);
      expect(waiting).not.toMatch(NAMES_A_KEY);
      expect(second).toMatch(NAMES_A_KEY);
    }
  });
});
