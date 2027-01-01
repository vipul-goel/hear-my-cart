import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_ON,
  keyPress,
  prompt,
} from '../playback/test-support.js';
import { SPEAKING_AT_MOST_MS } from '../types.js';
import { QUIET_MS, TRACKERS, harness, type CallHarness } from './test-support.js';

/*
 * An alert in a whole session while the platform reports that the caller speaks: it does not begin over
 * them (docs/FEATURES.md, F03, acceptance criterion 9; docs/TEST_PLAN.md, T05 and T13). The platform's
 * report that they have stopped can be lost, so the wait has an end. What the speech queue does by
 * itself is in `queue/while-the-caller-speaks.test.ts`.
 */

const ALERT = 'Two boxes of tea are on the register.';

/** What is sent in the next `ms`, and the millisecond before the last. */
function inThe(h: CallHarness, ms: number): { readonly before: string[]; readonly then: string[] } {
  h.scheduler.advanceBy(ms - 1);
  const before = h.fresh();
  h.scheduler.advanceBy(1);
  return { before, then: h.fresh() };
}

const AT_LAST = { before: [], then: [ALERT] };

describe.each(TRACKERS)('[T05][F03] with $name: an alert and a caller who speaks', ({ track }) => {
  it('[T05][F03] it waits for the report that they have stopped, and then for the quiet window', () => {
    const h = harness(track);
    h.hear(CALLER_ON);
    h.say('alert', ALERT);
    h.scheduler.advanceBy(7_000);
    expect(h.fresh()).toEqual([]);
    h.hear(CALLER_OFF);
    expect(inThe(h, QUIET_MS)).toEqual(AT_LAST);
    h.scheduler.advanceBy(60_000);
    expect(h.fresh()).toEqual([]);
  });

  it('[T05][F03] without that report it goes 10 seconds after the last sign of them, and not later', () => {
    const began = harness(track);
    began.hear(CALLER_ON);
    began.say('alert', ALERT);
    expect(inThe(began, SPEAKING_AT_MOST_MS)).toEqual(AT_LAST);

    const words = harness(track);
    words.hear(CALLER_ON);
    words.say('alert', ALERT);
    words.scheduler.advanceBy(6_000);
    words.hear(prompt('I was wondering', false));
    expect(inThe(words, SPEAKING_AT_MOST_MS)).toEqual(AT_LAST);
  });

  it('[T05][F03] their words end it as well: it goes after the answer to them, and the quiet window', () => {
    const h = harness(track);
    h.onSpeech = () => h.say('answer', 'Your current total is nine hundred rupees.');
    h.hear(CALLER_ON);
    h.say('alert', ALERT);
    h.scheduler.advanceBy(4_000);
    h.hear(prompt('what is the total'));
    h.send();
    expect(h.fresh()).toEqual(['Your current total is nine hundred rupees.']);
    expect(inThe(h, QUIET_MS)).toEqual(AT_LAST);
  });

  it('[T05][F03] one who breaks into a line and goes on speaking is waited for too', () => {
    const h = harness(track);
    h.say('answer', 'You have five units in all.');
    h.send();
    h.hear(SPEECH_ON);
    h.scheduler.advanceBy(1_000);
    expect(h.fresh()).toEqual(['You have five units in all.']);
    h.hear(CALLER_ON, INTERRUPT);
    h.say('alert', ALERT);
    h.scheduler.advanceBy(6_000);
    expect(h.fresh()).toEqual([]);
    h.hear(CALLER_OFF);
    expect(inThe(h, QUIET_MS)).toEqual(AT_LAST);
  });

  it('[T05][F03] what they ask for by key meanwhile is said at once', () => {
    const h = harness(track);
    h.onKey = () => h.say('answer', 'Your current total is nine hundred rupees.');
    h.hear(CALLER_ON);
    h.say('alert', ALERT);
    h.scheduler.advanceBy(2_000);
    h.hear(keyPress('3'));
    h.send();
    expect(h.fresh()).toEqual(['Your current total is nine hundred rupees.']);
  });

  it('[T05][F03] a safety line, and an outcome that is said for the first time, go at once', () => {
    const h = harness(track);
    h.hear(CALLER_ON);
    for (const priority of ['safety', 'outcome'] as const) {
      h.say(priority, `A line at the ${priority} priority.`);
      h.send();
      expect(h.fresh()).toEqual([`A line at the ${priority} priority.`]);
    }
  });

  it('[T13][F03] voices while speech is paused count for nothing; one who still speaks as it is resumed is waited for', () => {
    const over = harness(track);
    over.session.setPaused(true);
    over.say('alert', ALERT);
    over.hear(CALLER_ON);
    over.scheduler.advanceBy(3_000);
    over.hear(CALLER_OFF);
    over.session.setPaused(false);
    over.send();
    expect(over.fresh()).toEqual([ALERT]);

    const still = harness(track);
    still.session.setPaused(true);
    still.say('alert', ALERT);
    still.hear(CALLER_ON);
    still.scheduler.advanceBy(3_000);
    still.session.setPaused(false);
    still.scheduler.advanceBy(3_000);
    expect(still.fresh()).toEqual([]);
    still.hear(CALLER_OFF);
    expect(inThe(still, QUIET_MS)).toEqual(AT_LAST);

    const lost = harness(track);
    lost.session.setPaused(true);
    lost.say('alert', ALERT);
    lost.hear(CALLER_ON);
    lost.scheduler.advanceBy(3_000);
    lost.session.setPaused(false);
    expect(inThe(lost, SPEAKING_AT_MOST_MS)).toEqual(AT_LAST);
  });

  it('[T13][F03] a pause that begins and ends while they speak: it waits until they have stopped, or 10 seconds from the end of the pause', () => {
    const paused = (): CallHarness => {
      const h = harness(track);
      h.hear(CALLER_ON);
      h.say('alert', ALERT);
      h.scheduler.advanceBy(2_000);
      h.session.setPaused(true);
      h.scheduler.advanceBy(20_000);
      h.session.setPaused(false);
      return h;
    };
    const stops = paused();
    stops.scheduler.advanceBy(3_000);
    expect(stops.fresh()).toEqual([]);
    stops.hear(CALLER_OFF);
    expect(inThe(stops, QUIET_MS)).toEqual(AT_LAST);

    expect(inThe(paused(), SPEAKING_AT_MOST_MS)).toEqual(AT_LAST);
  });

  it('[T13][F03] they stop during that pause: it goes as speech is resumed, unless the quiet window after the last sign before the pause is not over', () => {
    for (const { pauseMs, left } of [
      { pauseMs: 5_000, left: 0 },
      { pauseMs: 400, left: QUIET_MS - 500 },
    ]) {
      const h = harness(track);
      h.hear(CALLER_ON);
      h.say('alert', ALERT);
      h.scheduler.advanceBy(100);
      h.session.setPaused(true);
      h.scheduler.advanceBy(pauseMs / 2);
      h.hear(CALLER_OFF);
      h.scheduler.advanceBy(pauseMs / 2);
      h.session.setPaused(false);
      expect(h.fresh()).toEqual([]);
      if (left === 0) {
        h.send();
        expect(h.fresh()).toEqual([ALERT]);
      } else expect(inThe(h, left)).toEqual(AT_LAST);
    }
  });
});
