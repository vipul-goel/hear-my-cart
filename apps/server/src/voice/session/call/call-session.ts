import {
  CALL_END_SOURCES,
  DTMF_KEYS,
  type CallEndSource,
  type DtmfKey,
  type RelayCallMessage,
  type RelayPrompt,
} from '../../twilio/types.js';
import { logViewOf } from '../../twilio/messages/index.js';
import { createGate } from '../gate/index.js';
import { createSpeechQueue } from '../queue/index.js';
import { createInputModes, createTurnSerialiser } from '../turns/index.js';
import type {
  CallSession,
  CollectedDigits,
  Confirmation,
  ConfirmationEndReason,
  ConfirmationRequest,
  ConsentGate,
  ConsumedKeyResult,
  CreateCallSession,
  DigitCollection,
  ExternalEndReason,
  GateKeyResult,
  InputModes,
  SpeechQueue,
  SpeechTurn,
  Utterance,
  UtteranceId,
} from '../types.js';
import { createSerialRunner } from './serial.js';

/*
 * The session of one call: it routes the relay socket's messages to the consent gate, the digit
 * entry, the playback tracker, the speech queue and the call flow, and it is the flow's only way
 * to speak, to open a confirmation, to pause and to end the call.
 *
 * It invents no wording: everything it says is an utterance's `render` or one of the flow's
 * session prompts. Its log lines carry the call's handle (bound into the logger it is given) and
 * fixed words: never a key, a transcript, spoken text, a relay message's values or a call SID.
 */

/** Platform errors in a row that give the feed-loss notice. */
export const ERRORS_FOR_FEED_LOSS = 3;

/**
 * The highest count of messages dropped before the start that a log line gives. Higher counts
 * are given as this, so the line never holds a run of four digits.
 */
export const MAX_COUNTED_EARLY_MESSAGES = 999;

function isDtmfKey(value: unknown): value is DtmfKey {
  return typeof value === 'string' && (DTMF_KEYS as readonly string[]).includes(value);
}

type FlowStep =
  | 'started'
  | 'key'
  | 'digitsCollected'
  | 'speech'
  | 'consented'
  | 'confirmationEnded'
  | 'gateKey'
  | 'ended';

export const createCallSession: CreateCallSession = (deps) => {
  const { flow, clock, scheduler, tracker } = deps;

  let started = false;
  let closed = false;
  let paused = false;
  let endRequested = false;
  let errorsInRow = 0;
  /** Messages that arrived before the start. They are dropped: a key held back would be stale. */
  let droppedEarly = 0;

  const log = (level: 'info' | 'warn' | 'error', fields: object, message: string): void => {
    try {
      deps.logger[level](fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  const runner = createSerialRunner(() => {
    log('error', { event: 'sessionTaskFailed' }, 'a call session task failed');
  });

  // The session object is built last; the flow is only ever called after that.
  let session: CallSession | null = null;
  const self = (): CallSession => {
    if (session === null) throw new Error('The call session is not built yet.');
    return session;
  };

  /** Calls the flow: one call at a time, in order. A flow that throws is logged and passed by. */
  const toFlow = (step: FlowStep, call: (target: CallSession) => void): void => {
    runner.post(() => {
      try {
        call(self());
      } catch {
        log('error', { event: 'flowFailed', flowStep: step }, 'the call flow failed');
      }
    });
  };

  const queue = createSpeechQueue({
    port: deps.port,
    outbound: deps.messages.outbound,
    clock,
    scheduler,
    tracker,
    logger: deps.logger,
    coalesceMs: deps.timing.coalesceMs,
    quietMs: deps.timing.alertQuietMs,
  });

  const turns = createTurnSerialiser({
    run: (action) => {
      runner.enter(() => {
        try {
          action();
        } catch {
          log('error', { event: 'turnActionFailed' }, 'a turn action failed');
        }
      });
    },
  });

  const digits = createInputModes({
    scheduler,
    completed: (entry: CollectedDigits) => {
      toFlow('digitsCollected', (target) => flow.digitsCollected(entry, target));
    },
  });

  const gate = createGate(
    {
      call: deps.call.handle,
      clock,
      scheduler,
      guardMs: deps.timing.consentGuardMs,
      quietMs: deps.timing.alertQuietMs,
      tracker,
      speech: {
        say: (utterance: Utterance): UtteranceId => queue.say(utterance, { gate: true }),
        cancel: (id: UtteranceId): boolean => queue.cancel(id),
      },
      prompts: {
        consentUncertain: () => flow.prompts.consentUncertain(),
        readbackStopped: () => flow.prompts.readbackStopped(),
      },
      effects: {
        consented: (confirmation: Confirmation) => {
          log(
            'info',
            { event: 'consentGiven', confirmation: confirmation.id },
            'consent was given',
          );
          toFlow('consented', (target) => flow.consented(confirmation, target));
        },
        ended: (confirmation: Confirmation, reason: ConfirmationEndReason) => {
          log(
            'info',
            { event: 'confirmationEnded', confirmation: confirmation.id, reason },
            'a confirmation ended without consent',
          );
          toFlow('confirmationEnded', (target) =>
            flow.confirmationEnded(confirmation, reason, target),
          );
        },
      },
    },
    {
      reportError: () => {
        log('error', { event: 'gateTimerFailed' }, 'a consent gate timer failed');
      },
    },
  );

  const speech: SpeechQueue = Object.freeze({
    say: (utterance: Utterance): UtteranceId => queue.say(utterance),
    repeat: (): UtteranceId | null => queue.repeat(),
    cancel: (id: UtteranceId): boolean => queue.cancel(id),
    waiting: (): number => queue.waiting(),
  });

  /** What the flow sees of the gate: its contract, and not the session's end-of-call control. */
  const gateView: ConsentGate = Object.freeze({
    begin: (request: ConfirmationRequest): Confirmation => gate.begin(request),
    pending: (): Confirmation | null => gate.pending(),
    key: (key: DtmfKey): GateKeyResult => gate.key(key),
    interrupted: (): void => {
      gate.interrupted();
    },
    end: (reason: ExternalEndReason): void => {
      gate.end(reason);
    },
  });

  const input: InputModes = Object.freeze({
    mode: () => digits.mode(),
    setMode: (mode: 'menu' | 'conversation') => {
      digits.setMode(mode);
    },
    collect: (collection: DigitCollection) => {
      digits.collect(collection);
    },
  });

  const sendInterruptibility = (): void => {
    queue.sendControl(
      deps.messages.outbound.config({ session: { interruptible: paused ? 'dtmf' : 'any' } }),
    );
  };

  /* Inbound messages. */

  /**
   * Tells a flow that asks for it what the gate did with a key it consumed, and how the
   * confirmation stood right afterwards. The gate has already decided: this is a report only,
   * it comes after any `consented` or `confirmationEnded` the key caused, and it never carries
   * the key.
   */
  const reportGateKey = (result: ConsumedKeyResult): void => {
    if (typeof flow.gateKey !== 'function') return;
    const after = gate.pending();
    toFlow('gateKey', (target) => flow.gateKey?.(result, after, target));
  };

  const handleKey = (key: DtmfKey): void => {
    let result: GateKeyResult;
    try {
      result = gate.key(key);
    } catch {
      // A key the gate failed on is treated as consumed: it never becomes a hotkey.
      log('error', { event: 'gateFailed' }, 'the consent gate failed on a key');
      return;
    }
    if (result !== 'not-pending' && result !== 'released') {
      reportGateKey(result);
      return;
    }
    if (digits.offer(key)) return;
    toFlow('key', (target) => flow.key(key, target));
  };

  const handlePrompt = (prompt: RelayPrompt): void => {
    // While speech interpretation is paused, a prompt is dropped and nothing else happens.
    if (paused) return;
    gate.interrupted();
    // The caller is speaking: alerts and replays wait for the quiet window after this.
    queue.callerSpoke(prompt.final);
    if (!prompt.final) return;
    const turn = turns.begin();
    const heard: SpeechTurn = Object.freeze({ turn, text: prompt.text, mode: digits.mode() });
    toFlow('speech', (target) => flow.speech(heard, target));
  };

  const handleInterrupt = (): void => {
    gate.interrupted();
    turns.invalidate('interruption');
    queue.callerInterrupted();
  };

  const handleError = (message: RelayCallMessage): void => {
    errorsInRow += 1;
    log('warn', { event: 'relayError', ...logViewOf(message) }, 'the platform reported an error');
    queue.platformError();
    if (errorsInRow === ERRORS_FOR_FEED_LOSS) {
      log('warn', { event: 'feedLossNotice' }, 'platform errors in a row: feed-loss notice queued');
      // A copy of an earlier notice still waiting after an error gives way to this one.
      queue.say(
        { priority: 'safety', render: () => flow.prompts.feedLoss() },
        { replaceKey: 'feedLoss' },
      );
    }
  };

  const observe = (message: RelayCallMessage): void => {
    try {
      tracker.observe(message);
    } catch {
      log('warn', { event: 'playbackTrackerFailed' }, 'the playback tracker failed on a message');
    }
  };

  const stopGate = (stage: 'ending' | 'over'): void => {
    try {
      gate.stop(stage);
    } catch {
      log('error', { event: 'gateFailed' }, 'the consent gate failed to stop');
    }
  };

  const route = (message: RelayCallMessage): void => {
    observe(message);
    if (message.type !== 'error') errorsInRow = 0;
    switch (message.type) {
      case 'dtmf':
        // The message schemas only ever hand over a known key; anything else is not acted on.
        if (isDtmfKey(message.digit)) handleKey(message.digit);
        return;
      case 'prompt':
        if (typeof message.text === 'string' && typeof message.final === 'boolean') {
          handlePrompt(message);
        }
        return;
      case 'interrupt':
        handleInterrupt();
        return;
      case 'error':
        handleError(message);
        return;
      default:
        // `info` and `observed` are evidence for the playback tracker only.
        return;
    }
  };

  const receive = (message: RelayCallMessage): void => {
    runner.post(() => {
      if (closed) return;
      try {
        route(message);
      } catch {
        log('error', { event: 'messageFailed' }, 'an inbound message could not be handled');
      }
    });
  };

  session = {
    handle: deps.call.handle,
    turns,
    input,
    speech,
    playback: tracker,
    gate: gateView,
    get ended(): boolean {
      return closed;
    },

    start(): void {
      if (started || closed) return;
      started = true;
      if (droppedEarly > 0) {
        log(
          'warn',
          { event: 'earlyMessagesDropped', count: droppedEarly },
          'messages that arrived before the start were dropped',
        );
      }
      queue.start();
      if (paused) sendInterruptibility();
      toFlow('started', (target) => flow.started(target));
    },

    paused: (): boolean => paused,

    setPaused(next: boolean): void {
      if (closed) return;
      const value = next === true;
      if (value === paused) return;
      paused = value;
      if (value) {
        turns.invalidate('pause');
        gate.end('paused');
      }
      queue.setPaused(value);
      sendInterruptibility();
      log(
        'info',
        { event: 'speechInterpretation', state: value ? 'paused' : 'resumed' },
        'speech interpretation changed',
      );
    },

    end(): void {
      if (endRequested || closed) return;
      endRequested = true;
      log('info', { event: 'callEndRequested' }, 'the call is being ended');
      // The pending confirmation ends now and nothing more is opened, so no consent can arrive
      // after the caller can no longer be told what it did.
      stopGate('ending');
      queue.finish();
    },

    onMessage(message: RelayCallMessage): void {
      try {
        if (closed) return;
        if (!started) {
          // Shown to the tracker, then dropped: a key held back and handled later would count
          // as if it were fresh.
          observe(message);
          if (droppedEarly < MAX_COUNTED_EARLY_MESSAGES) droppedEarly += 1;
          return;
        }
        receive(message);
      } catch {
        log('error', { event: 'messageFailed' }, 'an inbound message could not be handled');
      }
    },

    onClosed(source: CallEndSource): void {
      if (closed) return;
      closed = true;
      // Everything else stops first, so the flow's answer to the ending finds the call over.
      turns.invalidate('callEnded');
      digits.close();
      queue.close();
      stopGate('over');
      const reason = (CALL_END_SOURCES as readonly string[]).includes(source) ? source : 'unknown';
      log('info', { event: 'callSessionEnded', reason }, 'the call session ended');
      toFlow('ended', (target) => flow.ended(source, target));
    },
  };
  return Object.freeze(session);
};
