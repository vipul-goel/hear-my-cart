import { describe, expect, it } from 'vitest';

import { createScriptedPlaybackTracker } from '../playback/index.js';
import {
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  keyPress,
  piece,
  playedOut,
  prompt,
} from '../playback/test-support.js';
import type { ScriptedPlaybackTracker } from '../types.js';
import {
  QUIET_MS,
  TRACKERS,
  UNDISTURBED,
  eventTracker,
  harness,
  pending,
  type CallHarness,
} from './test-support.js';

/*
 * That lines of the call were cut off or refused, as the call session tells its flow
 * (`CallFlow.linesCut`): which lines, by the voice, a key, the playback tracker or a platform error.
 * It is a report: what is cut off, what is said again and what the consent gate makes of it are the
 * same with it and without it (docs/FEATURES.md, F03).
 */

const PERIOD = { type: 'dtmf', digit: '7' } as const;

/** The reports of cut lines among everything the flow was told. */
const cuts = (h: CallHarness): string[] => h.told.filter((what) => what.startsWith('cut by'));

function saying(h: CallHarness, ...lines: readonly string[]): void {
  for (const line of lines) h.say('answer', line);
  h.send();
}

describe.each(TRACKERS)('[F03] call session with $name: lines that were cut off', (kind) => {
  const { track } = kind;
  /**
   * How the lines that one `interrupt` cut off are told: each by the tracker that answers so for it,
   * and otherwise together, by what the session makes of the `interrupt`.
   */
  const toldAs = (by: 'voice' | 'key', ...lines: readonly string[]): string[] =>
    track === eventTracker
      ? lines.map((line) => `cut by playback: ${line}`)
      : [`cut by ${by}: ${lines.join(' | ')}`];

  it('[F03] the caller’s voice: every line still to be heard, oldest first, before the report that the caller is active', () => {
    const h = harness(track, { takesReports: true });
    saying(h, 'One.', 'Two.');
    h.hear(CALLER_ON);
    h.told.length = 0;
    h.hear(INTERRUPT);
    expect(h.told).toEqual([...toldAs('voice', 'One.', 'Two.'), 'caller active']);
  });

  it('[F03] a key that cuts the speech off: the lines sent before it, and not the answer to it; the caller is not reported active', () => {
    const h = harness(track, { takesReports: true });
    h.onKey = (_, session) => {
      session.speech.say({ priority: 'answer', render: () => 'The answer to the key.' });
    };
    saying(h, 'One. And more of it.');
    h.hear(SPEECH_ON);
    h.scheduler.advanceBy(1_000);
    h.hear(PERIOD, SPEECH_OFF);
    h.send();
    h.told.length = 0;
    h.hear(piece('One.'), INTERRUPT);
    expect(h.told).toEqual(toldAs('key', 'One. And more of it.'));
    h.scheduler.advanceBy(2_000);
    h.hear(INTERRUPT);
    expect(cuts(h).at(-1), 'a later interrupt can be about anything').toContain(
      'The answer to the key.',
    );
  });

  it('[F03] a line about which the tracker is in doubt is named for the voice, on every tracker', () => {
    const h = harness(track, { takesReports: true });
    saying(h, 'One. And more of it.');
    // Speech that is reported as over after no report that it began leaves the tracker in doubt.
    h.hear(SPEECH_OFF, SPEECH_ON, SPEECH_OFF);
    h.told.length = 0;
    h.hear(INTERRUPT);
    expect(cuts(h)).toEqual(['cut by voice: One. And more of it.']);
  });

  it('[F03] a platform error: the line sent last, each time', () => {
    const h = harness(track, { takesReports: true });
    saying(h, 'One.', 'Two.');
    h.hear(PLATFORM_ERROR);
    expect(cuts(h)).toEqual(['cut by refused: Two.']);
    h.send();
    expect(h.fresh(), 'said again by the queue, as ever').toEqual(['One.', 'Two.', 'Two.']);
    h.hear(PLATFORM_ERROR);
    expect(cuts(h), 'the copy').toEqual(['cut by refused: Two.', 'cut by refused: Two.']);
  });

  it('[F03] a line of the reading that the platform refused is not said again by the call: the flow alone is told', () => {
    const h = harness(track, { takesReports: true });
    h.say('reading', 'Tea, one hundred sixty rupees.');
    h.send();
    h.hear(PLATFORM_ERROR);
    h.scheduler.advanceBy(10_000);
    expect(h.fresh()).toEqual(['Tea, one hundred sixty rupees.']);
    expect(cuts(h)).toEqual(['cut by refused: Tea, one hundred sixty rupees.']);
  });

  it('[F03][T06] a readback that the platform refused is the gate’s: nothing is told of it', () => {
    const h = harness(track, { takesReports: true });
    h.asking();
    h.hear(PLATFORM_ERROR);
    expect(cuts(h)).toEqual([]);
  });

  it('[F03] nothing sent: nothing told, for the voice, for a key and for an error', () => {
    const h = harness(track, { takesReports: true });
    h.say('answer', 'One.');
    h.hear(INTERRUPT, keyPress('7'), INTERRUPT, PLATFORM_ERROR);
    expect(cuts(h)).toEqual([]);
  });

  it('[F03] never once the call is over', () => {
    const h = harness(track, { takesReports: true });
    saying(h, 'One.');
    h.session.onClosed('socket');
    h.hear(INTERRUPT, PLATFORM_ERROR);
    expect(cuts(h)).toEqual([]);
  });

  it('[F03][T06] a flow that takes no reports: the same words, the same log and the same confirmation', () => {
    const run = (takesReports: boolean) => {
      const h = harness(track, { takesReports });
      saying(h, 'One.');
      h.hear(SPEECH_ON);
      h.scheduler.advanceBy(500);
      h.hear(...cutOff('On'));
      saying(h, 'Two.');
      h.hear(PLATFORM_ERROR);
      h.send();
      expect(h.fresh()).toEqual(['One.', 'Two.', 'Two.']);
      h.reading();
      h.hear(CALLER_ON, INTERRUPT);
      const lost = pending(h);
      h.hear(prompt('what was that'));
      h.scheduler.advanceBy(QUIET_MS + 60_000);
      return {
        said: h.fresh(),
        lost,
        pending: pending(h),
        log: h.capture.records().map(({ event }) => event),
        steps: h.told.filter((what) => !/^(?:cut by|finished:)/u.test(what)),
        cuts: cuts(h).length,
      };
    };
    const [told, untold] = [run(true), run(false)];
    expect(told.cuts).toBeGreaterThan(0);
    expect({ ...told, cuts: 0 }).toEqual(untold);
  });
});

describe('[F03] call session: what the playback tracker says of the lines', () => {
  function scripted(): CallHarness & { readonly tracker: ScriptedPlaybackTracker } {
    const tracker = createScriptedPlaybackTracker();
    return Object.assign(
      harness(() => tracker, { takesReports: true }),
      { tracker },
    );
  }

  it('[F03] a line that the tracker answers as interrupted is told once, by itself, and never as finished after that', () => {
    const h = scripted();
    const one = h.say('answer', 'One.');
    saying(h, 'Two.');
    h.tracker.interrupt(one);
    expect(cuts(h)).toEqual(['cut by playback: One.']);
    h.tracker.interrupt(one);
    h.tracker.finish(one);
    expect(h.told).toEqual(['cut by playback: One.']);
  });

  it('[F03] a line that has finished is never told as cut off', () => {
    const h = scripted();
    const one = h.say('answer', 'One.');
    saying(h, 'Two.');
    h.tracker.finish(one);
    h.hear(INTERRUPT);
    expect(cuts(h)).toEqual(['cut by voice: Two.']);
    h.tracker.finish();
    h.hear(INTERRUPT, PLATFORM_ERROR);
    expect(cuts(h)).toHaveLength(1);
  });

  it('[F03] the event tracker: a line played to its end is not among them, and one cut off in the middle is', () => {
    const h = harness(eventTracker, { takesReports: true });
    saying(h, 'One.');
    h.hear(...playedOut('One.'));
    saying(h, 'Two. And more of it.');
    h.hear(SPEECH_ON);
    h.scheduler.advanceBy(800);
    h.hear(CALLER_ON, ...cutOff('Two.'));
    expect(cuts(h).length).toBeGreaterThan(0);
    expect(cuts(h).join(' ')).toContain('Two. And more of it.');
    expect(cuts(h).join(' ')).not.toContain('One.');
    expect(h.told).toContain('finished: One.');
  });
});

describe('[F03][T06] call session: the report does nothing to a confirmation', () => {
  it('[F03][T06] a flow that speaks as it is told of a cut: a readback in flight is as an interruption leaves it', () => {
    const h = harness(eventTracker, { takesReports: true });
    h.reading();
    expect(pending(h)).toEqual(UNDISTURBED);
    h.hear(CALLER_ON, INTERRUPT);
    expect(pending(h)).toEqual({ state: 'reading', reading: false, interruptions: 1 });
    expect(cuts(h)).toHaveLength(1);
  });
});
