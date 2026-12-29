import { REDACTION_MARKER } from '@hear-my-cart/server/ai';
import { describe, expect, it } from 'vitest';

import { expectModelNeverAsked } from './spoken-support.js';
import {
  REPORTS,
  SAY_AGAIN,
  SIGN_NAMES,
  STARTS,
  expectNotLogged,
  inWait,
  linked,
} from './start-of-speech-support.js';

/*
 * A sentence with a number in it, begun before the link, whose words come after it (docs/TEST_PLAN.md,
 * T15; docs/FEATURES.md, F01 and section 8). A number is written shorter than it is said: "It is one
 * hundred and twenty one" is handed over as "It is 121". So each digit counts as two words, and words
 * with a number come late enough only 1,200 ms later for each digit. The platform can report the
 * beginning late, so that the sentence looks as if it was begun after the link. All times count from
 * the link and are written out here.
 */

/** Said as "It is one hundred and twenty one". Two words and three digits: eight words. */
const NUMBER = 'It is 121';
const NUMBER_COUNTS_MS = 7_300;
/** The code said once more, as two numbers, and heard as six digits: twelve words. */
const CODE = '482156';
const CODE_COUNTS_MS = 9_700;
/** When the platform reports the beginning of what was begun 300 ms before the link. */
const REPORTED_AT = 800;

const reports = REPORTS.map((sign) => [SIGN_NAMES[sign], sign] as const);

describe.each(STARTS.map(({ start, ...rest }) => [start, rest] as const))(
  '[T15] a sentence with a number, on %s',
  (_start, { open, reportsFromMs }) => {
    it.each(reports)(
      '[T15][F01] begun 300 ms before the link, its start reported 800 ms after it by %s, and handed over as "It is 121" 5,600 ms after it: the model is given nothing, and the caller is asked to say it again',
      async (_name, sign) => {
        const call = await linked(open);
        const signs = [{ sign, at: REPORTED_AT }];
        await call.expectNotUsed({ text: NUMBER, wordsAt: 5_600, signs });
        expect(call.caller.lines().at(-1)).toBe(SAY_AGAIN);
        expectModelNeverAsked(call.world);
        await call.expectNextAnswered();
        await call.expectSilence({ askedAgain: 1 });
        expectNotLogged(call.world, NUMBER);
      },
    );

    it.each(reports)(
      '[T15][F01] its start reported in time by %s: "It is 121" is not used 7,299 ms after the link, and is used 7,300 ms after it',
      async (_name, sign) => {
        const signs = [{ sign, at: Math.max(REPORTED_AT, reportsFromMs) }];
        const soon = await linked(open);
        await soon.expectNotUsed({ text: NUMBER, wordsAt: NUMBER_COUNTS_MS - 1, signs });
        expectModelNeverAsked(soon.world);

        const late = await linked(open);
        await late.expectUsed({ text: NUMBER, wordsAt: NUMBER_COUNTS_MS, signs });
        await late.expectSilence({ askedAgain: 0 });
      },
    );
  },
);

describe('[T15] the code said once more as two numbers just before the cashier accepts', () => {
  it.each(reports)(
    '[T15][T01][F01] its start reported 800 ms after the accept by %s, and heard as "482156": before 9,700 ms it is not used, and the model is given nothing',
    async (_name, sign) => {
      // Six words would count from 6,100 ms on.
      for (const wordsAt of [5_600, 6_100, 8_000, CODE_COUNTS_MS - 1]) {
        const call = await (await inWait()).link();
        const signs = [{ sign, at: REPORTED_AT }];
        await call.expectNotUsed({ text: CODE, wordsAt, signs });
        expectModelNeverAsked(call.world);
        await call.expectNextAnswered();
        expectNotLogged(call.world, CODE);
      }
    },
  );

  it.each(reports)(
    '[T15][T01][F01] its start reported 800 ms after the accept by %s, and heard as "482156" 9,700 ms after it: it is taken as new, and the model is given none of the digits',
    async (_name, sign) => {
      const call = await (await inWait()).link();
      const signs = [{ sign, at: REPORTED_AT }];
      const said = { text: CODE, wordsAt: CODE_COUNTS_MS, signs };
      await call.expectUsedWithoutDigits(said, REDACTION_MARKER);
      expectNotLogged(call.world, CODE);
    },
  );
});
