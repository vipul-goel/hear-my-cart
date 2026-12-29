import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import { sentencesOf } from '../../../../../../tests/support/mock-relay-caller/speech.js';
import type { FakeIntentStep, IntentContext } from '../../../../src/ai/index.js';
import { seeded } from '../spoken/spoken-support.js';
import {
  TIME_IS_UP,
  TOTAL_QUESTION,
  answerWith,
  asking,
  titledSettings,
  type Kind,
  type QuestionCall,
} from './spoken-consent-support.js';

/*
 * A caller who cuts off one reading of a question after the other (docs/FEATURES.md, F05 and section
 * 6.5; docs/EDGE_CASES.md, EC-CONS-23; docs/TEST_PLAN.md, T06). The question is that of a request, or
 * of an offer to withdraw one.
 *
 * - Three readings cut off, and the call stops reading by itself. It says so once.
 * - Words that the call answers, refuses with a reason, cannot help with or did not catch have the
 *   question read again all the same, once. A sound without words does not.
 * - None of it moves the 45 seconds that the question waits, and none of it sends or withdraws.
 */

/** Words over a reading, and what the call says to them before it reads the question again. */
interface Words {
  readonly title: string;
  readonly words: string;
  readonly line: string;
  readonly step: FakeIntentStep | ((context: IntentContext) => FakeIntentStep);
  /** The call got nothing out of them: two of these in a row bring the keys with the question. */
  readonly failure: boolean;
}

const ANSWERED: Words = {
  title: 'words that it answers',
  words: TOTAL_QUESTION,
  line: 'Your current total is one thousand one hundred forty rupees.',
  step: answerWith({ kind: 'query', field: 'total' }),
  failure: false,
};
const CANNOT_HELP: Words = {
  title: 'words that it cannot help with',
  words: 'Sing me a song about the sea.',
  line: "I can't help with that.",
  step: answerWith({ kind: 'unsupported' }),
  failure: true,
};
const NOT_CAUGHT: Words = {
  title: 'words that it did not catch',
  words: 'What about the blue one over there?',
  line: "Sorry, I didn't catch that.",
  step: { kind: 'raw', value: '{"kind":"quantityDraft","absolute' },
  failure: true,
};

/** A change of an item, by the reference the call gave the model for it. */
const change =
  (item: RegExp, intent: 'three fewer' | 'remove') =>
  ({ candidates }: IntentContext): FakeIntentStep => {
    const ref = candidates.find(({ label }) => item.test(label))?.ref;
    if (ref === undefined) throw new Error(`Not among the items sent: ${item.source}`);
    return answerWith(
      intent === 'remove'
        ? { kind: 'removeDraft', ref }
        : { kind: 'relativeQuantityDraft', ref, delta: -3 },
    );
  };

const REFUSED_WITH_REASON: Readonly<Record<Kind, Words>> = {
  draft: {
    title: 'words that it refuses with a reason',
    words: 'Take three coffees off.',
    line: 'A quantity must be from zero to ninety-nine. Nothing was sent.',
    step: change(/instant coffee/i, 'three fewer'),
    failure: false,
  },
  withdrawal: {
    title: 'words that it refuses with a reason',
    words: 'Remove the tea.',
    line: 'A request is already open. You can ask for its status.',
    step: change(/\btea\b/i, 'remove'),
    failure: false,
  },
};

const wordsFor = (kind: Kind): readonly Words[] => [
  ANSWERED,
  REFUSED_WITH_REASON[kind],
  CANNOT_HELP,
  NOT_CAUGHT,
];

/** After three readings that were cut off, with speech on. */
const STOPPED: Readonly<Record<Kind, string>> = {
  draft:
    'The message was interrupted three times, so nothing was sent. Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.',
  withdrawal:
    'The message was interrupted three times, so your request was not withdrawn. Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.',
};
const STOPPED_AT_ALL = /interrupted three times/;

type Cut = Words | 'sound';

/** The question is being read: what was said before it has been heard, and its end has not come. */
async function untilReading(call: QuestionCall): Promise<void> {
  // After a sound the call waits a moment for words before it reads again.
  for (let waited = 0; call.player.unheard().length === 0; waited += 50) {
    if (waited > 5_000) throw new Error('No reading came.');
    await call.pass(50);
  }
  const unheard = call.player.unheard();
  expect(unheard.at(-1), 'the question is read').toContain(call.question);
  const before = unheard.slice(0, -1).flatMap(sentencesOf).length;
  await call.player.startPlaying({ pass: call.pass, sentences: before });
}

/** The caller cuts the reading off. Gives what the call says to it at once. */
async function cutOff(call: QuestionCall, by: Cut): Promise<string[]> {
  await untilReading(call);
  call.heard();
  if (by === 'sound') await call.player.cutBySound({ pass: call.pass });
  else {
    call.reply(by.words, by.step);
    await call.player.cutByVoice(by.words, { pass: call.pass });
  }
  await call.pass(0);
  return call.heard();
}

/** The line for the words, and then the question, once and with nothing else. */
function expectLineAndReading(call: QuestionCall, said: readonly string[], by: Words): void {
  expect(said, `after ${by.title}`).toHaveLength(2);
  expect(said[0]).toBe(by.line);
  expect([call.question, call.withKeys], 'the question').toContain(said[1]);
  call.expectNothing('the words');
}

/** Two ways to answer, once the question was heard. */
const WAYS: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
  ['yes', (call) => call.answer('Yes.')],
  ['1', (call) => call.press('1')],
];

const ONE_OVER_IT = 'a 1 over it';
/** Neither a yes nor a 1 before the reading was heard to its end counts, then or later. */
const TOO_EARLY: readonly (readonly [string, (call: QuestionCall) => Promise<void>])[] = [
  ['a 1 before it plays', (call) => call.press('1')],
  ['a yes before it plays', (call) => call.words('Yes.')],
  [
    ONE_OVER_IT,
    async (call) => {
      await untilReading(call);
      await call.player.cutWithKey('1', { pass: call.pass });
    },
  ],
  [
    'a yes over it',
    async (call) => {
      await untilReading(call);
      await call.player.cutByVoice('Yes.', { pass: call.pass });
    },
  ],
];

/** From here on nothing more comes of further answers and silence. */
async function expectOnceForGood(call: QuestionCall): Promise<void> {
  call.expectOnce();
  await call.press('1');
  await call.silence(3_000);
  await call.speak('Yes.');
  await call.silence(5_000);
  call.expectOnce();
}

/** After that reading one answer acts, exactly once, and none before its end does. */
async function expectOnlyAfterReading(reach: () => Promise<QuestionCall>): Promise<void> {
  for (const [way, act] of WAYS) {
    const call = await reach();
    await call.untilArmed();
    call.expectNothing(`hearing the question, before ${way}`);
    await act(call);
    await expectOnceForGood(call);
  }
  for (const [what, early] of TOO_EARLY) {
    const call = await reach();
    await early(call);
    call.expectNothing(what);
    // What the caller hears for it is a matter of its own tests. The question is heard at last.
    for (let waited = 0; call.gate() !== 'armed'; waited += 100) {
      expect(waited, 'the question was heard at last').toBeLessThan(15_000);
      if (STOPPED_AT_ALL.test(call.lines().at(-1) ?? '')) {
        // A key is none of the words that have it read again, so it is asked for.
        expect(what, 'what stopped the readings').toBe(ONE_OVER_IT);
        await call.press('7');
      }
      await call.hearOut();
      if (call.gate() !== 'armed') await call.pass(100);
    }
    call.expectNothing(`${what}, later`);
    await call.press('1');
    await expectOnceForGood(call);
  }
}

describe.each(titledSettings())('[T06] %s', (_title, setting) => {
  const kinds = wordsFor(setting.kind);

  describe.each(kinds.map((by) => [by.title, by] as const))('[T06][F05] %s', (_what, by) => {
    const EARLIER: readonly (readonly [string, readonly Cut[]])[] = [
      ['two such words', [by, by]],
      ['two sounds', ['sound', 'sound']],
      ['a sound and other words', ['sound', by === ANSWERED ? CANNOT_HELP : ANSWERED]],
    ];

    describe.each(EARLIER)('[T06][F05] over the readings after %s', (_which, earlier) => {
      /** The reading was cut off this many times in all, the last ones with those words. */
      const reach = (times: 3 | 4) => async (): Promise<QuestionCall> => {
        const call = await asking(setting);
        for (const cut of earlier) await cutOff(call, cut);
        for (let cuts = 3; cuts <= times; cuts += 1) {
          expectLineAndReading(call, await cutOff(call, by), by);
        }
        expect(call.lines().join(' ')).not.toMatch(STOPPED_AT_ALL);
        return call;
      };

      it.each([3, 4] as const)(
        '[T06][F05] cutting off reading %i: the line, then one new reading, and never that it stops; one yes, or one 1, acts once, and only after that reading',
        async (times) => {
          const call = await reach(times)();
          await call.untilArmed();
          expect(call.heard(), 'one reading').toEqual([]);
          call.expectNothing();
          await expectOnlyAfterReading(reach(times));
        },
      );
    });

    it('[T06][F05] after the readings were stopped by a sound: the line, then one new reading, and one yes, or one 1, acts once, and only after it', async () => {
      await expectOnlyAfterReading(async () => {
        const call = await stoppedBySound();
        await call.hearOut();
        call.reply(by.words, by.step);
        await call.speak(by.words);
        await call.pass(0);
        expectLineAndReading(call, call.heard(), by);
        return call;
      });
    });
  });

  /** Three readings cut off, the last by a sound, and the call has said that it stops. */
  async function stoppedBySound(earlier: readonly Cut[] = ['sound', 'sound']) {
    const call = await asking(setting);
    for (const cut of [...earlier, 'sound' as const]) await cutOff(call, cut);
    for (let waited = 0; call.lines().at(-1) !== STOPPED[setting.kind]; waited += 50) {
      if (waited > 5_000) throw new Error(`It did not stop: ${call.lines().slice(-2).join(' | ')}`);
      await call.pass(50);
    }
    call.heard();
    return call;
  }

  it.each([
    ['two sounds', ['sound', 'sound']],
    ['two answered questions', [ANSWERED, ANSWERED]],
    ['words it did not catch and a sound', [NOT_CAUGHT, 'sound']],
  ] as const satisfies readonly (readonly [string, readonly Cut[]])[])(
    '[T06][F05] a sound without words over the third reading, after %s: it says once that it stops, and reads nothing by itself until the 45 seconds are over',
    async (_what, earlier) => {
      const call = await stoppedBySound(earlier);
      expect(call.lines().filter((line) => STOPPED_AT_ALL.test(line))).toEqual([
        STOPPED[setting.kind],
      ]);
      await call.silence(DRAFT_EXPIRY_MS);
      const said = call.heard();
      expect(said[0], 'the next line is that the time is up').toBe(TIME_IS_UP[setting.kind]);
      expect(said.join(' ')).not.toContain(call.question);
      expect(said.join(' ')).not.toMatch(STOPPED_AT_ALL);
      call.expectNothing();
    },
  );
});

describe.each(titledSettings())('[T06] %s, words and sounds without end', (_title, setting) => {
  const kinds = wordsFor(setting.kind);

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    '[T06][F05] walk %i: no reading is ever heard whole, none begins once the 45 seconds are over, the caller hears once that the time is up, and nothing is sent or withdrawn',
    async (seed) => {
      const call = await asking(setting);
      const over = call.now() + DRAFT_EXPIRY_MS;
      const choices = seeded(seed * 6_151);
      const timeIsUp = TIME_IS_UP[setting.kind];
      const isOver = (): boolean => call.lines().includes(timeIsUp);
      let readingsCut = 0;

      while (!isOver()) {
        expect(call.now(), 'the time is up at some point').toBeLessThan(over + 15_000);
        call.expectNothing('the walk');
        const by = choices.pick<Cut>([...kinds, 'sound', 'sound']);
        if (by !== 'sound') call.reply(by.words, by.step);
        const unheard = call.player.unheard();
        if (unheard.length === 0) {
          // It has stopped, or waits a moment before it reads again.
          if (choices.below(3) > 0) await call.pass(100 + choices.below(900));
          else if (by !== 'sound') await call.speak(by.words);
          continue;
        }
        // Some of it is heard, and never its last sentence.
        const sentences = unheard.flatMap(sentencesOf).length;
        await call.player.startPlaying({ pass: call.pass, sentences: choices.below(sentences) });
        if (isOver()) break;
        if (unheard.at(-1)?.includes(call.question) === true) readingsCut += 1;
        if (by === 'sound') await call.player.cutBySound({ pass: call.pass });
        else await call.player.cutByVoice(by.words, { pass: call.pass });
        await call.pass(0);
      }

      expect(readingsCut, 'the walk cut off more than three readings').toBeGreaterThan(3);
      // A late yes, a late 1 and more words, and then a long silence.
      await call.hearOut();
      await call.speak('Yes.');
      await call.hearOut();
      await call.press('1');
      await call.hearOut();
      const last = choices.pick(kinds);
      call.reply(last.words, last.step);
      await call.speak(last.words);
      await call.hearOut();
      await call.press('1');
      await call.silence(60_000);
      await call.speak('Yes.');
      await call.silence(5_000);

      call.expectNothing('the whole call');
      const lines = call.timedLines();
      const readings = lines.filter(({ text }) => text.includes(call.question));
      expect(
        readings.filter(({ at }) => at >= over),
        'readings begun after the 45 seconds',
      ).toEqual([]);
      const ends = lines.filter(({ text }) => text === timeIsUp);
      expect(ends, 'the time is up, once').toHaveLength(1);
      expect(ends[0]?.at, 'and not before').toBeGreaterThanOrEqual(over);
    },
  );
});
