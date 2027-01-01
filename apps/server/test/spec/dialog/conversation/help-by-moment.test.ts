import { describe, expect, it } from 'vitest';

import {
  ASK_FOR_ONE,
  DRAFTS,
  HELP_WITH_YES,
  QuestionCall,
  REFUSED,
  TOTAL_QUESTION,
  WITHDRAWALS,
  answerWith,
  asking,
  askingInVain,
  titledSettings,
  type Mode,
  type Setting,
} from '../draft/spoken-consent-support.js';

/*
 * Help asked for in speech says what the caller can say at that moment (docs/FEATURES.md, sections
 * 6.2 and 6.8; docs/TEST_PLAN.md, T06 and T12), and the moment can pass before it is said.
 *
 * - Asked for with nothing waiting, it is dropped when the keypad menu opens, or a request or an offer
 *   to withdraw comes to wait, before it goes out: none of what it offers would be true.
 * - While a request waits and the bill cannot be checked, the request cannot be read, no yes can count
 *   and no question about the bill gets a fact. So help offers the no alone.
 */

/** How long the model takes over words that it reads as a wish for help. */
const MODEL_MS = 500;
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const OFFER =
  'Do you want to withdraw your request for instant coffee? Please say yes to withdraw it, or no to keep it.';
/** Every line of help asked for in speech ends so, whatever the state of the bill. */
const HELP_LINE = /To hear the keys, say, which keys\.$/;

const HELP: Readonly<Record<Mode | 'requestOpen', string>> = {
  staffed:
    'You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask the cashier for a change, for example, remove the bread. To hear less, say, only totals, or, stop reading. To hear the keys, say, which keys.',
  solo: "You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask the cashier for a change, for example, remove the bread. When you are done, say, I'm finished. To hear the keys, say, which keys.",
  requestOpen:
    'You can ask about any item, for example, how much is the rice, or say, read the whole bill. You can also ask how your request stands. To hear less, say, only totals, or, stop reading. To hear the keys, say, which keys.',
};

/** Help is ready to be said, and these keys come in the same instant, before it goes out. */
interface Asked {
  readonly title: string;
  readonly words: string;
  readonly withKeys: (call: QuestionCall, keys: string) => Promise<void>;
}

const FROM_THE_LIST: Asked = {
  title: 'from the closed list',
  words: 'What can I say?',
  withKeys: async (call, keys) => {
    await call.speaksUpToWords();
    await call.together(
      ['promptFinal', { text: FROM_THE_LIST.words }],
      ...[...keys].map((digit) => ['dtmf', { digit }] as const),
    );
  },
};
const FROM_THE_MODEL: Asked = {
  title: 'as the model reads it',
  words: 'I am a bit lost here, what now?',
  withKeys: async (call, keys) => {
    call.reply(FROM_THE_MODEL.words, answerWith({ kind: 'help' }, MODEL_MS));
    await call.speak(FROM_THE_MODEL.words);
    expect(call.heard(), 'the model is still at it').toEqual([]);
    for (const digit of keys) call.later(MODEL_MS, 'dtmf', { digit });
    await call.pass(MODEL_MS);
  },
};
const WAYS = [FROM_THE_LIST, FROM_THE_MODEL].map((way) => [way.title, way] as const);

/**
 * With a tracker that never says that a line has finished, a solo demo goes by the longer time that
 * its lines are estimated to take. So long after the bill was heard, the reading is over by that time
 * too, and the simulated cashier, asked for the next item, has answered that none is left.
 */
const ALL_SCANNED_MS = 60_000;

const MODES = (['staffed', 'solo'] as const).flatMap((mode) =>
  (['event', 'scripted', 'fail-closed'] as const).map((tracker) => [mode, tracker] as const),
);

describe.each(MODES)(
  '[T12][F08] help on a %s call, %s tracker, nothing waiting',
  (mode, tracker) => {
    async function onCall(): Promise<QuestionCall> {
      const call = new QuestionCall({ kind: 'draft', mode, tracker });
      await call.linked();
      if (mode === 'solo' && tracker === 'fail-closed') await call.pass(ALL_SCANNED_MS);
      call.heard();
      return call;
    }

    /** The offer to withdraw the open request was refused, so nothing waits. */
    async function withRequestOpen(): Promise<QuestionCall> {
      const call = await asking({ kind: 'withdrawal', mode, tracker });
      await call.press('2');
      await call.hearOut();
      call.heard();
      return call;
    }

    describe.each(WAYS)('[T12][F08] asked for %s', (_title, { withKeys }) => {
      it('[T12][F08] it is said once when nothing else comes, and before the answer to a key that opens nothing', async () => {
        const alone = await onCall();
        await withKeys(alone, '');
        await alone.silence(3_000);
        expect(alone.heard()).toEqual([HELP[mode]]);

        const withKey = await onCall();
        await withKeys(withKey, '3');
        await withKey.silence(3_000);
        expect(withKey.heard()).toEqual([HELP[mode], TOTAL]);

        const open = await withRequestOpen();
        await withKeys(open, '');
        await open.pass(100);
        expect(open.heard()).toEqual([HELP.requestOpen]);
      });

      it('[T12][F08] it is dropped when the hash key opens the menu before it goes out, also when the menu is left at once', async () => {
        for (const keys of ['#', '#0']) {
          const call = await onCall();
          await withKeys(call, keys);
          await call.silence(5_000);
          const said = call.heard();
          expect(said.length, keys).toBeGreaterThan(0);
          expect(said.filter((line) => HELP_LINE.test(line))).toEqual([]);
          if (keys === '#') expect(said.join(' ')).toMatch(/^Keypad menu\./);
        }
      });

      it('[T12][F06] it is dropped when 6 brings the offer to withdraw before it goes out', async () => {
        const call = await withRequestOpen();
        await withKeys(call, '6');
        await call.pass(100);
        const said = call.heard();
        expect(said.at(-1)).toBe(OFFER);
        expect(said.filter((line) => HELP_LINE.test(line))).toEqual([]);
        expect([call.withdrawn()], 'nothing withdrawn').toEqual([0]);
      });
    });

    it('[T12][F05] it is dropped when a request comes to wait before it goes out', async () => {
      const call = await onCall();
      await call.speaksUpToWords();
      await call.together(
        ['promptFinal', { text: FROM_THE_LIST.words }],
        ['promptFinal', { text: ASK_FOR_ONE }],
      );
      await call.pass(100);
      expect(call.heard()).toEqual([call.question]);
      expect(call.gate(), 'the request waits').toBe('reading');
      expect(call.sent()).toBe(0);

      // It is the request that drops it, not any other words.
      const other = await onCall();
      await other.speaksUpToWords();
      await other.together(
        ['promptFinal', { text: FROM_THE_LIST.words }],
        ['promptFinal', { text: TOTAL_QUESTION }],
      );
      await other.pass(100);
      expect(other.heard()).toEqual([HELP[mode], TOTAL]);
    });
  },
);

/* ------------------------------------------------------------------------------------------ *
 * The bill cannot be checked
 * ------------------------------------------------------------------------------------------ */

const HELP_WITHHELD = 'You can say no to cancel your request. To hear the keys, say, which keys.';
/** The line in place of the question, after words that were understood. */
const IN_PLACE_OF_QUESTION =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';

const REASONS = ['stale', 'gap'] as const;
const CANNOT_TELL: readonly Setting[] = (['staffed', 'solo'] as const).map((mode) => ({
  kind: 'draft',
  mode,
  tracker: 'fail-closed',
}));

/** The question was heard, and then the bill could no longer be checked. */
async function withheld(setting: Setting, reason: (typeof REASONS)[number]) {
  const call = await asking(setting);
  await call.hearOut();
  await call.pass(500);
  call.fakes.register.setAvailability(reason);
  await call.pass(500);
  await call.hearOut();
  call.heard();
  return call;
}

/** What the call says to a wish for help, up to and with what comes right after it. */
async function helpTo(call: QuestionCall, { words }: Asked): Promise<string[]> {
  call.reply(words, answerWith({ kind: 'help' }));
  await call.answer(words);
  await call.pass(1_500);
  return call.heard();
}

describe.each(titledSettings([...DRAFTS, ...CANNOT_TELL]))(
  '[T06][T13] %s, and the bill cannot be checked',
  (_title, setting) => {
    describe.each(WAYS)('[T06][T13] help %s', (_way, asked) => {
      it.each(REASONS)(
        '[T06][T13][F08] (%s) it offers the no alone, and the line in place of the question follows; a yes, a 1 and a long silence send nothing',
        async (reason) => {
          const call = await withheld(setting, reason);
          expect(await helpTo(call, asked)).toEqual([HELP_WITHHELD, IN_PLACE_OF_QUESTION]);
          await call.hearOut();
          await call.answer('Yes.');
          call.expectNothing('a yes');
          await call.hearOut();
          await call.press('1');
          call.expectNothing('a 1');
          await call.silence(60_000);
          call.expectNothing('a long silence');
          expect(call.lines().filter((line) => line === HELP_WITHHELD)).toHaveLength(1);
        },
      );

      it('[T06][T13][F08] the no that it names cancels the request', async () => {
        const call = await withheld(setting, 'stale');
        expect((await helpTo(call, asked))[0]).toBe(HELP_WITHHELD);
        await call.hearOut();
        await call.speak('No.');
        expect(call.heard()).toEqual([REFUSED.draft]);
        expect(call.gate()).toBe('none');
        call.expectNothing();
      });

      it('[T06][T13][F08] once the bill can be checked again it offers yes and no, and the question follows', async () => {
        const call = await withheld(setting, 'stale');
        expect((await helpTo(call, asked))[0]).toBe(HELP_WITHHELD);
        await call.hearOut();
        call.fakes.register.setAvailability(null);
        await call.pass(500);
        await call.hearOut();
        call.heard();
        expect(await helpTo(call, asked)).toEqual([HELP_WITH_YES, call.question]);
        call.expectNothing();
      });
    });
  },
);

describe.each(titledSettings(CANNOT_TELL))(
  '[T06][T13] %s that has said that it still cannot tell, and the bill cannot be checked',
  (_title, setting) => {
    it.each(WAYS)(
      '[T06][T13][F08] help %s offers the no alone, and nothing follows it',
      async (_way, asked) => {
        const call = await askingInVain(setting);
        await call.hearOut();
        call.fakes.register.setAvailability('stale');
        await call.pass(500);
        await call.hearOut();
        call.heard();
        expect(await helpTo(call, asked)).toEqual([HELP_WITHHELD]);
        call.expectNothing();
      },
    );
  },
);

describe.each(titledSettings(WITHDRAWALS))(
  '[T06][T13] %s, and the bill cannot be checked',
  (_title, setting) => {
    it.each(WAYS)(
      '[T06][T13][F06] help %s is as ever, since the offer is read without the bill: yes and no, then the offer, and one yes to it counts once',
      async (_way, asked) => {
        const call = await withheld(setting, 'stale');
        const said = await helpTo(call, asked);
        expect(said).toHaveLength(2);
        expect(said[0]).toBe(HELP_WITH_YES);
        expect(said[1]).toMatch(/^Do you want to withdraw your request\b/);
        await call.untilArmed();
        call.expectNothing('help');
        await call.answer('Yes.');
        await call.silence(2_000);
        call.expectOnce();
      },
    );
  },
);
