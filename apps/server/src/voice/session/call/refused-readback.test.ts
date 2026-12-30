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
import {
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type CallFlow,
  type CallSession,
  type PlaybackTracker,
  type ScriptedPlaybackTracker,
  type SpeechTurn,
} from '../types.js';
import { createCallSession } from './call-session.js';

/*
 * A platform `error` message after a readback, from the socket through the speech queue to the
 * consent gate and back (docs/FEATURES.md, F08 and criterion 14; docs/EDGE_CASES.md, EC-CALL-16 and
 * EC-CALL-17; docs/TEST_PLAN.md, T06 and T12). What the gate does with it in every state is in
 * gate/refused-reading.test.ts. Here: which message leads to it, what the caller hears and in which
 * order, and that three errors in a row still give the feed-loss notice at the third.
 */

const GUARD_MS = 300;
const QUIET_MS = 1_500;
const LIFE_MS = 45_000;
const READBACK = 'Ask the cashier to change two packets to one? Press 1 after the prompt.';
const WITHHELD = 'I cannot read your request back now. Nothing was sent.';
const UNCERTAIN = 'I could not confirm that the message finished playing.';
const NOT_COUNTED = 'Nothing was sent yet.';
const STOPPED = 'The message was interrupted three times, so nothing was sent.';
const FEED_LOSS = 'There is a connection problem.';

const captures: LineCapture[] = [];
afterEach(() => {
  for (const capture of captures.splice(0)) {
    expect(capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
    expect(capture.lines.join('')).not.toContain('marmalade');
  }
});

interface Harness {
  readonly session: CallSession;
  readonly scheduler: FakeScheduler;
  readonly scripted: ScriptedPlaybackTracker;
  /** What the flow was told of the confirmation and its keys, in order. */
  readonly told: string[];
  readonly speeches: SpeechTurn[];
  /** What the readback renders to. */
  readback: string;
  say(words: string): void;
  /** Sends what waits. */
  send(): void;
  /** Queues a confirmation's readback. It is not sent yet. */
  begin(): void;
  /** The same, and sends it. */
  open(): void;
  press(digit: string): void;
  prompt(words: string, last?: boolean): void;
  interrupt(): void;
  /** So many `error` messages, each handled before the next, with nothing sent in between. */
  errors(count?: number): void;
  tokens(): string[];
  types(): string[];
  events(event: string): number;
}

function harness(
  track?: (scheduler: FakeScheduler, logger: AppLogger) => PlaybackTracker,
): Harness {
  const scheduler = createFakeScheduler(1_000_000);
  const capture = createLineCapture();
  captures.push(capture);
  const handle = CallHandleSchema.parse('callhandle');
  const logger = createLogger({ destination: capture.destination }).child({ call: handle });
  const scripted = createScriptedPlaybackTracker();
  const sent: OutboundRelayMessage[] = [];
  const told: string[] = [];
  const speeches: SpeechTurn[] = [];
  const flow: CallFlow = {
    prompts: {
      consentUncertain: () => UNCERTAIN,
      answerNotCounted: () => NOT_COUNTED,
      answerTooEarly: () => 'That came too early.',
      readbackStopped: () => STOPPED,
      feedLoss: () => FEED_LOSS,
    },
    started: () => undefined,
    key: () => told.push('key'),
    digitsCollected: () => undefined,
    speech: (turn) => speeches.push(turn),
    consented: () => told.push('consented'),
    confirmationEnded: (_, reason) => told.push(reason),
    gateKey: (result) => told.push(`key ${result}`),
    ended: () => undefined,
  };
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'f'.repeat(32)) },
    port: {
      open: true,
      send: (message) => sent.push(message) > 0,
      close: () => undefined,
    },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: { consentGuardMs: GUARD_MS, alertQuietMs: QUIET_MS, coalesceMs: 750 },
    tracker: track === undefined ? scripted : track(scheduler, logger),
    flow,
  });
  const deliver = (wire: Record<string, unknown>): void => {
    const message = relayMessages.parseInbound(JSON.stringify(wire));
    if (message.type === 'setup') throw new Error('not a call message');
    session.onMessage(message);
  };
  const h: Harness = {
    session,
    scheduler,
    scripted,
    told,
    speeches,
    readback: READBACK,
    say: (words) => session.speech.say({ priority: 'answer', render: () => words }),
    send: () => {
      scheduler.advanceBy(0);
    },
    begin: () =>
      session.gate.begin({
        subject: { kind: 'draft', draftId: DraftIdSchema.parse('draft-a') },
        targetVersion: VersionSchema.parse(5),
        currentTargetVersion: () => VersionSchema.parse(5),
        readback: () => h.readback,
        readbackWithheld: () => WITHHELD,
        expiresAt: scheduler.now() + LIFE_MS,
      }),
    open() {
      h.begin();
      h.send();
      expect(h.tokens().at(-1)).toBe(READBACK);
    },
    press: (digit) => {
      deliver({ type: 'dtmf', digit });
    },
    prompt: (words, last = true) => {
      deliver({ type: 'prompt', voicePrompt: words, last });
    },
    interrupt: () => {
      deliver({ type: 'interrupt', utteranceUntilInterrupt: 'Ask the' });
    },
    errors(count = 1) {
      for (let error = 0; error < count; error += 1) {
        deliver({ type: 'error', description: 'a refused marmalade' });
      }
    },
    tokens: () => sent.flatMap((message) => (message.type === 'text' ? [message.token] : [])),
    types: () => sent.map(({ type }) => type),
    events: (event) => capture.records().filter((record) => record.event === event).length,
  };
  session.start();
  return h;
}

/** The readings said so far, oldest first. */
function readings(h: Harness): string[] {
  return h.scripted.sent().flatMap(({ id, text }) => (text === READBACK ? [id] : []));
}

/** The reading said last is heard to its end, with its guard window: the next 1 is a fresh 1. */
function hearLastReading(h: Harness): void {
  const last = h.scripted.sent().findLast(({ text }) => text === READBACK);
  if (last === undefined) throw new Error('no reading was said');
  h.scripted.finish(last.id);
  h.scheduler.advanceBy(GUARD_MS);
}

describe('[T12] call session: a platform error after a readback', () => {
  it('[T12][T06] the readback is said again without a key; a 1 that comes after the first reading was heard sends nothing, and the fresh 1 after the second consents once', () => {
    const h = harness();
    h.open();
    h.errors();
    h.send();
    expect(h.tokens()).toEqual([READBACK, READBACK]);
    expect(h.told, 'the flow is told of no end and no key').toEqual([]);

    const [first] = h.scripted.sent();
    h.scripted.finish(first?.id);
    h.scheduler.advanceBy(GUARD_MS);
    h.press('1');
    expect(h.told).toEqual(['key discarded']);
    hearLastReading(h);
    h.press('1');
    expect(h.told).toEqual(['key discarded', 'consented', 'key consented']);
    h.scheduler.advanceBy(LIFE_MS);
    expect(h.tokens()).toEqual([READBACK, READBACK]);
  });

  it.each([
    { name: 'the fail-closed tracker', track: () => createFailClosedPlaybackTracker() },
    {
      name: 'the event tracker',
      track: (clock: FakeScheduler, logger: AppLogger) =>
        createEventPlaybackTracker({ clock, logger }),
    },
  ])(
    '[T12][T06] with $name, as on a phone call: the readback is said again, a 1 after it sends nothing and has it read once more, and an error for that has it read again too',
    ({ track }) => {
      const h = harness(track);
      h.open();
      h.errors();
      h.send();
      expect(h.tokens()).toEqual([READBACK, READBACK]);
      h.scheduler.advanceBy(20_000);
      h.press('1');
      h.send();
      expect(h.tokens().slice(2)).toEqual([UNCERTAIN, READBACK]);
      h.errors();
      h.send();
      expect(h.tokens().slice(4)).toEqual([READBACK]);
      h.press('1');
      expect(h.told).toEqual(['key reprompted', 'key reprompted']);
      expect(h.session.gate.pending()?.state).toBe('reading');
    },
  );

  it('[T12] three errors in a row: one more reading, and the feed-loss notice once, at the third as on a call with no readback; a message in between starts the count again', () => {
    const h = harness();
    h.open();
    const control = harness();
    control.say('An answer.');
    control.send();
    const notices: number[][] = [];
    for (let error = 1; error <= 4; error += 1) {
      for (const call of [h, control]) {
        call.errors();
        call.send();
      }
      notices.push([h.events('feedLossNotice'), control.events('feedLossNotice')]);
      if (error === 3) expect(h.tokens()).toEqual([READBACK, READBACK, FEED_LOSS]);
    }
    expect(notices).toEqual([
      [0, 0],
      [0, 0],
      [1, 1],
      [1, 1],
    ]);
    expect(readings(h)).toHaveLength(2);

    const broken = harness();
    broken.open();
    for (let pair = 1; pair <= 2; pair += 1) {
      broken.errors(2);
      broken.press('3');
      broken.send();
      expect(broken.events('feedLossNotice'), `after pair ${String(pair)}`).toBe(0);
    }
    expect(broken.tokens()).toEqual([READBACK, READBACK]);
  });

  it('[T12][T06] three errors that arrive together, before anything can be sent: the notice first, then the readback once more, and that one arms', () => {
    const h = harness();
    h.open();
    h.errors(3);
    h.send();
    expect(h.tokens()).toEqual([READBACK, FEED_LOSS, READBACK]);
    h.scripted.finish(h.scripted.sent()[0]?.id);
    h.scripted.finish(h.scripted.sent()[1]?.id);
    h.scheduler.advanceBy(GUARD_MS);
    h.press('1');
    expect(h.told).toEqual(['key discarded']);
    hearLastReading(h);
    h.press('1');
    expect(h.told.slice(1)).toEqual(['consented', 'key consented']);
  });

  it('[T12] an error while the readback still waits is for the line sent before it: that line is said again, and the readback once', () => {
    const h = harness();
    h.say('An answer.');
    h.send();
    h.begin();
    h.errors();
    h.send();
    expect(h.tokens()).toEqual(['An answer.', READBACK, 'An answer.']);
    hearLastReading(h);
    h.press('1');
    expect(h.told).toEqual(['consented', 'key consented']);
  });

  it('[T12] an error after an answer that was said over the readback is for that answer: it is said again, and the reading in flight still arms', () => {
    const h = harness();
    h.open();
    h.say('An answer.');
    h.send();
    h.errors();
    h.send();
    expect(h.tokens()).toEqual([READBACK, 'An answer.', 'An answer.']);
    hearLastReading(h);
    h.press('1');
    expect(h.told).toEqual(['consented', 'key consented']);
  });

  it('[T12] an interruption, then an error: the readback comes when the wait after the interruption ends, not sooner', () => {
    const h = harness();
    h.open();
    h.interrupt();
    h.scheduler.advanceBy(1_000);
    h.errors();
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1_001);
    expect(h.tokens()).toEqual([READBACK]);
    h.scheduler.advanceBy(1);
    expect(h.tokens()).toEqual([READBACK, READBACK]);
    expect(h.session.gate.pending()?.interruptions).toBe(1);
  });

  it('[T12] an error, then an interruption before the readback was said again: it is said once more, after the wait', () => {
    const h = harness();
    h.open();
    h.errors();
    h.interrupt();
    h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS - 1);
    expect(h.tokens()).toEqual([READBACK]);
    h.scheduler.advanceBy(1);
    expect(h.tokens()).toEqual([READBACK, READBACK]);
    expect(h.session.gate.pending()?.interruptions).toBe(1);
  });
});

describe('[T06] call session: words still being worked out across a platform error', () => {
  it.each([
    { worked: 'not worked out', understood: false },
    { worked: 'worked out after the error', understood: true },
  ])(
    '[T06] speech over the readback, the reading after it refused and said again, the words $worked: a 1 after that reading is taken as without the error',
    ({ understood }) => {
      const h = harness();
      h.open();
      h.prompt('Wait, the filter one.');
      h.scheduler.advanceBy(QUIET_MS);
      expect(h.tokens(), 'read again after the words').toEqual([READBACK, READBACK]);
      h.errors();
      h.send();
      expect(h.tokens()).toEqual([READBACK, READBACK, READBACK]);
      const turn = h.speeches[0]?.turn;
      if (turn === undefined) throw new Error('the flow got no words');
      if (understood) h.session.gate.understood(turn);
      hearLastReading(h);
      if (!understood) {
        h.press('1');
        h.press('1');
        h.send();
        h.press('1');
        expect(h.told).toEqual(['key held', 'key discarded', 'key discarded']);
        expect(h.tokens().slice(3), 'asked again, once').toEqual([NOT_COUNTED, READBACK]);
        hearLastReading(h);
        expect(h.told).not.toContain('consented');
      }
      h.press('1');
      expect(h.told.slice(-2)).toEqual(['consented', 'key consented']);
      expect(h.told.filter((step) => step === 'consented')).toHaveLength(1);
    },
  );
});

describe('[T12] call session: a platform error with no confirmation pending', () => {
  it.each([
    { how: 'a 2', end: (h: Harness) => h.press('2') },
    { how: 'the pause', end: (h: Harness) => h.session.setPaused(true) },
    {
      how: 'consent',
      end: (h: Harness) => {
        hearLastReading(h);
        h.press('1');
      },
    },
    { how: 'its expiry', end: (h: Harness) => h.scheduler.advanceBy(LIFE_MS) },
  ])(
    '[T12] after $how the readback is the last thing said: it is not said again; a line of the call after it is, as ever',
    ({ end }) => {
      const h = harness();
      h.open();
      end(h);
      const told = [...h.told];
      h.errors();
      h.send();
      expect(h.tokens()).toEqual([READBACK]);
      h.say('A line of the call.');
      h.send();
      h.errors();
      h.send();
      expect(h.tokens()).toEqual([READBACK, 'A line of the call.', 'A line of the call.']);
      expect(h.told).toEqual(told);
    },
  );

  it('[T12] a call that is ending says nothing more of the request and sends its end once; a call that is over sends nothing', () => {
    const ending = harness();
    ending.open();
    ending.session.end();
    ending.errors();
    ending.send();
    ending.errors();
    ending.scheduler.advanceBy(LIFE_MS);
    expect(ending.types()).toEqual(['text', 'end']);
    expect(ending.told).toEqual(['callEnded']);

    const over = harness();
    over.open();
    over.errors();
    over.session.onClosed('socket');
    over.errors();
    over.scheduler.advanceBy(LIFE_MS);
    expect(over.types(), 'the reading that waited is not sent').toEqual(['text']);
    expect(over.told).toEqual(['callEnded']);
  });
});

describe('[T12] call session: a platform error after a line of the gate that is no reading', () => {
  it('[T12] the line that the readings have stopped, and the words in place of a reading, are said again once', () => {
    const stopped = harness();
    stopped.open();
    for (let cut = 1; cut <= MAX_INTERRUPTED_READBACKS; cut += 1) {
      stopped.interrupt();
      stopped.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
    }
    const withheld = harness();
    withheld.readback = '';
    withheld.begin();
    withheld.send();
    for (const [h, words] of [
      [stopped, STOPPED],
      [withheld, WITHHELD],
    ] as const) {
      expect(h.tokens().at(-1)).toBe(words);
      h.errors(2);
      h.send();
      h.press('5');
      h.errors();
      h.scheduler.advanceBy(REPLAY_HOLD_LIMIT_MS);
      expect(
        h.tokens().filter((token) => token === words),
        words,
      ).toHaveLength(2);
    }
  });
});
