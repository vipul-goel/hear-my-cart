import { CallHandleSchema, CallSidSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { PLATFORM_ERROR, inbound } from '../playback/test-support.js';
import type { CallFlow } from '../types.js';
import { ERRORS_FOR_FEED_LOSS, createCallSession } from './call-session.js';
import { TRACKERS, type Track } from './test-support.js';

/*
 * The words the call session gives its flow as the socket takes an utterance (`CallFlow.lineSent`),
 * so that the flow knows a line of its own from any other (docs/FEATURES.md, F01).
 */

const NOTICE = 'There is a connection problem.';

function call(track: Track, sendThrows: () => boolean = () => false) {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  /** What `lineSent` was given, oldest first. */
  const sent: unknown[][] = [];
  const flow: CallFlow = {
    prompts: {
      consentUncertain: () => 'Nothing was sent.',
      answerNotCounted: () => 'Nothing was sent yet.',
      answerTooEarly: () => 'That came too early.',
      readbackStopped: () => 'The message was interrupted.',
      feedLoss: () => NOTICE,
    },
    started: () => undefined,
    key: () => undefined,
    digitsCollected: () => undefined,
    speech: () => undefined,
    consented: () => undefined,
    confirmationEnded: () => undefined,
    lineSent: (...given: unknown[]) => {
      sent.push(given);
      return () => undefined;
    },
    ended: () => undefined,
  };
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port: {
      open: true,
      send: (message) => {
        if (message.type === 'text' && sendThrows()) throw new Error('The socket failed.');
        return true;
      },
      close: () => undefined,
    },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: { consentGuardMs: 300, alertQuietMs: 1_500, coalesceMs: 750 },
    tracker: track(scheduler, logger),
    flow,
  });
  session.start();
  return { session, scheduler, sent, capture };
}

describe.each(TRACKERS)('[F01] a call with $name', ({ track }) => {
  it('[F01] gives the flow the words of each utterance as the socket takes it, and nothing else', () => {
    const c = call(track);
    c.session.speech.say({ priority: 'answer', render: () => 'Shall I connect you?' });
    c.session.speech.say({ priority: 'outcome', render: () => 'The request was sent.' });
    c.scheduler.advanceBy(0);
    expect(c.sent).toEqual([['The request was sent.'], ['Shall I connect you?']]);
  });

  it('[F01] an utterance whose send failed is not given; the notice of the session sent after it is given as its own words', () => {
    let failing = true;
    const c = call(track, () => failing);
    c.session.speech.say({ priority: 'answer', render: () => 'Shall I connect you?' });
    c.scheduler.advanceBy(0);
    expect(c.sent, 'the send failed').toEqual([]);
    failing = false;
    for (let count = 0; count < ERRORS_FOR_FEED_LOSS; count += 1) {
      c.session.onMessage(inbound(PLATFORM_ERROR));
    }
    c.scheduler.advanceBy(0);
    expect(c.sent).toEqual([[NOTICE]]);
    expect(c.capture.textWithoutLoggerNumbers(), 'no log line holds the words').not.toMatch(
      /connect you|connection problem/,
    );
  });
});
