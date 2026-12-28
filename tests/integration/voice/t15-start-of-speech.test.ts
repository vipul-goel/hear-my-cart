import { REDACTION_MARKER } from '@hear-my-cart/server/ai';
import { describe, expect, it } from 'vitest';

import { SPEECH_PAUSED, SPEECH_RESUMED } from '../staffed/helpers/index.js';
import { expectModelNeverAsked } from './spoken-support.js';
import {
  GUARD_MS,
  KNOWN_START_MS,
  SENTENCE,
  SENTENCE_CERTAIN_MS,
  SIGN_NAMES,
  STARTS,
  TOTAL_QUESTION,
  certainAfterMs,
  expectNotLogged,
  isReplyLatency,
  linked,
  loggedSince,
  numbersLogged,
  type Utterance,
} from './start-of-speech-support.js';

/*
 * The first words after a call is linked to its bill (docs/TEST_PLAN.md, T15; docs/FEATURES.md,
 * section 8, "Before pairing"). Speech from before the link is never sent to the language model. The
 * platform does not say when an utterance began, so its first words after the link are used only
 * when they certainly began after it: by a sign of speech that came early enough before them and late
 * enough after the link, or, with no such sign, because so much time has passed. All other words are
 * dropped, and the caller is asked to say them again. The next words are used, however quick.
 *
 * Every time below is counted from the link and has the default values of production.
 */

/** One first utterance after the link, described by its signs and times. */
interface Case extends Utterance {
  readonly title: string;
}

const words = (title: string, wordsAt: number, signs: Utterance['signs'] = []): Case => ({
  title,
  text: SENTENCE,
  wordsAt,
  signs,
});

const speaking = (at: number) => ({ sign: 'speaking', at }) as const;
const partial = (at: number) => ({ sign: 'partial', at }) as const;

/** The sentence has seven words, so with an unknown start it is certain to be new after 6200 ms. */
const NOT_USED: readonly Case[] = [
  words('no sign, words at the link itself', 0),
  words('no sign, words 100 ms after the link', 100),
  words('no sign, the long sentence 5 s after the link', 5_000),
  words('no sign, words 1 ms before they are certain to be new', SENTENCE_CERTAIN_MS - 1),
  words('the sign together with the words, 3 s after the link', 3_000, [speaking(3_000)]),
  words('the sign 1 ms before the words, 3 s after the link', 3_000, [speaking(2_999)]),
  words('the sign 2 ms before the words, 3 s after the link', 3_000, [speaking(2_998)]),
  words('the sign 3 ms before the words, 3 s after the link', 3_000, [speaking(2_997)]),
  words('the sign 3 ms before words that are 1 ms short of certain', SENTENCE_CERTAIN_MS - 1, [
    speaking(SENTENCE_CERTAIN_MS - 4),
  ]),
  words('the sign at the link, words 1.5 s after it', 1_500, [speaking(0)]),
  words('the sign 1 ms after the link, words 1.5 s after it', 1_500, [speaking(1)]),
  words('the sign inside the guard window, words long after the link', 20_000, [speaking(150)]),
  words('a first sign inside the guard window and a second after it', 2_000, [
    speaking(GUARD_MS - 1),
    partial(1_000),
  ]),
];

const USED: readonly Case[] = [
  words('no sign, words as soon as they are certain to be new', SENTENCE_CERTAIN_MS),
  words('no sign, words 20 s after the link', 20_000),
  words('the sign together with words that are certain to be new', SENTENCE_CERTAIN_MS, [
    speaking(SENTENCE_CERTAIN_MS),
  ]),
  words('the sign 3 ms before words that are certain to be new', SENTENCE_CERTAIN_MS, [
    speaking(SENTENCE_CERTAIN_MS - 3),
  ]),
  words('the sign as the guard window ends, words 50 ms later', GUARD_MS + KNOWN_START_MS, [
    speaking(GUARD_MS),
  ]),
  words('the sign 1 s after the link, words 0.5 s later', 1_500, [speaking(1_000)]),
  words('the sign 1 s after the link, words 1.8 s later', 2_800, [speaking(1_000)]),
  words('a first sign 1 s after the link and a second 1 ms before the words', 3_000, [
    speaking(1_000),
    partial(2_999),
  ]),
];

/** The rows of a table with their titles first: a title given as `$title` would be cut short. */
const titled = (cases: readonly Case[]) => cases.map((row) => [row.title, row] as const);

/** How long the caller speaks, and how long after that the words come, as on the live calls. */
const LIVE = [
  { spokenMs: 500, gapMs: 0 },
  { spokenMs: 500, gapMs: 2 },
  { spokenMs: 1_800, gapMs: 0 },
  { spokenMs: 1_800, gapMs: 1 },
];

/** Utterances and how many words they count: each digit is one. */
const COUNTED: readonly { readonly text: string; readonly count: number }[] = [
  { text: 'marmalade', count: 1 },
  { text: SENTENCE, count: 7 },
  { text: 'is the marmalade 12', count: 5 },
];

/** The same with a code in them, which the model is never given (docs/TRD.md, section 11.3). */
const COUNTED_WITH_CODE: readonly {
  readonly text: string;
  readonly count: number;
  readonly redacted: string;
}[] = [
  { text: '482156', count: 6, redacted: REDACTION_MARKER },
  { text: '482 156', count: 6, redacted: REDACTION_MARKER },
  { text: '48 21 56', count: 6, redacted: REDACTION_MARKER },
  { text: '4 8 2 1 5 6', count: 6, redacted: REDACTION_MARKER },
  { text: 'four eight two one five six', count: 6, redacted: REDACTION_MARKER },
  { text: 'is it 482 156', count: 8, redacted: `is it ${REDACTION_MARKER}` },
];

describe.each(STARTS.map(({ start, ...rest }) => [start, rest] as const))(
  '[T15] the first words on %s',
  (_start, { open, signs }) => {
    it.each(titled(NOT_USED))(
      '[T15][F01] not used: %s; the model is given nothing, the log holds nothing of them, the caller is asked once to say it again with no key named, and the next question, at once, is answered',
      async (_title, utterance) => {
        const call = await linked(open);
        await call.expectNotUsed(utterance);
        expectModelNeverAsked(call.world);
        await call.expectNextAnswered();
        await call.expectSilence({ askedAgain: 1 });
        expectNotLogged(call.world, utterance.text);
      },
    );

    it.each(titled(USED))(
      '[T15][F01] used: %s; the model is given exactly these words and the caller hears the answer',
      async (_title, utterance) => {
        const call = await linked(open);
        await call.expectUsed(utterance);
        await call.expectSilence({ askedAgain: 0 });
        expectNotLogged(call.world, utterance.text);
      },
    );

    describe.each(signs.map((sign) => [SIGN_NAMES[sign], sign] as const))(
      '[T15] with %s as the first sign',
      (_name, sign) => {
        it.each([
          { title: '49 ms before the words', signAt: 2_951, wordsAt: 3_000 },
          { title: 'together with the words', signAt: 3_000, wordsAt: 3_000 },
          { title: '299 ms after the link', signAt: GUARD_MS - 1, wordsAt: 1_500 },
        ])('[T15][F01] $title: the words are not used', async ({ signAt, wordsAt }) => {
          const call = await linked(open);
          await call.expectNotUsed({ text: SENTENCE, wordsAt, signs: [{ sign, at: signAt }] });
          await call.expectNextAnswered();
        });

        it.each([
          { title: '50 ms before the words', signAt: 2_950, wordsAt: 3_000 },
          { title: '300 ms after the link', signAt: GUARD_MS, wordsAt: 1_500 },
        ])('[T15][F01] $title: the words are used', async ({ signAt, wordsAt }) => {
          const call = await linked(open);
          await call.expectUsed({ text: SENTENCE, wordsAt, signs: [{ sign, at: signAt }] });
        });
      },
    );

    describe.each(LIVE)(
      '[T15] in the live order, the caller speaks for $spokenMs ms and stops, and the words come $gapMs ms after that',
      ({ spokenMs, gapMs }) => {
        const begunAt = (from: number): Utterance => ({
          text: SENTENCE,
          wordsAt: from + spokenMs + gapMs,
          signs: [speaking(from), { sign: 'stopped', at: from + spokenMs }],
        });

        it('[T15][F01] begun 300 ms after the link: used', async () => {
          const call = await linked(open);
          await call.expectUsed(begunAt(GUARD_MS));
        });

        it('[T15][F01] begun 299 ms after the link: not used, and the next words are', async () => {
          const call = await linked(open);
          await call.expectNotUsed(begunAt(GUARD_MS - 1));
          await call.expectNextAnswered();
        });
      },
    );

    it.each([0, 1, 2, 3])(
      '[T15][F01] both events of the caller’s speech %i ms before the words, 2 s after the link: not used',
      async (gapMs) => {
        const call = await linked(open);
        const at = 2_000 - gapMs;
        await call.expectNotUsed({
          text: SENTENCE,
          wordsAt: 2_000,
          signs: [speaking(at), { sign: 'stopped', at }],
        });
        await call.expectNextAnswered();
      },
    );

    it.each([...COUNTED, ...COUNTED_WITH_CODE])(
      '[T15][F01] "$text" with no sign counts as $count: not used 1 ms before 2000 ms and 600 ms for each have passed',
      async ({ text, count }) => {
        const call = await linked(open);
        await call.expectNotUsed({ text, wordsAt: certainAfterMs(count) - 1 });
        await call.expectNextAnswered();
      },
    );

    it.each(COUNTED)(
      '[T15][F01] "$text" with no sign counts as $count: used as 2000 ms and 600 ms for each have passed',
      async ({ text, count }) => {
        const call = await linked(open);
        await call.expectUsed({ text, wordsAt: certainAfterMs(count) });
        expectNotLogged(call.world, text);
      },
    );

    it.each(COUNTED_WITH_CODE)(
      '[T15][F01] "$text" with no sign counts as $count: used as 2000 ms and 600 ms for each have passed, and the model is given none of the digits, then or with the next question',
      async ({ text, count, redacted }) => {
        const call = await linked(open);
        await call.expectUsedWithoutDigits({ text, wordsAt: certainAfterMs(count) }, redacted);
        expectNotLogged(call.world, text);
      },
    );

    it('[T15][F01] what the log holds of unused words tells neither the words, nor how many, nor when: it is the same for each, with no number in it but how long the reply took', async () => {
      const traces = [];
      for (const { text, wordsAt } of [
        { text: 'marmalade', wordsAt: 100 },
        { text: SENTENCE, wordsAt: 5_000 },
        { text: '482156', wordsAt: 100 },
        { text: 'is it 482 156', wordsAt: 5_000 },
      ]) {
        const call = await linked(open);
        await call.at(wordsAt);
        const from = call.world.capture.lines.length;
        await call.expectNotUsed({ text, wordsAt });
        const trace = loggedSince(call.world, from);
        expect(trace.length, 'the words left a trace').toBeGreaterThan(0);
        // The one number is how long the reply took. It stays in the traces compared below.
        expect(trace.filter(isReplyLatency), 'the latency of the one reply').toHaveLength(1);
        expect(numbersLogged(trace), 'any other number').toEqual([]);
        traces.push(trace);
      }
      for (const trace of traces) expect(trace).toEqual(traces[0]);
    });

    it.each([0, 1, 50, 400])(
      '[T15][F01] the second words, %i ms after unused ones and with no sign, are used: the caller is not asked twice',
      async (laterMs) => {
        const call = await linked(open);
        await call.expectNotUsed({ text: SENTENCE, wordsAt: 100 });
        await call.expectUsed({ text: TOTAL_QUESTION, wordsAt: 100 + laterMs });
        await call.expectSilence({ askedAgain: 1 });
      },
    );

    it('[T15][F01] the second words right after used ones are used too, with no sign', async () => {
      const call = await linked(open);
      await call.expectUsed({ text: SENTENCE, wordsAt: 900, signs: [speaking(GUARD_MS)] });
      await call.expectUsed({ text: TOTAL_QUESTION, wordsAt: 950 });
      await call.expectSilence({ askedAgain: 0 });
    });

    it('[T15][F01] words dropped while speech is paused bring no line, and they are the first after the link: the question right after the pause is used', async () => {
      const call = await linked(open);
      const { world, caller } = call;
      await call.at(100);
      expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
      expect(await call.utter({ text: SENTENCE, wordsAt: 200 }), 'no line while paused').toEqual(
        [],
      );
      expectModelNeverAsked(world);
      expectNotLogged(world, SENTENCE);
      await call.at(300);
      expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
      await call.expectUsed({ text: TOTAL_QUESTION, wordsAt: 400 });
      await call.expectSilence({ askedAgain: 0 });
    });

    it('[T15][F01] a pause in which nothing was said makes no words new: the first after it are not used, and the next are', async () => {
      const call = await linked(open);
      const { caller } = call;
      await call.at(100);
      expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
      await call.at(200);
      expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
      await call.expectNotUsed({ text: SENTENCE, wordsAt: 400 });
      await call.expectNextAnswered();
      await call.expectSilence({ askedAgain: 1 });
    });

    it('[T15][F01] a pause after unused words changes nothing for the next: they are used', async () => {
      const call = await linked(open);
      const { caller } = call;
      await call.expectNotUsed({ text: SENTENCE, wordsAt: 100 });
      await call.at(200);
      expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
      await call.at(300);
      expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
      await call.expectUsed({ text: TOTAL_QUESTION, wordsAt: 400 });
      await call.expectSilence({ askedAgain: 1 });
    });
  },
);
