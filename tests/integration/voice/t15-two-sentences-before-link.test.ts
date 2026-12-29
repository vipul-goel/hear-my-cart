import { describe, expect, it } from 'vitest';

import { turnPrompt } from '../../support/mock-relay-caller/index.js';
import { APPLIED, NUMBER_A, SENDING, WAITING_FOR_CASHIER } from '../staffed/helpers/index.js';
import { expectFirstLaneQuestion, inWords } from '../staffed/spoken-support.js';
import { openShop } from '../solo/helpers/index.js';
import {
  GUARD_MS,
  HANDED_OVER_MS,
  REPORTS,
  SECOND_SENTENCE,
  SENTENCE,
  SENTENCE_COUNTS_MS,
  STARTS,
  TOTAL_QUESTION,
  countsFromMs,
  expectBothKeptOut,
  expectNotLogged,
  linked,
  linkedWhileSpeaking,
  sendWords,
  type BeforeLink,
  type LinkedCall,
} from './start-of-speech-support.js';
import { expectModelNeverAsked } from './spoken-support.js';
import { TRACKERS, atTheMoment, expectNothingDone } from './waiting-question-support.js';

/*
 * Two short sentences that a caller said before the link, or before a demo began, whose words both
 * come after it (docs/TEST_PLAN.md, T15; docs/FEATURES.md, F01 and section 8). The words of the
 * first come with the signs of both, so whatever is reported after them can still belong to the
 * second one. Neither may reach the language model, and the caller is asked for each. Only words that
 * came 2,500 ms or more after the link show that the next ones are new.
 *
 * The last part is about words that are not final. The platform sends them while the caller speaks,
 * so none of them may be acted on, answered or logged, whatever they say of the caller's turn.
 */

/** When the words of the first sentence come, in milliseconds after the link: always too soon. */
const FIRST_AT = [0, 300, 1_000, 2_000, 2_499] as const;
/** Five words, whose beginning was reported in time, are used from here on. */
const SECOND_COUNTS_MS = 5_500;
/** Fourteen words. */
const LONG_QUESTION = 'is the marmalade next to the trombone cheaper than the one I had before';
const LONG_QUESTION_COUNTS_MS = 10_900;

/**
 * Both sentences were begun before the link. Where a 1 or the cashier made it, the caller speaks at
 * that moment. Where words did, they took the signs of all speech before them.
 */
async function begunBefore(open: () => Promise<BeforeLink>, start: string): Promise<LinkedCall> {
  return start.endsWith('from the words that start it')
    ? linked(open)
    : linkedWhileSpeaking(await open());
}

describe.each(STARTS)('[T15] two sentences begun before $start', ({ start, open }) => {
  it.each(FIRST_AT)(
    '[T15][F01] the words of the first come %i ms after it and those of the second 50 ms later: the model is given neither, and the caller is asked once for each',
    async (firstAt) => {
      const call = await begunBefore(open, start);
      await expectBothKeptOut(call, { firstAt, secondAt: firstAt + 50 });
    },
  );

  it('[T15][F01] the words of the first come 2,500 ms after it: those of the second, 50 ms later, are used', async () => {
    const call = await begunBefore(open, start);
    await call.expectNotUsed({ text: SENTENCE, wordsAt: HANDED_OVER_MS, openingMayWait: true });
    await call.expectUsed({
      text: SECOND_SENTENCE,
      wordsAt: HANDED_OVER_MS + 50,
      openingMayWait: true,
    });
  });

  it.each(REPORTS.flatMap((sign) => FIRST_AT.map((firstAt) => ({ sign, firstAt }))))(
    '[T15][F01] the second is reported anew by $sign after the words of the first, which came $firstAt ms after it: it is not used, soon after or late enough for its words',
    async ({ sign, firstAt }) => {
      for (const [reportAfter, wordsAt] of [
        [50, firstAt + 600],
        [400, firstAt + 1_000],
        [400, SECOND_COUNTS_MS + 100],
        [HANDED_OVER_MS - 1, SECOND_COUNTS_MS + 100],
      ] as const) {
        const call = await begunBefore(open, start);
        await call.expectNotUsed({ text: SENTENCE, wordsAt: firstAt, openingMayWait: true });
        await call.expectNotUsed({
          text: SECOND_SENTENCE,
          wordsAt,
          signs: [{ sign, at: firstAt + reportAfter }],
          openingMayWait: true,
        });
        expectModelNeverAsked(call.world);
      }
    },
  );

  it.each(REPORTS)(
    '[T15][F01] a report by %s 2,500 ms after the words of the first shows that the next words are new',
    async (sign) => {
      const call = await begunBefore(open, start);
      await call.expectNotUsed({ text: SENTENCE, wordsAt: 2_000, openingMayWait: true });
      await call.expectUsed({
        text: SECOND_SENTENCE,
        wordsAt: SECOND_COUNTS_MS,
        signs: [{ sign, at: 2_000 + HANDED_OVER_MS }],
      });
    },
  );
});

describe.each(STARTS.flatMap((way) => REPORTS.map((sign) => ({ ...way, sign }))))(
  '[T15] a report by $sign after $start',
  ({ open, sign, reportsFromMs }) => {
    it('[T15][F01] of a second sound 400 ms after it, or a late report of the first, while a sentence begun before it is still to come: its words are not used', async () => {
      for (const [at, wordsAt] of [
        [400, 500],
        [400, 1_000],
        [400, SENTENCE_COUNTS_MS - 1],
        [900, 1_400],
        [2_500, 3_000],
        [3_000, 3_500],
      ] as const) {
        const call = await linked(open);
        await call.expectNotUsed({
          text: SENTENCE,
          wordsAt,
          signs: [{ sign, at }],
          openingMayWait: true,
        });
        expectModelNeverAsked(call.world);
      }
    });

    it.each([
      { text: 'hello marmalade', words: 2 },
      { text: TOTAL_QUESTION, words: 4 },
      { text: LONG_QUESTION, words: 14 },
    ])(
      '[T15][F01] "$text": not used 1 ms before 2,500 ms and 600 ms for each of its $words words, and used then',
      async ({ text, words }) => {
        const signs = [{ sign, at: Math.max(reportsFromMs, GUARD_MS) }];
        const wordsAt = countsFromMs(words);
        const soon = await linked(open);
        await soon.expectNotUsed({ text, signs, wordsAt: wordsAt - 1 });
        await (await linked(open)).expectUsed({ text, signs, wordsAt });
      },
    );

    it('[T15][F01] the caller hears the first line out and then asks a long question: it is used, and the model gets it', async () => {
      const call = await linked(open);
      await call.caller.hearEverythingOut();
      const heardAt = call.now();
      await call.expectUsed({
        text: LONG_QUESTION,
        wordsAt: Math.max(LONG_QUESTION_COUNTS_MS, heardAt + 5_500),
        signs: [{ sign, at: heardAt + 500 }],
      });
      await call.expectSilence({ askedAgain: 0 });
    });
  },
);

describe('[T15] a caller who starts the demo by the words "the demo"', () => {
  const byWords = STARTS.filter(({ start }) => start.endsWith('from the words that start it'));

  it.each(REPORTS)(
    '[T15][F06] and speaks over the first line within 2,500 ms, as %s reports, is asked once more, however late the words come; then the question is answered',
    async (sign) => {
      expect(byWords).toHaveLength(1);
      for (const { open } of byWords) {
        const call = await linked(open);
        await call.expectNotUsed({
          text: TOTAL_QUESTION,
          wordsAt: countsFromMs(4) + 200,
          signs: [{ sign, at: HANDED_OVER_MS - 1 }],
          openingMayWait: true,
        });
        await call.expectNextAnswered();
        await call.expectSilence({ askedAgain: 1 });
      }
    },
  );
});

/** What a prompt that is not final can say of the turn: the three known words, others and nothing. */
const TURN_STATES = ['start', 'interim', 'end', 'finished', undefined] as const;

/** Words that are not final, one prompt for each state of the turn. */
async function sendUnfinished(
  { world, caller }: Pick<BeforeLink, 'world' | 'caller'>,
  text: string,
): Promise<string[]> {
  for (const turnState of TURN_STATES) {
    caller.relay.sendFrame(
      turnPrompt(text, { last: false, ...(turnState === undefined ? {} : { turnState }) }),
    );
    await world.settle();
  }
  await world.pass(200);
  return caller.heard();
}

describe('[T15] words that are not final, whatever they say of the turn', () => {
  it('[T15][F01] a code, a yes to the lane and a question in the wait: nothing is checked, answered, asked of the model or logged', async () => {
    const { world } = await openShop();
    const cashier = await world.openLane();
    const caller = await world.dial(NUMBER_A);
    await caller.hearEverythingOut();
    await sendWords(world, caller, 'code');
    await caller.hearEverythingOut();
    caller.heard();
    expect(await cashier.issueCode()).toEqual(APPLIED);
    const code = inWords(cashier.code());
    const waiting = JSON.stringify(cashier.pairing());
    expect(await sendUnfinished({ world, caller }, code)).toEqual([]);
    expect(JSON.stringify(cashier.pairing()), 'no code was checked').toBe(waiting);
    expectNotLogged(world, code);

    // The code itself still works: the unfinished one was no attempt.
    expectFirstLaneQuestion(await caller.say(code), cashier.lane);
    await caller.hearEverythingOut();
    const asked = JSON.stringify(cashier.pairing());
    expect(await sendUnfinished({ world, caller }, 'Yes.')).toEqual([]);
    expect(JSON.stringify(cashier.pairing()), 'nobody waits to be accepted').toBe(asked);
    expect(world.services.pairing.linkOf(caller.handle) ?? null, 'no link').toBeNull();
    // The yes itself does count, so the check can tell.
    expect(await caller.say('Yes.')).toEqual([WAITING_FOR_CASHIER]);
    expect(JSON.stringify(cashier.pairing()), 'the caller waits').not.toBe(asked);
    expectModelNeverAsked(world);
  });

  it('[T15][F06] "the demo" at the welcome starts none, and "I\'m finished" or a question in a demo is not taken up', async () => {
    const shop = await openShop();
    const { world } = shop;
    const caller = await world.dial(NUMBER_A);
    await caller.hearEverythingOut();
    const lines = caller.lines().length;
    expect(await sendUnfinished({ world, caller }, 'the demo')).toEqual([]);
    expect(caller.lines(), 'no demo began').toHaveLength(lines);
    await caller.press('1');
    await caller.hearEverythingOut();
    caller.heard();
    expect(await sendUnfinished({ world, caller }, "I'm finished")).toEqual([]);
    expect(shop.demoOf(caller).bill()?.state).toBe('SCANNING');
    expect(await sendUnfinished({ world, caller }, SENTENCE)).toEqual([]);
    expectModelNeverAsked(world);
    expectNotLogged(world, SENTENCE);
  });

  it.each(
    TRACKERS.flatMap((tracker) =>
      (['draft', 'withdrawal'] as const).map((kind) => ({ tracker, kind })),
    ),
  )(
    '[T15][T06] a yes and a no to a waiting $kind, with the $tracker tracker: nothing is sent, withdrawn or cancelled',
    async ({ tracker, kind }) => {
      for (const text of ['Yes.', 'Send it.', 'No.']) {
        const call = await atTheMoment(tracker, kind);
        const { world, party } = call;
        await world.pass(3_200);
        const said = await sendUnfinished({ world, caller: party.caller }, text);
        expect(said, text).toEqual([]);
        expect(said).not.toContain(SENDING);
        expectNothingDone(call, text);
        expect(party.caller.lines().join(' ')).not.toMatch(/cancelled/);
      }
    },
  );
});
