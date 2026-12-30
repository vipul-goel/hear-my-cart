import {
  CallHandleSchema,
  CallSidSchema,
  DraftIdSchema,
  VersionSchema,
} from '@hear-my-cart/contracts';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it } from 'vitest';

import {
  KEYPAD_CHARACTER,
  createLineCapture,
  createLogger,
  type AppLogger,
  type LineCapture,
} from '../../../logging/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { OutboundRelayMessage } from '../../twilio/types.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  createScriptedPlaybackTracker,
} from '../playback/index.js';
import type {
  CallFlow,
  CallSession,
  PlaybackTracker,
  ScriptedPlaybackTracker,
  SentUtterance,
  UtteranceId,
} from '../types.js';
import { SENDS_AWAITED, createCallSession } from './call-session.js';

/*
 * That an utterance has finished, as the call session tells its flow (`CallFlow.lineSent`): asked
 * for what to call as each utterance is sent, the flow has that called once, and only once the
 * playback tracker answers `finished`. It is a report: the gate, the turns, the queue and the log are
 * the same with it and without it. Of the trackers a phone call can have, the fail-closed one never
 * gives that answer, and the event tracker only for a line that the platform reported as played to
 * its end.
 */

const GUARD_MS = 300;
const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
const FEED_LOSS = 'There is a connection problem.';

const capturesOfThisTest: LineCapture[] = [];

afterEach(() => {
  for (const capture of capturesOfThisTest.splice(0)) {
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
  }
});

interface HarnessOptions {
  /** The call's tracker, over the scripted one. Default: the scripted one as it is. */
  readonly track?: (scripted: ScriptedPlaybackTracker, logger: AppLogger) => PlaybackTracker;
  /** False gives a flow without `lineSent`. Default: true. */
  readonly takesReports?: boolean;
}

interface Harness {
  readonly session: CallSession;
  readonly scheduler: FakeScheduler;
  readonly scripted: ScriptedPlaybackTracker;
  /** The words of each utterance the flow was asked about, oldest first, and of each reported. */
  readonly asked: string[];
  readonly finished: string[];
  /** Every step of the flow, in order, with the end of each step that does something. */
  readonly steps: string[];
  /** What the flow does in its steps. Set by each test. */
  readonly on: { key?: () => void; lineSent?: () => void; lineFinished?: () => void };
  say(words: string): UtteranceId;
  /** Sends what waits. */
  send(): void;
  /** Queues the words and sends them. */
  said(words: string): UtteranceId;
  /** Opens a confirmation, sends its readback, and gives the id of that. */
  open(): UtteranceId;
  deliver(wire: Record<string, unknown>): void;
  tokens(): string[];
  /** Every message sent, and every log line without its time. */
  trail(): unknown[];
  logged(event: string): Record<string, unknown>[];
  /** While true, the socket throws at every text. */
  sendFails: boolean;
}

function harness(options: HarnessOptions = {}): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  capturesOfThisTest.push(capture);
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const scripted = createScriptedPlaybackTracker();
  const sent: OutboundRelayMessage[] = [];
  const asked: string[] = [];
  const finished: string[] = [];
  const steps: string[] = [];
  const on: Harness['on'] = {};
  const tokens = (): string[] =>
    sent.flatMap((message) => (message.type === 'text' ? [message.token] : []));
  const records = (): Record<string, unknown>[] =>
    capture
      .records()
      .map((record) =>
        Object.fromEntries(Object.entries(record).filter(([key]) => key !== 'time')),
      );

  const flow: CallFlow = {
    prompts: {
      consentUncertain: () => 'I could not confirm that the message finished playing.',
      answerNotCounted: () => 'Nothing was sent yet.',
      answerTooEarly: () => 'That came too early.',
      readbackStopped: () => 'The message was interrupted three times, so nothing was sent.',
      feedLoss: () => FEED_LOSS,
    },
    started: () => undefined,
    key: () => {
      steps.push('key');
      on.key?.();
      steps.push('/key');
    },
    digitsCollected: () => undefined,
    speech: () => undefined,
    consented: () => {
      steps.push('consented');
    },
    confirmationEnded: () => {
      steps.push('confirmationEnded');
    },
    callerActive: () => {
      steps.push('callerActive');
    },
    ended: () => {
      steps.push('ended');
    },
    ...(options.takesReports === false
      ? {}
      : {
          lineSent: () => {
            on.lineSent?.();
            // The utterance is the one whose words were just sent.
            const words = tokens().at(-1) ?? '';
            asked.push(words);
            return () => {
              steps.push('lineFinished');
              finished.push(words);
              on.lineFinished?.();
            };
          },
        }),
  };

  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port: {
      open: true,
      send(message) {
        if (h.sendFails && message.type === 'text') throw new Error('the socket failed');
        sent.push(message);
        return true;
      },
      close: () => undefined,
    },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: 1_500, coalesceMs: 750 },
    tracker: options.track === undefined ? scripted : options.track(scripted, logger),
    flow,
  });

  const h: Harness = {
    session,
    scheduler,
    scripted,
    asked,
    finished,
    steps,
    on,
    say: (words) => session.speech.say({ priority: 'answer', render: () => words }),
    send() {
      scheduler.advanceBy(0);
    },
    said(words) {
      const id = h.say(words);
      h.send();
      return id;
    },
    open() {
      session.gate.begin({
        subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
        targetVersion: VersionSchema.parse(5),
        currentTargetVersion: () => VersionSchema.parse(5),
        readback: () => READBACK,
        expiresAt: scheduler.now() + 45_000,
      });
      h.send();
      const id = session.gate.pending()?.utteranceId ?? null;
      if (id === null) throw new Error('no readback in flight');
      return id;
    },
    deliver(wire) {
      const message = relayMessages.parseInbound(JSON.stringify(wire));
      if (message.type === 'setup') throw new Error('not a call message');
      session.onMessage(message);
    },
    tokens,
    trail: () => [...sent, ...records()],
    logged: (event) => records().filter((record) => record.event === event),
    sendFails: false,
  };
  session.start();
  return h;
}

/** The scripted tracker with some of its parts changed. */
const changed =
  (change: (scripted: ScriptedPlaybackTracker) => Partial<PlaybackTracker>) =>
  (scripted: ScriptedPlaybackTracker): PlaybackTracker => ({ ...scripted, ...change(scripted) });

const FAULT = 'a fault whose words no log line may hold';
function broken(): never {
  throw new Error(FAULT);
}

describe('[F06] call session: the flow is told that an utterance has finished', () => {
  it('[F06] asked once as each is sent, and told once as the tracker reports it, whatever the order of the reports', () => {
    const h = harness();
    const ids = ['One.', 'Two.', 'Three.'].map((words) => h.say(words));
    expect(h.asked, 'queued').toEqual([]);
    h.send();
    expect(h.asked, 'sent').toEqual(['One.', 'Two.', 'Three.']);
    h.scheduler.advanceBy(60_000);
    expect(h.finished, 'nothing is reported by time').toEqual([]);
    const [one, two, three] = ids;
    h.scripted.finish(two);
    expect(h.finished).toEqual(['Two.']);
    h.scripted.finish(one);
    h.scripted.finish(three);
    expect(h.finished).toEqual(['Two.', 'One.', 'Three.']);
    for (const id of ids) h.scripted.finish(id);
    expect(h.finished, 'reported again').toHaveLength(3);
  });

  it('[F06] also for a readback of the gate and a notice of the session itself; not for a line with no words, or one whose send failed', () => {
    const h = harness();
    const readback = h.open();
    expect(h.asked).toEqual([READBACK]);
    h.scripted.finish(readback);
    expect(h.finished).toEqual([READBACK]);
    h.session.gate.end('cancelled');
    for (let error = 0; error < 3; error += 1) {
      h.deliver({ type: 'error', description: 'a fault' });
    }
    h.send();
    expect(h.asked.at(-1)).toBe(FEED_LOSS);
    const asked = h.asked.length;

    h.said('');
    h.sendFails = true;
    h.said('Lost.');
    h.sendFails = false;
    expect(h.asked, 'no words, and a failed send').toHaveLength(asked);
    h.said('Next.');
    expect(h.asked.slice(asked)).toEqual(['Next.']);
  });

  it.each(['interrupted', 'unknown', 'not-finished'] as const)(
    '[F06] a change to %s is not told',
    (answer) => {
      const h = harness({ track: changed(() => ({ answer: () => answer })) });
      h.scripted.finish(h.said('One.'));
      expect(h.finished).toEqual([]);
    },
  );

  it('[F06] a line that was cut off is not told, also when the tracker answers finished for it later', () => {
    const h = harness();
    const id = h.said('One.');
    h.scripted.interrupt(id);
    h.scripted.finish(id);
    expect(h.finished).toEqual([]);
    h.scripted.finish(h.said('Two.'));
    expect(h.finished, 'the next line').toEqual(['Two.']);
  });

  it('[F06] a tracker that answers as the line is sent: told, once the line is sent', () => {
    const h = harness({
      track: changed((scripted) => ({
        utteranceSent: (utterance: SentUtterance) => {
          scripted.utteranceSent(utterance);
          scripted.finish(utterance.id);
        },
      })),
    });
    h.said('One.');
    expect(h.tokens()).toEqual(['One.']);
    expect(h.finished).toEqual(['One.']);
  });

  it('[F06] in its turn: a report that comes while the flow is at work waits until that is done', () => {
    const h = harness();
    const id = h.said('One.');
    h.on.key = () => {
      h.scripted.finish(id);
      expect(h.finished, 'inside the key').toEqual([]);
    };
    h.deliver({ type: 'dtmf', digit: '3' });
    expect(h.steps).toEqual(['key', '/key', 'lineFinished']);
  });

  it('[F06] never once the call is over: not for a report that comes then, nor for one that still waited for its turn', () => {
    const h = harness();
    const [one, two] = [h.said('One.'), h.said('Two.')];
    h.on.key = () => {
      h.scripted.finish(one);
      h.session.onClosed('socket');
    };
    h.deliver({ type: 'dtmf', digit: '3' });
    h.scripted.finish(two);
    expect(h.steps).toEqual(['key', '/key', 'ended']);
    expect(h.finished).toEqual([]);
  });

  it('[F06] its listener leaves the tracker as the call ends, and a tracker that fails to let it go stops nothing', () => {
    let listening = 0;
    const h = harness({
      track: changed((scripted) => ({
        onChange: (listener) => {
          const off = scripted.onChange(listener);
          listening += 1;
          return () => {
            listening -= 1;
            off();
            broken();
          };
        },
      })),
    });
    const before = listening;
    h.session.onClosed('socket');
    // The queue and the session let go. The gate keeps its listener, as before.
    expect(before - listening).toBe(2);
    expect(h.steps).toEqual(['ended']);
  });

  it(`[F06] when no report ever comes only the ${String(SENDS_AWAITED)} utterances sent last are kept: an older one is not told any more`, () => {
    const h = harness();
    const ids = Array.from({ length: SENDS_AWAITED + 2 }, (_, at) =>
      h.said(`Line ${String.fromCharCode(97 + (at % 26)).repeat(1 + Math.floor(at / 26))}.`),
    );
    for (const id of ids) h.scripted.finish(id);
    expect(h.finished).toEqual(h.tokens().slice(2));
    expect(h.finished).toHaveLength(SENDS_AWAITED);
  });
});

describe('[F06] call session: a tracker or a flow that fails at a report', () => {
  it('[F06] a tracker that cannot be asked: nothing is told, thrown or logged, and it is told once the tracker answers', () => {
    let fails = true;
    const h = harness({
      track: changed((scripted) => ({
        answer: (id: UtteranceId) => (fails ? broken() : scripted.answer(id)),
      })),
    });
    const id = h.said('One.');
    const before = h.trail();
    expect(() => h.scripted.finish(id)).not.toThrow();
    expect(h.finished).toEqual([]);
    expect(h.trail()).toEqual(before);
    fails = false;
    h.scripted.finish(id);
    expect(h.finished).toEqual(['One.']);
  });

  it('[F06] a tracker that takes no listener, or fails as it is told of a send: the line is said, and the log is the one of a flow that takes no reports', () => {
    for (const part of ['onChange', 'utteranceSent'] as const) {
      const run = (takesReports: boolean): Harness => {
        const h = harness({ takesReports, track: changed(() => ({ [part]: broken })) });
        h.said('One.');
        h.said('Two.');
        return h;
      };
      const h = run(true);
      expect(h.tokens(), part).toEqual(['One.', 'Two.']);
      expect(h.finished, part).toEqual([]);
      expect(h.trail(), part).toEqual(run(false).trail());
    }
  });

  it('[F06] a flow that throws as it is asked, or as it is told: logged with fixed words, the line is said, and the next is told', () => {
    for (const step of ['lineSent', 'lineFinished'] as const) {
      const h = harness();
      h.on[step] = broken;
      const id = h.said('One.');
      expect(() => h.scripted.finish(id)).not.toThrow();
      expect(h.tokens(), step).toEqual(['One.']);
      expect(h.logged('flowFailed'), step).toEqual([
        expect.objectContaining({ flowStep: step, msg: 'the call flow failed' }),
      ]);
      expect(JSON.stringify(h.trail())).not.toContain(FAULT);
      delete h.on[step];
      h.scripted.finish(h.said('Two.'));
      expect(h.finished.at(-1), step).toBe('Two.');
    }
  });
});

describe('[F06][T06] call session: the report is a report only', () => {
  /** Lines, a readback that is heard, keys before and after, and reports between all of them. */
  function call(takesReports: boolean): Harness {
    const h = harness({ takesReports });
    h.scripted.finish(h.said('One.'));
    const before = h.said('Two.');
    const readback = h.open();
    // A line that is no readback has finished: the gate stays closed, and the 1 sends nothing.
    h.scripted.finish(before);
    h.scheduler.advanceBy(GUARD_MS);
    expect(h.session.gate.pending()?.state).toBe('reading');
    h.deliver({ type: 'dtmf', digit: '1' });
    h.scripted.finish(readback);
    h.scheduler.advanceBy(GUARD_MS - 1);
    expect(h.session.gate.pending()?.state, 'the guard window').toBe('reading');
    h.deliver({ type: 'dtmf', digit: '1' });
    h.scheduler.advanceBy(1);
    expect(h.session.gate.pending()?.state).toBe('armed');
    expect(h.steps).not.toContain('consented');
    h.deliver({ type: 'dtmf', digit: '1' });
    expect(h.session.gate.pending()).toBeNull();
    h.scripted.finish(h.said('Three.'));
    h.session.end();
    h.scheduler.advanceBy(60_000);
    return h;
  }

  it('[F06][T06] a call with reports and the same call with a flow that takes none: the same messages, log, gate and steps, with one consent, from the 1 after the guard window', () => {
    const [told, untold] = [call(true), call(false)];
    expect(told.finished).toEqual(['One.', 'Two.', READBACK, 'Three.']);
    expect(untold.finished).toEqual([]);
    expect(told.trail()).toEqual(untold.trail());
    expect(told.steps.filter((step) => step !== 'lineFinished')).toEqual(untold.steps);
    expect(told.steps.filter((step) => step === 'consented')).toHaveLength(1);
  });

  it('[F06] a turn of speech in hand stays the live one', () => {
    const h = harness();
    const id = h.said('One.');
    h.deliver({ type: 'prompt', voicePrompt: 'What is my total?', last: true });
    const turn = h.session.turns.current();
    expect(turn?.isCurrent()).toBe(true);
    h.scripted.finish(id);
    expect(h.finished).toEqual(['One.']);
    expect(turn?.isCurrent()).toBe(true);
  });
});

describe('[F06][T06] call session: what the trackers of a phone call report as finished', () => {
  const PHONE: readonly { name: string; track: NonNullable<HarnessOptions['track']> }[] = [
    { name: 'the fail-closed tracker', track: () => createFailClosedPlaybackTracker() },
    {
      name: 'the event tracker',
      track: (_, logger) =>
        createEventPlaybackTracker({ clock: createFakeScheduler(1_000_000), logger }),
    },
  ];

  it.each(PHONE)(
    '[F06][T06] $name: the flow is told of none when the events do not come as on a live call, and the gate does not arm',
    ({ track }) => {
      const h = harness({ track });
      h.said('One.');
      h.open();
      for (const name of ['agentSpeaking', 'clientSpeaking', 'tokensPlayed', 'finished']) {
        for (const value of ['on', 'off', 'One.', READBACK, true]) {
          h.deliver({ type: 'info', name, value });
        }
      }
      h.deliver({ type: 'playbackFinished', last: true });
      h.deliver({ type: 'interrupt', utteranceUntilInterrupt: 'One.' });
      h.scheduler.advanceBy(10_000);
      expect(h.asked.slice(0, 2)).toEqual(['One.', READBACK]);
      expect(h.finished).toEqual([]);
      expect(h.session.gate.pending()?.state).toBe('reading');
    },
  );

  it.each(PHONE)(
    '[F06][T06] $name, and lines that the platform plays to their end: only the event tracker has the flow told, once for each, as the speech stops',
    ({ name, track }) => {
      const h = harness({ track });
      const told: string[] = [];
      const spoken = (...words: readonly string[]): void => {
        h.deliver({ type: 'info', name: 'agentSpeaking', value: 'on' });
        for (const value of words) h.deliver({ type: 'info', name: 'tokensPlayed', value });
        expect(h.finished).toEqual(told);
        h.deliver({ type: 'info', name: 'agentSpeaking', value: 'off' });
      };
      const hears = (...lines: readonly string[]): void => {
        if (name === 'the event tracker') told.push(...lines);
        expect(h.finished).toEqual(told);
      };
      h.said('One.');
      spoken('One.');
      hears('One.');
      // The same words once more, and two lines that are played as one.
      h.said('One.');
      h.said('Two. Three.');
      spoken('One.', 'Two.', 'Three.');
      hears('One.', 'Two. Three.');
      // The last words are missing, then the line is cut off: neither was heard to its end.
      h.said('Four. Five.');
      spoken('Four.');
      hears();
      h.said('Six.');
      spoken('Si');
      h.deliver({ type: 'interrupt', utteranceUntilInterrupt: 'Si' });
      hears();
      h.scheduler.advanceBy(10_000);
      hears();
    },
  );

  it('[F06][T06] the event tracker takes its answer back: the flow has been told by then, hears nothing of that, and is told of the next line as ever', () => {
    const h = harness({
      track: (_, logger) =>
        createEventPlaybackTracker({ clock: createFakeScheduler(1_000_000), logger }),
    });
    const spoken = (value: string): void => {
      h.deliver({ type: 'info', name: 'agentSpeaking', value: 'on' });
      h.deliver({ type: 'info', name: 'tokensPlayed', value });
      h.deliver({ type: 'info', name: 'agentSpeaking', value: 'off' });
    };
    h.said('One.');
    spoken('One.');
    expect(h.finished).toEqual(['One.']);
    h.deliver({ type: 'info', name: 'agentSpeaking', value: 'off' });
    expect(h.logged('playbackTakenBack')).toHaveLength(1);
    expect(h.steps).toEqual(['lineFinished']);
    h.said('Two.');
    spoken('Two.');
    expect(h.finished).toEqual(['One.', 'Two.']);
    expect(h.steps).toEqual(['lineFinished', 'lineFinished']);
  });
});
