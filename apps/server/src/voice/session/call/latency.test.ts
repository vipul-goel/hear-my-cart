import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  VersionSchema,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import type { MetricsRecorder } from '../../../metrics/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { createScriptedPlaybackTracker } from '../playback/index.js';
import type { CallFlow, CallSession, SpeechTurn } from '../types.js';
import { createCallSession } from './call-session.js';

/*
 * The two latencies of docs/TRD.md, section 16, as the call session takes them: from a final caller
 * prompt to the first text of the reply, and from a verified change to the text that tells of it.
 */

const QUIET_MS = 1_500;
const COALESCE_MS = 750;
const PROMPT = { type: 'prompt', voicePrompt: 'What is my total?', last: true };
const FAULT = 'a recorder that fails';

interface Harness {
  readonly session: CallSession;
  readonly scheduler: FakeScheduler;
  /** The arguments of every call of the recorder, in order. */
  readonly recorded: unknown[][];
  /** What the flow does with a final prompt. Set by each test. */
  readonly on: { speech: (turn: SpeechTurn) => void };
  readonly port: { takes: boolean };
  say(words: string): void;
  deliver(wire: Record<string, unknown>): void;
  tokens(): string[];
}

/** A call whose recorder keeps what it is given; `null` gives the session none. */
function harness(record: (() => void) | null = () => undefined): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: createLineCapture().destination });
  const texts: string[] = [];
  const recorded: unknown[][] = [];
  const port = { takes: true };
  const on: Harness['on'] = { speech: () => undefined };
  const metrics: MetricsRecorder = {
    latency(...given) {
      recorded.push(given);
      record?.();
    },
  };
  const flow: CallFlow = {
    prompts: {
      consentUncertain: () => 'I could not confirm that the message finished playing.',
      answerNotCounted: () => 'Nothing was sent yet.',
      answerTooEarly: () => 'That came too early.',
      readbackStopped: () => 'The message was interrupted three times, so nothing was sent.',
      feedLoss: () => 'There is a connection problem.',
    },
    started: () => undefined,
    key: () => undefined,
    digitsCollected: () => undefined,
    speech: (turn) => {
      on.speech(turn);
    },
    consented: () => undefined,
    confirmationEnded: () => undefined,
    callerActive: () => undefined,
    ended: () => undefined,
  };
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port: {
      open: true,
      send(message) {
        if (!port.takes) return false;
        if (message.type === 'text') texts.push(message.token);
        return true;
      },
      close: () => undefined,
    },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: { consentGuardMs: 300, alertQuietMs: QUIET_MS, coalesceMs: COALESCE_MS },
    tracker: createScriptedPlaybackTracker(),
    flow,
    ...(record === null ? {} : { metrics }),
  });
  session.start();
  return {
    session,
    scheduler,
    recorded,
    on,
    port,
    say: (words) => {
      session.speech.say({ priority: 'answer', render: () => words });
    },
    deliver(wire) {
      const message = relayMessages.parseInbound(JSON.stringify(wire));
      if (message.type === 'setup') throw new Error('not a call message');
      session.onMessage(message);
    },
    tokens: () => [...texts],
  };
}

describe('[F10] reply latency: from a final prompt to the first text said in answer to it', () => {
  it('[F10] an answer queued in a later action of the turn is measured from the prompt, once, by its first text', () => {
    const h = harness();
    h.on.speech = ({ turn }) => {
      h.scheduler.schedule(420, () => {
        turn.act(() => {
          h.say('Your total is nine hundred rupees.');
          h.say('Anything else?');
        });
      });
    };
    h.deliver(PROMPT);
    h.scheduler.advanceBy(419);
    expect(h.recorded).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.tokens()).toEqual(['Your total is nine hundred rupees.', 'Anything else?']);
    expect(h.recorded).toEqual([['reply', 420]]);
  });

  it('[F10] an answer queued at once counts, and each final prompt is measured on its own', () => {
    const h = harness();
    h.on.speech = () => {
      h.say('One.');
    };
    h.deliver(PROMPT);
    h.scheduler.advanceBy(0);
    h.scheduler.advanceBy(5_000);
    h.deliver(PROMPT);
    h.scheduler.advanceBy(0);
    expect(h.recorded).toEqual([
      ['reply', 0],
      ['reply', 0],
    ]);
  });

  it('[F10] a readback the gate says in the turn counts', () => {
    const h = harness();
    h.on.speech = ({ turn }) => {
      h.scheduler.schedule(300, () => {
        turn.act(() => {
          h.session.gate.begin({
            subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
            targetVersion: VersionSchema.parse(5),
            currentTargetVersion: () => VersionSchema.parse(5),
            readback: () => 'Press 1 after the prompt.',
            expiresAt: h.scheduler.now() + 45_000,
          });
        });
      });
    };
    h.deliver(PROMPT);
    h.scheduler.advanceBy(300);
    expect(h.tokens()).toEqual(['Press 1 after the prompt.']);
    expect(h.recorded).toEqual([['reply', 300]]);
  });

  it('[F10] an alert, a safety notice and a line queued outside the turn are no reply; the reply after them is', () => {
    const h = harness();
    h.on.speech = ({ turn }) => {
      h.session.speech.say({ priority: 'safety', render: () => 'Feed loss.' });
      h.session.speech.say({ priority: 'alert', render: () => 'Rice was added.' });
      h.scheduler.schedule(4_000, () => {
        turn.act(() => {
          h.say('The reply.');
        });
      });
    };
    h.deliver(PROMPT);
    h.scheduler.advanceBy(1_000);
    h.say('From elsewhere.');
    h.scheduler.advanceBy(2_999);
    expect(h.tokens()).toEqual(['Feed loss.', 'From elsewhere.', 'Rice was added.']);
    expect(h.recorded).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.recorded).toEqual([['reply', 4_000]]);
  });

  it('[F10] an answer that a newer prompt overtakes is not said and not measured', () => {
    const h = harness();
    h.on.speech = ({ turn }) => {
      h.scheduler.schedule(500, () => {
        turn.act(() => {
          h.say('The reply.');
        });
      });
    };
    h.deliver(PROMPT);
    h.scheduler.advanceBy(200);
    h.deliver(PROMPT);
    h.scheduler.advanceBy(10_000);
    expect(h.tokens()).toEqual(['The reply.']);
    expect(h.recorded).toEqual([['reply', 500]]);
  });

  it('[F10] a prompt that is not final, and a final one in pause, start no measurement', () => {
    const h = harness();
    h.on.speech = () => {
      h.say('The reply.');
    };
    h.deliver({ ...PROMPT, last: false });
    h.say('From elsewhere.');
    h.scheduler.advanceBy(10_000);
    h.session.setPaused(true);
    h.deliver(PROMPT);
    h.scheduler.advanceBy(10_000);
    expect(h.tokens()).toEqual(['From elsewhere.']);
    expect(h.recorded).toEqual([]);
  });

  it('[F10] a line with no words is no reply; the first line of the turn with words is', () => {
    const h = harness();
    h.on.speech = ({ turn }) => {
      h.say('');
      h.scheduler.schedule(250, () => {
        turn.act(() => {
          h.say('The reply.');
        });
      });
    };
    h.deliver(PROMPT);
    h.scheduler.advanceBy(249);
    expect(h.recorded).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.recorded).toEqual([['reply', 250]]);
  });

  it('[F10] a reply the socket does not take is measured once it does', () => {
    const h = harness();
    h.on.speech = () => {
      h.say('The reply.');
    };
    h.port.takes = false;
    h.deliver(PROMPT);
    h.scheduler.advanceBy(600);
    expect(h.recorded).toEqual([]);
    h.port.takes = true;
    h.say('From elsewhere.');
    h.scheduler.advanceBy(0);
    expect(h.tokens()).toEqual(['The reply.', 'From elsewhere.']);
    expect(h.recorded).toEqual([['reply', 600]]);
  });

  it('[F10] a line said again because the caller asked is the reply to that prompt', () => {
    const h = harness();
    h.say('Your total is nine hundred rupees.');
    h.scheduler.advanceBy(5_000);
    h.on.speech = ({ turn }) => {
      h.scheduler.schedule(100, () => {
        turn.act(() => {
          h.session.speech.repeat();
        });
      });
    };
    h.deliver(PROMPT);
    h.scheduler.advanceBy(100);
    expect(h.tokens()).toHaveLength(2);
    expect(h.recorded).toEqual([['reply', 100]]);
  });
});

describe('[F10] correction latency: from a verified change to the text that tells of it', () => {
  it('[F10] is measured from the time the line carries, over the wait for coalescing', () => {
    const h = harness();
    const verifiedAt = h.scheduler.now();
    h.scheduler.advanceBy(40);
    h.session.speech.say({
      priority: 'outcome',
      render: () => 'Confirmed on the register.',
      coalesceKey: 'line:a:2',
      verifiedAt,
    });
    h.scheduler.advanceBy(COALESCE_MS - 1);
    expect(h.recorded).toEqual([]);
    h.scheduler.advanceBy(1);
    expect(h.tokens()).toEqual(['Confirmed on the register.']);
    expect(h.recorded).toEqual([['correction', 40 + COALESCE_MS]]);
  });

  it('[F10] an outcome with no such time is not measured, and one said again is measured once', () => {
    const h = harness();
    h.session.speech.say({ priority: 'outcome', render: () => 'Declined.' });
    h.scheduler.advanceBy(COALESCE_MS);
    h.session.speech.say({
      priority: 'outcome',
      render: () => 'Confirmed on the register.',
      verifiedAt: h.scheduler.now(),
    });
    h.scheduler.advanceBy(COALESCE_MS);
    expect(h.recorded).toEqual([['correction', 0]]);
    h.deliver({ type: 'interrupt', utteranceUntilInterrupt: 'Confirmed' });
    h.scheduler.advanceBy(10_000);
    expect(h.tokens().filter((words) => words === 'Confirmed on the register.')).toHaveLength(2);
    expect(h.recorded).toHaveLength(1);
  });

  it('[F10] a line queued again after a platform error is measured once', () => {
    const h = harness();
    h.session.speech.say({
      priority: 'outcome',
      render: () => 'Confirmed on the register.',
      verifiedAt: h.scheduler.now(),
    });
    h.scheduler.advanceBy(0);
    h.deliver({ type: 'error', description: 'a fault' });
    h.scheduler.advanceBy(10_000);
    expect(h.tokens()).toEqual(['Confirmed on the register.', 'Confirmed on the register.']);
    expect(h.recorded).toEqual([['correction', 0]]);
  });

  it('[F10] of two lines under one coalescing key, the one that is said gives the time', () => {
    const h = harness();
    for (const words of ['Replaced.', 'Confirmed on the register.']) {
      h.session.speech.say({
        priority: 'outcome',
        render: () => words,
        coalesceKey: 'line:a:2',
        verifiedAt: h.scheduler.now(),
      });
      h.scheduler.advanceBy(100);
    }
    h.scheduler.advanceBy(10_000);
    expect(h.tokens()).toEqual(['Confirmed on the register.']);
    expect(h.recorded).toEqual([['correction', COALESCE_MS]]);
  });
});

describe('[F10] the recorder changes nothing about a call', () => {
  function call(record: (() => void) | null): Harness {
    const h = harness(record);
    h.on.speech = () => {
      h.say('One.');
      h.say('Two.');
    };
    h.deliver(PROMPT);
    h.session.speech.say({
      priority: 'outcome',
      render: () => 'Confirmed on the register.',
      verifiedAt: h.scheduler.now(),
    });
    h.scheduler.advanceBy(10_000);
    return h;
  }

  it('[F10] one that throws at every measurement, and a session with none, say the same as one that keeps them', () => {
    const kept = call(() => undefined);
    const failing = call(() => {
      throw new Error(FAULT);
    });
    expect(kept.recorded.map(([measure]) => measure)).toEqual(['correction', 'reply']);
    expect(failing.recorded).toEqual(kept.recorded);
    expect(failing.tokens()).toEqual(kept.tokens());
    expect(call(null).tokens()).toEqual(kept.tokens());
    expect(kept.tokens()).toHaveLength(3);
  });
});
