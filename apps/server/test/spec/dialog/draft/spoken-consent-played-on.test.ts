import { describe, expect, it } from 'vitest';

import {
  SPEECH_SPACING_MS,
  sentencesOf,
} from '../../../../../../tests/support/mock-relay-caller/speech.js';
import {
  CANNOT_CONFIRM,
  GUARD_MS,
  SAY_YES_OR_NO,
  SETTINGS,
  TIME_IS_UP,
  asking,
  titledSettings,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * A 1 early in a reading that the platform plays on to its end (docs/FEATURES.md, section 6.5;
 * docs/TEST_PLAN.md, T06), with the tracker that judges the platform's events. It never takes speech
 * with a key in it for heard to its end, however late that end is reported. So the call says at once
 * that it could not confirm the end, and reads the question again. Only the end of that new reading
 * lets an answer count.
 */

/** The first reading goes on for so long after the key, before its first sentence is reported. */
const PLAYS_ON_MS = 9_000;

/** The platform plays these lines in one go and reports their end. With a key as they begin, if any. */
async function play(call: QuestionCall, lines: readonly string[], key?: string): Promise<void> {
  await call.frame('callSpeaking', { state: 'on' });
  if (key !== undefined) {
    await call.press(key);
    await call.pass(PLAYS_ON_MS);
  }
  for (const text of lines.flatMap(sentencesOf)) {
    await call.pass(SPEECH_SPACING_MS.sentence);
    await call.frame('speechPlayed', { text });
  }
  await call.frame('callSpeaking', { state: 'off' });
}

/** The first reading was played on over the 1 to its end, and the new one has not begun. */
async function playedOn(setting: Setting): Promise<QuestionCall> {
  const call = await asking(setting);
  await play(call, call.player.unheard(), '1');
  expect(call.heard(), 'said once, at the key').toEqual([
    CANNOT_CONFIRM[setting.kind],
    call.question,
  ]);
  await call.pass(GUARD_MS);
  expect(call.gate(), 'the late end of the first reading lets nothing count').toBe('reading');
  call.expectNothing();
  return call;
}

describe.each(titledSettings(SETTINGS.filter(({ tracker }) => tracker === 'event')))(
  '[T06] %s: a 1 early in a reading that is played on',
  (_title, setting) => {
    it('[T06] does nothing, and one clear yes after the new reading does it once', async () => {
      const call = await playedOn(setting);
      await play(call, [CANNOT_CONFIRM[setting.kind], call.question]);
      await call.pass(GUARD_MS);
      expect(call.gate()).toBe('armed');
      call.expectNothing('hearing the new reading');
      expect(call.heard()).toEqual([]);
      await call.answer('Yes.');
      await call.pass(2_000);
      call.expectOnce();
    });

    it('[T06] a yes before the new reading does nothing', async () => {
      const call = await playedOn(setting);
      await call.answer('Yes.');
      await call.pass(2_000);
      call.expectNothing();
    });

    it('[T06] without a sign of the caller the question comes no more after the new reading: "Please say yes or no." once, and then the time is up', async () => {
      const call = await playedOn(setting);
      await play(call, [CANNOT_CONFIRM[setting.kind], call.question]);
      await call.pass(7_000);
      expect(call.heard()).toEqual([SAY_YES_OR_NO]);
      await play(call, [SAY_YES_OR_NO]);
      await call.pass(45_000);
      expect(call.heard()).toEqual([TIME_IS_UP[setting.kind]]);
      expect(call.gate()).toBe('none');
      call.expectNothing();
    });
  },
);
