import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  keyPress,
  prompt,
  type Wire,
} from '../playback/test-support.js';
import { TRACKERS, harness, type CallHarness } from './test-support.js';

/*
 * Whether the caller is speaking now, as the call session tells a flow that asks
 * (`InputModes.callerSpeaking`): by the platform's event about the caller's speech alone, so that the
 * reading of the bill does not begin over a long sentence (docs/FEATURES.md, F03).
 */

const speaking = (h: CallHarness): boolean | undefined => h.session.input.callerSpeaking?.();

describe.each(TRACKERS)('[F03] call session with $name: is the caller speaking', ({ track }) => {
  it('[F03] from the event that says so until the one that says that it is over, however long that takes', () => {
    const h = harness(track);
    expect(speaking(h)).toBe(false);
    h.hear(CALLER_ON);
    h.scheduler.advanceBy(60_000);
    expect(speaking(h)).toBe(true);
    h.hear(CALLER_OFF);
    expect(speaking(h)).toBe(false);
  });

  it('[F03] a final prompt ends it too, when the event of the end is lost', () => {
    const h = harness(track);
    h.hear(CALLER_ON, prompt('what is the total'));
    expect(speaking(h)).toBe(false);
  });

  it.each<readonly [string, Wire]>([
    ['a partial prompt', prompt('what is', false)],
    ['an interrupt', INTERRUPT],
    ['a key', keyPress('7')],
    ['a platform error', PLATFORM_ERROR],
  ])('[F03] %s changes nothing of it', (_, wire) => {
    const h = harness(track);
    h.hear(wire);
    expect(speaking(h), 'no sign that the caller speaks').toBe(false);
    h.hear(CALLER_ON, wire);
    expect(speaking(h), 'nor that the caller is done').toBe(true);
  });

  it('[F03] the same while speech is paused', () => {
    const h = harness(track);
    h.session.setPaused(true);
    h.hear(CALLER_ON);
    expect(speaking(h)).toBe(true);
    h.hear(prompt('to a neighbour', false), CALLER_OFF);
    expect(speaking(h)).toBe(false);
  });
});
