import {
  CallHandleSchema,
  CallSidSchema,
  type CallHandle,
  type CallSid,
} from '@hear-my-cart/contracts';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import type { Clock, RandomSource, Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

import { createIntentProvider } from '../../ai/index.js';
import type { AppConfig } from '../../config/index.js';
import type { AppLogger } from '../../logging/index.js';
import { createCallFlow } from '../../voice/dialog/index.js';
import {
  createCallSession,
  createPlaybackTracker,
  type CallSession,
} from '../../voice/session/index.js';
import { relayMessages } from '../../voice/twilio/messages/index.js';
import type { AcceptedCall } from '../../voice/twilio/types.js';
import { createDemoFacades } from './facades.js';
import { relayMessagesFor, type TypedLine } from './input.js';
import { printLabelled, type TextSink } from './label.js';
import { createConsolePort } from './port.js';

/*
 * One typed call, wired as the voice plugin wires a phone call: the relay message codec, the
 * configured playback tracker, the configured intent provider and the configured call flow, in
 * one call session. Two parts differ, and only because there is no phone and no register: the
 * relay socket is the console port, and the facades are the demo facades of this folder.
 *
 * A typed line reaches the session as the platform's messages, through `onMessage`. Hanging up
 * is the socket closing: the session's teardown runs, as when a caller puts the phone down.
 */

/** The handle of the typed call: lower-case letters only, like the handles of phone calls. */
export const MOCK_CALL_HANDLE: CallHandle = CallHandleSchema.parse('mockcall');

/** A call identifier of the platform's form that names no call. The session never shows it. */
const MOCK_CALL_SID: CallSid = CallSidSchema.parse('CA' + '0'.repeat(32));

const MOCK_CALL: AcceptedCall = Object.freeze({
  handle: MOCK_CALL_HANDLE,
  callSid: MOCK_CALL_SID,
});

/** How often `settle` looks at the call, in milliseconds. */
export const SETTLE_POLL_MS = 50;
/** How long the call must have sent nothing before it counts as settled, in milliseconds. */
export const SETTLE_QUIET_MS = 300;
/** How much longer than the model timeout `settle` waits at most, in milliseconds. */
export const SETTLE_GRACE_MS = 1500;

export interface TypedCallDeps {
  /** A local configuration: the call is refused in production. */
  readonly config: AppConfig;
  readonly logger: AppLogger;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
  /** The store's catalog, for the demo basket. */
  readonly catalog: Catalog;
  /** Where the call prints: the agent's speech, what was typed and notes, every line labelled. */
  readonly out: TextSink;
}

export interface TypedCall {
  readonly handle: CallHandle;
  /** True once the call is over. */
  readonly ended: boolean;
  /** Settles once the call is over, whoever ended it. */
  readonly over: Promise<void>;
  /** Connects the call: the flow starts and speaks first. Once. */
  start(): void;
  /**
   * Hands a typed sentence or keys to the call as the platform's messages, and prints what was
   * typed. Any other line does nothing, and so does every line once the call is over.
   */
  send(line: TypedLine): void;
  /** The caller hangs up: the socket closes and the session's teardown runs. Idempotent. */
  hangUp(): void;
  /**
   * Resolves once the call has answered the last input and then sent nothing for
   * `SETTLE_QUIET_MS`, with nothing waiting to be said; at once when the call is over; and at the
   * latest the model timeout plus `SETTLE_GRACE_MS` after it was called. After the start or a
   * sentence an answer is waited for; after keys, or a sentence while speech is paused, only the
   * quiet.
   */
  settle(): Promise<void>;
  /** Closes the call if it is still open, and cancels every timer it still holds. */
  dispose(): void;
}

interface TrackedTimers {
  readonly scheduler: Scheduler;
  cancelAll(): void;
}

interface PendingTimer {
  handle: TimerHandle | null;
  fired: boolean;
}

/** A scheduler that remembers its pending timers, so the call can cancel them all at the end. */
function trackTimers(base: Scheduler): TrackedTimers {
  const pending = new Set<PendingTimer>();
  return {
    scheduler: {
      schedule(delayMs: number, callback: () => void): TimerHandle {
        const entry: PendingTimer = { handle: null, fired: false };
        entry.handle = base.schedule(delayMs, () => {
          entry.fired = true;
          pending.delete(entry);
          callback();
        });
        if (!entry.fired) pending.add(entry);
        return {
          cancel(): void {
            pending.delete(entry);
            entry.handle?.cancel();
          },
        };
      },
    },
    cancelAll(): void {
      for (const entry of [...pending]) {
        pending.delete(entry);
        entry.handle?.cancel();
      }
    },
  };
}

/** Builds a typed call over the demo facades. Nothing is said until `start`. */
export function createTypedCall(deps: TypedCallDeps): TypedCall {
  const { config, logger, clock, random, catalog, out } = deps;
  if (config.mode === 'production') {
    throw new Error('The typed caller never runs in production.');
  }
  const timers = trackTimers(deps.scheduler);
  const { scheduler } = timers;
  const callLogger = logger.child({ call: MOCK_CALL_HANDLE });

  let session: CallSession | null = null;
  let closed = false;
  let markOver: () => void = () => undefined;
  const over = new Promise<void>((resolve) => {
    markOver = resolve;
  });

  /** The socket closes: the session's teardown runs once, then the call is over. */
  const close = (): void => {
    if (closed) return;
    closed = true;
    port.close();
    try {
      session?.onClosed('socket');
    } finally {
      markOver();
    }
  };

  const port = createConsolePort({ out, clock, scheduler, messages: relayMessages, ended: close });
  const intents = createIntentProvider({ config, clock, scheduler, logger });
  const facades = createDemoFacades({ catalog, clock, scheduler, random, logger: callLogger });
  const flow = createCallFlow({
    call: MOCK_CALL_HANDLE,
    config,
    logger: callLogger,
    clock,
    scheduler,
    intents,
    facades,
  });
  const built = createCallSession({
    call: MOCK_CALL,
    port,
    messages: relayMessages,
    clock,
    scheduler,
    logger: callLogger,
    timing: config.timing,
    tracker: createPlaybackTracker(config.playbackTracker, { clock, logger: callLogger }),
    flow,
  });
  session = built;

  // The last input: when it was handed over, how many sends came before it, and whether it waits
  // for an answer.
  let inputAt = clock.now();
  let sendsBefore = port.sends();
  let wantsAnswer = true;

  const print = (text: string): void => {
    printLabelled(out, text);
  };

  const settled = (startedAt: number): boolean => {
    const now = clock.now();
    if (now - startedAt >= config.timing.modelTimeoutMs + SETTLE_GRACE_MS) return true;
    const answered = !wantsAnswer || port.sends() > sendsBefore;
    const quietFrom = Math.max(inputAt, port.lastSendAt() ?? inputAt);
    return answered && built.speech.waiting() === 0 && now - quietFrom >= SETTLE_QUIET_MS;
  };

  return Object.freeze({
    handle: MOCK_CALL_HANDLE,
    get ended(): boolean {
      return closed;
    },
    over,

    start(): void {
      if (closed) return;
      inputAt = clock.now();
      sendsBefore = port.sends();
      wantsAnswer = true;
      built.start();
    },

    send(line: TypedLine): void {
      if (closed) return;
      const messages = relayMessagesFor(line, relayMessages);
      if (messages.length === 0) return;
      print(line.kind === 'speech' ? `You said: ${line.text}` : `You pressed: ${keysOf(line)}`);
      inputAt = clock.now();
      sendsBefore = port.sends();
      wantsAnswer = line.kind === 'speech' && !built.paused();
      for (const message of messages) {
        if (closed) return;
        try {
          built.onMessage(message);
        } catch {
          // As on the relay socket: a call that fails on a message is ended.
          print('The call failed on that input, so it was ended.');
          close();
          return;
        }
      }
    },

    hangUp(): void {
      if (closed) return;
      print('You hung up.');
      close();
    },

    settle(): Promise<void> {
      const startedAt = clock.now();
      return new Promise<void>((resolve) => {
        // The end of the call ends the wait, also when `dispose` has cancelled the next look.
        void over.then(resolve);
        const look = (): void => {
          if (closed || settled(startedAt)) {
            resolve();
            return;
          }
          try {
            scheduler.schedule(SETTLE_POLL_MS, look);
          } catch {
            resolve();
          }
        };
        look();
      });
    },

    dispose(): void {
      close();
      timers.cancelAll();
    },
  });
}

function keysOf(line: TypedLine): string {
  return line.kind === 'keys' ? line.keys.join(' ') : '';
}
