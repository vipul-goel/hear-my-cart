import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type LineCapture,
} from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { ObservedShape, OutboundRelayMessage, RelaySocketPort } from '../../twilio/types.js';
import type {
  PlaybackAnswer,
  PlaybackTracker,
  SentUtterance,
  SpeechPriority,
  Utterance,
  UtteranceId,
} from '../types.js';
import { MAX_OUTCOME_REPLAYS, createSpeechQueue, type CallSpeechQueue } from './speech-queue.js';

const COALESCE_MS = 750;
const QUIET_MS = 1_500;

interface FakePort extends RelaySocketPort {
  readonly sent: OutboundRelayMessage[];
  open: boolean;
}

function fakePort(): FakePort {
  const port: FakePort = {
    sent: [],
    open: true,
    send(message: OutboundRelayMessage): boolean {
      if (!port.open) return false;
      port.sent.push(message);
      return true;
    },
    close(): void {
      port.open = false;
    },
  };
  return port;
}

/** A tracker whose answers the test sets. */
interface FakeTracker extends PlaybackTracker {
  readonly reported: SentUtterance[];
  set(id: UtteranceId, answer: PlaybackAnswer): void;
}

function fakeTracker(): FakeTracker {
  const answers = new Map<UtteranceId, PlaybackAnswer>();
  const listeners = new Set<(id: UtteranceId) => void>();
  const reported: SentUtterance[] = [];
  return {
    variant: 'scripted',
    reported,
    utteranceSent: (utterance) => {
      reported.push(utterance);
      answers.set(utterance.id, 'not-finished');
    },
    observe: () => undefined,
    answer: (id) => answers.get(id) ?? 'unknown',
    onChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    observedShapes: (): readonly ObservedShape[] => [],
    set(id, answer) {
      answers.set(id, answer);
      for (const listener of listeners) listener(id);
    },
  };
}

interface Fixture {
  readonly queue: CallSpeechQueue;
  readonly scheduler: FakeScheduler;
  readonly port: FakePort;
  readonly tracker: FakeTracker;
  readonly capture: LineCapture;
  /** The tokens of every text message sent, in order. */
  readonly tokens: () => string[];
  /** The types of every message sent, in order. */
  readonly types: () => string[];
}

function fixture(options: { start?: boolean } = {}): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const port = fakePort();
  const tracker = fakeTracker();
  const capture = createLineCapture();
  const queue = createSpeechQueue({
    port,
    outbound: relayMessages.outbound,
    clock: scheduler,
    scheduler,
    tracker,
    logger: createLogger({ destination: capture.destination }),
    coalesceMs: COALESCE_MS,
    quietMs: QUIET_MS,
  });
  if (options.start !== false) queue.start();
  return {
    queue,
    scheduler,
    port,
    tracker,
    capture,
    tokens: () => port.sent.flatMap((message) => (message.type === 'text' ? [message.token] : [])),
    types: () => port.sent.map((message) => message.type),
  };
}

function line(priority: SpeechPriority, text: string, coalesceKey?: string): Utterance {
  return coalesceKey === undefined
    ? { priority, render: () => text }
    : { priority, render: () => text, coalesceKey };
}

describe('[F03] speech queue: sending', () => {
  it('[F03] nothing is sent before start', () => {
    const { queue, scheduler, port } = fixture({ start: false });
    queue.say(line('answer', 'Welcome.'));
    scheduler.advanceBy(10_000);
    expect(port.sent).toEqual([]);
    queue.start();
    scheduler.advanceBy(0);
    expect(port.sent).toHaveLength(1);
  });

  it('[F03] one utterance is one text message with the whole text, marked last', () => {
    const { queue, scheduler, port, tracker } = fixture();
    const id = queue.say(line('answer', 'Your total is nine hundred rupees.'));
    expect(id).toMatch(/^u[a-z]+$/);
    expect(port.sent).toEqual([]);
    scheduler.advanceBy(0);
    expect(port.sent).toEqual([
      { type: 'text', token: 'Your total is nine hundred rupees.', last: true },
    ]);
    expect(tracker.reported).toEqual([
      {
        id,
        priority: 'answer',
        text: 'Your total is nine hundred rupees.',
        sentAt: scheduler.now(),
      },
    ]);
  });

  it('[T13] the highest priority goes first, oldest first within a priority', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.say(line('alert', 'alert one'));
    queue.say(line('answer', 'answer one'));
    queue.say(line('outcome', 'outcome one'));
    queue.say(line('answer', 'answer two'));
    queue.say(line('safety', 'feed loss'));
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['feed loss', 'outcome one', 'answer one', 'answer two', 'alert one']);
  });

  it('[F03] never waits for earlier speech to finish playing', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.say(line('answer', 'first'));
    scheduler.advanceBy(0);
    queue.say(line('answer', 'second'));
    scheduler.advanceBy(0);
    expect(tracker.answer(tracker.reported[0]!.id)).toBe('not-finished');
    expect(tokens()).toEqual(['first', 'second']);
  });

  it('[F03] renders at send time, so the text comes from the latest state', () => {
    const { queue, scheduler, tokens } = fixture();
    let total = 'one thousand one hundred and forty rupees';
    queue.say({ priority: 'answer', render: () => `The total is ${total}.` });
    total = 'nine hundred rupees';
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['The total is nine hundred rupees.']);
  });

  it('[F03] cancel drops an utterance that has not been sent; false otherwise', () => {
    const { queue, scheduler, tokens } = fixture();
    const first = queue.say(line('answer', 'first'));
    const second = queue.say(line('answer', 'second'));
    expect(queue.waiting()).toBe(2);
    expect(queue.cancel(first)).toBe(true);
    expect(queue.cancel(first)).toBe(false);
    expect(queue.waiting()).toBe(1);
    scheduler.advanceBy(0);
    expect(queue.cancel(second)).toBe(false);
    expect(queue.cancel('unknown' as UtteranceId)).toBe(false);
    expect(tokens()).toEqual(['second']);
    expect(queue.waiting()).toBe(0);
  });

  it('[F03] refuses something that is not an utterance', () => {
    const { queue } = fixture();
    expect(() =>
      queue.say({ priority: 'loud', render: () => 'x' } as unknown as Utterance),
    ).toThrow(TypeError);
    expect(() => queue.say({ priority: 'answer' } as unknown as Utterance)).toThrow(TypeError);
    expect(() =>
      queue.say({ priority: 'answer', render: () => 'x', coalesceKey: 7 } as unknown as Utterance),
    ).toThrow(TypeError);
  });

  it('[F03] speech that fails to render is dropped with a line that holds no text', () => {
    const { queue, scheduler, tokens, capture } = fixture();
    queue.say({
      priority: 'answer',
      render: () => {
        throw new Error('secret words 48151');
      },
    });
    queue.say(line('answer', ''));
    queue.say(line('answer', 'still spoken'));
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['still spoken']);
    const text = capture.textWithoutOwnedNumbers();
    expect(text).not.toContain('secret');
    expect(text).not.toMatch(/\p{Nd}{4,}/u);
    expect(capture.records().map((record) => record.event)).toEqual([
      'speechRenderFailed',
      'speechRenderEmpty',
      'speechSent',
    ]);
  });

  it('[F03] a closed socket stops sending without retrying', () => {
    const { queue, scheduler, port } = fixture();
    port.open = false;
    queue.say(line('answer', 'lost'));
    scheduler.advanceBy(0);
    expect(port.sent).toEqual([]);
    expect(scheduler.pendingCount()).toBe(0);
    expect(queue.waiting()).toBe(1);
  });
});

/** The `speechSent` lines written so far. */
const sentLines = (capture: LineCapture): Record<string, unknown>[] =>
  capture.records().filter((record) => record.event === 'speechSent');

describe('[F03] speech queue: a line for each utterance sent', () => {
  it('[F03] each utterance the socket accepts gives exactly one line with its id, its priority and whether it is the gate’s', () => {
    const { queue, scheduler, tracker, capture, tokens } = fixture();
    queue.say(line('answer', 'Your total is nine hundred rupees.'));
    queue.say(line('answer', 'Ask the cashier to remove the coffee? Press 1.'), { gate: true });
    queue.say(line('outcome', 'The coffee was removed.'));
    queue.say(line('safety', 'There is a connection problem.'), { replaceKey: 'feedLoss' });
    queue.say(line('alert', 'Tea was scanned.', 'tea'));
    scheduler.advanceBy(COALESCE_MS);
    expect(tokens()).toHaveLength(5);
    const lines = sentLines(capture);
    expect(lines).toHaveLength(tracker.reported.length);
    expect(
      lines.map((record) => ({
        sentId: record.sentId,
        priority: record.priority,
        gate: record.gate,
      })),
    ).toEqual(
      tracker.reported.map((sent) => ({
        sentId: sent.id,
        priority: sent.priority,
        gate: sent.text.startsWith('Ask the cashier'),
      })),
    );
    for (const record of lines) {
      expect(Object.keys(record).sort()).toEqual([
        'event',
        'gate',
        'level',
        'msg',
        'priority',
        'sentId',
        'time',
      ]);
      expect(record).toMatchObject({ level: 30, msg: 'speech was sent' });
    }
    // No text, and no number but the logger's own: not even a length.
    const text = capture.lines.join('');
    for (const spoken of tokens()) expect(text).not.toContain(spoken);
    for (const word of ['rupees', 'coffee', 'cashier', 'connection', 'Tea']) {
      expect(text).not.toContain(word);
    }
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  });

  it('[F03] a copy sent again after a platform error gives a line of its own', () => {
    const { queue, scheduler, tracker, capture } = fixture();
    queue.say(line('answer', 'first'));
    scheduler.advanceBy(0);
    queue.platformError();
    scheduler.advanceBy(0);
    expect(tracker.reported).toHaveLength(2);
    expect(sentLines(capture).map((record) => record.sentId)).toEqual(
      tracker.reported.map((sent) => sent.id),
    );
    expect(new Set(tracker.reported.map((sent) => sent.id)).size).toBe(2);
  });

  it('[F03] speech that is dropped, refused, cancelled or never queued gives no line', () => {
    const { queue, scheduler, port, capture } = fixture();
    // Fails to render, and renders empty.
    queue.say({
      priority: 'answer',
      render: () => {
        throw new Error('no words');
      },
    });
    queue.say(line('answer', ''));
    // Cancelled before it was sent.
    queue.cancel(queue.say(line('answer', 'cancelled')));
    // Outranked under its coalescing key: never queued.
    queue.say(line('outcome', 'kept', 'key'));
    queue.say(line('alert', 'never queued', 'key'));
    queue.cancel(queue.say(line('answer', 'also cancelled')));
    scheduler.advanceBy(COALESCE_MS);
    expect(port.sent).toEqual([{ type: 'text', token: 'kept', last: true }]);
    expect(sentLines(capture)).toHaveLength(1);
    capture.clear();

    // The socket refuses: nothing is sent, so nothing is logged as sent.
    port.open = false;
    queue.say(line('answer', 'refused'));
    scheduler.advanceBy(0);
    expect(sentLines(capture)).toEqual([]);
    expect(port.sent).toHaveLength(1);

    // The socket throws.
    const failing = fixture();
    failing.port.send = () => {
      throw new Error('the socket failed');
    };
    failing.queue.say(line('answer', 'thrown away'));
    failing.scheduler.advanceBy(0);
    expect(failing.capture.records().map((record) => record.event)).toEqual(['speechSendFailed']);
  });
});

describe('[F03] speech queue: coalescing', () => {
  it('[F03] updates with one key within the window are spoken once, as the latest', () => {
    const { queue, scheduler, tokens } = fixture();
    const first = queue.say(line('alert', 'coffee two', 'coffee'));
    scheduler.advanceBy(300);
    queue.say(line('alert', 'coffee three', 'coffee'));
    scheduler.advanceBy(300);
    const last = queue.say(line('alert', 'coffee four', 'coffee'));
    expect(queue.cancel(first)).toBe(false);
    scheduler.advanceBy(COALESCE_MS - 1);
    expect(tokens()).toEqual([]);
    scheduler.advanceBy(1);
    expect(tokens()).toEqual(['coffee four']);
    expect(queue.cancel(last)).toBe(false);
  });

  it('[F03] updates further apart than the window are announced separately', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.say(line('alert', 'coffee two', 'coffee'));
    scheduler.advanceBy(COALESCE_MS);
    queue.say(line('alert', 'coffee three', 'coffee'));
    scheduler.advanceBy(COALESCE_MS);
    expect(tokens()).toEqual(['coffee two', 'coffee three']);
  });

  it('[F03] different keys do not coalesce', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.say(line('alert', 'coffee', 'coffee'));
    queue.say(line('alert', 'tea', 'tea'));
    scheduler.advanceBy(COALESCE_MS);
    expect(tokens()).toEqual(['coffee', 'tea']);
  });

  it('[F03] an alert under the key of a waiting outcome is never sent: the outcome is said once, in its own words and window, in pause', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.setPaused(true);
    queue.say(line('outcome', 'Coffee is now one packet.', 'coffee'));
    scheduler.advanceBy(300);
    const alert = queue.say(line('alert', 'Coffee is now one packet, scanned again.', 'coffee'));
    expect(queue.waiting()).toBe(1);
    expect(queue.cancel(alert)).toBe(false);
    scheduler.advanceBy(COALESCE_MS - 300 - 1);
    expect(tokens()).toEqual([]);
    scheduler.advanceBy(1);
    expect(tokens()).toEqual(['Coffee is now one packet.']);
    expect(tracker.reported.map((utterance) => utterance.priority)).toEqual(['outcome']);
    expect(tracker.reported.map((utterance) => utterance.id)).not.toContain(alert);
    scheduler.advanceBy(QUIET_MS * 2);
    expect(tokens()).toEqual(['Coffee is now one packet.']);
  });

  it('[F03] a waiting outcome an alert could not replace is not held while the caller speaks', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.say(line('outcome', 'Coffee is now one packet.', 'coffee'));
    queue.callerSpoke(false);
    queue.say(line('alert', 'Coffee was scanned again.', 'coffee'));
    scheduler.advanceBy(COALESCE_MS);
    expect(tokens()).toEqual(['Coffee is now one packet.']);
    expect(tracker.reported.map((utterance) => utterance.priority)).toEqual(['outcome']);
    // A key whose waiting updates were all alerts stays an alert: it waits for the quiet window.
    queue.callerSpoke(false);
    queue.say(line('alert', 'Tea was scanned.', 'tea'));
    queue.say(line('alert', 'Tea was scanned twice.', 'tea'));
    scheduler.advanceBy(COALESCE_MS);
    expect(tokens()).toEqual(['Coffee is now one packet.']);
    scheduler.advanceBy(QUIET_MS - COALESCE_MS);
    expect(tokens()).toEqual(['Coffee is now one packet.', 'Tea was scanned twice.']);
  });

  it.each([0, 1, 300, COALESCE_MS - 1])(
    '[F03] an outcome and then, %i ms later, an alert under one key give one text message with the outcome’s words, sent no later than the outcome alone',
    (gap) => {
      const alone = fixture();
      alone.queue.say(line('outcome', 'Coffee is now one packet.', 'coffee'));
      alone.scheduler.advanceBy(COALESCE_MS - 1);
      expect(alone.tokens()).toEqual([]);
      alone.scheduler.advanceBy(1);
      expect(alone.tokens()).toEqual(['Coffee is now one packet.']);
      const aloneAt = alone.tracker.reported[0]!.sentAt - 1_000_000;

      const both = fixture();
      const outcome = both.queue.say(line('outcome', 'Coffee is now one packet.', 'coffee'));
      both.scheduler.advanceBy(gap);
      const alert = both.queue.say(line('alert', 'Coffee was scanned again.', 'coffee'));
      expect(alert).not.toBe(outcome);
      expect(alert).toMatch(/^u[a-z]+$/);
      both.scheduler.advanceBy(COALESCE_MS - gap);
      expect(both.tokens()).toEqual(['Coffee is now one packet.']);
      expect(both.port.sent).toHaveLength(1);
      expect(both.tracker.reported).toMatchObject([{ id: outcome, priority: 'outcome' }]);
      expect(both.tracker.reported[0]!.sentAt - 1_000_000).toBeLessThanOrEqual(aloneAt);
      expect(both.queue.cancel(alert)).toBe(false);
      both.scheduler.advanceBy(QUIET_MS * 2);
      expect(both.port.sent).toHaveLength(1);
    },
  );

  it('[F03] an alert and then an outcome under one key: the outcome’s words at outcome priority', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.setPaused(true);
    const alert = queue.say(line('alert', 'Coffee was scanned again.', 'coffee'));
    scheduler.advanceBy(300);
    const outcome = queue.say(line('outcome', 'Coffee is now one packet.', 'coffee'));
    expect(queue.cancel(alert)).toBe(false);
    expect(queue.waiting()).toBe(1);
    scheduler.advanceBy(COALESCE_MS - 1);
    expect(tokens()).toEqual([]);
    scheduler.advanceBy(1);
    // Said in pause, which holds alerts only.
    expect(tokens()).toEqual(['Coffee is now one packet.']);
    expect(tracker.reported).toMatchObject([{ id: outcome, priority: 'outcome' }]);
  });

  it.each(['safety', 'outcome', 'answer', 'alert'] as const)(
    '[F03] two %s utterances under one key: the later one is said, once',
    (priority) => {
      const { queue, scheduler, tokens, tracker } = fixture();
      const first = queue.say(line(priority, 'Coffee is now two packets.', 'coffee'));
      scheduler.advanceBy(300);
      const later = queue.say(line(priority, 'Coffee is now one packet.', 'coffee'));
      expect(queue.cancel(first)).toBe(false);
      scheduler.advanceBy(COALESCE_MS - 1);
      expect(tokens()).toEqual([]);
      scheduler.advanceBy(1);
      expect(tokens()).toEqual(['Coffee is now one packet.']);
      expect(tracker.reported).toMatchObject([{ id: later, priority }]);
    },
  );

  it('[F03] for every pair of priorities under one key, a newcomer the waiting one outranks is never sent; otherwise the newcomer is said at its own priority', () => {
    const priorities = ['safety', 'outcome', 'answer', 'alert'] as const;
    for (const waiting of priorities) {
      for (const newcomer of priorities) {
        const { queue, scheduler, tokens, tracker } = fixture();
        const first = queue.say(line(waiting, 'waiting words', 'key'));
        scheduler.advanceBy(300);
        const second = queue.say(line(newcomer, 'newcomer words', 'key'));
        scheduler.advanceBy(COALESCE_MS * 2);
        const outranked = priorities.indexOf(waiting) < priorities.indexOf(newcomer);
        if (outranked) {
          expect(tokens()).toEqual(['waiting words']);
          expect(tracker.reported).toMatchObject([{ id: first, priority: waiting }]);
          expect(tracker.reported[0]!.sentAt).toBe(1_000_000 + COALESCE_MS);
        } else {
          expect(tokens()).toEqual(['newcomer words']);
          expect(tracker.reported).toMatchObject([{ id: second, priority: newcomer }]);
          expect(tracker.reported[0]!.sentAt).toBe(1_000_000 + 300 + COALESCE_MS);
        }
        expect(queue.waiting()).toBe(0);
      }
    }
  });

  it('[F03] a newcomer that is never sent changes nothing in the queue: the waiting one keeps its words, priority, place and window', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.say(line('outcome', 'Coffee is now one packet.', 'coffee'));
    scheduler.advanceBy(100);
    queue.say(line('outcome', 'Tea is now two packets.'));
    scheduler.advanceBy(100);
    queue.say(line('alert', 'Coffee was scanned again.', 'coffee'));
    queue.say(line('answer', 'Coffee costs eighty rupees.', 'coffee'));
    expect(queue.waiting()).toBe(2);
    // The keyed outcome is still first, in its window, so the one behind it waits too.
    scheduler.advanceBy(COALESCE_MS - 200 - 1);
    expect(tokens()).toEqual([]);
    scheduler.advanceBy(1);
    expect(tokens()).toEqual(['Coffee is now one packet.', 'Tea is now two packets.']);
    expect(tracker.reported.map((utterance) => utterance.priority)).toEqual(['outcome', 'outcome']);
  });

  it('[F03] a keyed outcome in its window still goes before a later answer', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.say(line('outcome', 'the outcome', 'request'));
    queue.say(line('answer', 'the answer'));
    scheduler.advanceBy(0);
    expect(tokens()).toEqual([]);
    scheduler.advanceBy(COALESCE_MS);
    expect(tokens()).toEqual(['the outcome', 'the answer']);
  });
});

describe('[F03] speech queue: never talking over the caller', () => {
  it('[F03] an alert waits while the caller speaks and for the quiet window after', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.callerSpoke(false);
    queue.say(line('alert', 'an alert'));
    queue.say(line('answer', 'an answer'));
    scheduler.advanceBy(1_000);
    queue.callerSpoke(false);
    scheduler.advanceBy(1_000);
    queue.callerSpoke(true);
    scheduler.advanceBy(QUIET_MS - 1);
    expect(tokens()).toEqual(['an answer']);
    scheduler.advanceBy(1);
    expect(tokens()).toEqual(['an answer', 'an alert']);
  });

  it('[F03] an interruption also holds alerts for the quiet window', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.callerInterrupted();
    queue.say(line('alert', 'an alert'));
    scheduler.advanceBy(QUIET_MS - 1);
    expect(tokens()).toEqual([]);
    scheduler.advanceBy(1);
    expect(tokens()).toEqual(['an alert']);
  });

  it('[F03] alerts are not spoken in pause mode; outcomes and answers are', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.setPaused(true);
    queue.say(line('alert', 'an alert'));
    queue.say(line('outcome', 'an outcome'));
    queue.say(line('answer', 'an answer'));
    scheduler.advanceBy(60_000);
    expect(tokens()).toEqual(['an outcome', 'an answer']);
    queue.setPaused(false);
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['an outcome', 'an answer', 'an alert']);
  });
});

describe('[T12] speech queue: interrupted outcomes and repeat', () => {
  it('[T12] an interrupted outcome is kept and said again at the next pause, before any alert', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.say(line('outcome', 'Coffee is now one packet.'));
    scheduler.advanceBy(0);
    queue.callerInterrupted();
    queue.say(line('alert', 'an alert'));
    queue.say(line('answer', 'an answer'));
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['Coffee is now one packet.', 'an answer']);
    expect(queue.waiting()).toBe(2);
    scheduler.advanceBy(QUIET_MS);
    expect(tokens()).toEqual([
      'Coffee is now one packet.',
      'an answer',
      'Coffee is now one packet.',
      'an alert',
    ]);
  });

  it('[T12] the tracker saying an outcome was cut off also keeps it', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.say(line('outcome', 'the outcome'));
    scheduler.advanceBy(0);
    tracker.set(tracker.reported[0]!.id, 'interrupted');
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['the outcome', 'the outcome']);
  });

  it('[T12] an outcome known to have finished is not said again', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.say(line('outcome', 'the outcome'));
    scheduler.advanceBy(0);
    tracker.set(tracker.reported[0]!.id, 'finished');
    queue.callerInterrupted();
    scheduler.advanceBy(QUIET_MS);
    expect(tokens()).toEqual(['the outcome']);
  });

  it('[T12] an outcome sent before the caller last finished speaking is not taken as interrupted', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.say(line('outcome', 'the outcome'));
    scheduler.advanceBy(0);
    queue.callerSpoke(true);
    queue.callerInterrupted();
    scheduler.advanceBy(QUIET_MS);
    expect(tokens()).toEqual(['the outcome']);
  });

  it('[T12] one interruption keeps an outcome once', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.say(line('outcome', 'the outcome'));
    scheduler.advanceBy(0);
    queue.callerInterrupted();
    tracker.set(tracker.reported[0]!.id, 'interrupted');
    queue.callerInterrupted();
    scheduler.advanceBy(QUIET_MS);
    expect(tokens()).toEqual(['the outcome', 'the outcome']);
  });

  it('[T12] an interruption that is about some lines alone keeps those outcomes, and leaves the others for a later one', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.say(line('outcome', 'the first'));
    queue.say(line('outcome', 'the second'));
    scheduler.advanceBy(0);
    const first = tracker.reported[0]!.id;
    queue.callerInterrupted((id) => id === first);
    expect(queue.waiting()).toBe(1);
    scheduler.advanceBy(QUIET_MS);
    expect(tokens()).toEqual(['the first', 'the second', 'the first']);
    // About none of them: nothing is kept, and nothing is forgotten.
    queue.callerInterrupted(() => false);
    scheduler.advanceBy(QUIET_MS);
    expect(tokens()).toHaveLength(3);
    queue.callerInterrupted();
    scheduler.advanceBy(QUIET_MS);
    expect(tokens().slice(3).sort()).toEqual(['the first', 'the second']);
  });

  it('[F03] an interruption that is about no line at all still holds alerts for the quiet window', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.callerInterrupted(() => false);
    queue.say(line('alert', 'an alert'));
    scheduler.advanceBy(QUIET_MS - 1);
    expect(tokens()).toEqual([]);
    scheduler.advanceBy(1);
    expect(tokens()).toEqual(['an alert']);
  });

  it('[T12] an outcome interrupted again and again is said again a bounded number of times', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.say(line('outcome', 'the outcome'));
    for (let round = 0; round < MAX_OUTCOME_REPLAYS + 3; round += 1) {
      scheduler.advanceBy(0);
      queue.callerInterrupted();
      scheduler.advanceBy(QUIET_MS);
    }
    expect(tokens()).toHaveLength(MAX_OUTCOME_REPLAYS + 1);
  });

  it('[T12] repeat says the last answer again from the latest state', () => {
    const { queue, scheduler, tokens } = fixture();
    let total = 'one thousand one hundred and forty rupees';
    queue.say({ priority: 'answer', render: () => `The total is ${total}.` });
    scheduler.advanceBy(0);
    total = 'nine hundred rupees';
    const id = queue.repeat();
    expect(id).not.toBeNull();
    scheduler.advanceBy(0);
    expect(tokens()).toEqual([
      'The total is one thousand one hundred and forty rupees.',
      'The total is nine hundred rupees.',
    ]);
  });

  it('[T12] repeat says an interrupted outcome before the repeated answer, without waiting', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.say(line('answer', 'the answer'));
    queue.say(line('outcome', 'the outcome'));
    scheduler.advanceBy(0);
    queue.callerInterrupted();
    queue.repeat();
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['the outcome', 'the answer', 'the outcome', 'the answer']);
  });

  it('[T12] repeat with nothing to repeat returns null; the gate speech is never repeated', () => {
    const { queue, scheduler, tokens } = fixture();
    expect(queue.repeat()).toBeNull();
    queue.say(line('answer', 'Ask the cashier to change two packets to one?'), { gate: true });
    queue.say(line('outcome', 'an outcome'));
    queue.say(line('alert', 'an alert'));
    scheduler.advanceBy(0);
    expect(queue.repeat()).toBeNull();
    scheduler.advanceBy(0);
    expect(tokens()).toEqual([
      'an outcome',
      'Ask the cashier to change two packets to one?',
      'an alert',
    ]);
  });
});

describe('[T12] speech queue: platform errors', () => {
  it('[T12] the speech sent most recently is queued again once', () => {
    const { queue, scheduler, tokens, capture } = fixture();
    queue.say(line('answer', 'first'));
    queue.say(line('answer', 'second'));
    scheduler.advanceBy(0);
    queue.platformError();
    scheduler.advanceBy(0);
    queue.platformError();
    queue.platformError();
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['first', 'second', 'second']);
    expect(capture.records().map((record) => record.event)).toEqual([
      'speechSent',
      'speechSent',
      'speechQueuedAgain',
      'speechSent',
    ]);
    expect(capture.textWithoutOwnedNumbers()).not.toContain('second');
  });

  it('[T12] gate speech and speech known to have played are not queued again', () => {
    const { queue, scheduler, tokens, tracker } = fixture();
    queue.say(line('answer', 'a readback'), { gate: true });
    scheduler.advanceBy(0);
    queue.platformError();
    queue.say(line('answer', 'an answer'));
    scheduler.advanceBy(0);
    tracker.set(tracker.reported[1]!.id, 'finished');
    queue.platformError();
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['a readback', 'an answer']);
  });

  it('[T12] an error before anything was sent changes nothing', () => {
    const { queue, scheduler, port } = fixture();
    queue.platformError();
    scheduler.advanceBy(0);
    expect(port.sent).toEqual([]);
  });

  it('[T13] a notice said again replaces its waiting copy, without any wait', () => {
    const { queue, scheduler, tokens } = fixture();
    queue.say(line('safety', 'notice'), { replaceKey: 'notice' });
    scheduler.advanceBy(0);
    queue.platformError();
    queue.say(line('safety', 'other notice'), { replaceKey: 'other' });
    queue.say(line('safety', 'notice'), { replaceKey: 'notice' });
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['notice', 'other notice', 'notice']);
    // A copy that was already sent is not taken back: only waiting speech is replaced.
    queue.platformError();
    scheduler.advanceBy(0);
    queue.say(line('safety', 'notice'), { replaceKey: 'notice' });
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['notice', 'other notice', 'notice', 'notice', 'notice']);
  });
});

describe('[F03] speech queue: control messages, finishing and closing', () => {
  it('[F03] a control message goes out at once, ahead of waiting speech, only after start', () => {
    const { queue, scheduler, types } = fixture({ start: false });
    const config = relayMessages.outbound.config({ session: { interruptible: 'dtmf' } });
    expect(queue.sendControl(config)).toBe(false);
    queue.start();
    queue.say(line('answer', 'an answer'));
    expect(queue.sendControl(config)).toBe(true);
    scheduler.advanceBy(0);
    expect(types()).toEqual(['config', 'text']);
  });

  it('[F03] finish sends the waiting speech, cutting windows short and dropping alerts, then end once', () => {
    const { queue, scheduler, types, tokens } = fixture();
    queue.say(line('alert', 'an alert'));
    queue.say(line('outcome', 'keyed outcome', 'request'));
    queue.say(line('answer', 'goodbye'));
    queue.finish();
    queue.finish();
    scheduler.advanceBy(0);
    expect(tokens()).toEqual(['keyed outcome', 'goodbye']);
    expect(types()).toEqual(['text', 'text', 'end']);
    queue.say(line('answer', 'too late'));
    expect(queue.repeat()).toBeNull();
    scheduler.advanceBy(10_000);
    expect(types()).toEqual(['text', 'text', 'end']);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F03] finish before start waits for start', () => {
    const { queue, scheduler, types } = fixture({ start: false });
    queue.finish();
    scheduler.advanceBy(1_000);
    expect(types()).toEqual([]);
    queue.start();
    scheduler.advanceBy(0);
    expect(types()).toEqual(['end']);
  });

  it('[F03] after close nothing is sent and no timer is left', () => {
    const { queue, scheduler, port } = fixture();
    queue.say(line('answer', 'waiting'));
    queue.callerSpoke(true);
    queue.say(line('alert', 'held'));
    queue.close();
    expect(scheduler.pendingCount()).toBe(0);
    queue.say(line('answer', 'after'));
    queue.finish();
    expect(queue.sendControl(relayMessages.outbound.end())).toBe(false);
    scheduler.advanceBy(10_000);
    expect(port.sent).toEqual([]);
    expect(queue.waiting()).toBe(0);
  });
});
