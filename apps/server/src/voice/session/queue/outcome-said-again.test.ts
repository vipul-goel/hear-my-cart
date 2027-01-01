import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage } from '../../twilio/types.js';
import { createScriptedPlaybackTracker } from '../playback/index.js';
import { SPEAKING_AT_MOST_MS, type SpeechPriority } from '../types.js';
import { MAX_OUTCOME_REPLAYS, createSpeechQueue, type CallSpeechQueue } from './speech-queue.js';

/*
 * When the speech queue says an outcome again that was cut off: at a pause in the conversation, which
 * a caller who is reported to speak is not (docs/TEST_PLAN.md, T12). The same through a whole session
 * is in `call/outcome-said-again.test.ts`.
 */

const QUIET_MS = 1_500;
const OUTCOME = 'The cashier approved the change to instant coffee.';

interface Fixture {
  readonly queue: CallSpeechQueue;
  readonly scheduler: FakeScheduler;
  /** What the platform reports of the caller; a throw is a session that cannot say. */
  speaks: () => boolean;
  say(priority: SpeechPriority, text: string): void;
  /** The words sent in the next `ms`. */
  within(ms: number): string[];
  /** The caller begins or stops to speak, by the platform's report. */
  reported(speaks: boolean): void;
}

/** A queue that has just sent an outcome which the caller then cut off. */
function outcomeCut(speaks: (() => boolean) | null): Fixture {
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
      quietMs: QUIET_MS,
      ...(speaks === null ? {} : { callerSpeaks: () => f.speaks() }),
    }),
    scheduler,
    speaks: speaks ?? (() => false),
    say: (priority, text) => {
      f.queue.say({ priority, render: () => text });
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
  f.say('outcome', OUTCOME);
  expect(f.within(0)).toEqual([OUTCOME]);
  f.queue.callerInterrupted();
  return f;
}

const yes = (): boolean => true;
const no = (): boolean => false;

describe('[T12] the speech queue says an outcome again that was cut off', () => {
  it('[T12] at the limit, when the report that the caller has stopped never comes', () => {
    const f = outcomeCut(yes);
    expect(f.within(SPEAKING_AT_MOST_MS - 1)).toEqual([]);
    expect(f.queue.waiting()).toBe(1);
    expect(f.within(1)).toEqual([OUTCOME]);
    expect(f.queue.waiting()).toBe(0);
  });

  it('[T12] counted from the last sign of the caller, whatever it was', () => {
    for (const sign of ['words', 'interruption', 'sound'] as const) {
      const f = outcomeCut(yes);
      expect(f.within(9_000)).toEqual([]);
      if (sign === 'words') f.queue.callerSpoke(false);
      if (sign === 'interruption') f.queue.callerInterrupted();
      if (sign === 'sound') f.queue.callerSounded();
      expect(f.within(SPEAKING_AT_MOST_MS - 1), sign).toEqual([]);
      expect(f.within(1), sign).toEqual([OUTCOME]);
    }
  });

  it('[T12] after the quiet window once they have stopped, however long they spoke', () => {
    const f = outcomeCut(yes);
    for (let signs = 0; signs < 5; signs += 1) {
      expect(f.within(8_000)).toEqual([]);
      f.queue.callerSpoke(false);
    }
    f.reported(false);
    expect(f.within(QUIET_MS - 1)).toEqual([]);
    expect(f.within(1)).toEqual([OUTCOME]);
  });

  it.each<readonly [string, (() => boolean) | null]>([
    ['nobody speaks', no],
    ['nothing can be asked', null],
    [
      'the question fails',
      () => {
        throw new Error('the session failed');
      },
    ],
  ])('[T12] after the quiet window when %s', (_, speaks) => {
    const f = outcomeCut(speaks);
    expect(f.within(QUIET_MS - 1)).toEqual([]);
    expect(f.within(1)).toEqual([OUTCOME]);
  });

  it('[T12] as often as before, and as the same words with each try', () => {
    const f = outcomeCut(yes);
    for (let round = 1; round <= MAX_OUTCOME_REPLAYS; round += 1) {
      expect(f.within(SPEAKING_AT_MOST_MS)).toEqual([OUTCOME]);
      f.queue.callerInterrupted();
    }
    expect(f.within(SPEAKING_AT_MOST_MS * 3)).toEqual([]);
  });

  it('[T12] at once on a repeat and as the call ends, whoever speaks', () => {
    const repeated = outcomeCut(yes);
    repeated.queue.repeat();
    expect(repeated.within(0)).toEqual([OUTCOME]);
    const ended = outcomeCut(yes);
    ended.say('answer', 'Goodbye.');
    ended.queue.finish();
    expect(ended.within(0)).toEqual([OUTCOME, 'Goodbye.']);
  });
});

describe('[F03] the report that the caller began or stopped to speak, for everything else', () => {
  it('[F03] holds an alert until they have stopped and for the quiet window after, and no first outcome and no answer', () => {
    const f = outcomeCut(no);
    expect(f.within(QUIET_MS)).toEqual([OUTCOME]);
    f.queue.callerSpoke(true);
    f.say('alert', 'Tea was scanned.');
    f.scheduler.advanceBy(1_000);
    f.reported(true);
    expect(f.within(SPEAKING_AT_MOST_MS - 1)).toEqual([]);
    f.reported(false);
    expect(f.within(QUIET_MS - 1)).toEqual([]);
    expect(f.within(1)).toEqual(['Tea was scanned.']);
    f.reported(true);
    f.say('outcome', 'The cashier declined your request.');
    f.say('answer', 'One box of tea.');
    expect(f.within(0)).toEqual(['The cashier declined your request.', 'One box of tea.']);
  });
});
