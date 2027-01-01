import { describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import type {
  CallFlow,
  FlowSayOptions,
  FlowSession,
  Utterance,
  UtteranceId,
} from '../../session/types.js';
import { welcomeChoices } from '../../templates/welcome.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { createConversationFlow } from '../controller/index.js';
import {
  conversationHarness,
  partsWithoutReading,
  type ConversationHarness,
} from '../controller/test-support.js';
import type { DialogDeps } from '../types.js';

/*
 * The store and lane readback when keys come faster than the call speaks (docs/FEATURES.md, F01;
 * docs/EDGE_CASES.md, EC-PAIR-12 to EC-PAIR-14, EC-PAIR-18 and EC-PAIR-35), through the real
 * conversation, its real pairing dialog and a real speech queue, over fake facades of a call that
 * has not paired. The queue sends on a timer of the fake scheduler, so what is pressed with no
 * `settle` in between is handled before anything queued for it was sent. The calls end their part
 * here with the link: they read nothing of the bill by themselves.
 *
 * The caller always hears the store and the lane before the call is connected, and hears them once.
 * They are not said once the call is on its way back to the welcome. Then the same with a speech
 * queue that fails for the readback.
 */

const CODE = '507381';

const WITHOUT_QUESTION = 'That is Lane 7Q at Hear My Cart Demo Store.';
const READBACK = `${WITHOUT_QUESTION} Shall I connect you?`;
const WAITING = 'Waiting for the cashier to accept.';
const CONNECTED = 'Connected. Ask about your bill, for example, what is my total.';
const CONNECTED_ALONE = 'Connected.';
const NOT_CONNECTED = 'Not connected. Ask the cashier for a new code to try again.';
const NOT_COMPLETED = 'Pairing did not complete. Ask the cashier for a new code to try again.';

/** What the speech queue does with the readback; every other line is queued as ever. */
type Fault =
  /** It throws, and the line is not queued. */
  | 'throws'
  /** It queues the line, then throws, so that no id comes back for it. */
  | 'queuesThenThrows'
  /** It queues the line, and gives back something that is no id. */
  | 'noId';

interface Faults {
  readback?: Fault;
  /** While true, a line taken back is dropped if it was waiting, and then the queue throws. */
  cancelThrows?: boolean;
}

/** The session with a speech queue that fails as `faults` says. */
function failing(inner: FlowSession, faults: Faults): FlowSession {
  const say = (utterance: Utterance, options?: FlowSayOptions): UtteranceId => {
    // A line is rendered here only when a fault may be for it: the real queue renders as it sends.
    const fault =
      faults.readback !== undefined && utterance.render().startsWith(WITHOUT_QUESTION)
        ? faults.readback
        : undefined;
    if (fault === 'throws') throw new Error('The speech queue failed.');
    const id = inner.speech.say(utterance, options);
    if (fault === 'queuesThenThrows') throw new Error('The speech queue failed.');
    return fault === 'noId' ? (undefined as unknown as UtteranceId) : id;
  };
  const cancel = (id: UtteranceId): boolean => {
    const dropped = inner.speech.cancel(id);
    if (faults.cancelThrows === true) throw new Error('The speech queue failed.');
    return dropped;
  };
  const speech = Object.freeze({
    say,
    cancel,
    repeat: () => inner.speech.repeat(),
    waiting: () => inner.speech.waiting(),
  });
  return Object.freeze({
    handle: inner.handle,
    turns: inner.turns,
    input: inner.input,
    speech,
    playback: inner.playback,
    gate: inner.gate,
    get ended(): boolean {
      return inner.ended;
    },
    paused: () => inner.paused(),
    setPaused: (next: boolean) => {
      inner.setPaused(next);
    },
    end: () => {
      inner.end();
    },
  });
}

/** The flow, handed the failing session in place of its own: the same one for the whole call. */
function overFailingQueue(flow: CallFlow, faults: Faults): CallFlow {
  let made: FlowSession | null = null;
  const of = (session: FlowSession): FlowSession => (made ??= failing(session, faults));
  return {
    prompts: flow.prompts,
    started: (session) => {
      flow.started(of(session));
    },
    key: (key, session) => {
      flow.key(key, of(session));
    },
    digitsCollected: (entry, session) => {
      flow.digitsCollected(entry, of(session));
    },
    speech: (turn, session) => {
      flow.speech(turn, of(session));
    },
    consented: (confirmation, session) => {
      flow.consented(confirmation, of(session));
    },
    confirmationEnded: (confirmation, reason, session) => {
      flow.confirmationEnded(confirmation, reason, of(session));
    },
    ended: (source, session) => {
      flow.ended(source, of(session));
    },
  };
}

interface Call {
  readonly h: ConversationHarness;
  readonly fakes: FakeFacades;
}

interface CallOptions {
  readonly faults?: Faults;
  /** While true, 2 at the readback fails in the session facade, and the reservation stays. */
  readonly rejectFails?: boolean;
}

/** A call in the code entry, with its prompt said and forgotten. */
async function inCodeEntry({ faults = {}, rejectFails = false }: CallOptions = {}): Promise<Call> {
  const built: FakeFacades[] = [];
  const h = conversationHarness({
    flow: (deps) => {
      const fakes = createFakeFacades({
        clock: deps.clock,
        call: deps.call,
        start: 'unpaired',
        pairing: { code: CODE, lane: 'Lane 7Q' },
      });
      built.push(fakes);
      const { session } = fakes;
      const own: DialogDeps = {
        ...deps,
        facades: {
          query: fakes.query,
          draft: fakes.draft,
          request: fakes.request,
          session: {
            standing: () => session.standing(),
            enterCode: (code) => session.enterCode(code),
            confirmLane: () => session.confirmLane(),
            rejectLane: () => {
              if (rejectFails) throw new Error('The facade failed.');
              return session.rejectLane();
            },
            startSolo: () => session.startSolo(),
            soloSignal: (signal) => session.soloSignal(signal),
            onMessage: (listener) => session.onMessage(listener),
          },
        },
      };
      return overFailingQueue(createConversationFlow(own, partsWithoutReading(own)), faults);
    },
  });
  const [fakes] = built;
  if (fakes === undefined) throw new Error('The call was not built.');
  await h.settle();
  h.press('2');
  await h.settle();
  h.fresh();
  return { h, fakes };
}

/** The lines sent since the last look, once the queue's timer has run. */
async function heard({ h }: Call): Promise<string[]> {
  await h.settle();
  return h.fresh();
}

describe('[F01] 1 before the readback was sent', () => {
  it('[F01] the caller hears the store and the lane without the question, then that the call waits, then "Connected."', async () => {
    const call = await inCodeEntry();
    call.h.press(`${CODE}1`);
    expect(await heard(call)).toEqual([WITHOUT_QUESTION, WAITING]);
    call.fakes.pairing.accept();
    expect(await heard(call)).toEqual([CONNECTED]);
  });

  it('[F01] the cashier accepts before anything was sent: the store and the lane, then "Connected."; nothing is left to wait for', async () => {
    const call = await inCodeEntry();
    call.h.press(`${CODE}1`);
    call.fakes.pairing.accept();
    expect(await heard(call)).toEqual([WITHOUT_QUESTION, CONNECTED]);
  });

  it('[F01] the cashier accepts, and the hash key opens the keypad menu, before anything was sent: the store and the lane are still said, first', async () => {
    const call = await inCodeEntry();
    call.h.press(`${CODE}1`);
    call.fakes.pairing.accept();
    call.h.press('#');
    const lines = await heard(call);
    expect(lines.slice(0, 2)).toEqual([WITHOUT_QUESTION, CONNECTED_ALONE]);
    expect(lines, 'and the line of the menu').toHaveLength(3);
  });

  it('[F01] speech at the readback before the 1: the question is no longer asked, and the store and the lane are said once', async () => {
    const call = await inCodeEntry();
    call.h.press(CODE);
    call.h.speak('Yes, that one.');
    call.h.press('1');
    expect(await heard(call)).toEqual([WITHOUT_QUESTION, WAITING]);
  });

  it('[F01] a readback for 2 at the welcome, on a call that still holds its reservation: the first readback is not said, and the second one is, without its question', async () => {
    const call = await inCodeEntry({ rejectFails: true });
    call.h.press(`${CODE}221`);
    expect(await heard(call)).toEqual([NOT_CONNECTED, WITHOUT_QUESTION, WAITING]);
  });
});

describe('[F01] the call goes back to the welcome before the readback was sent', () => {
  it('[F01] 2 at the readback: no store and no lane', async () => {
    const call = await inCodeEntry();
    call.h.press(`${CODE}2`);
    expect(await heard(call)).toEqual([NOT_CONNECTED, welcomeChoices()]);
  });

  it('[F01] the pairing ends after the 1: no store and no lane', async () => {
    const call = await inCodeEntry();
    call.h.press(`${CODE}1`);
    call.fakes.pairing.notCompleted();
    expect(await heard(call)).toEqual([NOT_COMPLETED, welcomeChoices()]);
  });
});

describe('[F01] a readback already sent is not said again for the 1', () => {
  it('[F01] sent, then 1: only that the call waits', async () => {
    const call = await inCodeEntry();
    call.h.press(CODE);
    expect(await heard(call)).toEqual([READBACK]);
    call.h.press('1');
    expect(await heard(call)).toEqual([WAITING]);
  });

  it('[F01] sent and cut off by the 1: only that the call waits', async () => {
    const call = await inCodeEntry();
    call.h.press(CODE);
    expect(await heard(call)).toEqual([READBACK]);
    call.h.interrupt();
    call.h.press('1');
    expect(await heard(call)).toEqual([WAITING]);
  });

  it('[F01] words that are no plain yes, said before the readback was sent, and no 1: the readback with its question, once, and the call is not connected', async () => {
    const call = await inCodeEntry();
    call.h.press(CODE);
    call.h.speak('Yes, that one.');
    expect(await heard(call)).toEqual([READBACK]);
    expect(call.fakes.session.standing().state).toBe('reserved');
  });

  it('[F01] a copy that the queue sends again after a platform error, with the 1 taken in between, asks nothing', async () => {
    const call = await inCodeEntry();
    call.h.press(CODE);
    expect(await heard(call)).toEqual([READBACK]);
    const error = relayMessages.parseInbound(JSON.stringify({ type: 'error' }));
    if (error.type === 'setup') throw new Error('not a call message');
    call.h.callSession.onMessage(error);
    call.h.press('1');
    expect(await heard(call)).toEqual([WITHOUT_QUESTION, WAITING]);
  });
});

describe('[F01] a speech queue that fails', () => {
  it.each(['queuesThenThrows', 'noId'] as const)(
    '[F01] for the readback it queued, with no id given back (%s): the store and the lane are said once, and the call goes on to the link',
    async (readback) => {
      const call = await inCodeEntry({ faults: { readback } });
      call.h.press(`${CODE}1`);
      expect(await heard(call)).toEqual([WITHOUT_QUESTION, WAITING]);
      call.fakes.pairing.accept();
      expect(await heard(call)).toEqual([CONNECTED]);
    },
  );

  it('[F01] for the readback it did not queue: nothing is said twice, and the 1 still connects', async () => {
    const call = await inCodeEntry({ faults: { readback: 'throws' } });
    call.h.press(`${CODE}1`);
    expect(await heard(call)).toEqual([WAITING]);
    expect(call.fakes.session.standing().state).toBe('confirmed');
  });

  it('[F01] as a line is taken back: the store and the lane are still said once, as no 1 takes the readback back', async () => {
    const call = await inCodeEntry({ faults: { cancelThrows: true } });
    call.h.press(`${CODE}1`);
    call.fakes.pairing.accept();
    expect(await heard(call)).toEqual([WITHOUT_QUESTION, CONNECTED]);
  });
});
