import { VersionSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  keyPress,
  piece,
  prompt,
} from '../playback/test-support.js';
import {
  GUARD_MS,
  LAST_PIECE,
  PLAYED,
  QUIET_MS,
  READBACK,
  TRACKERS,
  WELL_AFTER_MS,
  eventTracker,
  harness,
  questionEnds,
  restMs,
  type CallHarness,
} from './test-support.js';

/*
 * The reading of the bill and the consent gate of the real session: nothing of the reading is sent
 * between a question and its yes, however the confirmation came to be pending, whatever happens at
 * the same moment, and however it ends (docs/TEST_PLAN.md, T05 and T06).
 */

const TEA = 'Tea, one hundred sixty rupees.';

/** Everything sent since this was asked last, the time moved on by this much first. */
function after(h: CallHarness, ms: number): string[] {
  h.scheduler.advanceBy(ms);
  return h.fresh();
}

describe.each(TRACKERS)('[F05][T06] $name: the reading while a question waits', ({ track }) => {
  it('[F05][T06] a line queued before the question, in the same moment, waits as long as the question does', () => {
    const h = harness(track);
    h.say('reading', TEA);
    h.ask();
    expect(after(h, 0)).toEqual([READBACK]);
    expect(after(h, 44_000)).not.toContain(TEA);
  });

  it('[F05][T06] a line queued at any time while the question waits is not sent, and neither is an alert, while an answer and an outcome are; once the question is over each of the two comes once', () => {
    const h = harness(track);
    h.asking();
    h.say('reading', TEA);
    h.say('answer', 'An answer.');
    h.say('alert', 'Milk was scanned.');
    h.scheduler.advanceBy(5_000);
    h.say('outcome', 'An outcome.');
    const sent = after(h, 5_000);
    expect(sent).toEqual(expect.arrayContaining(['An answer.', 'An outcome.']));
    expect(sent).not.toContain('Milk was scanned.');
    expect(sent).not.toContain(TEA);
    expect(h.session.gate.pending()).not.toBeNull();
    h.session.gate.end('cancelled');
    expect(after(h, 60_000)).toEqual(['Milk was scanned.', TEA]);
  });

  it('[F05][T06] an interrupted readback, words that are no answer, a platform error and a repeat, all with the question open: nothing of the reading', () => {
    const h = harness(track);
    h.asking();
    h.say('reading', TEA);
    const sent: string[] = [];
    h.hear(CALLER_ON, INTERRUPT);
    sent.push(...after(h, QUIET_MS + 100));
    h.hear(prompt('how much is that'));
    sent.push(...after(h, QUIET_MS + 100));
    h.hear(PLATFORM_ERROR);
    sent.push(...after(h, QUIET_MS + 100));
    h.session.speech.repeat();
    sent.push(...after(h, QUIET_MS + 100));
    expect(h.session.gate.pending(), 'still open').not.toBeNull();
    expect(sent).not.toContain(TEA);
    expect(sent.length).toBeGreaterThan(0);
  });

  it.each(['cancelled', 'paused', 'replaced', 'targetChanged', 'laneReset'] as const)(
    '[F05][T06] the question ends as %s: the line goes then, behind what the flow says for it',
    (reason) => {
      const h = harness(track);
      h.asking();
      h.say('reading', TEA);
      h.session.gate.end(reason);
      h.say('answer', 'What the flow says.');
      expect(after(h, QUIET_MS)).toEqual(['What the flow says.', TEA]);
    },
  );

  it('[F05][T06] a no, spoken or by key, and the end of its time: each lets the line go', () => {
    for (const end of [
      (h: CallHarness) => {
        h.hear(prompt('no'));
      },
      (h: CallHarness) => {
        h.hear(keyPress('2'));
      },
      (h: CallHarness) => {
        h.scheduler.advanceBy(60_000);
      },
    ]) {
      const h = harness(track);
      h.asking();
      h.say('reading', TEA);
      end(h);
      expect(h.session.gate.pending()).toBeNull();
      expect(after(h, QUIET_MS)).toContain(TEA);
    }
  });

  it('[F05][T06] a new question in the moment in which the first one ends keeps the line back', () => {
    const h = harness(track);
    h.asking();
    h.say('reading', TEA);
    h.session.gate.end('replaced');
    h.ask({
      targetVersion: VersionSchema.parse(6),
      currentTargetVersion: () => VersionSchema.parse(6),
    });
    expect(after(h, 10_000)).not.toContain(TEA);
    expect(h.session.gate.pending()).not.toBeNull();
  });

  it('[F05][T06] the call is ended with the question open: the line is dropped', () => {
    const h = harness(track);
    h.asking();
    h.say('reading', TEA);
    h.session.end();
    expect(after(h, 60_000)).not.toContain(TEA);
  });
});

describe('[F05][T06] the reading and a question that is answered with yes', () => {
  it.each(PLAYED)(
    '[F05][T06] a readback played %s, then the key: nothing of the reading before the yes counts, and the line right after',
    (played) => {
      const h = harness(eventTracker);
      h.asking();
      h.say('reading', TEA);
      questionEnds(h, played);
      h.scheduler.advanceBy(restMs(played) + GUARD_MS);
      expect(h.session.gate.pending()?.state).toBe('armed');
      expect(after(h, 2_000)).toEqual([]);
      h.hear(keyPress('1'));
      expect(h.told).toContain('consented');
      expect(after(h, 0)).toEqual([TEA]);
    },
  );

  it('[F05][T06] a spoken yes: the same, after the quiet window that follows the caller’s words', () => {
    const h = harness(eventTracker);
    h.reading();
    h.say('reading', TEA);
    h.hear(piece(LAST_PIECE), { type: 'info', name: 'agentSpeaking', value: 'off' });
    h.scheduler.advanceBy(WELL_AFTER_MS + 1_000);
    expect(h.fresh()).toEqual([]);
    h.hear(CALLER_ON);
    h.scheduler.advanceBy(400);
    h.hear(prompt('yes'));
    expect(h.told).toContain('consented');
    expect(after(h, QUIET_MS - 1)).toEqual([]);
    expect(after(h, 1)).toEqual([TEA]);
  });
});
