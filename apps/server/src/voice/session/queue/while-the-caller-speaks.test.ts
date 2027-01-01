import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage } from '../../twilio/types.js';
import { createScriptedPlaybackTracker } from '../playback/index.js';
import { SPEAKING_AT_MOST_MS, type SpeechPriority, type Utterance } from '../types.js';
import { createSpeechQueue, type CallSpeechQueue } from './speech-queue.js';

/*
 * How long the speech queue holds an alert back while the platform reports that the caller speaks
 * (docs/FEATURES.md, F03, acceptance criterion 9; docs/TEST_PLAN.md, T05). The same through a whole
 * session is in `call/while-the-caller-speaks.test.ts`. An outcome that was cut off has its own tests
 * (`outcome-said-again.test.ts`).
 */

const QUIET_MS = 1_500;
const ALERT = 'Two boxes of tea are on the register.';

interface Fixture {
  readonly queue: CallSpeechQueue;
  readonly scheduler: FakeScheduler;
  /** What the platform reports of the caller. */
  speaks: () => boolean;
  say(priority: SpeechPriority, text: string, marks?: Partial<Utterance>): void;
  /** The words sent in the next `ms`. */
  within(ms: number): string[];
  /** The caller begins or stops to speak, by the platform's report. */
  reported(speaks: boolean): void;
}

function fixture(quietMs = QUIET_MS): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const messages: OutboundRelayMessage[] = [];
  let read = 0;
  const f: Fixture = {
    queue: createSpeechQueue({
      port: { open: true, send: (message) => messages.push(message) > 0, close: () => undefined },
      outbound: relayMessages.outbound,
      clock: scheduler,
      scheduler,
      tracker: createScriptedPlaybackTracker(),
      logger: createLogger({ destination: createLineCapture().destination }),
      coalesceMs: 750,
      quietMs,
      callerSpeaks: () => f.speaks(),
    }),
    scheduler,
    speaks: () => false,
    say: (priority, text, marks = {}) => {
      f.queue.say({ ...marks, priority, render: () => text });
    },
    within: (ms) => {
      scheduler.advanceBy(ms);
      const texts = messages.flatMap((message) => (message.type === 'text' ? [message.token] : []));
      const more = texts.slice(read);
      read = texts.length;
      return more;
    },
    reported: (now) => {
      f.speaks = () => now;
      f.queue.callerSounded();
    },
  };
  f.queue.start();
  return f;
}

describe('[T05][F03] an alert while the caller is reported to speak', () => {
  it('[T05][F03] waits until they have stopped, and then for the quiet window', () => {
    const f = fixture();
    f.reported(true);
    f.say('alert', ALERT);
    expect(f.within(6_000)).toEqual([]);
    f.reported(false);
    expect(f.within(QUIET_MS - 1)).toEqual([]);
    expect(f.within(1)).toEqual([ALERT]);
    expect(f.queue.waiting()).toBe(0);
  });

  it('[T05][F03] goes at the limit, when the report that they have stopped never comes', () => {
    const f = fixture();
    f.reported(true);
    f.say('alert', ALERT);
    expect(f.within(SPEAKING_AT_MOST_MS - 1)).toEqual([]);
    expect(f.within(1)).toEqual([ALERT]);
    // Nothing more is waited for then, as long as no other sign of the caller comes.
    f.say('alert', 'Rice now has a discount of forty rupees.');
    expect(f.within(0)).toEqual(['Rice now has a discount of forty rupees.']);
  });

  it('[T05][F03] the limit counts from the last sign of them, whatever it was', () => {
    for (const sign of ['words', 'interruption', 'sound'] as const) {
      const f = fixture();
      f.reported(true);
      f.say('alert', ALERT);
      expect(f.within(9_000)).toEqual([]);
      if (sign === 'words') f.queue.callerSpoke(false);
      if (sign === 'interruption') f.queue.callerInterrupted();
      if (sign === 'sound') f.queue.callerSounded();
      expect(f.within(SPEAKING_AT_MOST_MS - 1), sign).toEqual([]);
      expect(f.within(1), sign).toEqual([ALERT]);
    }
  });

  it('[T05][F03] waits also when they began after it was queued, in its coalescing window or in the quiet window before it', () => {
    const coalescing = fixture();
    coalescing.say('alert', ALERT, { coalesceKey: 'line:a:1' });
    expect(coalescing.within(700)).toEqual([]);
    coalescing.reported(true);
    expect(coalescing.within(5_000)).toEqual([]);
    coalescing.reported(false);
    expect(coalescing.within(QUIET_MS)).toEqual([ALERT]);

    const quiet = fixture();
    quiet.queue.callerSpoke(true);
    quiet.say('alert', ALERT);
    expect(quiet.within(QUIET_MS - 1)).toEqual([]);
    quiet.reported(true);
    expect(quiet.within(5_000)).toEqual([]);
    quiet.reported(false);
    expect(quiet.within(QUIET_MS)).toEqual([ALERT]);
  });

  it('[T05][F03] a quiet window that is set longer than the limit counts in full', () => {
    const f = fixture(SPEAKING_AT_MOST_MS + 2_000);
    f.reported(true);
    f.say('alert', ALERT);
    expect(f.within(SPEAKING_AT_MOST_MS + 1_999)).toEqual([]);
    expect(f.within(1)).toEqual([ALERT]);
  });

  it('[T05][F03] holds up no safety line, no outcome that is said for the first time and no answer', () => {
    const f = fixture();
    f.reported(true);
    f.say('alert', ALERT);
    for (const priority of ['safety', 'outcome', 'answer'] as const) {
      f.say(priority, `A line at the ${priority} priority.`);
      expect(f.within(0)).toEqual([`A line at the ${priority} priority.`]);
    }
    expect(f.queue.waiting()).toBe(1);
  });

  it('[T05][F03] is dropped as the call ends, which waits for nobody', () => {
    const f = fixture();
    f.reported(true);
    f.say('alert', ALERT);
    f.say('answer', 'Goodbye.');
    f.queue.finish();
    expect(f.within(60_000)).toEqual(['Goodbye.']);
  });

  it.each<readonly [string, () => boolean]>([
    ['nobody is reported to speak', () => false],
    [
      'the question fails',
      () => {
        throw new Error('the session failed');
      },
    ],
  ])('[F03] goes after the quiet window, as before, when %s', (_, speaks) => {
    const f = fixture();
    f.speaks = speaks;
    f.queue.callerSpoke(true);
    f.say('alert', ALERT);
    expect(f.within(QUIET_MS - 1)).toEqual([]);
    expect(f.within(1)).toEqual([ALERT]);
  });
});

describe('[T13][F03] speech that is paused and then resumed', () => {
  it('[T13][F03] a caller who began to speak while it was paused, and still does: the alert that waited for the end of the pause waits for them', () => {
    const f = fixture();
    // While speech is paused, voices count for nothing, and nothing of them is told to the queue.
    f.queue.setPaused(true);
    f.say('alert', ALERT);
    expect(f.within(30_000)).toEqual([]);
    f.speaks = () => true;
    f.queue.setPaused(false);
    expect(f.within(4_000)).toEqual([]);
    f.reported(false);
    expect(f.within(QUIET_MS - 1)).toEqual([]);
    expect(f.within(1)).toEqual([ALERT]);
  });

  it('[T13][F03] with nobody speaking it goes at once, as before', () => {
    const f = fixture();
    f.queue.setPaused(true);
    f.say('alert', ALERT);
    expect(f.within(30_000)).toEqual([]);
    f.queue.setPaused(false);
    expect(f.within(0)).toEqual([ALERT]);
  });
});
