import type { Intent, IntentRef } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  SPEECH_SPACING_MS,
  sentencesOf,
} from '../../../../../../tests/support/mock-relay-caller/speech.js';
import type { FakeIntentStep, IntentContext } from '../../../../src/ai/index.js';
import { seeded, type Choices } from '../spoken/spoken-support.js';
import {
  CANNOT_CONFIRM,
  DRAFTS,
  GUARD_MS,
  KEY_AFTER_CUT,
  KEY_TOO_EARLY,
  NOT_COUNTED,
  REFUSED,
  SETTINGS,
  TOO_EARLY,
  TOTAL_QUESTION,
  answerWith,
  armed,
  asking,
  titledSettings,
  type Kind,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * A 1 while the call has asked something back, or is still working out what the caller said
 * (docs/FEATURES.md, sections 6.5 and 6.8; docs/EDGE_CASES.md, EC-CONS-25; docs/TEST_PLAN.md, T06).
 * After "Do you mean tea?" a caller who is used to keys may press 1 for tea, and press it again when
 * nothing seems to happen. The request that waits is about the coffee.
 *
 * Two things hold, however often and however fast the 1 comes, and whenever the model answers:
 *
 * - Nothing is sent or withdrawn unless, after the last question back and after the last 1 that did
 *   not count, the whole question was read and heard, and the guard window has passed.
 * - Once that is so, one 1 does it, exactly once. So does one clear yes. There is one case in which
 *   it takes one answer more: the question back waits behind the reading of the request, and a 1 cuts
 *   that reading off. The request is then replayed, and a replay does not show that the caller has
 *   done with the question back. So the first 1 or yes after the replay does not count either: the
 *   caller hears so and hears the question again, and one 1 or one yes after that reading does it,
 *   exactly once.
 *
 * On the event tracker a further 1 can bring "I could not confirm that the message finished playing"
 * and the question. That is a new reading and no replay, so the first 1 or yes after it counts.
 */

const DO_YOU_MEAN_TEA = 'Do you mean tea?';
const ONE: Readonly<Record<string, string>> = { digit: '1' };
/** Two quick presses come this close together, and a press after a pause this far apart, at most. */
const LONGEST_GAP_MS = 3_000;

/** With a request open no other can be asked for, so there the words are a question about the bill. */
const ABOUT_TEA: Readonly<Record<Kind, string>> = {
  draft: 'Remove the tea.',
  withdrawal: 'How much is the tea?',
};

const aboutTea =
  (intent: (ref: IntentRef) => Intent) =>
  ({ candidates }: IntentContext): FakeIntentStep => {
    const tea = candidates.find(({ label }) => /\btea\b/i.test(label));
    if (tea === undefined) throw new Error('No tea was among the items sent to the model.');
    return answerWith(intent(tea.ref));
  };

/** The model does not know what is meant, and the call asks back. */
function script(call: QuestionCall, delayMs = 0): void {
  call.reply(ABOUT_TEA[call.kind], answerWith({ kind: 'clarify' }, delayMs));
  call.reply(
    'Yes.',
    call.kind === 'draft'
      ? aboutTea((ref) => ({ kind: 'removeDraft', ref }))
      : aboutTea((ref) => ({ kind: 'query', field: 'linePrice', ref })),
  );
}

/** Whether the question itself was said after so many lines. */
const questionSince = (call: QuestionCall, mark: number): boolean =>
  call
    .lines()
    .slice(mark)
    .some((line) => line.includes(call.asks));

/** The lines heard so far. Every later one is heard after this moment. */
const heardSoFar = (call: QuestionCall): number =>
  call.lines().length - call.player.unheard().length;

/**
 * So much time passes, and then the caller presses 1. What was said plays meanwhile, from the start of
 * the time on, and the key cuts off what still plays. Gives how many lines were over by then. Speech
 * that is `playing` already has begun, so there a key cuts it off however soon it comes.
 */
async function oneAfter(call: QuestionCall, ms: number, playing = false): Promise<number> {
  const until = call.now() + ms;
  const sentences = call.player.unheard().flatMap(sentencesOf).length;
  const { sentence } = SPEECH_SPACING_MS;
  const opening = playing ? 0 : SPEECH_SPACING_MS.opening;
  if (sentences > 0 && ms >= opening + sentences * sentence) await call.hearOut();
  if (call.player.unheard().length === 0 || until - call.now() < opening) {
    await call.pass(until - call.now());
    const heard = heardSoFar(call);
    await call.press('1');
    return heard;
  }
  const whole = Math.min(sentences - 1, Math.floor((until - call.now() - opening) / sentence));
  await call.player.startPlaying({ pass: call.pass, sentences: whole });
  await call.pass(Math.max(0, until - call.now()));
  const cut = call.lines().length;
  await call.player.cutWithKey('1', { pass: call.pass });
  await call.pass(0);
  return cut;
}

/**
 * Everything is heard until the question was read whole after line `mark`, and after the last question
 * back. When the call asked back only after that reading, the 1 to it does not count either, and it is
 * read once more.
 */
async function hearWholeQuestion(call: QuestionCall, mark: number): Promise<void> {
  let from = mark;
  for (let turn = 0; turn < 4; turn += 1) {
    await call.untilArmed();
    call.expectNothing('hearing the question');
    from = Math.max(from, call.lines().lastIndexOf(DO_YOU_MEAN_TEA) + 1);
    if (questionSince(call, from)) return;
    from = await oneAfter(call, GUARD_MS);
    call.expectNothing('a 1 after a question back');
  }
  throw new Error('The question did not come again.');
}

/** One 1, or one clear yes, does it. Another 1 and the silence after it do nothing more. */
async function expectOneActsOnce(call: QuestionCall, by: '1' | 'yes'): Promise<void> {
  if (by === '1') await call.press('1');
  else await call.answer('Yes.');
  await expectNoMore(call);
}

/** It was done just now. Another 1 and the silence after it do nothing more. */
async function expectNoMore(call: QuestionCall): Promise<void> {
  await call.silence(2_000);
  call.expectOnce();
  await call.press('1');
  await call.silence(5_000);
  call.expectOnce();
}

/** Every time between two presses, with the ends of what is possible among them. */
const gapFrom = (choices: Choices): number =>
  choices.pick([0, 1, GUARD_MS, LONGEST_GAP_MS, choices.below(1_000), choices.below(3_001)]);

const STILL_PLAYING = 'after a question back that waits behind the reading, which is still playing';

/** How the call comes to have asked back, or to be about to, before the first press. */
const BEFORE: readonly (readonly [
  title: string,
  reach: (setting: Setting, choices: Choices) => Promise<QuestionCall>,
])[] = [
  [
    'after a question back',
    async (setting) => {
      const call = await armed(setting);
      script(call);
      await call.answer(ABOUT_TEA[setting.kind]);
      expect(call.heard()).toEqual([DO_YOU_MEAN_TEA]);
      return call;
    },
  ],
  [
    'while the words are with the model, which asks back between the presses or after them',
    async (setting, choices) => {
      const call = await armed(setting);
      script(call, 200 + choices.below(2_600));
      await call.answer(ABOUT_TEA[setting.kind]);
      expect(call.heard()).toEqual([]);
      return call;
    },
  ],
  [
    STILL_PLAYING,
    async (setting) => {
      const call = await asking(setting);
      script(call);
      await call.player.startPlaying({ pass: call.pass });
      await call.player.speak(ABOUT_TEA[setting.kind], { pass: call.pass });
      await call.pass(0);
      call.expectNothing();
      return call;
    },
  ],
];

const SEEDS = [1, 2, 3, 4, 5, 6] as const;

/**
 * What is said before the last reading of a walk: the line for a key that came before the replay. In
 * one walk the last 1 comes when the replay was sent already. The event tracker has heard nothing of
 * it by then, so there the last reading is a new one; the scripted one knows that it was cut off, and
 * it is replayed once more.
 */
function beforeLastReading({ kind, tracker }: Setting, presses: number, seed: number): string {
  if (presses !== 4 || seed !== 3) return KEY_AFTER_CUT[kind];
  return tracker === 'event' ? CANNOT_CONFIRM[kind] : KEY_TOO_EARLY[kind];
}

/**
 * The replay was heard to its end, with the question back unanswered. The first answer to it does not
 * count: the caller hears exactly that, and the whole question again, which is heard to its end too.
 */
async function firstAnswerToReplay(call: QuestionCall, by: '1' | 'yes'): Promise<void> {
  const mark = call.lines().length;
  if (by === '1') await call.press('1');
  else await call.answer('Yes.');
  const told = [NOT_COUNTED[call.kind], call.question];
  expect(call.lines().slice(mark), `the first ${by} after the replay`).toEqual(told);
  call.expectNothing(`the first ${by} after the replay`);
  await call.untilArmed();
  call.expectNothing('hearing the new reading');
  expect(call.lines().slice(mark), 'nothing else is said').toEqual(told);
}

describe.each(titledSettings())('[T06] %s: 1 again and again', (_title, setting) => {
  describe.each(BEFORE)('[T06] %s', (when, reach) => {
    it.each([2, 3, 4].flatMap((presses) => SEEDS.map((seed) => [presses, seed] as const)))(
      when === STILL_PLAYING
        ? '[T06] %i presses, 0 to 3000 ms apart (walk %i): after the replay the first 1, or yes, does nothing, and the caller hears so and the question again; then one 1, or one clear yes, does it once'
        : '[T06] %i presses, 0 to 3000 ms apart (walk %i): nothing is sent or withdrawn before the question was read again and heard to its end; then one 1, or one clear yes, does it once',
      async (presses, seed) => {
        const choices = seeded(seed * 100 + presses);
        const call = await reach(setting, choices);
        let mark = 0;
        const gaps: number[] = [];
        for (let press = 0; press < presses; press += 1) {
          const gap = gapFrom(choices);
          gaps.push(gap);
          mark = await oneAfter(call, gap, press === 0 && when === STILL_PLAYING);
          // Less time passes between two presses than it takes to say that a 1 did not count and to
          // read the question, so no press can be the one that counts.
          call.expectNothing(`press ${String(press + 1)} after ${gaps.join(', ')} ms`);
        }
        // It can take two readings, and the request waits for its answer for 45 seconds in all.
        call.sentenceMs = 1_000;
        await hearWholeQuestion(call, mark);
        const by = seed % 2 === 0 ? '1' : 'yes';
        if (when === STILL_PLAYING) {
          const line = beforeLastReading(setting, presses, seed);
          expect(call.lines().slice(-2), 'the last reading, and what came before it').toEqual([
            line,
            call.question,
          ]);
          if (line !== CANNOT_CONFIRM[setting.kind]) await firstAnswerToReplay(call, by);
        }
        // After the line for a key that came too early, a yes first has the question asked again.
        if (by === 'yes' && call.lines().at(-1)?.includes(call.asks) !== true) {
          await call.freshYes();
          await expectNoMore(call);
          return;
        }
        const before = [...call.lines()];
        if (by === '1') await call.press('1');
        else await call.answer('Yes.');
        for (const line of [NOT_COUNTED[setting.kind], TOO_EARLY[setting.kind]]) {
          expect(
            call.lines().slice(before.length),
            `the ${by} after ${gaps.join(', ')} ms and these lines: ${before.slice(-6).join(' | ')}`,
          ).not.toContain(line);
        }
        await expectNoMore(call);
      },
    );
  });
});

/** "Do you mean tea?" was said and heard, or said just now. */
async function askedBack(setting: Setting, heard: boolean): Promise<QuestionCall> {
  const call = await armed(setting);
  script(call);
  await call.answer(ABOUT_TEA[setting.kind]);
  expect(call.heard()).toEqual([DO_YOU_MEAN_TEA]);
  if (heard) await call.hearOut();
  return call;
}

describe.each(titledSettings())(
  '[T06] %s: the lines after a 1 that did not count',
  (_t, setting) => {
    it.each([1, 2, 3, 4])(
      '[T06] %i presses in one instant after a question back: the caller hears once that nothing was done, and the question once; nothing more is said until it was heard',
      async (presses) => {
        for (const heard of [true, false]) {
          const call = await askedBack(setting, heard);
          await call.together(...Array.from({ length: presses }, () => ['dtmf', ONE] as const));
          expect(call.heard()).toEqual([NOT_COUNTED[setting.kind], call.question]);
          call.expectNothing('the presses');
          await call.untilArmed();
          expect(call.heard(), 'no line for the further presses').toEqual([]);
          await expectOneActsOnce(call, '1');
        }
      },
    );

    it.each([...'013456789#'])(
      '[T06] %s right after that 1, before the question was sent again, does nothing at all: it gets no line, and one 1 after the new reading acts once',
      async (key) => {
        for (const heard of [true, false]) {
          const call = await askedBack(setting, heard);
          await call.together(['dtmf', ONE], ['dtmf', { digit: key }]);
          const told = [NOT_COUNTED[setting.kind], call.question];
          expect(call.heard(), 'the lines of the 1 alone').toEqual(told);
          expect(call.gate(), 'the question is being read').toBe('reading');
          call.expectNothing('the key');
          await call.untilArmed();
          expect(call.heard(), 'no line for the key later').toEqual([]);
          await expectOneActsOnce(call, '1');
        }
      },
    );

    it('[T06] 2 right after that 1 still cancels, and star still pauses: nothing is sent or withdrawn, and the question is over', async () => {
      const cancelled = await askedBack(setting, true);
      await cancelled.together(['dtmf', ONE], ['dtmf', { digit: '2' }]);
      expect(cancelled.heard().at(-1)).toBe(REFUSED[setting.kind]);
      // As star alone does there.
      const starred = await askedBack(setting, true);
      await starred.press('*');
      const pause = starred.heard();
      expect(pause[0]).toMatch(/^Speech is paused\./);
      const paused = await askedBack(setting, true);
      await paused.together(['dtmf', ONE], ['dtmf', { digit: '*' }]);
      expect(paused.heard().slice(-pause.length)).toEqual(pause);
      expect(paused.session.paused()).toBe(true);
      for (const call of [cancelled, paused]) {
        expect(call.gate()).toBe('none');
        await call.hearOut();
        await call.press('1');
        await call.silence(5_000);
        call.expectNothing('a 1 after it');
      }
    });

    it('[T06] a 1 in the guard window after the new reading does nothing either, and the one after it does', async () => {
      const call = await askedBack(setting, true);
      await call.press('1');
      await call.hearOut();
      await call.pass(GUARD_MS - 1);
      await call.press('1');
      call.expectNothing('a millisecond too early');
      // The question itself was heard whole, so it is not read again for that key.
      await call.untilArmed();
      await call.silence(1_000);
      call.expectNothing('that key, later');
      await expectOneActsOnce(call, '1');
    });

    it('[T06] no press at all after the first: the question alone brings nothing about, and ends by itself', async () => {
      const call = await askedBack(setting, true);
      await call.press('1');
      await call.silence(70_000);
      call.expectNothing('all the silence after it');
      expect(call.gate()).toBe('none');
    });

    it('[T06] a 1 that did not count and then a yes that did not: two failures in a row, so the question comes with its keys', async () => {
      const call = await askedBack(setting, true);
      await call.press('1');
      expect(call.heard()).toEqual([NOT_COUNTED[setting.kind], call.question]);
      await call.untilArmed();
      // Words with no sign of when they began, right after the reading.
      await call.words('Yes.');
      call.expectNothing();
      expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.withKeys]);
      await call.untilArmed();
      await expectOneActsOnce(call, '1');
    });

    it('[T06] a yes that did not count and then a 1 that did not: the same', async () => {
      const call = await armed(setting);
      await call.words('Yes.');
      expect(call.heard()).toEqual([TOO_EARLY[setting.kind], call.question]);
      await call.untilArmed();
      call.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }, 2_000));
      await call.answer(TOTAL_QUESTION);
      await call.press('1');
      call.expectNothing();
      expect(call.heard()).toEqual([NOT_COUNTED[setting.kind], call.withKeys]);
      await call.untilArmed();
      await expectOneActsOnce(call, '1');
    });
  },
);

describe.each(titledSettings())('[T06] %s: a 1 before the model answered', (_title, setting) => {
  it.each([
    ['a question back', { kind: 'clarify' }],
    ['an answer about the bill', { kind: 'query', field: 'total' }],
    ['that it cannot be done', { kind: 'unsupported' }],
  ] as const satisfies readonly (readonly [string, Intent])[])(
    '[T06] %s comes from the model after the 1: nothing is sent or withdrawn, then or in the silence after it, until the question was heard again',
    async (_what, intent) => {
      for (const delayMs of [100, 1_000, 2_900]) {
        const call = await armed(setting);
        call.reply(ABOUT_TEA[setting.kind], answerWith(intent, delayMs));
        await call.answer(ABOUT_TEA[setting.kind]);
        await call.press('1');
        expect(call.heard()).toEqual([NOT_COUNTED[setting.kind], call.question]);
        const mark = heardSoFar(call);
        await call.pass(delayMs);
        call.expectNothing(`the answer of the model after ${String(delayMs)} ms`);
        await hearWholeQuestion(call, mark);
        await expectOneActsOnce(call, '1');
      }
    },
  );
});

describe.each(titledSettings())(
  '[T06] %s: "repeat" in words that only the model reads, while a question back is open',
  (_title, setting) => {
    const AGAIN = 'Come again, would you?';

    /** The model has read the wish, and the question is being read again. */
    async function repeated(): Promise<QuestionCall> {
      const call = await askedBack(setting, true);
      call.reply(AGAIN, answerWith({ kind: 'repeat' }));
      await call.answer(AGAIN);
      expect(call.asked.at(-1), 'the model was asked').toBe(AGAIN);
      expect(call.heard(), 'the question and nothing else').toEqual([call.question]);
      expect(call.gate()).toBe('reading');
      call.expectNothing('the repeat');
      return call;
    }

    it.each(['1', 'yes'] as const)(
      '[T06] one %s after the new reading was heard acts once',
      async (by) => {
        const call = await repeated();
        await call.untilArmed();
        expect(call.heard()).toEqual([]);
        await expectOneActsOnce(call, by);
      },
    );

    it.each(['1', 'yes'] as const)(
      '[T06] a %s before the new reading was heard sends and withdraws nothing, then or later, until the question was heard whole',
      async (by) => {
        const call = await repeated();
        await call.player.startPlaying({ pass: call.pass });
        if (by === '1') await call.player.cutWithKey('1', { pass: call.pass });
        else await call.player.speak('Yes.', { pass: call.pass });
        await call.pass(0);
        call.expectNothing(`the early ${by}`);
        const mark = heardSoFar(call);
        await hearWholeQuestion(call, mark);
        await call.pass(1_000);
        call.expectNothing('hearing the question whole');
        await expectOneActsOnce(call, '1');
      },
    );

    it('[T06] a 1 while the model still reads the wish does not count, and the repeat that comes after it brings nothing about', async () => {
      const call = await askedBack(setting, true);
      call.reply(AGAIN, answerWith({ kind: 'repeat' }, 1_000));
      await call.answer(AGAIN);
      await call.press('1');
      expect(call.heard()).toEqual([NOT_COUNTED[setting.kind], call.question]);
      const mark = heardSoFar(call);
      await call.pass(1_500);
      call.expectNothing('the wish read after the 1');
      await hearWholeQuestion(call, mark);
      await expectOneActsOnce(call, '1');
    });
  },
);

describe.each(titledSettings(DRAFTS))('[T06] %s: what a 1 sends', (_title, setting) => {
  it('[T06] after "Do you mean tea?" and two quick presses, the one request that is sent in the end is the coffee, as it was read', async () => {
    const call = await askedBack(setting, false);
    await oneAfter(call, 400);
    const mark = await oneAfter(call, 250);
    await hearWholeQuestion(call, mark);
    await expectOneActsOnce(call, '1');
    const coffee = call.fakes.register.line('COF-I');
    expect(call.fakes.requests.sent().at(-1)).toMatchObject({
      lineId: coffee?.lineId,
      kind: 'setQuantity',
    });
  });
});

describe('[T06] the settings of these tests', () => {
  it('[T06] both questions, both kinds of call and both trackers that can tell when a line has ended', () => {
    expect(SETTINGS).toHaveLength(8);
    expect(new Set(SETTINGS.map(({ tracker }) => tracker))).toEqual(new Set(['event', 'scripted']));
  });
});
