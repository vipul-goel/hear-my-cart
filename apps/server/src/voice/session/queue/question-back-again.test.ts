import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage } from '../../twilio/types.js';
import { createScriptedPlaybackTracker } from '../playback/index.js';
import { SPEECH_PRIORITIES, type SpeechPriority, type UtteranceId } from '../types.js';
import { createSpeechQueue, type CallSpeechQueue, type SayOptions } from './speech-queue.js';

/*
 * Where a question that the call asked back is queued again after a platform error
 * (docs/FEATURES.md, section 6.5 and F08; docs/TEST_PLAN.md, T06 and T12). The line sent last is
 * queued again after such an error. When that line is a question back and the caller has pressed or
 * said something since, a new reading of the readback, or the answer to a key, waits to be sent. The
 * question must not be the last thing said after one of those: a 1 could be meant for it, and would
 * send or withdraw what waits. So its copy goes out in the question's old place, ahead of them.
 */

const COALESCE_MS = 750;
const QUIET_MS = 1_500;

const ASKED_BACK = 'Do you mean tea?';
const READING = 'Ask the cashier to change two packets to one?';
const NOT_COUNTED = 'Nothing was sent yet. Let me ask again.';
const ONE_HELD = 'That 1 did not count. Nothing was sent.';
const TOTAL = 'Your total is ten rupees.';

function fixture() {
  const scheduler = createFakeScheduler(1_000_000);
  const sent: OutboundRelayMessage[] = [];
  const tracker = createScriptedPlaybackTracker();
  const queue: CallSpeechQueue = createSpeechQueue({
    port: { open: true, send: (message) => sent.push(message) > 0, close: () => undefined },
    outbound: relayMessages.outbound,
    clock: scheduler,
    scheduler,
    tracker,
    logger: createLogger({ destination: createLineCapture().destination }),
    coalesceMs: COALESCE_MS,
    quietMs: QUIET_MS,
  });
  queue.start();
  const say = (
    text: string,
    options: SayOptions = {},
    priority: SpeechPriority = 'answer',
    coalesceKey?: string,
  ): UtteranceId =>
    queue.say(
      coalesceKey === undefined
        ? { priority, render: () => text }
        : { priority, render: () => text, coalesceKey },
      options,
    );
  /** What waits and is due is sent. */
  const send = (): void => {
    scheduler.advanceBy(0);
  };
  /** Every text sent, in order. */
  const texts = (): string[] =>
    sent.flatMap((message) => (message.type === 'text' ? [message.token] : []));
  return { queue, scheduler, tracker, say, send, texts };
}

/** A call that has just sent a question back, at this priority, and nothing after it. */
function askedBack(priority: SpeechPriority = 'answer') {
  const f = fixture();
  const question = f.queue.say({ priority, render: () => ASKED_BACK, asksBack: true });
  f.send();
  expect(f.texts()).toEqual([ASKED_BACK]);
  expect(f.queue.lastLine()).toMatchObject({ id: question, asksBack: true });
  return { ...f, question };
}

describe('[T06] a question back that is queued again after a platform error', () => {
  it('[T06] with nothing waiting it is said again, once, as any line is, and stays marked', () => {
    const { queue, send, texts, question } = askedBack();
    expect(queue.platformError()).toBeNull();
    expect(queue.waiting()).toBe(1);
    send();
    expect(texts()).toEqual([ASKED_BACK, ASKED_BACK]);
    expect(queue.lastLine()?.asksBack).toBe(true);
    expect(queue.lastLine()?.id, 'the copy').not.toBe(question);
    // Neither the question nor its copy is queued a second time.
    expect(queue.platformError()).toBeNull();
    send();
    expect(texts()).toEqual([ASKED_BACK, ASKED_BACK]);
  });

  it('[T06] a reading of the gate that was queued after it comes after its copy, and is the last line said', () => {
    const { queue, say, send, texts } = askedBack();
    const reading = say(READING, { gate: true });
    expect(queue.platformError(), 'the line sent last is not the gate’s').toBeNull();
    send();
    expect(texts()).toEqual([ASKED_BACK, ASKED_BACK, READING]);
    expect(queue.lastLine()).toMatchObject({ id: reading, asksBack: false });

    // A line that asks for an answer to that reading leaves it the last, as ever.
    say('Please say yes or no.', { gate: true, asksFor: reading });
    send();
    expect(queue.lastLine()?.id).toBe(reading);
    // From now on an error is about a line of the gate, which is told and decides for itself.
    expect(queue.platformError()).not.toBeNull();
    send();
    expect(texts()).toHaveLength(4);
  });

  it('[T06] so do the gate’s line for a yes that did not count and the reading after it, in their order', () => {
    const { queue, say, send, texts } = askedBack();
    say(NOT_COUNTED, { gate: true });
    const reading = say(READING, { gate: true });
    queue.platformError();
    send();
    expect(texts()).toEqual([ASKED_BACK, ASKED_BACK, NOT_COUNTED, READING]);
    expect(queue.lastLine()?.id).toBe(reading);
  });

  it('[T06] an answer that was queued after it comes after its copy, and is what a repeat says again', () => {
    const { queue, say, send, texts } = askedBack();
    const held = say(ONE_HELD);
    queue.platformError();
    send();
    expect(texts()).toEqual([ASKED_BACK, ASKED_BACK, ONE_HELD]);
    expect(queue.lastLine()).toMatchObject({ id: held, asksBack: false });
    queue.repeat();
    send();
    expect(texts().at(-1), 'the last answer that was said').toBe(ONE_HELD);
    expect(queue.lastLine()?.asksBack).toBe(false);
  });

  it('[T06] after a reading of the gate a repeat still says the question back, the last answer of the flow, and marks it', () => {
    const { queue, say, send, texts } = askedBack();
    say(READING, { gate: true });
    queue.platformError();
    send();
    queue.repeat();
    send();
    expect(texts()).toEqual([ASKED_BACK, ASKED_BACK, READING, ASKED_BACK]);
    expect(queue.lastLine()?.asksBack).toBe(true);
  });

  it.each(SPEECH_PRIORITIES.map((priority) => ({ priority })))(
    '[T06] a line at priority $priority that waits: the priorities above an answer still go first, and all else follows the copy',
    ({ priority }) => {
      const { queue, say, send, texts } = askedBack();
      say('Something else.', {}, priority);
      queue.platformError();
      send();
      const first = priority === 'safety' || priority === 'outcome';
      expect(texts()).toEqual(
        first
          ? [ASKED_BACK, 'Something else.', ASKED_BACK]
          : [ASKED_BACK, ASKED_BACK, 'Something else.'],
      );
    },
  );

  it('[T06] with every kind waiting: safety, outcome, the copy, then the answers and the gate’s lines as they were queued, then the alert', () => {
    const { queue, say, send, texts } = askedBack();
    say('An alert.', {}, 'alert');
    say(ONE_HELD);
    say('An outcome.', {}, 'outcome');
    say(READING, { gate: true });
    say('A notice.', {}, 'safety');
    queue.platformError();
    send();
    expect(texts()).toEqual([
      ASKED_BACK,
      'A notice.',
      'An outcome.',
      ASKED_BACK,
      ONE_HELD,
      READING,
      'An alert.',
    ]);
  });

  it('[T06] an alert that was queued before the question and still waits for the caller to be quiet stays behind both', () => {
    const f = fixture();
    f.queue.callerSpoke(true);
    f.say('An alert.', {}, 'alert');
    f.queue.say({ priority: 'answer', render: () => ASKED_BACK, asksBack: true });
    f.send();
    f.say(READING, { gate: true });
    f.queue.platformError();
    f.send();
    expect(f.texts()).toEqual([ASKED_BACK, ASKED_BACK, READING]);
    f.scheduler.advanceBy(QUIET_MS);
    expect(f.texts()).toEqual([ASKED_BACK, ASKED_BACK, READING, 'An alert.']);
  });

  it('[T06] a line of its priority that was queued before the question back was sent before it, and is not said again: only the line sent last is', () => {
    const f = fixture();
    f.say(TOTAL, {}, 'answer', 'total');
    f.queue.say({ priority: 'answer', render: () => ASKED_BACK, asksBack: true });
    f.send();
    expect(f.texts(), 'the question back does not pass the line that waits out its window').toEqual(
      [],
    );
    f.scheduler.advanceBy(COALESCE_MS);
    expect(f.texts()).toEqual([TOTAL, ASKED_BACK]);
    f.say(READING, { gate: true });
    f.queue.platformError();
    f.send();
    expect(f.texts()).toEqual([TOTAL, ASKED_BACK, ASKED_BACK, READING]);
  });

  it('[T06] an answer that was queued before a question back of a higher priority, and waits out its window, comes after the copy as it came after the question', () => {
    const f = fixture();
    f.say(TOTAL, {}, 'answer', 'total');
    f.queue.say({ priority: 'outcome', render: () => ASKED_BACK, asksBack: true });
    f.send();
    expect(f.texts()).toEqual([ASKED_BACK]);
    f.queue.platformError();
    f.scheduler.advanceBy(COALESCE_MS);
    expect(f.texts()).toEqual([ASKED_BACK, ASKED_BACK, TOTAL]);
  });

  it('[T06] the order holds when what waits is sent only after a window: behind an outcome that waits out its own, and ahead of an answer that does', () => {
    const behind = askedBack();
    behind.say('An outcome.', {}, 'outcome', 'request');
    behind.say(READING, { gate: true });
    behind.queue.platformError();
    behind.send();
    expect(behind.texts(), 'the outcome is not due yet, and nothing passes it').toEqual([
      ASKED_BACK,
    ]);
    behind.scheduler.advanceBy(COALESCE_MS);
    expect(behind.texts()).toEqual([ASKED_BACK, 'An outcome.', ASKED_BACK, READING]);

    const ahead = askedBack();
    ahead.say(TOTAL, {}, 'answer', 'total');
    ahead.say(READING, { gate: true });
    ahead.queue.platformError();
    ahead.send();
    expect(ahead.texts(), 'the copy does not wait for the window of a later line').toEqual([
      ASKED_BACK,
      ASKED_BACK,
    ]);
    ahead.scheduler.advanceBy(COALESCE_MS);
    expect(ahead.texts()).toEqual([ASKED_BACK, ASKED_BACK, TOTAL, READING]);
  });

  it('[T06] an aside changes nothing: one sent since is passed over, and one that waits comes after the copy', () => {
    const sent = askedBack();
    sent.say('One moment.', { aside: true });
    sent.send();
    sent.say(READING, { gate: true });
    expect(sent.queue.platformError()).toBeNull();
    sent.send();
    expect(sent.texts()).toEqual([ASKED_BACK, 'One moment.', ASKED_BACK, READING]);

    const waits = askedBack();
    waits.say('One moment.', { aside: true });
    waits.queue.platformError();
    waits.send();
    expect(waits.texts()).toEqual([ASKED_BACK, ASKED_BACK, 'One moment.']);
  });

  it('[T06] a question back that the caller is known to have heard, or to have cut off, is not said again, with lines waiting or without', () => {
    for (const known of ['finished', 'interrupted'] as const) {
      const { queue, tracker, say, send, texts, question } = askedBack();
      if (known === 'finished') tracker.finish(question);
      else tracker.interrupt(question);
      say(READING, { gate: true });
      expect(queue.platformError()).toBeNull();
      send();
      expect(texts(), known).toEqual([ASKED_BACK, READING]);
    }
  });

  it('[T12] every other line is queued again behind what waits, as before', () => {
    const f = fixture();
    f.say(TOTAL);
    f.send();
    f.say(ONE_HELD);
    f.say(READING, { gate: true });
    f.queue.platformError();
    f.send();
    expect(f.texts()).toEqual([TOTAL, ONE_HELD, READING, TOTAL]);

    // A mark that is not the plain word true is none.
    const unmarked = fixture();
    unmarked.queue.say({
      priority: 'answer',
      render: () => ASKED_BACK,
      asksBack: 'true' as never,
    });
    unmarked.send();
    unmarked.say(READING, { gate: true });
    unmarked.queue.platformError();
    unmarked.send();
    expect(unmarked.texts()).toEqual([ASKED_BACK, READING, ASKED_BACK]);
  });

  it('[T06] nothing is dropped, and nothing is sent twice: every line that waited is sent once, whatever waited', () => {
    const { queue, say, send, texts, scheduler } = askedBack();
    const waiting = ['A notice.', 'An outcome.', ONE_HELD, NOT_COUNTED, READING, 'An alert.'];
    say('An alert.', {}, 'alert');
    say('An outcome.', {}, 'outcome');
    say(ONE_HELD);
    say(NOT_COUNTED, { gate: true });
    say('A notice.', {}, 'safety');
    say(READING, { gate: true });
    queue.platformError();
    queue.platformError();
    send();
    scheduler.advanceBy(10_000);
    expect(texts().slice(1).sort()).toEqual([...waiting, ASKED_BACK].sort());
    expect(queue.waiting()).toBe(0);
  });
});
