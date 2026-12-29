import { describe, expect, it } from 'vitest';

import {
  SAY_YES_OR_NO,
  TIME_IS_UP,
  TOTAL_QUESTION,
  answerWith,
  armed,
  titledSettings,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * A silence while the call still owes an answer (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md,
 * T06). The question was heard, the caller asked about the bill, and a key ended that question while
 * it was with the model. No yes and no 1 counts then, so "Please say yes or no." would ask for an
 * answer that does nothing. The call reads the question itself again, and an answer to that counts.
 */

/** The model still works on the question about the bill when the key comes. */
const SLOW_MODEL_MS = 2_500;

/** The caller asked for the total and pressed 5 before the model had answered. */
async function questionEndedByKey(setting: Setting): Promise<QuestionCall> {
  const call = await armed(setting);
  call.reply(TOTAL_QUESTION, answerWith({ kind: 'query', field: 'total' }, SLOW_MODEL_MS));
  await call.answer(TOTAL_QUESTION);
  await call.pass(300);
  await call.press('5');
  expect(call.asked.filter((words) => words === TOTAL_QUESTION)).toHaveLength(1);
  expect(call.gate(), 'the question still waits').toBe('armed');
  expect(call.heard()).toEqual([]);
  return call;
}

/** The silence that follows brings the question itself, and nothing before it. */
async function questionAgain(call: QuestionCall): Promise<void> {
  await call.pass(3_500);
  expect(call.heard(), 'not at once').toEqual([]);
  await call.pass(3_000);
  expect(call.heard(), 'the question, and no invitation to answer it').toEqual([call.question]);
  call.expectNothing();
}

describe.each(titledSettings())(
  '[T06] %s: silence after a question about the bill that a key ended',
  (_title, setting) => {
    it('[T06] the question comes again by itself, and a clear yes begun after that reading does it once', async () => {
      const call = await questionEndedByKey(setting);
      const asked = call.asked.length;
      await questionAgain(call);
      await call.untilArmed();
      call.expectNothing('hearing the question again');
      await call.answer('Yes.');
      await call.silence(2_000);
      call.expectOnce();
      expect(call.asked, 'the model does not see the yes').toHaveLength(asked);
    });

    it('[T06] a fresh 1 after that reading does it once too', async () => {
      const call = await questionEndedByKey(setting);
      await questionAgain(call);
      await call.untilArmed();
      await call.press('1');
      await call.silence(2_000);
      call.expectOnce();
    });

    it('[T06] a yes over that reading does nothing', async () => {
      const call = await questionEndedByKey(setting);
      await questionAgain(call);
      await call.player.startPlaying({ pass: call.pass });
      await call.player.cutByVoice('Yes.', { pass: call.pass });
      await call.pass(0);
      call.expectNothing();
      expect(call.heard().at(-1)).toBe(call.question);
    });

    it('[T06] without the caller it is read once and no oftener: then "Please say yes or no." once, and then the time is up', async () => {
      const call = await questionEndedByKey(setting);
      await questionAgain(call);
      await call.silence(60_000);
      expect(call.heard()).toEqual([SAY_YES_OR_NO, TIME_IS_UP[setting.kind]]);
      expect(call.gate()).toBe('none');
      call.expectNothing();
    });
  },
);
