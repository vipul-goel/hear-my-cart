import { describe, expect, it } from 'vitest';

import {
  NAMES_A_KEY,
  REFUSED,
  SAY_YES_OR_NO,
  TOTAL_QUESTION,
  asking,
  titledSettings,
  type QuestionCall,
  type Setting,
} from '../draft/spoken-consent-support.js';

/*
 * The line in place of a request that cannot be read back, because the bill cannot be checked
 * (docs/FEATURES.md, sections 6.5 and 6.8; docs/TEST_PLAN.md, T06, T12 and T13). It gives the caller
 * two things to say, "repeat" and "no", and both do what it says, without the model. It names the keys
 * beside them in three cases only: the caller asked which keys there are, for the second time in a row
 * an answer came to nothing, or a key was pressed that did nothing. While speech is paused it names
 * the keys alone.
 *
 * All of it holds with every playback tracker, also with the one that never knows whether a line has
 * finished.
 */

const NOT_READ =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent.';
const WORDS = `${NOT_READ} Say repeat to try again, or say no to cancel it.`;
const WORDS_AND_KEYS = `${NOT_READ} Say repeat or press 7 to try again, or say no or press 2 to cancel it.`;
const KEYS_ALONE = `${NOT_READ} Press 7 to try again, or 2 to cancel it.`;

const CANNOT_HELP = "I can't help with that.";
const CANNOT_CHECK = 'I cannot check the bill right now.';

const REASONS = ['stale', 'gap'] as const;
type Reason = (typeof REASONS)[number];

const DRAFTS: readonly Setting[] = (['staffed', 'solo'] as const).flatMap((mode) =>
  (['event', 'scripted', 'fail-closed'] as const).map((tracker) => ({
    kind: 'draft' as const,
    mode,
    tracker,
  })),
);

/** The bill can no longer be checked. What the call says of that by itself is heard out. */
async function lose(call: QuestionCall, reason: Reason): Promise<void> {
  call.fakes.register.setAvailability(reason);
  await call.pass(500);
  await call.hearOut();
  call.heard();
}

/** The request was read back and heard, and then the bill could no longer be checked. */
async function lost(setting: Setting, reason: Reason = 'stale'): Promise<QuestionCall> {
  const call = await asking(setting);
  await call.hearOut();
  await call.pass(500);
  await lose(call, reason);
  return call;
}

/**
 * Where the call cannot tell that the last line was over, "repeat" may have cut it off, and what it
 * asks for waits until the caller has been quiet for a moment.
 */
async function says(call: QuestionCall, words: string): Promise<string[]> {
  await call.hearOut();
  call.heard();
  await call.answer(words);
  await call.pass(0);
  if (call.player.unheard().length === 0) await call.pass(2_000);
  return call.heard();
}

async function presses(call: QuestionCall, key: string): Promise<string[]> {
  await call.hearOut();
  await call.pass(1_000);
  call.heard();
  await call.press(key);
  await call.pass(1_500);
  return call.heard();
}

describe('[T12] the line in place of a request that cannot be read', () => {
  it('[T12] in its first form it names no key', () => {
    expect(WORDS).not.toMatch(NAMES_A_KEY);
  });
});

describe.each(titledSettings(DRAFTS))(
  '[T06][T12][T13] %s, and the bill cannot be checked',
  (_title, setting) => {
    it.each(REASONS)(
      '[T06][T12][T13] (%s) the line gives the words alone: after an answer, after "repeat" and after 7',
      async (reason) => {
        const call = await lost(setting, reason);
        expect(await says(call, TOTAL_QUESTION)).toEqual([CANNOT_CHECK, WORDS]);
        expect(await says(call, 'Repeat.')).toEqual([WORDS]);
        expect(await presses(call, '7')).toEqual([WORDS]);
        call.expectNothing();
      },
    );

    it.each(REASONS)(
      '[T06][T13] (%s) "repeat" tries again and "no" cancels, as the line says, and the model is asked nothing',
      async (reason) => {
        const call = await lost(setting, reason);
        const asked = call.asked.length;
        expect(await says(call, 'Repeat.')).toEqual([WORDS]);
        expect(await says(call, 'Repeat.'), 'once more').toEqual([WORDS]);
        expect(call.gate(), 'the request still waits').toBe('reading');
        expect(await says(call, 'No.')).toEqual([REFUSED.draft]);
        expect(call.gate(), 'nothing waits any more').toBe('none');
        expect(call.asked.length - asked, 'questions to the model').toBe(0);
        await call.press('1');
        await call.silence(5_000);
        call.expectNothing('a request that was cancelled');
      },
    );

    it('[T06][T13] once the bill can be checked again, "repeat" has the request read in full, and the model is asked nothing', async () => {
      const call = await lost(setting);
      const asked = call.asked.length;
      expect(await says(call, 'Repeat.')).toEqual([WORDS]);
      call.fakes.register.setAvailability(null);
      await call.pass(500);
      expect(await says(call, 'Repeat.')).toEqual([call.question]);
      expect(call.asked.length - asked, 'questions to the model').toBe(0);
      call.expectNothing('the reading');
      if (call.knowsNoEnd) return;
      await call.untilArmed();
      await call.answer('Yes.');
      await call.silence(2_000);
      call.expectOnce();
    });

    it('[T06][T12][T13] after "which keys" the line has the keys, for every reading that follows, also after an answer that states no fact', async () => {
      const call = await lost(setting);
      expect(await says(call, 'Repeat.')).toEqual([WORDS]);
      expect(await says(call, 'Which keys?')).toEqual([WORDS_AND_KEYS]);
      expect(await says(call, 'Repeat.')).toEqual([WORDS_AND_KEYS]);
      expect(await says(call, TOTAL_QUESTION)).toEqual([CANNOT_CHECK, WORDS_AND_KEYS]);
      expect(await presses(call, '7')).toEqual([WORDS_AND_KEYS]);
      call.expectNothing();
    });

    it('[T06][T12][T13] the second failed answer in a row brings the keys, the first does not, and an answer sets it back', async () => {
      const call = await lost(setting);
      expect(await says(call, 'Okay.'), 'the first').toEqual([CANNOT_HELP, WORDS]);
      expect(await says(call, 'Repeat.'), 'after one').toEqual([WORDS]);
      expect(await says(call, 'Okay.'), 'the second').toEqual([CANNOT_HELP, WORDS_AND_KEYS]);
      expect(await presses(call, '7'), 'after two').toEqual([WORDS_AND_KEYS]);
      expect(await says(call, TOTAL_QUESTION)).toEqual([CANNOT_CHECK, WORDS]);
      expect(await says(call, 'Okay.'), 'the first again').toEqual([CANNOT_HELP, WORDS]);
      call.expectNothing();
    });

    it('[T06][T12][T13] a failed answer from before the bill was lost counts too', async () => {
      const call = await asking(setting);
      expect(await says(call, 'Okay.')).toEqual([SAY_YES_OR_NO, call.question]);
      await call.hearOut();
      await lose(call, 'stale');
      expect(await says(call, 'Okay.')).toEqual([CANNOT_HELP, WORDS_AND_KEYS]);
      call.expectNothing();
    });

    it('[T06][T12][T13] a key that does nothing to the request brings the line with the keys, and changes nothing for the lines after it', async () => {
      const call = await lost(setting);
      expect(await says(call, 'Repeat.')).toEqual([WORDS]);
      for (const key of ['1', '5']) {
        expect(await presses(call, key), `the key ${key}`).toEqual([WORDS_AND_KEYS]);
      }
      expect(await says(call, 'Repeat.')).toEqual([WORDS]);
      expect(await presses(call, '7')).toEqual([WORDS]);
      expect(await says(call, 'Okay.'), 'keys in vain are no failed answers').toEqual([
        CANNOT_HELP,
        WORDS,
      ]);
      call.expectNothing();
    });

    it('[T06][T13] the 2 that the line with the keys names cancels the request', async () => {
      const call = await lost(setting);
      await says(call, 'Repeat.');
      expect(await presses(call, '5')).toEqual([WORDS_AND_KEYS]);
      expect(await presses(call, '2')).toEqual([REFUSED.draft]);
      expect(call.gate()).toBe('none');
      call.expectNothing();
    });

    it('[T06][T13] a yes, a 1 and a long silence after the line send nothing', async () => {
      const call = await lost(setting);
      expect(await says(call, 'Repeat.')).toEqual([WORDS]);
      await says(call, 'Yes.');
      call.expectNothing('a yes');
      await presses(call, '1');
      call.expectNothing('a 1');
      await call.silence(60_000);
      call.expectNothing('a long silence');
    });
  },
);

describe.each(titledSettings(DRAFTS.filter(({ mode }) => mode === 'staffed')))(
  '[T06][T12][T13] %s, speech paused',
  (_title, setting) => {
    it('[T06][T12][T13] the line names the keys alone, for 7 and for a key that did nothing', async () => {
      const call = await asking(setting);
      await presses(call, '2');
      await presses(call, '*');
      for (const key of ['#', '1', '2']) await presses(call, key);
      expect(call.gate(), 'a request waits').not.toBe('none');
      await lose(call, 'stale');
      // The first 7 comes after a reading. A call that cannot tell whether it was heard may say so.
      const first = await presses(call, '7');
      expect(first.slice(call.knowsNoEnd ? -1 : 0)).toEqual([KEYS_ALONE]);
      expect(await presses(call, '5')).toEqual([KEYS_ALONE]);
      expect(await presses(call, '7')).toEqual([KEYS_ALONE]);
      call.expectNothing();
    });
  },
);
