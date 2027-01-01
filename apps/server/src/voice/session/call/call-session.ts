import type { TimerHandle } from '@hear-my-cart/domain/kernel';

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
import { createCallerSpeech } from '../playback/index.js';
import { createSpeechQueue, type FinalPrompt } from '../queue/index.js';
import { createInputModes, createTurnSerialiser } from '../turns/index.js';
import {
  YES_NO_ANSWERS,
  type CallSession,
  type CollectedDigits,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationRequest,
  type ConfirmationSubject,
  type ConsumedKeyResult,
  type CreateCallSession,
  type DigitCollection,
  type ExternalEndReason,
  type FlowConsentGate,
  type FlowPlaybackView,
  type FlowSayOptions,
  type FlowSession,
  type FlowSpeechQueue,
  type GateAnswerResult,
  type GateKeyResult,
  type InputModes,
  type InterruptionSignal,
  type LinesCutBy,
  type PendingAnswerResult,
  type PlaybackAnswer,
  type PlaybackTracker,
  type ReadAgainReason,
  type SentUtterance,
  type SpeechTurn,
  type SpokenReply,
  type Turn,
  type Utterance,
  type UtteranceId,
  type YesNoAnswer,
} from '../types.js';
import { createKeyCuts } from './key-cut.js';
import { createOpenSpeech, type EndedSpeech } from './open-speech.js';
import { createSerialRunner } from './serial.js';
import { createSilence, type CallerThen, type Silence } from './silence.js';
import { createUnheardSpeech } from './unheard.js';

/*
 * The session of one call: it routes the relay socket's messages to the consent gate, the digit
 * entry, the playback tracker, the speech queue and the call flow, and it is the flow's only way
 * to speak, to open a confirmation, to pause and to end the call.
 *
 * Every flow method is handed the flow's view of the session (`FlowSession`): one frozen object,
 * the same on every call, without the relay's handler (`onMessage`, `onClosed`) and without
 * `start`. In it the gate has no `key`, no `answered` and no `heard`, and the tracker shows only the
 * shapes it recorded. So a key reaches the gate only from the socket, through `handleKey`; only a
 * final prompt from the socket, through `handlePrompt`, hands the gate a spoken answer or tells it
 * that the caller spoke; and the tracker hears of an inbound message only from the socket and of a
 * send only from the speech queue.
 *
 * While a confirmation is pending, a final prompt is first of all a possible answer to it. The
 * judge the session was built with (`CallSessionDeps.readAnswer`, a closed list) says whether it is
 * a clear yes or no. The gate decides what comes of that, from the answer, from when the caller
 * began to say it, against a moment that the gate names (open-speech.ts), and from whether the
 * question is still the last thing the call has said, which the speech queue knows from what the
 * socket took. A clear yes or no goes nowhere else, whatever the gate made of it: not to the flow as
 * speech, and so not to a language model. The flow hears only what became of it. Everything else goes
 * the way it goes with nothing pending.
 *
 * One clear yes is not the gate's: when the flow has itself asked something back since the readback
 * ("Do you mean instant coffee?"), that question is the last line sent, and the caller certainly
 * began after it was sent, the yes answers that question. Then the gate is never offered it, and it
 * goes to the flow as any other words do. In every doubt the gate gets it, where it does not count,
 * since the readback is then not the last thing said. A no is always the gate's.
 *
 * A 1 after such a question is likely meant for it too, so it must not send or withdraw what waits.
 * Mostly that follows from the hold alone: the words that the flow answers with a question back hold
 * the confirmation from the moment they arrive, and the flow does not report them as worked out. But
 * a reading of the readback ends a hold, and one can come in a silence while the flow is still at the
 * words, with nothing said to their turn. So as the flow hands over a line marked as a question back
 * while a turn is current, the session tells the gate before it queues the line
 * (`CallConsentGate.askedBack`), and a confirmation that nothing holds is held by that turn again. It
 * is the same whether that reading still waits to be sent, is being said or has armed the
 * confirmation by then. Where words still hold it the gate marks that hold: the question back can wait
 * behind a reading that plays, and a 1 that comes too early for that reading then leaves the hold, so
 * that the next 1 is still not taken for the confirmation. A 1 for a confirmation that is held and was
 * heard is answered as while any words are open: nothing is sent, the caller is told so, and the
 * question is asked again as a new reading, which alone a later answer can count for. So a key pressed
 * twice for the question back sends nothing with its second press either.
 *
 * Nothing a flow marks can do more than that: the mark only ever adds a hold where none is, or keeps
 * one longer, and takes a yes from the gate. The gate is told of the lines that a flow hands over, and
 * of no other: not of a copy of a question back that the speech queue itself sends again after a
 * platform error, or says again as the last answer. The copy after an error needs no hold of its own:
 * the queue sends it ahead of every answer and every line of the gate that was queued after the
 * question (`CallSpeechQueue.platformError`), so whatever ended a hold since is still the last thing
 * said. Nor is it told of a line whose words decide whether it asks anything: such a line asks only once
 * nothing is pending, and the speech queue finds out as it words the line (`LastLine.asksBack`).
 *
 * The flow hears of any words that come while a question of its own is the last line sent whether the
 * caller certainly began them after it (`SpeechTurn.begunAfterQuestion`). So it can tell a yes to that
 * question from one that may still have been meant for what was asked before, such as a confirmation
 * that has just had its answer.
 *
 * On a call that has a judge the session also notices when nobody has spoken for a while with a
 * confirmation pending, and tells the gate (silence.ts).
 *
 * Two answers of the tracker reach a flow that asks for them: that an utterance has finished
 * (`CallFlow.lineSent`), and that it was cut off (`CallFlow.linesCut`). The flow is told each once,
 * after the queue and the gate have heard the change from the tracker themselves, and it is a report
 * only: it does nothing to the gate, the turns, the queue or the log. On a phone call only the event
 * tracker gives those answers; the fail-closed tracker, the default, never does. As the socket takes
 * an utterance, such a flow is told its words, so that it knows a line of its own from any other.
 *
 * `linesCut` also reports what an `interrupt` or an `error` of the platform was about, whatever the
 * tracker says. For an `interrupt` those are the utterances whose end was not reported, or, when a key
 * cut the speech off, those of them that were sent before the key; for an `error` it is the one that
 * was sent last, asides and the gate's own left out. So a flow learns on every tracker that a line of
 * its own may not have been heard. It is told after everything else that the message does.
 *
 * A line of the reading of the bill, an alert, the correction of a value already said and a line marked
 * as one that the call says by itself (`Utterance.byItself`) are sent only while the gate has nothing
 * pending. So none of them comes between a question and its yes, which would then not count. The queue
 * asks the gate for that itself, whatever else the flow does, and the session tells it when a
 * confirmation is over. The gate knows nothing of it: a yes after any other
 * line than the question still sends nothing, whoever said that line. When the flow learns only later
 * what a consent led to (`CallFlow.consented`), the same lines wait until it has said so, and for
 * `CONSENT_ANSWER_MS` at most, with nothing pending at the gate. Every other line goes as ever.
 *
 * A flow can say that speech starts afresh (`InputModes.speechStartsAfresh`), as when the call
 * reaches its basket. A caller utterance that ends after that is handed to the flow marked
 * (`SpeechTurn.begunBefore`), unless it certainly began after it. That can be more than one in a row,
 * when nothing shows when they began (open-speech.ts, and certainly-after.ts for the rule, which is
 * not the one for a yes).
 *
 * A prompt that is not final only shows that the caller is speaking. It is never an answer and never
 * a turn: its words go nowhere, and of its turn state only `start` is read, as a report that the
 * caller began to speak. It cuts into a readback as an `interrupt` does. The gate is told of it as of a
 * prompt that is not final, since a yes after it can still be about a readback that had just finished
 * (`CallConsentGate.unfinishedPrompt`). A final prompt without a word is a turn like any other, but it
 * says nothing of when the words after it began.
 *
 * The platform's `interrupt` for speech that a key cut off comes a moment after the key, when the
 * answer to the key may have been sent already. It is not taken as being about that answer
 * (key-cut.ts).
 *
 * A flow can ask whether an utterance was cut off by the caller's voice before any of it was heard
 * (`FlowSpeechQueue.cutUnheard`, unheard.ts), and whether the caller is speaking now, by the
 * platform's events (`InputModes.callerSpeaking`, playback/caller-speech.ts). Each answer is a report
 * only, like the ones above. The speech queue asks the second one too, unless speech is paused, and is
 * told of those events, so that no alert begins over the caller, and no outcome that was cut off is said
 * again over them.
 *
 * It invents no wording: everything it says is an utterance's `render` or one of the flow's
 * session prompts. Its log lines carry the call's handle (bound into the logger it is given) and
 * fixed words: never a key, a transcript, spoken text, a relay message's values or a call SID. The one
 * line for a spoken answer to a pending confirmation holds what it was judged to be and what the gate
 * did with it, and no more: not when it was said, nor in how many words.
 */

/** Platform errors in a row that give the feed-loss notice. */
export const ERRORS_FOR_FEED_LOSS = 3;

/**
 * How many of the utterances sent last the session can tell the flow of as finished
 * (`CallFlow.lineSent`) or as cut off (`CallFlow.linesCut`). The ones before them are let go, so that
 * a call whose tracker never answers `finished` keeps no more than these.
 */
export const SENDS_AWAITED = 32;

/**
 * How long, at most, what was held for a question waits after its consent for what that led to
 * (`CallFlow.consented`). A register answers at once unless it is still at a step taken before. 5
 * seconds is also how long the call leaves a request that no lane has received without a word: a caller
 * who hears nothing for longer may take the call for dead.
 */
export const CONSENT_ANSWER_MS = 5_000;

function isDtmfKey(value: unknown): value is DtmfKey {
  return typeof value === 'string' && (DTMF_KEYS as readonly string[]).includes(value);
}

function isAnswer(value: unknown): value is YesNoAnswer {
  return typeof value === 'string' && (YES_NO_ANSWERS as readonly string[]).includes(value);
}

/**
 * Whether a flow marked this line as a question that the call asks back, read as the speech queue
 * reads it. A line whose words decide that is none here (`Utterance.asksBack`). Whatever is no line at
 * all is none either, and is left for the queue to refuse.
 */
function asksBack(utterance: Utterance): boolean {
  const line: unknown = utterance;
  return typeof line === 'object' && line !== null && utterance.asksBack === true;
}

/**
 * What an `info` message says of the caller's speech: null unless it is the platform's event about
 * it, which its own top-level `name` alone decides. `reportsStart` is true only for that event in
 * exactly the form that the playback tracker takes as well, with the value `on`: the caller began to
 * speak. Live calls have shown the event in pairs, `on` and then `off`: `off` just before the final
 * prompt, and `on` as the caller begins to speak, or, for a short answer, only together with `off`.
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
  | 'gateAnswer'
  | 'callerActive'
  | 'lineSent'
  | 'lineFinished'
  | 'linesCut'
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

  /** When nobody speaks while a question waits; null on a call whose spoken answers do not count. */
  let silence: Silence | null = null;

  /**
   * What to call once each utterance has finished (`CallFlow.lineSent`), the oldest send first: the
   * utterances whose end the flow was told nothing of.
   */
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
   * Tells a flow that asks for it that these lines of the call were cut off or refused
   * (`CallFlow.linesCut`), in its turn and not once the call is over. Nothing is told when there are
   * none.
   */
  const reportLines = (by: LinesCutBy, lines: readonly (() => void)[]): void => {
    if (typeof flow.linesCut !== 'function' || lines.length === 0) return;
    const cut = Object.freeze({ by, lines: Object.freeze([...lines]) });
    toFlow('linesCut', (target) => {
      if (!closed) flow.linesCut?.(cut, target);
    });
  };

  /** The same, of the utterances that this holds for among those whose end was not reported. */
  const reportCut = (by: LinesCutBy, isCut: (id: UtteranceId) => boolean = () => true): void => {
    reportLines(
      by,
      [...awaited].flatMap(([id, line]) => (isCut(id) ? [line] : [])),
    );
  };

  /**
   * The tracker's answer for an utterance may have changed. `finished` is told to the flow once, in
   * its turn, and not once the call is over, also when the call ended while this waited for it. That
   * the tracker takes it back later is not told. `interrupted` is told as `CallFlow.linesCut`, and
   * after it nothing more of the utterance. An answer that cannot be read changes nothing: the
   * tracker is no part of the session, and the flow goes on as if nothing had been reported.
   */
  const playbackChanged = (id: UtteranceId): void => {
    const finished = awaited.get(id);
    if (finished === undefined && silence === null) return;
    let answer: PlaybackAnswer;
    try {
      answer = tracker.answer(id);
    } catch {
      return;
    }
    if (answer === 'finished') silence?.finished(id);
    if (finished === undefined || (answer !== 'finished' && answer !== 'interrupted')) return;
    awaited.delete(id);
    if (answer === 'interrupted') {
      reportLines('playback', [finished]);
      return;
    }
    toFlow('lineFinished', () => {
      if (!closed) finished();
    });
  };

  /** Which `interrupt` reports what a key cut off, and what was sent before that key. */
  const keyCuts = createKeyCuts(clock);
  /** What the caller's voice cut off before any of it was heard. */
  const unheard = createUnheardSpeech();
  /**
   * The signs of the caller's speech: whether an utterance may have begun before the flow said that
   * speech starts afresh, and when a yes began, against a moment that the gate names or against the
   * sending of a question that the flow has asked back.
   */
  const openSpeech = createOpenSpeech({ clock, guardMs: deps.timing.consentGuardMs });
  /** Whether the caller is speaking now, by the platform's events alone, for the flow to ask. */
  const callerSpeech = createCallerSpeech(clock);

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
      silence?.said(utterance.id, utterance.text);
      tracker.utteranceSent(utterance);
    },
    observe(message: RelayCallMessage): void {
      tracker.observe(message);
    },
    answer: (id: UtteranceId): PlaybackAnswer => tracker.answer(id),
    onChange: (listener: (id: UtteranceId) => void): (() => void) => tracker.onChange(listener),
    observedShapes: (): readonly ObservedShape[] => tracker.observedShapes(),
  });

  /** Runs while the flow has yet to say what the last consent led to (`CallFlow.consented`). */
  let consentUnanswered: TimerHandle | null = null;
  const answerToCome = (): (() => void) => {
    consentUnanswered?.cancel();
    const answered = (): void => {
      if (consentUnanswered !== limit) return;
      limit.cancel();
      consentUnanswered = null;
      queue.confirmationOver();
    };
    const limit = scheduler.schedule(CONSENT_ANSWER_MS, answered);
    consentUnanswered = limit;
    return answered;
  };

  const queue = createSpeechQueue({
    port: deps.port,
    outbound: deps.messages.outbound,
    clock,
    scheduler,
    tracker: queueTracker,
    logger: deps.logger,
    coalesceMs: deps.timing.coalesceMs,
    quietMs: deps.timing.alertQuietMs,
    // Asked only as something is about to be sent, when the gate below has long been built.
    confirmationWaits: () => consentUnanswered !== null || gate.pending() !== null,
    // While speech is paused, voices are no sign of the caller.
    callerSpeaks: () => !paused && callerSpeech.speaking(),
    refused: (id) => {
      reportCut('refused', (sent) => sent === id);
    },
    metrics: deps.metrics,
  });

  /**
   * The latest final prompt: the one the current turn was begun for. What the flow queues while it is
   * handed that prompt, or in an action of the turn, answers it. So does what the gate and the flow
   * say for a yes or a no. The `reply` latency and the silence of the call go by it.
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

  /** Whether this reading is still the last thing the call has said, by what the socket took. */
  const questionLast = (reading: UtteranceId): boolean => queue.lastLine()?.id === reading;

  /** Whether the last thing the call has said is a question that the flow has asked back. */
  const askedBackLast = (): boolean => queue.lastLine()?.asksBack === true;

  /**
   * The final prompt that the gate is being asked about now, so that what it leads to counts as said
   * in answer to that prompt. Null while the gate acts for anything else.
   */
  let judging: FinalPrompt | null = null;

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
        sayFor: (reading: UtteranceId, utterance: Utterance): UtteranceId => {
          const id = queue.say(utterance, { gate: true, asksFor: reading });
          lastOfGate = id;
          return id;
        },
        cancel: (id: UtteranceId): boolean => {
          const dropped = queue.cancel(id);
          if (dropped && id === lastOfGate) lastOfGate = null;
          return dropped;
        },
      },
      prompts: flow.prompts,
      effects: {
        consented: (confirmation: Confirmation) => {
          silence?.stop();
          log(
            'info',
            { event: 'consentGiven', confirmation: confirmation.id },
            'consent was given',
          );
          const prompt = judging;
          toFlow('consented', (target) => {
            queue.inAnswerTo(prompt, () => {
              flow.consented(confirmation, target, answerToCome);
            });
          });
          queue.confirmationOver();
        },
        ended: (confirmation: Confirmation, reason: ConfirmationEndReason) => {
          silence?.stop();
          log(
            'info',
            { event: 'confirmationEnded', confirmation: confirmation.id, reason },
            'a confirmation ended without consent',
          );
          const prompt = judging;
          toFlow('confirmationEnded', (target) => {
            queue.inAnswerTo(prompt, () => {
              flow.confirmationEnded(confirmation, reason, target);
            });
          });
          queue.confirmationOver();
        },
      },
    },
    {
      reportError: () => {
        log('error', { event: 'gateTimerFailed' }, 'a consent gate timer failed');
      },
    },
  );

  /**
   * Nobody has spoken for a while, with a confirmation pending: the gate decides whether anything is
   * said (`CallConsentGate.silent`).
   */
  const callSilent = (caller: CallerThen): void => {
    runner.post(() => {
      if (closed || paused) return;
      try {
        gate.silent({ ...caller, questionLast });
      } catch {
        log('error', { event: 'gateFailed' }, 'the consent gate failed in a silence');
      }
    });
  };

  // Silences are timed only on a call whose spoken answers count, and not while speech interpretation
  // is paused: then no answer can be heard, so none is asked for. The caller waits for the call while
  // the turn of the last final prompt is live and nothing has been said in answer to it.
  if (deps.readAnswer !== undefined) {
    silence = createSilence({
      clock,
      scheduler,
      questionWaits: () => !paused && gate.pending() !== null,
      answerAwaitedSince: () =>
        lastPrompt === null || lastPrompt.answered || turns.current() === null
          ? null
          : lastPrompt.at,
      silent: callSilent,
    });
  }

  // Last of the three that listen to the tracker: the queue and the gate hear of a change first.
  let stopPlayback: () => void = () => undefined;
  try {
    stopPlayback = tracker.onChange(playbackChanged);
  } catch {
    // A tracker that takes no listener reports nothing. The queue has logged it for itself.
  }

  /**
   * A flow hands over a question of its own to the caller (`Utterance.asksBack`). While a turn is
   * current, the question is the answer to its words, which are not worked out with it, and the gate
   * is told (`CallConsentGate.askedBack`). Mostly that turn holds a pending confirmation already,
   * since `handlePrompt` began it, and its hold then stays through a 1 that comes too early for a
   * reading. One that nothing holds is held by that turn. With no turn current there are no words of
   * the caller that the question could be about, and nothing is held.
   */
  const questionBackAsked = (): void => {
    const turn = turns.current();
    if (turn !== null) gate.askedBack(turn);
  };

  const speech: FlowSpeechQueue = Object.freeze({
    /**
     * Queues a line of the flow. The queue's own options are made here, field by field: the key of
     * the feed-loss notice below, for a safety line that asks to replace one, and nothing else. So
     * nothing a flow hands over can make a line one of the gate's (`SayOptions.gate`), or have a
     * readback stay the last thing said after it (`SayOptions.asksFor`).
     *
     * For a question back the gate is told first, so that such a line is never in the queue while a
     * confirmation that should be held is not: a line that the gate could not be told of is not
     * queued.
     */
    say: (utterance: Utterance, options?: FlowSayOptions): UtteranceId => {
      if (asksBack(utterance)) questionBackAsked();
      return options?.replaces === 'feedLoss' && utterance.priority === 'safety'
        ? queue.say(utterance, { replaceKey: 'feedLoss' })
        : queue.say(utterance);
    },
    askedBackLast,
    sayAside: (render: () => string): UtteranceId =>
      queue.say({ priority: 'answer', render }, { aside: true }),
    cutUnheard: (id: UtteranceId): boolean => unheard.has(id),
    repeat: (): UtteranceId | null => queue.repeat(),
    cancel: (id: UtteranceId): boolean => queue.cancel(id),
    waiting: (): number => queue.waiting(),
    aheadOfReading: (): boolean => queue.aheadOfReading(),
  });

  /**
   * What the flow sees of the gate: `begin`, `pending`, `interrupted`, `end` and `understood`. There
   * is no `key` on it, not even one that refuses, and the flow's view of the session has no
   * `onMessage`: a key reaches the gate only from the socket, through `handleKey` below. Nor are
   * `answered` and `heard` on it: only `handlePrompt` below hands the gate a spoken answer, or tells it
   * that the caller spoke. Nor are the session's own controls of the gate, for the end of the call, a
   * platform error, a silence, a question back that the flow queues and a prompt that is not final.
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
    understood: (turn: Turn, then?: ReadAgainReason): void => {
      gate.understood(turn, then);
    },
  });

  /**
   * What the flow sees of the playback tracker: the shapes it recorded. The tracker itself stays
   * with the session, so a flow can neither feed it evidence nor read its answers. That an utterance
   * has finished, or was cut off, is told to the flow (`playbackChanged`), and no other answer is.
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
    callerSpeaking: () => callerSpeech.speaking(),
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
   * Tells a flow that asks for it what the gate did with a clear yes or no, and how the confirmation
   * stood right afterwards: a report only, as for a key, after any `consented` or
   * `confirmationEnded` that the answer caused, and without the words. What the flow says for it is
   * said in answer to the prompt.
   */
  const reportGateAnswer = (result: PendingAnswerResult, prompt: FinalPrompt): void => {
    if (typeof flow.gateAnswer !== 'function') return;
    const after = gate.pending();
    toFlow('gateAnswer', (target) => {
      queue.inAnswerTo(prompt, () => {
        flow.gateAnswer?.(result, after, target);
      });
    });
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
    silence?.caller('key');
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

  /** What these words are as an answer to a confirmation of this kind. A judge that fails found none. */
  const answerIn = (words: string, subject: ConfirmationSubject['kind']): YesNoAnswer => {
    try {
      const answer: unknown = deps.readAnswer?.(words, subject);
      return isAnswer(answer) ? answer : 'unclear';
    } catch {
      return 'unclear';
    }
  };

  /**
   * Whether the caller certainly began to speak after a question that the flow has asked back, by the
   * same rule by which a yes to a readback is judged; null when the last line sent is no such question.
   * Nothing is asked of whether the question was heard to its end, since the caller may well speak over
   * it.
   */
  const begunAfterQuestion = (speech: EndedSpeech): boolean | null => {
    const last = queue.lastLine();
    return last?.asksBack === true ? speech.began(last.sentAt) === 'after' : null;
  };

  /**
   * Whether a clear yes is one to a question that the flow has asked back, and not to the pending
   * confirmation.
   */
  const answersQuestionBack = (speech: EndedSpeech): boolean => begunAfterQuestion(speech) === true;

  /**
   * Offers a final prompt to the gate, before anything else is made of it, while a confirmation is
   * pending on a call whose spoken answers count. True when it was a clear yes or no to that
   * confirmation: whatever the gate made of it, the words then go nowhere else, and the flow is told
   * what became of them. False for every other prompt; for a yes or a no that came once the time of
   * the confirmation was up; and for a yes to a question that the flow has asked back, which the gate
   * is never offered. Those go on as every other prompt does.
   */
  const settledByGate = (
    words: string,
    turn: Turn,
    speech: EndedSpeech,
    prompt: FinalPrompt,
  ): boolean => {
    if (deps.readAnswer === undefined) return false;
    const asked = gate.pending();
    if (asked === null) return false;
    const answer = answerIn(words, asked.subject.kind);
    if (answer === 'yes' && answersQuestionBack(speech)) return false;
    const reply: SpokenReply = Object.freeze({ turn, answer, began: speech.began, questionLast });
    // What the gate says for it, and what the flow says for an end of the confirmation that it
    // brings about, is said in answer to the prompt.
    let result: GateAnswerResult;
    judging = prompt;
    try {
      result = queue.inAnswerTo(prompt, () => gate.answered(reply));
    } catch {
      log('error', { event: 'gateFailed' }, 'the consent gate failed on a spoken answer');
      // As for a key: an answer the gate failed on never becomes anything else.
      if (answer === 'unclear') return false;
      queue.callerSpoke(true);
      reportCallerActive();
      return true;
    } finally {
      judging = null;
    }
    if (result === 'not-pending') return false;
    log(
      'info',
      { event: 'spokenAnswer', answer, result },
      'a spoken answer to a pending confirmation was judged',
    );
    if (answer === 'unclear') return false;
    // The caller has spoken: alerts wait for the quiet window after this.
    queue.callerSpoke(true);
    reportGateAnswer(result, prompt);
    return true;
  };

  const handlePrompt = (prompt: RelayPrompt): void => {
    // An unfinished prompt is a sign of an utterance that is open, and a final prompt with a word in it
    // ends it, paused or not. One that may have begun before the flow said that speech starts afresh is
    // marked. Of the unfinished ones only the turn state `start` reports that the caller began to
    // speak. A final prompt is no sign, whatever its turn state.
    const speech = prompt.final ? openSpeech.ended(prompt.text) : null;
    if (speech === null) openSpeech.sign(prompt.turnState === 'start');
    // While speech interpretation is paused, a prompt is dropped: its words go nowhere, and the
    // gate, the turns and the queue hear nothing of it. The flow is told only that the caller is
    // active.
    if (paused) {
      reportCallerActive();
      return;
    }
    // A partial prompt means the caller is still speaking: alerts and replays wait for the quiet
    // window after this. Until the utterance is complete the call does not have the words, so it is
    // no answer, and nothing is held.
    if (speech === null) {
      gate.unfinishedPrompt();
      queue.callerSpoke(false);
      silence?.caller('sound');
      reportCallerActive();
      return;
    }
    silence?.caller('words');
    const answered: FinalPrompt = { at: clock.now(), answered: false };
    lastPrompt = answered;
    const turn = turns.begin();
    // A clear yes or no to a pending confirmation is the gate's, and nothing else is made of it.
    if (settledByGate(prompt.text, turn, speech, answered)) return;
    // The utterance has ended: unless the caller speaks again, an interrupted readback is read again
    // after the quiet window from now, and alerts wait for that window too.
    gate.interrupted('utteranceEnded');
    queue.callerSpoke(true);
    // The flow has not worked out these words yet: a pending confirmation is held by this turn
    // until the flow says it has, so a 1 pressed meanwhile sends nothing.
    gate.heard(turn);
    const afterQuestion = begunAfterQuestion(speech);
    const spoken: SpeechTurn = Object.freeze({
      turn,
      text: prompt.text,
      mode: digits.mode(),
      ...(speech.begunBefore ? { begunBefore: true } : {}),
      ...(afterQuestion === null ? {} : { begunAfterQuestion: afterQuestion }),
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
      reportCut('key', sentBeforeKey);
      return;
    }
    // The caller has started to speak, paused or not; the end of the utterance is not known yet. Nor
    // is its beginning: the platform may cut the speech off well after the caller began.
    openSpeech.sign(false);
    unheard.cutByVoice();
    gate.interrupted('speaking');
    turns.invalidate('interruption');
    queue.callerInterrupted();
    silence?.caller('interruption');
    reportCut('voice');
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
    callerSpeech.observe(message);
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
          if (!paused) queue.callerSounded();
          silence?.caller('sound');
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
      consentUnanswered?.cancel();
      stopGate('over');
      silence?.stop();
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
