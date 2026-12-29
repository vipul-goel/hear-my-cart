import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage } from '../../twilio/types.js';
import { createFailClosedPlaybackTracker } from '../playback/index.js';
import { SPEECH_PRIORITIES, type SpeechPriority } from '../types.js';
import { createSpeechQueue, type CallSpeechQueue, type SayOptions } from './speech-queue.js';

/*
 * Which line the call has said last (docs/FEATURES.md, sections 6.5 and 6.8; docs/TEST_PLAN.md, T06).
 * A spoken yes counts for a readback only while nothing else was said since, so every line that is
 * sent counts here, whoever queued it, and nothing that waits does.
 */

const QUIET_MS = 1_500;

function fixture() {
  const scheduler = createFakeScheduler(1_000_000);
  /** What the socket does with a message: it takes it, refuses it or fails. */
  let socket: 'takes' | 'refuses' | 'fails' = 'takes';
  const sent: OutboundRelayMessage[] = [];
  const queue: CallSpeechQueue = createSpeechQueue({
    port: {
      get open() {
        return socket !== 'refuses';
      },
      send(message) {
        if (socket === 'fails') throw new Error('the socket failed');
        if (socket === 'refuses') return false;
        sent.push(message);
        return true;
      },
      close: () => undefined,
    },
    outbound: relayMessages.outbound,
    clock: scheduler,
    scheduler,
    tracker: createFailClosedPlaybackTracker(),
    logger: createLogger({ destination: createLineCapture().destination }),
    coalesceMs: 750,
    quietMs: QUIET_MS,
  });
  queue.start();
  const say = (text: string, options?: SayOptions, priority: SpeechPriority = 'answer') =>
    queue.say({ priority, render: () => text }, options);
  return {
    queue,
    scheduler,
    sent,
    say,
    socketDoes: (what: typeof socket) => {
      socket = what;
    },
    /** What waits is sent. */
    send: () => {
      scheduler.advanceBy(0);
    },
    lastId: () => queue.lastLine()?.id ?? null,
  };
}

/** A readback that has just been sent, as the consent gate says one. */
function afterReadback() {
  const f = fixture();
  const reading = f.say('Do you want two?', { gate: true });
  f.send();
  expect(f.lastId()).toBe(reading);
  return { ...f, reading };
}

describe('[T06] the last line the call has said', () => {
  it('[T06] there is none before the first one is sent, and it is known from then on with the time it was sent', () => {
    const { queue, say, send, scheduler, lastId } = fixture();
    expect(queue.lastLine()).toBeNull();
    const first = say('One.');
    expect(queue.lastLine(), 'it only waits').toBeNull();
    scheduler.advanceBy(40);
    expect(queue.lastLine()).toEqual({ id: first, sentAt: 1_000_000, asksBack: false });
    expect(Object.isFrozen(queue.lastLine())).toBe(true);
    const second = say('Two.');
    expect(lastId()).toBe(first);
    send();
    expect(queue.lastLine()).toEqual({ id: second, sentAt: 1_000_040, asksBack: false });
  });

  it.each(SPEECH_PRIORITIES.map((priority) => ({ priority })))(
    '[T06] a line at priority $priority counts once it is sent, not while it waits',
    ({ priority }) => {
      const { reading, say, send, lastId } = afterReadback();
      const other = say('Something else.', {}, priority);
      expect(lastId()).toBe(reading);
      send();
      expect(lastId()).toBe(other);
    },
  );

  it('[T06] an aside, a line that is said again, and one queued again after an error count too', () => {
    const aside = afterReadback();
    const moment = aside.say('One moment.', { aside: true });
    aside.send();
    expect(aside.lastId()).toBe(moment);

    const again = fixture();
    again.say('Your total is ten rupees.');
    again.send();
    const reading = again.say('Do you want two?', { gate: true });
    again.send();
    expect(again.lastId()).toBe(reading);
    const repeated = again.queue.repeat();
    again.send();
    expect(again.lastId()).toBe(repeated);
    expect(repeated).not.toBe(reading);

    const refused = fixture();
    const first = refused.say('Your total is ten rupees.');
    refused.send();
    expect(refused.queue.platformError()).toBeNull();
    refused.send();
    expect(refused.lastId(), 'the copy').not.toBe(first);
  });

  it('[T06] an outcome said again after an interruption counts as it is sent', () => {
    const f = fixture();
    f.say('The price was corrected.', {}, 'outcome');
    f.send();
    f.queue.callerInterrupted();
    const reading = f.say('Do you want two?', { gate: true });
    f.send();
    expect(f.lastId()).toBe(reading);
    f.scheduler.advanceBy(QUIET_MS);
    expect(f.sent, 'the outcome came again').toHaveLength(3);
    expect(f.lastId()).not.toBe(reading);
  });

  it('[T06] a line that has no words, that fails to render or that the socket does not take does not count', () => {
    const { reading, queue, say, send, socketDoes, lastId } = afterReadback();
    say('');
    queue.say({
      priority: 'answer',
      render: () => {
        throw new Error('no words');
      },
    });
    send();
    expect(lastId()).toBe(reading);
    socketDoes('refuses');
    say('Something else.');
    send();
    expect(lastId()).toBe(reading);
  });

  it('[T06] when sending a line fails it may have gone out: then nothing is certain to be the last, until the next line', () => {
    const { reading, say, send, socketDoes, queue, lastId } = afterReadback();
    socketDoes('fails');
    say('Something else.');
    send();
    expect(queue.lastLine()).toBeNull();
    socketDoes('takes');
    // Not even the line after which a readback stays the last one brings that readback back.
    const asking = say('Please say yes or no.', { gate: true, asksFor: reading });
    send();
    expect(lastId()).toBe(asking);
  });

  it('[T06] a line that asks for an answer to the readback leaves that readback the last, as often as it is said', () => {
    const { queue, reading, say, send, scheduler } = afterReadback();
    const before = queue.lastLine();
    for (let said = 0; said < 2; said += 1) {
      scheduler.advanceBy(5_000);
      say('Please say yes or no.', { gate: true, asksFor: reading });
      send();
      expect(queue.lastLine(), 'with the time of the readback').toBe(before);
    }
  });

  it('[T06] it does not when something else went out between the two, nor for another readback', () => {
    const between = afterReadback();
    const other = between.say('Tea was scanned.', {}, 'answer');
    const asking = between.say('Please say yes or no.', { gate: true, asksFor: between.reading });
    between.send();
    expect(between.lastId()).toBe(asking);
    expect(asking).not.toBe(other);

    const older = afterReadback();
    const newer = older.say('Do you want three?', { gate: true });
    older.send();
    const late = older.say('Please say yes or no.', { gate: true, asksFor: older.reading });
    older.send();
    expect(older.lastId()).toBe(late);
    expect(late).not.toBe(newer);
  });

  it('[T06] a question the call asks back is marked, and so are a repeat and a copy of it; no other line is', () => {
    const asked = fixture();
    asked.queue.say({ priority: 'answer', render: () => 'Do you mean tea?', asksBack: true });
    asked.send();
    expect(asked.queue.lastLine()?.asksBack).toBe(true);
    asked.queue.platformError();
    asked.send();
    expect(asked.sent).toHaveLength(2);
    expect(asked.queue.lastLine()?.asksBack, 'the copy').toBe(true);
    asked.say('Your total is ten rupees.', { gate: true });
    asked.send();
    expect(asked.queue.lastLine()?.asksBack).toBe(false);
    asked.queue.repeat();
    asked.send();
    expect(asked.queue.lastLine()?.asksBack, 'said again').toBe(true);
    asked.say('Your total is ten rupees.');
    asked.send();
    asked.queue.repeat();
    asked.send();
    expect(asked.queue.lastLine()?.asksBack, 'another answer said again').toBe(false);
  });

  it('[T06] a mark that is not the plain word true is none', () => {
    const { queue, send } = fixture();
    for (const asksBack of ['true', 1, {}, null]) {
      queue.say({
        priority: 'answer',
        render: () => 'Do you mean tea?',
        asksBack: asksBack as never,
      });
      send();
      expect(queue.lastLine()?.asksBack).toBe(false);
    }
  });
});
