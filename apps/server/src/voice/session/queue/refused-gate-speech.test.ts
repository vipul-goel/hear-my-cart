import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger, type LineCapture } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage } from '../../twilio/types.js';
import {
  PLAYBACK_ANSWERS,
  SPEECH_PRIORITIES,
  type PlaybackAnswer,
  type UtteranceId,
} from '../types.js';
import { createSpeechQueue, type CallSpeechQueue } from './speech-queue.js';

/*
 * What the speech queue tells of a platform error (docs/FEATURES.md, F08; docs/EDGE_CASES.md,
 * EC-CALL-16): the utterance sent last, when it is the consent gate's, so that the gate can have it
 * read again. The queue itself never queues the gate's speech again, and everything else it queues
 * again as ever.
 */

const READBACK = 'Ask the cashier to change two packets to one?';

interface Fixture {
  readonly queue: CallSpeechQueue;
  readonly scheduler: FakeScheduler;
  readonly capture: LineCapture;
  readonly port: { open: boolean };
  /** Queues a line and sends it. */
  said(text: string, options?: { gate?: boolean }): UtteranceId;
  send(): void;
  tokens(): string[];
}

/** A queue whose tracker gives one answer for every utterance. */
function fixture(answer: PlaybackAnswer = 'not-finished'): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  const sent: OutboundRelayMessage[] = [];
  const port = {
    open: true,
    send(message: OutboundRelayMessage): boolean {
      if (port.open) sent.push(message);
      return port.open;
    },
    close: () => undefined,
  };
  const queue = createSpeechQueue({
    port,
    outbound: relayMessages.outbound,
    clock: scheduler,
    scheduler,
    tracker: {
      variant: 'scripted',
      utteranceSent: () => undefined,
      observe: () => undefined,
      answer: () => answer,
      onChange: () => () => undefined,
      observedShapes: () => [],
    },
    logger: createLogger({ destination: capture.destination }),
    coalesceMs: 750,
    quietMs: 1_500,
  });
  queue.start();
  const fx: Fixture = {
    queue,
    scheduler,
    capture,
    port,
    said(text, options) {
      const id = queue.say({ priority: 'answer', render: () => text }, options);
      fx.send();
      return id;
    },
    send() {
      scheduler.advanceBy(0);
    },
    tokens: () => sent.flatMap((message) => (message.type === 'text' ? [message.token] : [])),
  };
  return fx;
}

describe('[T12] speech queue: a platform error after speech of the consent gate', () => {
  it.each(PLAYBACK_ANSWERS)(
    '[T12] speech queue: the ID of the gate’s speech sent last is given (%s), at every error until something else is sent, and nothing is queued again',
    (answer) => {
      const fx = fixture(answer);
      fx.said('An answer.');
      const first = fx.said(READBACK, { gate: true });
      expect(fx.queue.platformError()).toBe(first);
      expect(fx.queue.platformError(), 'the next error').toBe(first);
      expect(fx.queue.waiting()).toBe(0);
      const second = fx.said(READBACK, { gate: true });
      expect(second).not.toBe(first);
      expect(fx.queue.platformError(), 'the reading after it').toBe(second);
      fx.scheduler.advanceBy(60_000);
      expect(fx.tokens()).toEqual(['An answer.', READBACK, READBACK]);
      expect(fx.capture.records().map(({ event }) => event)).toEqual([
        'speechSent',
        'speechSent',
        'speechSent',
      ]);
    },
  );

  it.each(SPEECH_PRIORITIES)(
    '[T12] speech queue: when a line of the call itself (%s) was sent after the gate’s speech, no ID is given, and that line is queued again once',
    (priority) => {
      const fx = fixture();
      expect(fx.queue.platformError(), 'before anything was sent').toBeNull();
      fx.said(READBACK, { gate: true });
      fx.queue.say({ priority, render: () => 'A line of the call.' });
      fx.send();
      expect(fx.queue.platformError()).toBeNull();
      expect(fx.queue.platformError()).toBeNull();
      fx.send();
      expect(fx.queue.platformError(), 'the line said again').toBeNull();
      fx.send();
      expect(fx.tokens()).toEqual([READBACK, 'A line of the call.', 'A line of the call.']);
    },
  );

  it('[T12] speech queue: the gate’s speech that still waits, rendered to no words, or was not taken by the socket is not the one sent last', () => {
    const waiting = fixture();
    waiting.said('An answer.');
    const readback = waiting.queue.say(
      { priority: 'answer', render: () => READBACK },
      { gate: true },
    );
    expect(waiting.queue.platformError(), 'still waiting').toBeNull();
    waiting.send();
    expect(waiting.tokens()).toEqual(['An answer.', READBACK, 'An answer.']);
    expect(waiting.queue.cancel(readback), 'sent once').toBe(false);

    const empty = fixture();
    empty.said('An answer.');
    empty.said('', { gate: true });
    expect(empty.queue.platformError(), 'no words').toBeNull();

    const refused = fixture();
    refused.said('An answer.');
    refused.port.open = false;
    refused.said(READBACK, { gate: true });
    expect(refused.queue.platformError(), 'a closed socket').toBeNull();
  });
});
