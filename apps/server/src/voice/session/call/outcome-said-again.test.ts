import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_ON,
  keyPress,
  prompt,
  type Wire,
} from '../playback/test-support.js';
import { SPEAKING_AT_MOST_MS } from '../types.js';
import { QUIET_MS, READBACK, TRACKERS, harness, type CallHarness } from './test-support.js';

/*
 * An outcome that was cut off is said again at the next pause in the conversation
 * (docs/EDGE_CASES.md, EC-SPEECH-12), and a caller who still speaks is no pause. The platform reports
 * that they have stopped; that report can be lost, so the wait for it has an end.
 */

const OUTCOME = 'Your bill now shows one packet of instant coffee.';
const CLOSING = 'Your checkout is complete. Goodbye.';

/** An outcome that the caller talks over, a second after it was sent. */
function cutOff(h: CallHarness, ...wires: readonly Wire[]): void {
  h.say('outcome', OUTCOME);
  h.send();
  h.hear(SPEECH_ON);
  h.scheduler.advanceBy(1_000);
  expect(h.fresh()).toEqual([OUTCOME]);
  h.hear(...wires);
}

/** What is sent in the next `ms`, and the millisecond before the last. */
function inThe(h: CallHarness, ms: number): { readonly before: string[]; readonly then: string[] } {
  h.scheduler.advanceBy(ms - 1);
  const before = h.fresh();
  h.scheduler.advanceBy(1);
  return { before, then: h.fresh() };
}

const AT_LAST = { before: [], then: [OUTCOME] };

describe.each(TRACKERS)('[T12] with $name: an outcome that was cut off', ({ track }) => {
  it('[T12] is not said again while the caller speaks, but once they have been quiet for a while', () => {
    const h = harness(track);
    cutOff(h, CALLER_ON, INTERRUPT);
    h.scheduler.advanceBy(6_000);
    expect(h.fresh()).toEqual([]);
    h.hear(CALLER_OFF);
    expect(inThe(h, QUIET_MS)).toEqual(AT_LAST);
    h.scheduler.advanceBy(60_000);
    expect(h.fresh()).toEqual([]);
  });

  it('[T12] waits for the words of the caller, and is said after the answer to them', () => {
    const h = harness(track);
    h.onSpeech = () => h.say('answer', 'Your current total is nine hundred rupees.');
    cutOff(h, CALLER_ON, INTERRUPT);
    h.scheduler.advanceBy(4_000);
    h.hear(CALLER_OFF, prompt('what is the total'));
    h.send();
    expect(h.fresh()).toEqual(['Your current total is nine hundred rupees.']);
    expect(inThe(h, QUIET_MS)).toEqual(AT_LAST);
  });

  it('[T12] is said again 10 seconds after the last sign of a caller whose end was not reported', () => {
    expect(SPEAKING_AT_MOST_MS).toBe(10_000);
    const h = harness(track);
    cutOff(h, CALLER_ON, INTERRUPT);
    expect(inThe(h, SPEAKING_AT_MOST_MS)).toEqual(AT_LAST);

    const longer = harness(track);
    cutOff(longer, CALLER_ON, INTERRUPT);
    longer.scheduler.advanceBy(6_000);
    longer.hear(prompt('I was wondering', false));
    expect(inThe(longer, SPEAKING_AT_MOST_MS)).toEqual(AT_LAST);
  });

  it('[T12] waits again when the caller goes on before it was said', () => {
    const h = harness(track);
    cutOff(h, CALLER_ON, INTERRUPT, CALLER_OFF);
    h.scheduler.advanceBy(QUIET_MS - 1);
    h.hear(CALLER_ON);
    h.scheduler.advanceBy(3_000);
    expect(h.fresh()).toEqual([]);
    h.hear(CALLER_OFF);
    expect(inThe(h, QUIET_MS)).toEqual(AT_LAST);
  });

  it('[T12] comes after the quiet window where nothing reports the speech of the caller', () => {
    const h = harness(track);
    cutOff(h, INTERRUPT);
    expect(inThe(h, QUIET_MS)).toEqual(AT_LAST);
  });

  it('[T12] is not waited for by anything that is said for the first time', () => {
    const h = harness(track);
    cutOff(h, CALLER_ON, INTERRUPT);
    for (const [priority, words] of [
      ['outcome', 'The cashier declined your other request.'],
      ['answer', 'You have one request waiting.'],
      ['safety', 'There is a connection problem.'],
    ] as const) {
      h.say(priority, words);
      h.send();
      expect(h.fresh()).toEqual([words]);
    }
  });

  it('[T12] still comes before an alert and a line of the reading, which wait for it', () => {
    const h = harness(track);
    cutOff(h, CALLER_ON, INTERRUPT);
    h.say('reading', 'Tea, one box, one hundred sixty rupees.');
    h.say('alert', 'Tea was scanned.');
    h.scheduler.advanceBy(6_000);
    expect(h.fresh()).toEqual([]);
    h.hear(CALLER_OFF);
    expect(inThe(h, QUIET_MS)).toEqual({
      before: [],
      then: [OUTCOME, 'Tea was scanned.', 'Tea, one box, one hundred sixty rupees.'],
    });
  });

  it('[T12] comes at once when the caller asks for a repeat, also while they speak', () => {
    const h = harness(track);
    h.onKey = (key, session) => {
      if (key === '7') session.speech.repeat();
    };
    cutOff(h, CALLER_ON, INTERRUPT);
    h.hear(keyPress('7'));
    h.send();
    expect(h.fresh()).toEqual([OUTCOME]);
  });

  it('[T12] comes before the words that end the call, also while the caller speaks', () => {
    const h = harness(track);
    cutOff(h, CALLER_ON, INTERRUPT);
    h.say('answer', CLOSING);
    h.session.end();
    h.send();
    expect(h.fresh()).toEqual([OUTCOME, CLOSING]);
  });

  it('[T12] is not held by a question that waits for its answer', () => {
    const h = harness(track);
    cutOff(h, CALLER_ON, INTERRUPT, CALLER_OFF);
    h.ask();
    h.send();
    expect(h.fresh()).toEqual([READBACK]);
    expect(inThe(h, QUIET_MS)).toEqual(AT_LAST);
  });

  it('[T12] does not wait for voices while speech is paused', () => {
    const h = harness(track);
    h.session.setPaused(true);
    cutOff(h, CALLER_ON, INTERRUPT);
    h.hear(CALLER_OFF, CALLER_ON);
    expect(inThe(h, QUIET_MS)).toEqual(AT_LAST);

    // Nor for one that had begun to speak before that.
    const before = harness(track);
    cutOff(before, CALLER_ON, INTERRUPT);
    before.scheduler.advanceBy(6_000);
    before.session.setPaused(true);
    before.send();
    expect(before.fresh()).toEqual([OUTCOME]);
  });
});

describe.each(TRACKERS)('[F03] with $name: the speech of the caller alone', ({ track }) => {
  it('[F03] holds an alert in the queue, and a line of the reading only behind one', () => {
    const h = harness(track);
    h.hear(CALLER_ON);
    h.say('reading', 'Rice, one bag, four hundred rupees.');
    h.send();
    expect(h.fresh()).toEqual(['Rice, one bag, four hundred rupees.']);
    h.say('alert', 'Tea was scanned.');
    h.say('reading', 'Tea, one box, one hundred sixty rupees.');
    h.scheduler.advanceBy(6_000);
    expect(h.fresh()).toEqual([]);
    h.hear(CALLER_OFF);
    expect(inThe(h, QUIET_MS)).toEqual({
      before: [],
      then: ['Tea was scanned.', 'Tea, one box, one hundred sixty rupees.'],
    });
  });
});
