import { REDACTION_MARKER } from '@hear-my-cart/server/ai';
import { describe, expect, it } from 'vitest';

import { SPEECH_PAUSED, SPEECH_RESUMED } from '../staffed/helpers/index.js';
import { expectModelNeverAsked } from './spoken-support.js';
import {
  GUARD_MS,
  KNOWN_START_MS,
  NO_STARTS,
  HANDED_OVER_MS,
  REPORTS,
  SECOND_SENTENCE,
  SENTENCE,
  SENTENCE_COUNTS_MS,
  SENTENCE_LONG_MS,
  SIGN_NAMES,
  STARTS,
  TOTAL_QUESTION,
  countsFromMs,
  expectNotLogged,
  isReplyLatency,
  later,
  linked,
  loggedSince,
  longEnoughMs,
  numbersLogged,
  type LinkedCall,
  type Utterance,
} from './start-of-speech-support.js';

/*
 * The first words after a call is linked to its bill (docs/TEST_PLAN.md, T15; docs/FEATURES.md,
 * section 8, "Before pairing"). Speech from before the link is never sent to the language model. The
 * platform does not say when an utterance began, so words after the link are used only when the call
 * can take it that they began after it: as long as the platform needs no longer than 2,500 ms and 600
 * ms for each word from the beginning of an utterance to its words. Two signs show a beginning: the
 * platform's event that the caller began to speak, and a prompt that is not final and starts the
 * caller's turn, when it is the first sign of
 * the utterance and comes early enough before the words. A first sign of any kind that comes less
 * than the guard window after the link means that the words are not used. With any other first sign
 * from then on, or with none, they are not used either, however late they come: time shows nothing.
 * Nor does a report that comes less than 2,500 ms after other words, those that start a demo too: it
 * can belong to them. And a report shows nothing when the words come sooner after the link than 2,500
 * ms and 600 ms for each word: a late report of words begun before it looks just like that. The caller
 * is asked to say the words again. Once words have come 2,500 ms or more after the link, used or not,
 * the next are used, however quick. Before that the caller can be asked more than once.
 *
 * Every time below is counted from the link and has the default values of production, but for the
 * tests that name a guard window of their own.
 */

/** An utterance after the link, described by its signs and times. No words came between them. */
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
const started = (at: number) => ({ sign: 'turnStart', at }) as const;

/** Words so soon after the link that they tell nothing of the next words either. */
const INSIDE_WINDOW: readonly Case[] = [
  words('no sign, words at the link itself', 0),
  words('no sign, words 100 ms after the link', 100),
  words('no sign, words 299 ms after the link', GUARD_MS - 1),
];

/** Nobody needs 6200 ms to say the seven words of the sentence. That shows nothing of its start. */
const NOT_USED: readonly Case[] = [
  words('no sign, words 300 ms after the link', GUARD_MS),
  words('no sign, the long sentence 5 s after the link', 5_000),
  words('no sign, words 6199 ms after the link', SENTENCE_LONG_MS - 1),
  words('no sign, words 6200 ms after the link', SENTENCE_LONG_MS),
  words('no sign, words 20 s after the link', 20_000),
  words('the sign together with words 6200 ms after the link', SENTENCE_LONG_MS, [
    speaking(SENTENCE_LONG_MS),
  ]),
  words('the sign 3 ms before words 6200 ms after the link', SENTENCE_LONG_MS, [
    speaking(SENTENCE_LONG_MS - 3),
  ]),
  words('the sign together with the words, 3 s after the link', 3_000, [speaking(3_000)]),
  words('the sign 1 ms before the words, 3 s after the link', 3_000, [speaking(2_999)]),
  words('the sign 2 ms before the words, 3 s after the link', 3_000, [speaking(2_998)]),
  words('the sign 3 ms before the words, 3 s after the link', 3_000, [speaking(2_997)]),
  words('the sign 3 ms before words 6199 ms after the link', SENTENCE_LONG_MS - 1, [
    speaking(SENTENCE_LONG_MS - 4),
  ]),
  words('the sign at the link, words 1.5 s after it', 1_500, [speaking(0)]),
  words('the sign 1 ms after the link, words 1.5 s after it', 1_500, [speaking(1)]),
  words('the sign inside the guard window, words long after the link', 20_000, [speaking(150)]),
  words('a first sign inside the guard window and a second after it', 2_000, [
    speaking(GUARD_MS - 1),
    partial(1_000),
  ]),
  words('the sign together with the words, 8 s after the link', 8_000, [speaking(8_000)]),
  words('the sign 49 ms before the words, 8 s after the link', 8_000, [speaking(7_951)]),
  words('a turn that starts 49 ms before the words, 8 s after the link', 8_000, [started(7_951)]),
];

/**
 * With times for a start that no words made. After words, all of them are 2,200 ms later. The
 * beginning is reported in time, and the seven words come before 6,700 ms.
 */
const TOO_SOON: readonly Case[] = [
  words('a turn that starts as the guard window ends, words 50 ms later', 350, [started(GUARD_MS)]),
  words('a turn that starts 1 s after the link, words 0.5 s later', 1_500, [started(1_000)]),
  words('a turn that starts 1 s after the link and goes on, words 1.8 s later', 2_800, [
    started(1_000),
    { sign: 'turnInterim', at: 1_500 },
    { sign: 'turnInterim', at: 2_799 },
  ]),
  words('the sign as the guard window ends, words 50 ms later', GUARD_MS + KNOWN_START_MS, [
    speaking(GUARD_MS),
  ]),
  words('the sign 400 ms after the link, words 0.6 s later', 1_000, [speaking(400)]),
  words('a turn that starts 400 ms after the link, words 0.6 s later', 1_000, [started(400)]),
  words('the sign 1 s after the link, words 0.5 s later', 1_500, [speaking(1_000)]),
  words('the sign 1 s after the link, words 1.8 s later', 2_800, [speaking(1_000)]),
  words('a first sign 1 s after the link and a second 1 ms before the words', 3_000, [
    speaking(1_000),
    partial(2_999),
  ]),
];

/** The same beginnings, with words that come late enough for seven. */
const USED: readonly Case[] = [
  words('a turn that starts as the guard window ends', SENTENCE_COUNTS_MS, [started(GUARD_MS)]),
  words('a turn that starts 50 ms before the words', SENTENCE_COUNTS_MS, [
    started(SENTENCE_COUNTS_MS - KNOWN_START_MS),
  ]),
  words('a turn that starts 1 s after the link and goes on', SENTENCE_COUNTS_MS, [
    started(1_000),
    { sign: 'turnInterim', at: 1_500 },
    { sign: 'turnInterim', at: SENTENCE_COUNTS_MS - 1 },
  ]),
  words('the sign 19 s after the link, words 1 s later', 20_000, [speaking(19_000)]),
  words('the sign as the guard window ends', SENTENCE_COUNTS_MS, [speaking(GUARD_MS)]),
  words('the sign 50 ms before the words', SENTENCE_COUNTS_MS, [
    speaking(SENTENCE_COUNTS_MS - KNOWN_START_MS),
  ]),
  words('the sign 1 s after the link', SENTENCE_COUNTS_MS, [speaking(1_000)]),
  words('a first sign 1 s after the link and a second 1 ms before the words', SENTENCE_COUNTS_MS, [
    speaking(1_000),
    partial(SENTENCE_COUNTS_MS - 1),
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

/** Utterances and how many words they count: each digit is two, as a number is said longer. */
const COUNTED: readonly { readonly text: string; readonly count: number }[] = [
  { text: 'marmalade', count: 1 },
  { text: SENTENCE, count: 7 },
  { text: 'is the marmalade 12', count: 7 },
];

/** The same with a code in them, which the model is never given (docs/TRD.md, section 11.3). */
const COUNTED_WITH_CODE: readonly {
  readonly text: string;
  readonly count: number;
  readonly redacted: string;
}[] = [
  { text: '482156', count: 12, redacted: REDACTION_MARKER },
  { text: '482 156', count: 12, redacted: REDACTION_MARKER },
  { text: '48 21 56', count: 12, redacted: REDACTION_MARKER },
  { text: '4 8 2 1 5 6', count: 12, redacted: REDACTION_MARKER },
  { text: 'four eight two one five six', count: 6, redacted: REDACTION_MARKER },
  { text: 'is it 482 156', count: 14, redacted: `is it ${REDACTION_MARKER}` },
];

describe.each(STARTS.map(({ start, ...rest }) => [start, rest] as const))(
  '[T15] the first words on %s',
  (_start, { open, sureSigns, reportsFromMs }) => {
    const shiftMs = reportsFromMs - GUARD_MS;

    it.each(titled(INSIDE_WINDOW))(
      '[T15][F01] not used: %s; nor is the next question, at once: the model is given nothing, the log holds nothing of them, the caller is asked each time to say it again with no key named, and a question begun after the guard window is answered',
      async (_title, utterance) => {
        const call = await linked(open);
        await call.expectNotUsed(utterance);
        await call.expectNextNotUsed();
        expectModelNeverAsked(call.world);
        await call.expectLaterAnswered();
        await call.expectSilence({ askedAgain: 2 });
        expectNotLogged(call.world, utterance.text);
      },
    );

    it.each(titled(NOT_USED))(
      '[T15][F01] not used: %s; the model is given nothing, the log holds nothing of them, the caller is asked to say it again with no key named, and the next question, at once, is answered only if these words came 2,500 ms or more after the link',
      async (_title, utterance) => {
        const call = await linked(open);
        await call.expectNotUsed(utterance);
        expectModelNeverAsked(call.world);
        const more = await call.expectNextJudged(utterance.wordsAt);
        await call.expectSilence({ askedAgain: 1 + more });
        expectNotLogged(call.world, utterance.text);
      },
    );

    it.each(titled(USED))(
      '[T15][F01] used: %s; the model is given exactly these words and the caller hears the answer',
      async (_title, utterance) => {
        const call = await linked(open);
        await call.expectUsed(later(utterance, shiftMs));
        await call.expectSilence({ askedAgain: 0 });
        expectNotLogged(call.world, utterance.text);
      },
    );

    it.each(titled(TOO_SOON))(
      '[T15][F01] not used: %s, too soon for seven words; the model is given nothing, the log holds nothing of them, the caller is asked to say it again, and a question begun later is answered',
      async (_title, utterance) => {
        const call = await linked(open);
        const said = later(utterance, shiftMs);
        await call.expectNotUsed(said);
        expectModelNeverAsked(call.world);
        const more = await call.expectNextJudged(said.wordsAt);
        await call.expectSilence({ askedAgain: 1 + more });
        expectNotLogged(call.world, utterance.text);
      },
    );

    it.each(REPORTS.map((sign) => [SIGN_NAMES[sign], sign] as const))(
      '[T15][F01] %s shows a start from the first time on at which it can, and 1 ms before that it does not',
      async (_name, sign) => {
        const wordsAt = SENTENCE_COUNTS_MS;
        const early = await linked(open);
        const at = reportsFromMs - 1;
        await early.expectNotUsed({ text: SENTENCE, wordsAt, signs: [{ sign, at }] });
        expectModelNeverAsked(early.world);
        await early.expectNextAnswered();

        const late = await linked(open);
        await late.expectUsed({ text: SENTENCE, wordsAt, signs: [{ sign, at: reportsFromMs }] });
        await late.expectSilence({ askedAgain: 0 });
      },
    );

    describe.each(REPORTS.map((sign) => [SIGN_NAMES[sign], sign] as const))(
      '[T15] with %s in time',
      (_name, sign) => {
        it.each([...COUNTED, ...COUNTED_WITH_CODE])(
          '[T15][F01] "$text" has $count words: not used 1 ms before 2,500 ms and 600 ms for each have passed since the link',
          async ({ text, count }) => {
            const call = await linked(open);
            const wordsAt = countsFromMs(count) - 1;
            const signs = [{ sign, at: Math.max(reportsFromMs, wordsAt - 1_000) }];
            await call.expectNotUsed({ text, wordsAt, signs });
            expectModelNeverAsked(call.world);
            await call.expectNextAnswered();
            expectNotLogged(call.world, text);
          },
        );

        it.each([...COUNTED, { text: TOTAL_QUESTION, count: 4 }])(
          '[T15][F01] "$text" has $count words: used as 2,500 ms and 600 ms for each have passed since the link',
          async ({ text, count }) => {
            const call = await linked(open);
            const wordsAt = countsFromMs(count);
            const signs = [{ sign, at: Math.max(reportsFromMs, wordsAt - 1_000) }];
            await call.expectUsed({ text, wordsAt, signs });
            await call.expectSilence({ askedAgain: 0 });
          },
        );
      },
    );

    describe.each(REPORTS.map((sign) => [SIGN_NAMES[sign], sign] as const))(
      '[T15] with %s as the first sign, which can show a start',
      (_name, sign) => {
        it.each([
          { title: '49 ms before the words', signAt: 2_951, wordsAt: 3_000 },
          { title: 'together with the words', signAt: 3_000, wordsAt: 3_000 },
          { title: '299 ms after the link', signAt: GUARD_MS - 1, wordsAt: 1_500 },
          { title: '49 ms before late words', signAt: 6_951, wordsAt: 7_000 },
          { title: 'together with late words', signAt: 7_000, wordsAt: 7_000 },
          { title: '299 ms after the link, with late words', signAt: GUARD_MS - 1, wordsAt: 7_000 },
        ])('[T15][F01] $title: the words are not used', async ({ signAt, wordsAt }) => {
          const call = await linked(open);
          await call.expectNotUsed({ text: SENTENCE, wordsAt, signs: [{ sign, at: signAt }] });
          await call.expectNextJudged(wordsAt);
        });

        it.each([
          { title: '50 ms before the words', signAt: 6_650, wordsAt: SENTENCE_COUNTS_MS },
          { title: '300 ms after the link', signAt: GUARD_MS, wordsAt: SENTENCE_COUNTS_MS },
        ])('[T15][F01] $title: the words are used', async ({ signAt, wordsAt }) => {
          const call = await linked(open);
          const begun: Utterance = { text: SENTENCE, wordsAt, signs: [{ sign, at: signAt }] };
          await call.expectUsed(later(begun, shiftMs));
        });
      },
    );

    // Whatever the sign is, somebody spoke before it could be sure that this began after the link.
    describe.each([...REPORTS, ...sureSigns].map((sign) => [SIGN_NAMES[sign], sign] as const))(
      '[T15] with %s as the first sign, inside the guard window',
      (_name, sign) => {
        it.each([
          { signAt: 1, wordsAt: SENTENCE_LONG_MS },
          { signAt: 1, wordsAt: 20_000 },
          { signAt: GUARD_MS - 1, wordsAt: SENTENCE_LONG_MS },
          { signAt: GUARD_MS - 1, wordsAt: 20_000 },
        ])(
          '[T15][F01] $signAt ms after the link: the words are not used, though they come $wordsAt ms after it',
          async ({ signAt, wordsAt }) => {
            const call = await linked(open);
            await call.expectNotUsed({ text: SENTENCE, wordsAt, signs: [{ sign, at: signAt }] });
            await call.expectNextAnswered();
          },
        );
      },
    );

    // These show that somebody speaks, and not since when. No time makes up for that.
    describe.each(NO_STARTS.map((sign) => [SIGN_NAMES[sign], sign] as const))(
      '[T15] with %s as the first sign, which is no start',
      (_name, sign) => {
        it.each([
          { title: '49 ms before the words', signAt: 2_951, wordsAt: 3_000 },
          { title: '50 ms before the words', signAt: 2_950, wordsAt: 3_000 },
          { title: 'together with the words', signAt: 3_000, wordsAt: 3_000 },
          { title: '299 ms after the link', signAt: GUARD_MS - 1, wordsAt: 1_500 },
          { title: '300 ms after the link', signAt: GUARD_MS, wordsAt: 1_500 },
          { title: '300 ms after it, words 50 ms later', signAt: 300, wordsAt: 350 },
          {
            title: '300 ms after it, words 6199 ms after it',
            signAt: GUARD_MS,
            wordsAt: SENTENCE_LONG_MS - 1,
          },
          {
            title: '1 s after it, words 6199 ms after it',
            signAt: 1_000,
            wordsAt: SENTENCE_LONG_MS - 1,
          },
        ])('[T15][F01] $title: the words are not used', async ({ signAt, wordsAt }) => {
          const call = await linked(open);
          await call.expectNotUsed({ text: SENTENCE, wordsAt, signs: [{ sign, at: signAt }] });
          await call.expectNextJudged(wordsAt);
        });

        it.each([
          { title: '300 ms after the link', signAt: GUARD_MS, wordsAt: SENTENCE_LONG_MS },
          { title: '1 s after the link', signAt: 1_000, wordsAt: SENTENCE_LONG_MS },
          { title: 'with the words', signAt: SENTENCE_LONG_MS, wordsAt: SENTENCE_LONG_MS },
          { title: '1 s after the link', signAt: 1_000, wordsAt: 20_000 },
        ])(
          '[T15][F01] $title: words that come $wordsAt ms after the link, longer than they take to say, are not used',
          async ({ signAt, wordsAt }) => {
            const call = await linked(open);
            await call.expectNotUsed({ text: SENTENCE, wordsAt, signs: [{ sign, at: signAt }] });
            await call.expectNextAnswered();
          },
        );
      },
    );

    describe.each(sureSigns.map((sign) => [SIGN_NAMES[sign], sign] as const))(
      '[T15] with %s first and then a report that the caller began to speak',
      (_name, sign) => {
        it.each(
          REPORTS.flatMap((report) =>
            [3_000, SENTENCE_LONG_MS - 1, SENTENCE_LONG_MS, 20_000].map(
              (wordsAt) => [SIGN_NAMES[report], wordsAt, report] as const,
            ),
          ),
        )(
          '[T15][F01] %s shows no start: words %i ms after the link are not used',
          async (_report, wordsAt, report) => {
            const call = await linked(open);
            const signs = [
              { sign, at: 1_000 },
              { sign: report, at: 1_500 },
            ];
            await call.expectNotUsed({ text: SENTENCE, wordsAt, signs });
            await call.expectNextAnswered();
          },
        );
      },
    );

    it.each([...REPORTS, ...sureSigns].map((sign) => [SIGN_NAMES[sign], sign] as const))(
      '[T15][F01] %s at the very time of the link: the words are not used, though they come 20 s after it',
      async (_name, sign) => {
        const call = await linked(open);
        await call.expectNotUsed({ text: SENTENCE, wordsAt: 20_000, signs: [{ sign, at: 0 }] });
        await call.expectNextAnswered();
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

        it('[T15][F01] begun 300 ms after the link, or 2,500 ms after the words that made it: the words come too soon for seven, and are not used', async () => {
          const call = await linked(open);
          const soon = begunAt(reportsFromMs);
          await call.expectNotUsed(soon);
          await call.expectNextJudged(soon.wordsAt);
        });

        it('[T15][F01] begun so that the words come 6,700 ms after the link: used', async () => {
          const call = await linked(open);
          await call.expectUsed(begunAt(SENTENCE_COUNTS_MS - spokenMs - gapMs));
        });

        it('[T15][F01] begun 299 ms after the link: not used, and later words are', async () => {
          const call = await linked(open);
          const early = begunAt(GUARD_MS - 1);
          await call.expectNotUsed(early);
          await call.expectNextJudged(early.wordsAt);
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
        await call.expectNextJudged(2_000);
      },
    );

    it.each([...COUNTED, ...COUNTED_WITH_CODE])(
      '[T15][F01] "$text" with no sign has $count words: not used 1 ms before 2000 ms and 600 ms for each have passed',
      async ({ text, count }) => {
        const call = await linked(open);
        await call.expectNotUsed({ text, wordsAt: longEnoughMs(count) - 1 });
        await call.expectNextAnswered();
      },
    );

    it.each([...COUNTED, ...COUNTED_WITH_CODE])(
      '[T15][F01] "$text" with no sign has $count words: not used as 2000 ms and 600 ms for each have passed, nor 20 s after the link',
      async ({ text, count }) => {
        for (const wordsAt of [longEnoughMs(count), 20_000]) {
          const call = await linked(open);
          await call.expectNotUsed({ text, wordsAt });
          expectModelNeverAsked(call.world);
          await call.expectNextAnswered();
          expectNotLogged(call.world, text);
        }
      },
    );

    it.each(COUNTED_WITH_CODE)(
      '[T15][F01] "$text", certainly begun after the link, is used, and the model is given none of the digits, then or with the next question',
      async ({ text, count, redacted }) => {
        const call = await linked(open);
        const wordsAt = countsFromMs(count);
        const signs = [speaking(wordsAt - 1_000)];
        await call.expectUsedWithoutDigits({ text, wordsAt, signs }, redacted);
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
      '[T15][F01] the second words, with no sign and %i ms after unused ones that came 100 ms after the link, are not used either: the caller is asked twice',
      async (laterMs) => {
        const call = await linked(open);
        await call.expectNotUsed({ text: SENTENCE, wordsAt: 100 });
        await call.expectNotUsed({ text: TOTAL_QUESTION, wordsAt: 100 + laterMs });
        expectModelNeverAsked(call.world);
        await call.expectLaterAnswered();
        await call.expectSilence({ askedAgain: 2 });
      },
    );

    it.each([0, 1, 50, 400])(
      '[T15][F01] the second words, with no sign and %i ms after unused ones that came as the guard window ended, are not used either: the caller is asked twice',
      async (laterMs) => {
        const call = await linked(open);
        await call.expectNotUsed({ text: SENTENCE, wordsAt: GUARD_MS });
        await call.expectNotUsed({ text: TOTAL_QUESTION, wordsAt: GUARD_MS + laterMs });
        expectModelNeverAsked(call.world);
        await call.expectLaterAnswered();
        await call.expectSilence({ askedAgain: 2 });
      },
    );

    it.each([0, 1, 50, 400])(
      '[T15][F01] the second words, with no sign and %i ms after unused ones that came 2,500 ms after the link, are used: the caller is asked once',
      async (laterMs) => {
        const call = await linked(open);
        await call.expectNotUsed({ text: SENTENCE, wordsAt: HANDED_OVER_MS });
        await call.expectUsed({ text: TOTAL_QUESTION, wordsAt: HANDED_OVER_MS + laterMs });
        await call.expectSilence({ askedAgain: 1 });
      },
    );

    it('[T15][F01] the second words, with no sign and long after unused ones that came 2,499 ms after the link, are not used: what counts is when the first came', async () => {
      const call = await linked(open);
      await call.expectNotUsed({ text: SENTENCE, wordsAt: HANDED_OVER_MS - 1 });
      await call.expectNotUsed({ text: TOTAL_QUESTION, wordsAt: 20_000 });
      expectModelNeverAsked(call.world);
      // These came late enough, so the third, at once, are used.
      await call.expectNextAnswered();
      await call.expectSilence({ askedAgain: 2 });
    });

    it.each([GUARD_MS, GUARD_MS + 50, HANDED_OVER_MS - 1])(
      '[T15][F01] after words 299 ms after the link, the second, %i ms after it, are not used either, nor the third, at once, and words begun later are',
      async (secondAt) => {
        const call = await linked(open);
        await call.expectNotUsed({ text: SENTENCE, wordsAt: GUARD_MS - 1 });
        await call.expectNotUsed({ text: SECOND_SENTENCE, wordsAt: secondAt });
        await call.expectNextNotUsed();
        expectModelNeverAsked(call.world);
        await call.expectLaterAnswered();
        await call.expectSilence({ askedAgain: 3 });
      },
    );

    describe.each([
      { guardMs: 1, windowMs: GUARD_MS, handedOverMs: HANDED_OVER_MS },
      { guardMs: 1_000, windowMs: 1_000, handedOverMs: HANDED_OVER_MS },
      { guardMs: 4_000, windowMs: 4_000, handedOverMs: 4_000 },
    ])(
      '[T15] on a server with a guard window of $guardMs ms, where $windowMs ms count for a report and $handedOverMs ms for earlier words',
      ({ guardMs, windowMs, handedOverMs }) => {
        it('[T15][F01] words that began 1 ms before that are not used, and words that began then are', async () => {
          // The words that start a demo count here too: no report shows anything soon after them.
          const from = Math.max(windowMs, reportsFromMs);
          const wordsAt = SENTENCE_COUNTS_MS;
          const early = await linked(open, { guardMs });
          await early.expectNotUsed({ text: SENTENCE, wordsAt, signs: [speaking(from - 1)] });
          const late = await linked(open, { guardMs });
          await late.expectUsed({ text: SENTENCE, wordsAt, signs: [speaking(from)] });
        });

        it('[T15][F01] the time that the words need counts from the link all the same: 1 ms before 6,700 ms they are not used, though they began in time', async () => {
          const from = Math.max(windowMs, reportsFromMs);
          const call = await linked(open, { guardMs });
          const wordsAt = SENTENCE_COUNTS_MS - 1;
          await call.expectNotUsed({ text: SENTENCE, wordsAt, signs: [speaking(from)] });
        });

        it('[T15][F01] words that came 1 ms before the longer time tell nothing of the next, which are not used', async () => {
          const call = await linked(open, { guardMs });
          await call.expectNotUsed({ text: SENTENCE, wordsAt: handedOverMs - 1 });
          await call.expectNotUsed({ text: SECOND_SENTENCE, wordsAt: handedOverMs + 50 });
          await call.expectNextAnswered();
        });

        it('[T15][F01] after words that came then, the next are used', async () => {
          const call = await linked(open, { guardMs });
          await call.expectNotUsed({ text: SENTENCE, wordsAt: handedOverMs });
          await call.expectNextAnswered();
        });
      },
    );

    it('[T15][F01] the second words, with no sign, right after used ones that came 2,500 ms or more after the link are used too', async () => {
      const call = await linked(open);
      const wordsAt = SENTENCE_COUNTS_MS;
      await call.expectUsed({ text: SENTENCE, wordsAt, signs: [speaking(reportsFromMs)] });
      await call.expectUsed({ text: TOTAL_QUESTION, wordsAt: wordsAt + 50 });
      await call.expectSilence({ askedAgain: 0 });
    });

    /** 100 ms after the link speech is paused, these words are dropped with no line, and it goes on. */
    async function droppedInPause(call: LinkedCall, wordsAt: number): Promise<void> {
      const { world, caller } = call;
      await call.at(100);
      expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
      expect(await call.utter({ text: SENTENCE, wordsAt }), 'no line while paused').toEqual([]);
      expectModelNeverAsked(world);
      expectNotLogged(world, SENTENCE);
      await call.at(Math.max(350, wordsAt + 50));
      expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
    }

    it.each([200, GUARD_MS - 1, GUARD_MS, HANDED_OVER_MS - 1])(
      '[T15][F01] words dropped %i ms after the link, while speech is paused, bring no line and tell nothing of the next: the question right after the pause is not used, and one begun later is',
      async (wordsAt) => {
        const call = await linked(open);
        await droppedInPause(call, wordsAt);
        await call.expectNotUsed({ text: TOTAL_QUESTION, wordsAt: call.now() + 50 });
        await call.expectLaterAnswered();
        await call.expectSilence({ askedAgain: 1 });
      },
    );

    it('[T15][F01] words dropped 2,500 ms after the link, while speech is paused, bring no line, and count: the question right after the pause is used', async () => {
      const call = await linked(open);
      await droppedInPause(call, HANDED_OVER_MS);
      await call.expectUsed({ text: TOTAL_QUESTION, wordsAt: call.now() + 50 });
      await call.expectSilence({ askedAgain: 0 });
    });

    it('[T15][F01] a pause in which nothing was said makes no words new: the first after it are not used, nor the next at once, and later ones are', async () => {
      const call = await linked(open);
      const { caller } = call;
      await call.at(100);
      expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
      await call.at(200);
      expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
      await call.expectNotUsed({ text: SENTENCE, wordsAt: 400 });
      await call.expectNextJudged(400);
      await call.expectSilence({ askedAgain: 2 });
    });

    /** Unused words, and a pause after them in which nothing is said. */
    async function unusedThenPause(call: LinkedCall, wordsAt: number): Promise<void> {
      const { caller } = call;
      await call.expectNotUsed({ text: SENTENCE, wordsAt });
      await call.at(wordsAt + 20);
      expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
      await call.at(wordsAt + 40);
      expect(await caller.press('*')).toEqual([SPEECH_RESUMED]);
      call.keyActed();
    }

    it.each([100, GUARD_MS])(
      '[T15][F01] a pause after unused words that came %i ms after the link changes nothing for the next: they are not used either, and later ones are',
      async (wordsAt) => {
        const call = await linked(open);
        await unusedThenPause(call, wordsAt);
        await call.expectNotUsed({ text: TOTAL_QUESTION, wordsAt: 400 });
        await call.expectNextJudged(400);
        await call.expectSilence({ askedAgain: 3 });
      },
    );

    it('[T15][F01] a pause after unused words that came 2,500 ms after the link changes nothing for the next: they are used', async () => {
      const call = await linked(open);
      await unusedThenPause(call, HANDED_OVER_MS);
      await call.expectUsed({ text: TOTAL_QUESTION, wordsAt: HANDED_OVER_MS + 100 });
      await call.expectSilence({ askedAgain: 1 });
    });
  },
);
