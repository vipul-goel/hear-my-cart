import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger, type LineCapture } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage } from '../../twilio/types.js';
import { createScriptedPlaybackTracker } from '../playback/index.js';
import {
  SPEECH_PRIORITIES,
  type ScriptedPlaybackTracker,
  type SpeechPriority,
  type Utterance,
  type UtteranceId,
} from '../types.js';
import { createSpeechQueue, type CallSpeechQueue } from './speech-queue.js';

/*
 * A line of the reading of the bill in the speech queue: it comes last, never talks over the caller,
 * is not held by pause mode, and is never sent while a confirmation is pending, which the queue asks
 * the consent gate for itself (docs/TEST_PLAN.md, T05 and T06).
 */

const COALESCE_MS = 750;
const QUIET_MS = 1_500;

interface Fixture {
  readonly queue: CallSpeechQueue;
  readonly scheduler: FakeScheduler;
  readonly tracker: ScriptedPlaybackTracker;
  readonly capture: LineCapture;
  /** What the gate says of a pending confirmation; a throw is a gate that cannot be read. */
  waits: () => boolean;
  /** The utterances the queue reported as refused, in order. */
  readonly refused: UtteranceId[];
  say(priority: SpeechPriority, text: string, extra?: Partial<Utterance>): UtteranceId;
  tokens(): string[];
  /** The words sent once everything that is due now has gone. */
  sent(): string[];
}

function fixture(): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const tracker = createScriptedPlaybackTracker();
  const capture = createLineCapture();
  const messages: OutboundRelayMessage[] = [];
  const refused: UtteranceId[] = [];
  const f: Fixture = {
    queue: createSpeechQueue({
      port: { open: true, send: (message) => messages.push(message) > 0, close: () => undefined },
      outbound: relayMessages.outbound,
      clock: scheduler,
      scheduler,
      tracker,
      logger: createLogger({ destination: capture.destination }),
      coalesceMs: COALESCE_MS,
      quietMs: QUIET_MS,
      confirmationWaits: () => f.waits(),
      refused: (id) => {
        refused.push(id);
      },
    }),
    scheduler,
    tracker,
    capture,
    waits: () => false,
    refused,
    say: (priority, text, extra = {}) => f.queue.say({ priority, render: () => text, ...extra }),
    tokens: () => messages.flatMap((message) => (message.type === 'text' ? [message.token] : [])),
    sent: () => {
      scheduler.advanceBy(0);
      return f.tokens();
    },
  };
  f.queue.start();
  return f;
}

describe('[F03][T05] a line of the reading in the speech queue: its place', () => {
  it('[F03][T05] goes after every other line that waits, whenever it was queued, and its log line says what it is', () => {
    const f = fixture();
    f.say('reading', 'Bread, one hundred rupees.');
    for (const priority of [...SPEECH_PRIORITIES].reverse()) f.say(priority, priority);
    expect(f.sent()).toEqual([...SPEECH_PRIORITIES, 'Bread, one hundred rupees.']);
    const last = f.capture
      .records()
      .filter((record) => record.event === 'speechSent')
      .at(-1);
    expect(last).toEqual(expect.objectContaining({ priority: 'reading', gate: false }));
    expect(f.capture.textWithoutOwnedNumbers()).not.toContain('Bread');
  });

  it('[F03][T05] is none of the four other priorities, but one of its own', () => {
    expect(SPEECH_PRIORITIES as readonly string[]).not.toContain('reading');
    expect(SPEECH_PRIORITIES).toHaveLength(4);
  });

  it('[F03][T05] waits while the caller speaks and for the quiet window after, and for a coalescing window before it', () => {
    const f = fixture();
    f.queue.callerSpoke(false);
    f.say('reading', 'Tea.');
    f.scheduler.advanceBy(QUIET_MS - 1);
    f.queue.callerSpoke(true);
    f.scheduler.advanceBy(QUIET_MS - 1);
    expect(f.tokens()).toEqual([]);
    f.scheduler.advanceBy(1);
    expect(f.tokens()).toEqual(['Tea.']);

    f.say('outcome', 'The cashier approved it.', { coalesceKey: 'line:1' });
    f.say('reading', 'Milk.');
    f.scheduler.advanceBy(COALESCE_MS - 1);
    expect(f.tokens(), 'behind the outcome').toEqual(['Tea.']);
    f.scheduler.advanceBy(1);
    expect(f.tokens()).toEqual(['Tea.', 'The cashier approved it.', 'Milk.']);
  });

  it('[F03][T12] an interrupted outcome is said again before it', () => {
    const f = fixture();
    f.say('outcome', 'The cashier approved it.');
    f.sent();
    f.queue.callerInterrupted();
    f.say('reading', 'Milk.');
    f.scheduler.advanceBy(QUIET_MS);
    expect(f.tokens()).toEqual(['The cashier approved it.', 'The cashier approved it.', 'Milk.']);
  });

  it('[F03][T05] pause mode does not hold it, and neither does an alert that pause mode holds; that alert is said after the pause', () => {
    const f = fixture();
    f.queue.setPaused(true);
    f.say('alert', 'Coffee changed.');
    f.say('reading', 'Tea.');
    f.say('reading', 'Milk.');
    expect(f.sent()).toEqual(['Tea.', 'Milk.']);
    expect(f.queue.waiting()).toBe(1);
    f.queue.setPaused(false);
    expect(f.sent()).toEqual(['Tea.', 'Milk.', 'Coffee changed.']);
  });

  it('[F03][T05] pause mode: an alert before it does not keep its quiet window from ending', () => {
    const f = fixture();
    f.queue.callerSpoke(true);
    f.queue.setPaused(true);
    f.say('alert', 'Coffee changed.');
    f.say('reading', 'Tea.');
    f.scheduler.advanceBy(QUIET_MS - 1);
    expect(f.tokens()).toEqual([]);
    f.scheduler.advanceBy(1);
    expect(f.tokens()).toEqual(['Tea.']);
  });

  it('[F03][T05] what goes before it: a line of any other priority, its coalescing window included, and a kept outcome', () => {
    const f = fixture();
    expect(f.queue.aheadOfReading()).toBe(false);
    f.say('reading', 'Tea.');
    expect(f.queue.aheadOfReading(), 'a line of the reading is none').toBe(false);
    f.sent();
    for (const priority of SPEECH_PRIORITIES) {
      f.say(priority, priority);
      expect(f.queue.aheadOfReading(), priority).toBe(true);
      f.sent();
      expect(f.queue.aheadOfReading(), priority).toBe(false);
    }
    f.say('outcome', 'The cashier approved it.', { coalesceKey: 'line:1' });
    f.sent();
    expect(f.queue.aheadOfReading(), 'in its coalescing window').toBe(true);
    f.scheduler.advanceBy(COALESCE_MS);
    expect(f.queue.aheadOfReading()).toBe(false);
    f.queue.callerInterrupted();
    expect(f.queue.aheadOfReading(), 'kept to be said again').toBe(true);
    f.scheduler.advanceBy(QUIET_MS);
    expect(f.queue.aheadOfReading()).toBe(false);
  });

  it('[F03][T05] an alert that pause mode holds does not go before it, and every other line does', () => {
    const f = fixture();
    f.queue.setPaused(true);
    f.say('alert', 'Coffee changed.');
    expect(f.queue.aheadOfReading()).toBe(false);
    f.say('answer', 'Paused.');
    expect(f.queue.aheadOfReading()).toBe(true);
    f.sent();
    expect(f.queue.aheadOfReading()).toBe(false);
    f.queue.setPaused(false);
    expect(f.queue.aheadOfReading()).toBe(true);
  });

  it('[F03][T05] with nothing left to tell as it is worded it is dropped with no warning, and the next line goes', () => {
    const f = fixture();
    f.say('reading', '');
    f.say('reading', 'Tea.');
    expect(f.sent()).toEqual(['Tea.']);
    const warned = (): readonly unknown[] =>
      f.capture.records().filter((record) => record.event === 'speechRenderEmpty');
    expect(warned()).toEqual([]);
    f.say('answer', '');
    f.sent();
    expect(warned(), 'every other line warns as ever').toHaveLength(1);
    f.queue.say({ priority: 'reading', render: () => undefined as unknown as string });
    f.sent();
    expect(warned(), 'and so do words that are none').toHaveLength(2);
  });

  it('[F03] is dropped as the call is being ended, and never sent after it is over', () => {
    const f = fixture();
    f.queue.callerSpoke(true);
    f.say('reading', 'Tea.');
    f.say('answer', 'Goodbye.');
    f.queue.finish();
    f.scheduler.advanceBy(60_000);
    expect(f.tokens()).toEqual(['Goodbye.']);
    expect(f.queue.waiting()).toBe(0);
    expect(f.scheduler.pendingCount()).toBe(0);
  });
});

describe('[F05][T06] a line of the reading in the speech queue: never while a confirmation is pending', () => {
  it('[F05][T06] the safety line, an outcome and an answer are sent as ever; an alert and the reading wait however long it takes, and once the confirmation is over each goes once, the alert first', () => {
    const f = fixture();
    f.waits = () => true;
    f.say('reading', 'Tea.');
    for (const priority of SPEECH_PRIORITIES) f.say(priority, priority);
    f.scheduler.advanceBy(60_000);
    const meanwhile = ['safety', 'outcome', 'answer'];
    expect(f.tokens()).toEqual(meanwhile);
    expect(f.queue.waiting()).toBe(2);
    f.waits = () => false;
    f.queue.confirmationOver();
    f.say('outcome', 'Sent to the cashier.');
    const all = [...meanwhile, 'Sent to the cashier.', 'alert', 'Tea.'];
    expect(f.sent()).toEqual(all);
    f.scheduler.advanceBy(60_000);
    expect(f.tokens(), 'each once').toEqual(all);
  });

  it('[F05][T06] a confirmation that begins after the line was queued, in the same moment, holds it', () => {
    const f = fixture();
    f.say('reading', 'Tea.');
    f.waits = () => true;
    f.say('answer', 'Ask the cashier to remove one packet of bread?');
    f.scheduler.advanceBy(60_000);
    expect(f.tokens()).toEqual(['Ask the cashier to remove one packet of bread?']);
  });

  it('[F05][T06] one that begins while the quiet window runs holds the line when that window ends', () => {
    const f = fixture();
    f.queue.callerSpoke(true);
    f.say('reading', 'Tea.');
    f.scheduler.advanceBy(QUIET_MS - 1);
    f.waits = () => true;
    f.scheduler.advanceBy(60_000);
    expect(f.tokens()).toEqual([]);
  });

  it('[F05][T06] one that begins while the line is being worded holds it: it stays in the queue, and is worded anew later', () => {
    const f = fixture();
    let worded = 0;
    let begins = true;
    f.queue.say({
      priority: 'reading',
      render: () => {
        worded += 1;
        if (begins) {
          f.waits = () => true;
          f.say('answer', 'Ask the cashier to remove one packet of bread?');
        }
        return `Tea, wording ${worded === 1 ? 'one' : 'two'}.`;
      },
    });
    expect(f.sent()).toEqual(['Ask the cashier to remove one packet of bread?']);
    expect(f.queue.waiting()).toBe(1);
    begins = false;
    f.waits = () => false;
    f.queue.confirmationOver();
    expect(f.sent()).toEqual([
      'Ask the cashier to remove one packet of bread?',
      'Tea, wording two.',
    ]);
  });

  it('[F05][T06] a gate that cannot be read counts as one with a confirmation pending', () => {
    const f = fixture();
    f.waits = () => {
      throw new Error('the gate failed');
    };
    f.say('reading', 'Tea.');
    f.say('answer', 'Your total is two hundred rupees.');
    f.scheduler.advanceBy(60_000);
    expect(f.tokens()).toEqual(['Your total is two hundred rupees.']);
    f.waits = () => false;
    f.queue.confirmationOver();
    expect(f.sent()).toEqual(['Your total is two hundred rupees.', 'Tea.']);
  });

  it('[F05][T06] said to be over while the gate still has one pending: nothing goes', () => {
    const f = fixture();
    f.waits = () => true;
    f.say('reading', 'Tea.');
    f.queue.confirmationOver();
    f.queue.setPaused(true);
    f.queue.setPaused(false);
    f.queue.repeat();
    f.scheduler.advanceBy(60_000);
    expect(f.tokens()).toEqual([]);
  });

  it('[F05][T06] taken back while it is held: it never goes, and no timer is left', () => {
    const f = fixture();
    f.waits = () => true;
    const id = f.say('reading', 'Tea.');
    f.scheduler.advanceBy(0);
    expect(f.queue.cancel(id)).toBe(true);
    f.waits = () => false;
    f.queue.confirmationOver();
    f.scheduler.advanceBy(60_000);
    expect(f.tokens()).toEqual([]);
    expect(f.scheduler.pendingCount()).toBe(0);
  });

  it('[F05][T06] a queue without a gate sends it', () => {
    const scheduler = createFakeScheduler(1_000_000);
    const messages: OutboundRelayMessage[] = [];
    const queue = createSpeechQueue({
      port: { open: true, send: (message) => messages.push(message) > 0, close: () => undefined },
      outbound: relayMessages.outbound,
      clock: scheduler,
      scheduler,
      tracker: createScriptedPlaybackTracker(),
      logger: createLogger({ destination: createLineCapture().destination }),
      coalesceMs: COALESCE_MS,
      quietMs: QUIET_MS,
    });
    queue.start();
    queue.say({ priority: 'reading', render: () => 'Tea.' });
    scheduler.advanceBy(0);
    expect(messages).toHaveLength(1);
  });
});

describe('[F03][T12] a line of the reading in the speech queue: after an error or an interruption', () => {
  it('[F03][T12] is not queued again after a platform error; whoever words the reading is told which one it was', () => {
    const f = fixture();
    const id = f.say('reading', 'Tea.');
    f.sent();
    expect(f.queue.platformError()).toBeNull();
    f.scheduler.advanceBy(60_000);
    expect(f.tokens()).toEqual(['Tea.']);
    expect(f.refused).toEqual([id]);
  });

  it('[F03][T12] the refused line is reported for every other priority too, whether or not it is queued again', () => {
    const f = fixture();
    const first = f.say('answer', 'Your total is two hundred rupees.');
    f.sent();
    f.queue.platformError();
    f.queue.platformError();
    expect(f.refused, 'the second error in a row is about the same line').toEqual([first, first]);
    expect(f.sent()).toHaveLength(2);
    f.queue.platformError();
    expect(f.refused).toHaveLength(3);
    expect(f.refused.at(-1), 'the copy').not.toBe(first);
    expect(f.sent(), 'a copy is not queued again').toHaveLength(2);
  });

  it('[F03][T12] not reported: a line of the gate, an aside, one that finished or was cut off, and an error before anything was sent', () => {
    const f = fixture();
    f.queue.platformError();
    expect(f.refused).toEqual([]);
    const heard = f.say('reading', 'Tea.');
    f.sent();
    f.tracker.finish(heard);
    f.queue.platformError();
    const cut = f.say('reading', 'Milk.');
    f.sent();
    f.tracker.interrupt(cut);
    f.queue.platformError();
    expect(f.refused).toEqual([]);
    const read = f.say('reading', 'Bread.');
    f.sent();
    f.queue.say({ priority: 'answer', render: () => 'One moment.' }, { aside: true });
    f.sent();
    f.queue.platformError();
    expect(f.refused, 'the line before the aside').toEqual([read]);
    f.queue.say({ priority: 'answer', render: () => 'Is that right?' }, { gate: true });
    f.sent();
    expect(f.queue.platformError()).not.toBeNull();
    expect(f.refused).toEqual([read]);
  });

  it('[F03][T12] an interruption does not have it said again, and repeat never says it', () => {
    const f = fixture();
    f.say('reading', 'Tea.');
    f.sent();
    f.queue.callerInterrupted();
    f.scheduler.advanceBy(60_000);
    expect(f.queue.repeat()).toBeNull();
    expect(f.sent()).toEqual(['Tea.']);
  });
});
