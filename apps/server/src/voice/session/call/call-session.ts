import {
  CALL_END_SOURCES,
  DTMF_KEYS,
  type CallEndSource,
  type DtmfKey,
  type ObservedShape,
  type RelayCallMessage,
  type RelayInfo,
  type RelayPrompt,
} from '../../twilio/types.js';
import { logViewOf, speechEventOf } from '../../twilio/messages/index.js';
import { createGate } from '../gate/index.js';
import { createSpeechQueue, type FinalPrompt } from '../queue/index.js';
import { createInputModes, createTurnSerialiser } from '../turns/index.js';
import type {
  CallSession,
  CollectedDigits,
  Confirmation,
  ConfirmationEndReason,
  ConfirmationRequest,
  ConsumedKeyResult,
  CreateCallSession,
  DigitCollection,
  ExternalEndReason,
  FlowConsentGate,
  FlowPlaybackView,
  FlowSayOptions,
  FlowSession,
  FlowSpeechQueue,
  GateKeyResult,
  InputModes,
  InterruptionSignal,
  PlaybackAnswer,
  PlaybackTracker,
  SentUtterance,
  SpeechTurn,
  Turn,
  Utterance,
  UtteranceId,
} from '../types.js';
import { createKeyCuts } from './key-cut.js';
import { createOpenSpeech } from './open-speech.js';
import { createSerialRunner } from './serial.js';
import { createUnheardSpeech } from './unheard.js';

/*
 * The session of one call: it routes the relay socket's messages to the consent gate, the digit
 * entry, the playback tracker, the speech queue and the call flow, and it is the flow's only way
 * to speak, to open a confirmation, to pause and to end the call.
 *
 * Every flow method is handed the flow's view of the session (`FlowSession`): one frozen object,
 * the same on every call, without the relay's handler (`onMessage`, `onClosed`) and without
 * `start`. In it the gate has no `key` and no `heard`, and the tracker shows only the shapes it
 * recorded. So a key reaches the gate only from the socket, through `handleKey`; only a final
 * prompt from the socket, through `handlePrompt`, tells the gate that the caller spoke; and the
 * tracker hears of an inbound message only from the socket and of a send only from the speech
 * queue.
 *
 * One answer of the tracker reaches a flow that asks for it (`CallFlow.lineSent`): that an
 * utterance has finished. The flow is told it once, after the queue and the gate have heard the
 * change from the tracker themselves, and it is a report only: it does nothing to the gate, the
 * turns, the queue or the log. On a phone call only the event tracker gives that answer; the
 * fail-closed tracker, the default, never does. As the socket takes an utterance, such a flow is
 * told its words, so that it knows a line of its own from any other.
 *
 * A flow can say that speech starts afresh (`InputModes.speechStartsAfresh`), as when the call
 * reaches its basket. A caller utterance that ends after that is handed to the flow marked
 * (`SpeechTurn.begunBefore`), unless it certainly began after it. That is mostly the first one alone,
 * and in a rare case more than one (open-speech.ts, and certainly-after.ts for the rule).
 *
 * The platform's `interrupt` for speech that a key cut off comes a moment after the key, when the
 * answer to the key may have been sent already. It is not taken as being about that answer
 * (key-cut.ts).
 *
 * A flow can ask whether an utterance was cut off by the caller's voice before any of it was heard
 * (`FlowSpeechQueue.cutUnheard`, unheard.ts). The answer is a report only, like the one above.
 *
 * It invents no wording: everything it says is an utterance's `render` or one of the flow's
 * session prompts. Its log lines carry the call's handle (bound into the logger it is given) and
 * fixed words: never a key, a transcript, spoken text, a relay message's values or a call SID.
 */

/** Platform errors in a row that give the feed-loss notice. */
export const ERRORS_FOR_FEED_LOSS = 3;

/**
 * How many of the utterances sent last the session can tell the flow of as finished
 * (`CallFlow.lineSent`). The ones before them are let go, so that a call whose tracker never answers
 * `finished` keeps no more than these.
 */
export const SENDS_AWAITED = 32;

function isDtmfKey(value: unknown): value is DtmfKey {
  return typeof value === 'string' && (DTMF_KEYS as readonly string[]).includes(value);
}

/**
 * What an `info` message says of the caller's speech: null unless it is the platform's event about
 * it, which its own top-level `name` alone decides. `reportsStart` is true only for that event in
 * exactly the form that the playback tracker takes as well, with the value `on`: the caller began to
 * speak. Live calls have shown the event in pairs, the first mostly as the caller begins to speak
 * and the second just before the final prompt. That their values are `on` and `off` is assumed.
 */
function callerSpeakingOf(message: RelayInfo): { readonly reportsStart: boolean } | null {
  const event = speechEventOf(message);
  if (event?.name !== 'clientSpeaking') return null;
  return { reportsStart: event.kind === 'speaking' && event.state === 'on' };
}

type FlowStep =
  | 'started'
  | 'key'
  | 'digitsCollected'
  | 'digitsCleared'
  | 'speech'
  | 'consented'
  | 'confirmationEnded'
  | 'gateKey'
  | 'callerActive'
  | 'lineSent'
  | 'lineFinished'
  | 'ended';

export const createCallSession: CreateCallSession = (deps) => {
  const { flow, clock, scheduler, tracker } = deps;

  let started = false;
  let closed = false;
  let paused = false;
  let endRequested = false;
  let errorsInRow = 0;
  /**
   * Whether any message arrived before the start. Such messages are dropped, since a key held
   * back would be stale. They are not counted: the relay socket logs each one it hands over.
   */
  let droppedEarly = false;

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

  // The flow's view of the session is built last; the flow is only ever called after that.
  let flowView: FlowSession | null = null;
  const viewForFlow = (): FlowSession => {
    if (flowView === null) throw new Error('The call session is not built yet.');
    return flowView;
  };

  /**
   * Calls the flow, handing it its view of the session: one call at a time, in order. A flow that
   * throws is logged and passed by.
   */
  const toFlow = (step: FlowStep, call: (target: FlowSession) => void): void => {
    runner.post(() => {
      try {
        call(viewForFlow());
      } catch {
        log('error', { event: 'flowFailed', flowStep: step }, 'the call flow failed');
      }
    });
  };

  /** What to call once each utterance has finished (`CallFlow.lineSent`), the oldest send first. */
  const awaited = new Map<UtteranceId, () => void>();

  /**
   * Asks the flow what to call once this utterance, which the socket has just taken, has finished,
   * and tells it the words that were sent.
   */
  const awaitFinish = (id: UtteranceId, words: string): void => {
    try {
      const finished = flow.lineSent?.(words);
      if (finished === undefined) return;
      awaited.set(id, finished);
      for (const oldest of awaited.keys()) {
        if (awaited.size <= SENDS_AWAITED) break;
        awaited.delete(oldest);
      }
    } catch {
      log('error', { event: 'flowFailed', flowStep: 'lineSent' }, 'the call flow failed');
    }
  };

  /**
   * The tracker's answer for an utterance may have changed. `finished` is told to the flow once, in
   * its turn, and not once the call is over, also when the call ended while this waited for it. That
   * the tracker takes it back later is not told. After `interrupted` the utterance is never told. An
   * answer that cannot be read changes nothing: the tracker is no part of the session, and the flow
   * goes on as if nothing had been reported.
   */
  const playbackChanged = (id: UtteranceId): void => {
    const finished = awaited.get(id);
    if (finished === undefined) return;
    let answer: PlaybackAnswer;
    try {
      answer = tracker.answer(id);
    } catch {
      return;
    }
    if (answer !== 'finished' && answer !== 'interrupted') return;
    awaited.delete(id);
    if (answer === 'interrupted') return;
    toFlow('lineFinished', () => {
      if (!closed) finished();
    });
  };

  /** Which `interrupt` reports what a key cut off, and what was sent before that key. */
  const keyCuts = createKeyCuts(clock);
  /** What the caller's voice cut off before any of it was heard. */
  const unheard = createUnheardSpeech();
  /** Whether a caller utterance may have begun before the flow said that speech starts afresh. */
  const openSpeech = createOpenSpeech({ clock, guardMs: deps.timing.consentGuardMs });

  /**
   * The call's tracker as the speech queue is handed it: the tracker itself in every part, but that
   * each send is noted here first, since the tracker may answer for it at once.
   */
  const queueTracker: PlaybackTracker = Object.freeze({
    variant: tracker.variant,
    utteranceSent(utterance: SentUtterance): void {
      awaitFinish(utterance.id, utterance.text);
      keyCuts.utteranceSent(utterance.id);
      unheard.utteranceSent(utterance.id, utterance.priority);
      tracker.utteranceSent(utterance);
    },
    observe(message: RelayCallMessage): void {
      tracker.observe(message);
    },
    answer: (id: UtteranceId): PlaybackAnswer => tracker.answer(id),
    onChange: (listener: (id: UtteranceId) => void): (() => void) => tracker.onChange(listener),
    observedShapes: (): readonly ObservedShape[] => tracker.observedShapes(),
  });

  const queue = createSpeechQueue({
    port: deps.port,
    outbound: deps.messages.outbound,
    clock,
    scheduler,
    tracker: queueTracker,
    logger: deps.logger,
    coalesceMs: deps.timing.coalesceMs,
    quietMs: deps.timing.alertQuietMs,
    metrics: deps.metrics,
  });

  /**
   * The latest final prompt, for the `reply` latency: the one the current turn was begun for. What
   * the flow queues while it is handed that prompt, or in an action of the turn, answers it.
   */
  let lastPrompt: FinalPrompt | null = null;

  const turns = createTurnSerialiser({
    run: (action) => {
      runner.enter(() => {
        try {
          queue.inAnswerTo(lastPrompt, action);
        } catch {
          log('error', { event: 'turnActionFailed' }, 'a turn action failed');
        }
      });
    },
  });

  /** Whether the key offered last completed the digit entry, so that the flow gets the entry. */
  let entryCompleted = false;

  const digits = createInputModes({
    scheduler,
    completed: (entry: CollectedDigits) => {
      entryCompleted = true;
      toFlow('digitsCollected', (target) => flow.digitsCollected(entry, target));
    },
    /*
     * A partial code was cleared because no digit came within its idle time after the last one (`#`
     * is no digit; `*` clears the entry itself and is reported by `handleKey`): nothing was handed
     * over, and the entry starts again from no digits. The flow hears of it as of everything else, in
     * order: a flow without `digitsCleared` is skipped, and the flow is not told once the call is
     * over, also when the call ended while this report waited for its turn. Everything that reads
     * the flow runs inside the guarded flow call, so the idle timer's work never throws.
     */
    idleCleared: () => {
      toFlow('digitsCleared', (target) => {
        if (!closed) flow.digitsCleared?.(target);
      });
    },
  });

  /** The last utterance the gate queued. Null before the first, and once the gate dropped it unsent. */
  let lastOfGate: UtteranceId | null = null;

  const gate = createGate(
    {
      call: deps.call.handle,
      clock,
      scheduler,
      guardMs: deps.timing.consentGuardMs,
      quietMs: deps.timing.alertQuietMs,
      tracker,
      speech: {
        say: (utterance: Utterance): UtteranceId => {
          const id = queue.say(utterance, { gate: true });
          lastOfGate = id;
          return id;
        },
        cancel: (id: UtteranceId): boolean => {
          const dropped = queue.cancel(id);
          if (dropped && id === lastOfGate) lastOfGate = null;
          return dropped;
        },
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

  // Last of the three that listen to the tracker: the queue and the gate hear of a change first.
  let stopPlayback: () => void = () => undefined;
  try {
    stopPlayback = tracker.onChange(playbackChanged);
  } catch {
    // A tracker that takes no listener reports nothing. The queue has logged it for itself.
  }

  const speech: FlowSpeechQueue = Object.freeze({
    /**
     * Queues a line of the flow. The queue's own options are made here, field by field: the key of
     * the feed-loss notice below, for a safety line that asks to replace one, and nothing else. So
     * nothing a flow hands over can make a line one of the gate's (`SayOptions.gate`).
     */
    say: (utterance: Utterance, options?: FlowSayOptions): UtteranceId =>
      options?.replaces === 'feedLoss' && utterance.priority === 'safety'
        ? queue.say(utterance, { replaceKey: 'feedLoss' })
        : queue.say(utterance),
    sayAside: (render: () => string): UtteranceId =>
      queue.say({ priority: 'answer', render }, { aside: true }),
    cutUnheard: (id: UtteranceId): boolean => unheard.has(id),
    repeat: (): UtteranceId | null => queue.repeat(),
    cancel: (id: UtteranceId): boolean => queue.cancel(id),
    waiting: (): number => queue.waiting(),
  });

  /**
   * What the flow sees of the gate: `begin`, `pending`, `interrupted`, `end` and `understood`.
   * There is no `key` on it, not even one that refuses, and the flow's view of the session has no
   * `onMessage`: a key reaches the gate only from the socket, through `handleKey` below. Nor is
   * `heard` on it: only `handlePrompt` below tells the gate that the caller spoke. Nor is the
   * session's end-of-call control on it.
   */
  const gateView: FlowConsentGate = Object.freeze({
    begin: (request: ConfirmationRequest): Confirmation => gate.begin(request),
    pending: (): Confirmation | null => gate.pending(),
    interrupted: (signal?: InterruptionSignal): void => {
      gate.interrupted(signal);
    },
    end: (reason: ExternalEndReason): void => {
      gate.end(reason);
    },
    understood: (turn: Turn): void => {
      gate.understood(turn);
    },
  });

  /**
   * What the flow sees of the playback tracker: the shapes it recorded. The tracker itself stays
   * with the session, so a flow can neither feed it evidence nor read its answers. That an utterance
   * has finished is told to the flow (`playbackChanged`), and no other answer is.
   */
  const playbackView: FlowPlaybackView = Object.freeze({
    observedShapes: (): readonly ObservedShape[] => tracker.observedShapes(),
  });

  const input: InputModes = Object.freeze({
    mode: () => digits.mode(),
    setMode: (mode: 'menu' | 'conversation') => {
      digits.setMode(mode);
    },
    collect: (collection: DigitCollection) => {
      digits.collect(collection);
    },
    speechStartsAfresh: () => {
      openSpeech.startsAfresh();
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

  /**
   * Tells a flow that asks for it that the caller is active, for an input that reaches it in no
   * other way (`CallFlow.callerActive`). The bare fact alone: nothing of what was said or pressed is
   * taken here, so none of it can be handed on. Called last for an input, when the gate, the turns
   * and the queue have done their part; not told once the call is over, also when the call ended
   * while this waited for its turn.
   */
  const reportCallerActive = (): void => {
    if (typeof flow.callerActive !== 'function') return;
    toFlow('callerActive', (target) => {
      if (!closed) flow.callerActive?.(target);
    });
  };

  /**
   * Tells a flow that asks for it that star cleared the digit entry in progress
   * (`CallFlow.digitsRestarted`), in its turn and not once the call is over, as for the report that
   * the caller is active, which follows it. A failure there is logged under that report's name, so
   * that no line tells which key was pressed.
   */
  const reportDigitsRestarted = (): void => {
    if (typeof flow.digitsRestarted !== 'function') return;
    toFlow('callerActive', (target) => {
      if (!closed) flow.digitsRestarted?.(target);
    });
  };

  /**
   * A key is new caller input: the live turn is invalidated first, whoever takes the key, so an
   * answer still being worked out for earlier speech can no longer act. Then the gate is asked;
   * a key it does not consume goes to a digit entry in progress, and otherwise to the flow.
   */
  const handleKey = (key: DtmfKey): void => {
    turns.invalidate('newInput');
    let result: GateKeyResult;
    try {
      result = gate.key(key);
    } catch {
      // A key the gate failed on is treated as consumed: it never becomes a hotkey.
      log('error', { event: 'gateFailed' }, 'the consent gate failed on a key');
      reportCallerActive();
      return;
    }
    if (result !== 'not-pending' && result !== 'released') {
      reportGateKey(result);
      return;
    }
    entryCompleted = false;
    if (digits.offer(key)) {
      // A completed entry goes to the flow itself; any other key of the entry does not. Star, which
      // an entry in progress always takes, has cleared it.
      if (key === '*') reportDigitsRestarted();
      if (!entryCompleted) reportCallerActive();
      return;
    }
    toFlow('key', (target) => flow.key(key, target));
  };

  const handlePrompt = (prompt: RelayPrompt): void => {
    // A partial prompt is a sign of an utterance that is open, and a final prompt ends it, paused
    // or not. One that may have begun before the flow said that speech starts afresh is marked.
    let begunBefore = false;
    if (prompt.final) begunBefore = openSpeech.ended(prompt.text);
    else openSpeech.sign(false);
    // While speech interpretation is paused, a prompt is dropped: its words go nowhere, and the
    // gate, the turns and the queue hear nothing of it. The flow is told only that the caller is
    // active.
    if (paused) {
      reportCallerActive();
      return;
    }
    // A partial prompt means the caller is still speaking. A final prompt ends the utterance:
    // unless the caller speaks again, an interrupted readback is read again after the quiet
    // window from now.
    gate.interrupted(prompt.final ? 'utteranceEnded' : 'speaking');
    // The caller is speaking: alerts and replays wait for the quiet window after this.
    queue.callerSpoke(prompt.final);
    // Until the utterance is complete the call does not have the words: nothing is held.
    if (!prompt.final) {
      reportCallerActive();
      return;
    }
    const answered: FinalPrompt = { at: clock.now(), answered: false };
    lastPrompt = answered;
    const turn = turns.begin();
    // The flow has not worked out these words yet: a pending confirmation is held by this turn
    // until the flow says it has, so a 1 pressed meanwhile sends nothing.
    gate.heard(turn);
    const spoken: SpeechTurn = Object.freeze({
      turn,
      text: prompt.text,
      mode: digits.mode(),
      ...(begunBefore ? { begunBefore } : {}),
    });
    toFlow('speech', (target) => {
      queue.inAnswerTo(answered, () => {
        flow.speech(spoken, target);
      });
    });
  };

  const handleInterrupt = (): void => {
    const sentBeforeKey = keyCuts.interrupted();
    if (sentBeforeKey !== null) {
      // A key cut the speech off, and this is the platform's word for it. It is about what was sent
      // before the key. The gate is not told of it once it has answered the key, or said anything
      // else since: a readback, or the words in place of one, that went out after the key or still
      // waits was not cut off. The key has ended the turn that was live, so a turn live now began
      // after it and goes on. Nor is the caller reported active for this, since the key was handled
      // as every key is.
      if (lastOfGate === null || sentBeforeKey(lastOfGate)) gate.interrupted('speaking');
      queue.callerInterrupted(sentBeforeKey);
      return;
    }
    // The caller has started to speak, paused or not; the end of the utterance is not known yet. Nor
    // is its beginning: the platform may cut the speech off well after the caller began.
    openSpeech.sign(false);
    unheard.cutByVoice();
    gate.interrupted('speaking');
    turns.invalidate('interruption');
    queue.callerInterrupted();
    reportCallerActive();
  };

  /**
   * The platform reported an error. The queue queues the text it sent last again, unless that was the
   * consent gate's: then the gate is told which utterance it was, and decides itself whether the
   * readback is read again. The third error in a row gives the feed-loss notice, whatever the queue
   * and the gate did.
   */
  const handleError = (message: RelayCallMessage): void => {
    errorsInRow += 1;
    log('warn', { event: 'relayError', ...logViewOf(message) }, 'the platform reported an error');
    const gateSpeech = queue.platformError();
    if (gateSpeech !== null) {
      try {
        gate.refused(gateSpeech);
      } catch {
        log('error', { event: 'gateFailed' }, 'the consent gate failed on a platform error');
      }
    }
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
    keyCuts.observe(message);
    unheard.observe(message);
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
      case 'info': {
        // Evidence for the playback tracker and for what a key cut off, which have had it by now. The
        // platform's event about the caller's speech is also a sign of an utterance that is open, and
        // tells the flow that the caller is active, both whatever it says.
        const callerSpeaking = callerSpeakingOf(message);
        if (callerSpeaking !== null) {
          openSpeech.sign(callerSpeaking.reportsStart);
          reportCallerActive();
        }
        return;
      }
      default:
        // `observed` is evidence for the playback tracker only.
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

  const session: CallSession = {
    handle: deps.call.handle,
    turns,
    input,
    speech,
    playback: playbackView,
    gate: gateView,
    get ended(): boolean {
      return closed;
    },

    start(): void {
      if (started || closed) return;
      started = true;
      if (droppedEarly) {
        log(
          'warn',
          { event: 'earlyMessagesDropped' },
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
          droppedEarly = true;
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
      awaited.clear();
      try {
        stopPlayback();
      } catch {
        // The tracker is going away with the call.
      }
      const reason = (CALL_END_SOURCES as readonly string[]).includes(source) ? source : 'unknown';
      log('info', { event: 'callSessionEnded', reason }, 'the call session ended');
      toFlow('ended', (target) => flow.ended(source, target));
    },
  };

  /**
   * What every flow method is handed: the session without `onMessage`, `onClosed` and `start`.
   * One frozen object, the same on every call. `ended` is read when asked; the parts are the
   * session's own, and the controls call the session's own.
   */
  flowView = Object.freeze({
    handle: session.handle,
    turns,
    input,
    speech,
    playback: playbackView,
    gate: gateView,
    get ended(): boolean {
      return closed;
    },
    paused: (): boolean => session.paused(),
    setPaused: (next: boolean): void => {
      session.setPaused(next);
    },
    end: (): void => {
      session.end();
    },
  });

  return Object.freeze(session);
};
