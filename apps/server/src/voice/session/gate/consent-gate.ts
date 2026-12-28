import type { DraftId, ReadbackState, RequestId, Version } from '@hear-my-cart/contracts';
import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type { DtmfKey } from '../../twilio/types.js';
import { createIdSequence } from '../ids.js';
import {
  CONFIRMATION_END_REASONS,
  MAX_INTERRUPTED_READBACKS,
  REPLAY_HOLD_LIMIT_MS,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationId,
  type ConfirmationRequest,
  type ConfirmationSubject,
  type ConsentGate,
  type ConsentGateDeps,
  type CreateConsentGate,
  type ExternalEndReason,
  type GateKeyResult,
  type InterruptionSignal,
  type PlaybackAnswer,
  type Turn,
  type UtteranceId,
} from '../types.js';

/*
 * The consent gate: the only path from a draft to a sent request and from an open request to a
 * withdrawal. When it is not certain, it stays closed.
 *
 * A confirmation is `reading` until the tracker answers `finished` for the readback in flight and
 * the guard window has then passed; only then is it `armed`, and only an armed confirmation
 * consents, to a key 1 before it expires and while its target still has the version that was read
 * back. Time alone never arms it: the guard window starts at the moment the tracker reported the
 * finish, and arming checks that answer again. Speech never consents and never ends it. A
 * tracker that refuses the gate's listener leaves it closed for good.
 *
 * The tracker can take a finish back when something that comes later puts it in doubt. An armed
 * confirmation does not act on that news: it stays `armed`, and nothing is said, until a key comes.
 * Every key but `*` and 2 then has the gate ask the tracker again about the reading that armed it,
 * before anything else is made of the key (`finishTakenBack`). With any answer but `finished`, it is
 * not certain that the caller heard that reading to its end: the confirmation is `reading` again,
 * nothing is sent, and the caller is told so and hears the readback again at once. Only the new
 * reading can arm it. That is no interruption: the count, the target version and the expiry stay, and
 * a hold ends, as with any re-prompt. For a 1 the target's version is read only after that, so a
 * target that has changed as well ends the confirmation at the next 1 that finds it armed; and the
 * tracker is asked once more after the version was read, as the last thing before the consent.
 *
 * What counts is the answer at the key: one that was taken back and is `finished` again by then
 * stands. The event tracker never gives an answer again that it took back, and takes none back for a
 * key, a prompt or `clientSpeaking`, nor for a later line that opens in its order. An `interrupt`
 * does take one back while nothing plays, unless it is clear that the caller's voice has cut off a
 * later line before any of it was heard (playback/event.ts).
 *
 * Caller input that cuts into a reading confirmation loses the readback in flight at once, sent or
 * not, and that reading can never arm the gate. It counts as one interrupted readback, unless the
 * confirmation is marked (below). The replay then waits for the end of the caller's utterance.
 * Each signal starts that wait again, and the latest alone sets its length: after `speaking` (an
 * `interrupt` message, a partial prompt, the tracker reporting the readback cut off, or no signal
 * given) it is REPLAY_HOLD_LIMIT_MS, or the quiet window when that is longer; after
 * `utteranceEnded` (a final prompt) it is the quiet window. So one utterance reported first as an
 * `interrupt` and then as a final prompt counts once when the final prompt arrives within the wait
 * that follows `speaking` and nothing was read in between. Until that wait ends the gate reads
 * nothing of its own accord; only a 7 pressed after the readbacks have stopped or while the
 * confirmation is marked, or a new confirmation, reads sooner. The wait ends even if the utterance
 * has not ended. When it has then read the readback again, the next signal the gate is given for
 * that utterance cuts into that reading, and counts as another interrupted readback unless that
 * reading has armed the confirmation by then or the confirmation is still marked; the wait that
 * follows is the one that signal sets. The wait only ever reads the readback again or says the
 * stopped line; it never arms anything. An armed confirmation ignores every signal. Whether the
 * finish that armed it still stands, a key asks the tracker alone (above).
 *
 * A reading that renders to no words is no reading: the speech queue never sends such a render.
 * When the reading the pending confirmation waits on renders to no words, the first time the queue
 * renders it, the confirmation has no readback in flight from then on: it stays `reading`, its
 * guard window stops, its count of interrupted readbacks stays and no wait starts. The words the
 * request gives for this case are rendered in that reading's place, so they go out as the same
 * utterance: once for each such reading, and once more if the platform refuses them (below), never
 * armed on, since no readback is in flight, and never left waiting once a later reading starts or
 * the confirmation ends. Only the first rendering of the reading the confirmation waits on at that
 * moment has this effect.
 *
 * From then on the confirmation is marked: no reading of it has been said since. Queuing a reading
 * does not end the mark, whether the end of a wait, a 7 or a re-prompt queues it, since nothing of
 * that reading is said until the queue sends it. The mark ends when a reading of the confirmation
 * renders with words, the first time the queue renders it, while the confirmation is still
 * pending; it is set again when the reading it then waits on renders to no words. While it stands:
 * - a reading the confirmation loses was never said, as the queue has sent no reading of it with
 *   words while the mark stood, so it is no interrupted readback: the count stays, the mark stays,
 *   the reading is dropped if it has not been sent, and the wait for the replay starts as for any
 *   loss;
 * - with no readback in flight, 7 reads it again, as once the replays have stopped, and every
 *   other key is answered as while no readback is in flight; caller speech only starts the wait
 *   again, and when the wait ends the reading is tried again, whatever the count.
 * A confirmation whose readings always have words is never marked, so each reading it loses counts,
 * sent or not. A rendering of a reading that is not its first once queued, or one inside `say`,
 * gives the readback's words as they are and changes nothing.
 *
 * A key 2 cancels the pending confirmation in every state, before it armed too: nothing is sent,
 * nothing is said and nothing is read again.
 *
 * The speech queue queues other speech again after a platform error, but never the gate's. When the
 * platform reports an error and the text sent last was the gate's, the call session tells the gate
 * which utterance it was (`refused`). If it is the readback in flight, and the tracker knows it
 * neither as finished nor as cut off, the readback is read again at once, as a new utterance. The
 * refused reading can then never arm the confirmation, whatever the tracker says of it later; the
 * new one can, once it has finished and its own guard window has passed. If the platform did play
 * the first of the two, the caller hears the readback twice, and a 1 after the first sends nothing.
 * It is no interruption: the count of interrupted readbacks, a hold, a mark, the target version and
 * the expiry stay as they are. A reading that was itself read for an error is not read again for
 * another: it stays the readback in flight, so the tracker, a key and the caller's speech act on it
 * as on any other. An error changes nothing while the confirmation is armed or waits for a replay,
 * while a reading queued since has not been sent yet, or while nothing is pending. If it made the
 * tracker take back the finish of an armed confirmation, the next key finds that (above).
 *
 * The stopped line and the words said in place of a reading are said again in the same way, once,
 * as a new utterance on which nothing arms, since no readback is in flight. When the caller has
 * spoken since and a wait runs, nothing is said for the error before that wait ends: then the
 * stopped line is said again, or the reading that had no words is tried again as ever.
 *
 * When the caller has said something, the call session tells the gate with the turn it began for
 * those words (`heard`), before the call flow sees them. The pending confirmation is then held by
 * that turn until the flow has worked out what was said (`understood`, with that turn while it is
 * current). While it is held, a 1 sends nothing, and the first 1 ends the hold, so the next fresh
 * 1 can consent. A key that has the readback read again (a 7 or a re-prompt) ends it too, and so
 * does the end of the confirmation. The replay after an interruption and the interruption signals
 * leave it as it is. A hold only ever stops a consent; it never starts, ends or reads anything.
 *
 * Every confirmation ends exactly once: by consent, or by one end reason. The state is final
 * before the effect is called, so an effect that throws, or that calls back into the gate, can
 * never let a confirmation consent. Once the call is ending or over, nothing more is opened.
 */

export interface ConsentGateOptions {
  /** Receives an error thrown inside a gate timer, which has no caller to throw to. */
  readonly reportError?: (error: unknown) => void;
}

/**
 * The most confirmations one `begin` ends as `replaced`. An effect may open a confirmation from
 * inside its own call; past this many, `begin` throws instead of going round for ever.
 */
export const MAX_REPLACED_PER_BEGIN = 8;

/** The gate, plus what the call session needs once the call is ending or over. */
export interface CallConsentGate extends ConsentGate {
  /**
   * The call is ending (`ending`) or over (`over`). The pending confirmation ends as `callEnded`,
   * and from then on `begin` opens nothing, schedules nothing and says nothing: it returns a
   * confirmation in state `cancelled`. While the call is ending, that refused confirmation is
   * reported as ended with `callEnded`; once the call is over nothing is reported, because
   * nothing follows the end of the call. A call that is over never goes back to ending.
   */
  stop(stage: 'ending' | 'over'): void;
  /**
   * The platform reported an error, and this utterance of the gate was the last text sent
   * (`CallSpeechQueue.platformError`). The readback in flight is read again at once, as a new
   * utterance, and the refused one can never arm the gate. The stopped line, or the words said in
   * place of a reading, are said again at once when no wait runs. When one runs, as the caller has
   * spoken since, nothing is said before it ends: then the stopped line is said again, or the
   * reading that had no words is tried again, with those words in its place only if it has none
   * again. What was itself said for an error is not said again for another, the words in place of a
   * reading read for one included.
   *
   * It does nothing, and never throws, for an ID it does not know or that is no longer its concern:
   * with nothing pending, for an armed confirmation or one whose time is up, for a reading lost to
   * the caller's speech or followed by a later one, and for an utterance the tracker knows as
   * finished or as cut off. It never arms, ends or consents anything, and changes no count, hold,
   * mark or expiry.
   */
  refused(id: UtteranceId): void;
}

/**
 * The reasons `end` accepts: every reason but `expired`, which only the gate's own clock decides.
 * `cancelled` comes from outside when the caller opens the keypad menu after the replays stopped;
 * as with a 2, nothing is sent, said or read again.
 */
const EXTERNAL_END_REASONS: readonly ExternalEndReason[] = CONFIRMATION_END_REASONS.filter(
  (reason): reason is ExternalEndReason => reason !== 'expired',
);

const STOP_STAGES: readonly string[] = ['ending', 'over'];

/** A line of the gate that is no reading: nothing ever arms on it. */
interface Line {
  /** The utterance it was queued as. */
  readonly id: UtteranceId;
  readonly render: () => string;
}

interface Pending {
  readonly id: ConfirmationId;
  readonly request: ConfirmationRequest;
  readonly subject: ConfirmationSubject;
  readonly targetVersion: Version;
  readonly expiresAt: number;
  state: 'reading' | 'armed';
  /**
   * The readback in flight, or that armed the confirmation; null between replays. While armed, the
   * tracker is asked about it again at a key (`finishTakenBack`).
   */
  utteranceId: UtteranceId | null;
  /** Whether the latest reading was read for a platform error: it is not read again for one. */
  readForError: boolean;
  interruptions: number;
  /**
   * The mark: true from the moment the reading this confirmation waited on rendered to no words
   * until a reading of it renders with words (`renderReading`). Queuing a reading does not end it.
   * While it is true no reading of this confirmation has been said since, so a reading it loses is
   * no interrupted readback (`loseReadback`).
   */
  withheld: boolean;
  /** When the guard window after the readback's reported finish ends; null until then. */
  armAt: number | null;
  guardTimer: TimerHandle | null;
  waitTimer: TimerHandle | null;
  expiryTimer: TimerHandle | null;
  /** Everything said for this confirmation, so what is still unsent can be dropped at its end. */
  readonly spoken: UtteranceId[];
  /**
   * The stopped line since the last readback: not said; said; or refused by the platform while a
   * wait was running, so that it is said again when that wait ends. It is `refused` as well when the
   * words said in place of a reading were what was refused in a wait, though the stopped line was
   * not said: that changes nothing, since the confirmation is then marked, so the end of the wait
   * tries the reading again, and every reading queued sets this back to `unsaid`.
   */
  stoppedLine: 'unsaid' | 'said' | 'refused';
  /**
   * The stopped line, or the words said in place of a reading, while a platform error can have it
   * said again: not once it was refused, and not once a later reading is queued.
   */
  line: Line | null;
  /**
   * The hold of the caller's words the call is still working out: the value `heard` was given,
   * whatever it is. Null when the confirmation is not held.
   */
  hold: { readonly turn: unknown } | null;
}

/** One reading of the readback, as the gate queued it. */
interface Reading {
  /** The utterance it was queued as; null until `say` has returned. */
  id: UtteranceId | null;
  /** Whether it has been rendered since its utterance was known. */
  rendered: boolean;
  /** Whether it is read for a platform error: then nothing said as it is said again for one. */
  readonly forError: boolean;
}

type Ending =
  | { readonly kind: 'consented' }
  | { readonly kind: 'ended'; readonly reason: ConfirmationEndReason };

function isWholeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Whether a rendering has words the speech queue sends: a string that is not empty. */
function hasWords(text: unknown): text is string {
  return typeof text === 'string' && text.length > 0;
}

/**
 * The signal a call to `interrupted` gave. Only `utteranceEnded`, which a final prompt gives, says
 * that the caller's utterance is complete; anything else, no signal or an unknown one included,
 * means the caller may still be speaking.
 */
function signalOf(value: unknown): InterruptionSignal {
  return value === 'utteranceEnded' ? 'utteranceEnded' : 'speaking';
}

/**
 * Whether a value is a turn that says it is current. A value that is not a turn, or a turn that
 * fails to answer, is not. Never throws.
 */
function isCurrentTurn(value: unknown): boolean {
  try {
    if (typeof value !== 'object' || value === null) return false;
    const isCurrent: unknown = Reflect.get(value, 'isCurrent');
    return typeof isCurrent === 'function' && Reflect.apply(isCurrent, value, []) === true;
  } catch {
    return false;
  }
}

/** A frozen copy of a subject, or a TypeError. */
function copySubject(subject: ConfirmationSubject): ConfirmationSubject {
  const value: unknown = subject;
  if (typeof value === 'object' && value !== null) {
    const { kind, draftId, requestId } = value as {
      kind?: unknown;
      draftId?: unknown;
      requestId?: unknown;
    };
    if (kind === 'draft' && typeof draftId === 'string') {
      return Object.freeze({ kind: 'draft', draftId: draftId as DraftId });
    }
    if (kind === 'withdrawal' && typeof requestId === 'string') {
      return Object.freeze({ kind: 'withdrawal', requestId: requestId as RequestId });
    }
  }
  throw new TypeError('A confirmation subject is a draft or a withdrawal.');
}

/** Throws for a request the gate cannot hold. Names no value. */
function checkRequest(request: ConfirmationRequest): void {
  const value: unknown = request;
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('A confirmation request must be an object.');
  }
  if (!isWholeNumber(request.targetVersion)) {
    throw new RangeError('A target version must be a whole number, zero or more.');
  }
  if (!isWholeNumber(request.expiresAt)) {
    throw new RangeError('An expiry must be a clock time in whole milliseconds.');
  }
  if (
    typeof request.currentTargetVersion !== 'function' ||
    typeof request.readback !== 'function'
  ) {
    throw new TypeError('A confirmation request must read its target and render its readback.');
  }
}

/** The gate, with a place to report errors thrown inside its timers. */
export function createGate(
  deps: ConsentGateDeps,
  options: ConsentGateOptions = {},
): CallConsentGate {
  if (!isWholeNumber(deps.guardMs) || !isWholeNumber(deps.quietMs)) {
    throw new RangeError('The guard and quiet windows must be whole milliseconds, zero or more.');
  }
  const nextId = createIdSequence('c');
  /** How long the replay waits after a `speaking` signal: the hold limit, or the quiet window. */
  const holdMs = Math.max(REPLAY_HOLD_LIMIT_MS, deps.quietMs);
  let pending: Pending | null = null;
  /** How far the call has gone towards its end. */
  let stage: 'open' | 'ending' | 'over' = 'open';
  /** False when the tracker refused the listener: without its news the gate never arms. */
  let trackerHeard = true;

  const now = (): number => deps.clock.now();

  const report = (error: unknown): void => {
    try {
      options.reportError?.(error);
    } catch {
      // Nothing more can be done with it.
    }
  };

  /** Runs a timer's work; a timer has no caller to throw to. */
  const guarded = (task: () => void): void => {
    try {
      task();
    } catch (error) {
      report(error);
    }
  };

  const snapshot = (p: Pending, state: ReadbackState = p.state): Confirmation =>
    Object.freeze({
      id: p.id,
      call: deps.call,
      subject: p.subject,
      targetVersion: p.targetVersion,
      state,
      utteranceId: p.utteranceId,
      interruptions: p.interruptions,
      expiresAt: p.expiresAt,
    });

  /** The tracker's answer; a tracker that fails answers `unknown`. */
  const answerOf = (id: UtteranceId): PlaybackAnswer => {
    try {
      return deps.tracker.answer(id);
    } catch {
      return 'unknown';
    }
  };

  /** Whether the tracker knows that an utterance finished playing or was cut off. */
  const isSettled = (id: UtteranceId): boolean => {
    const answer = answerOf(id);
    return answer === 'finished' || answer === 'interrupted';
  };

  const dropUnsent = (id: UtteranceId): void => {
    try {
      deps.speech.cancel(id);
    } catch (error) {
      report(error);
    }
  };

  const stopGuard = (p: Pending): void => {
    p.guardTimer?.cancel();
    p.guardTimer = null;
    p.armAt = null;
  };

  const stopWait = (p: Pending): void => {
    p.waitTimer?.cancel();
    p.waitTimer = null;
  };

  const say = (p: Pending, render: () => string): UtteranceId => {
    const id = deps.speech.say({ priority: 'answer', render });
    p.spoken.push(id);
    return id;
  };

  /** Drops every line of this confirmation that has not been sent yet, and forgets them all. */
  const dropAllUnsent = (p: Pending): void => {
    for (const id of p.spoken.splice(0)) dropUnsent(id);
  };

  /**
   * The words the request gives to say in place of a reading with no words, or none when it gives
   * none, or when they throw or are no words: then nothing is said.
   */
  const withheldWords = (p: Pending): string => {
    try {
      const words: unknown = p.request.readbackWithheld?.();
      return hasWords(words) ? words : '';
    } catch {
      return '';
    }
  };

  /**
   * Renders a reading as the speech queue takes it. The request's readback is asked every time; if
   * it throws, so does this, the gate goes on waiting for the reading, as for any render that
   * fails, and a mark stays. Words are given as they are. Only the first rendering of a reading
   * once it is queued, the one the queue sends, changes anything, and only while its confirmation
   * is still pending once the readback has returned:
   * - with words, it ends the mark: a reading of this confirmation is being said;
   * - with no words, if it is the reading the confirmation waits on now, it is no reading: no
   *   readback is in flight from then on, the count of interrupted readbacks stays, no wait
   *   starts, the confirmation is marked, and the words for that case are given in its place. A
   *   platform error can have those said again, unless this reading was itself read for one.
   * Any other rendering, a second one or one inside `say`, gives the readback's words as they are
   * and changes nothing; so does a first rendering with no words of a reading the confirmation no
   * longer waits on.
   */
  const renderReading = (p: Pending, reading: Reading): string => {
    const { id } = reading;
    const first = id !== null && !reading.rendered;
    if (id !== null) reading.rendered = true;
    const words = p.request.readback();
    // Rendering may have called back into the gate: only a confirmation still pending changes.
    if (!first || pending !== p) return words;
    if (hasWords(words)) {
      p.withheld = false;
      return words;
    }
    if (p.state !== 'reading' || p.utteranceId !== id) return words;
    stopGuard(p);
    p.utteranceId = null;
    p.withheld = true;
    p.line = reading.forError ? null : { id, render: () => withheldWords(p) };
    return withheldWords(p);
  };

  /**
   * Queues one reading of the readback; its words are decided when the queue renders it. A line
   * said before it is not said again for a platform error from then on.
   */
  const sayReading = (p: Pending, forError: boolean): UtteranceId => {
    const reading: Reading = { id: null, rendered: false, forError };
    p.readForError = forError;
    p.line = null;
    const id = say(p, () => renderReading(p, reading));
    reading.id = id;
    return id;
  };

  /**
   * Reads the readback (again) at once; the confirmation arms only after this one finishes. Lines
   * of this confirmation still waiting to be sent are dropped first, so they never pile up. A mark
   * stays: the reading queued here ends it only once it renders with words (`renderReading`).
   * `forError` says that it is read because the platform refused the one before it.
   */
  const sayReadback = (p: Pending, forError = false): void => {
    stopGuard(p);
    p.utteranceId = null;
    dropAllUnsent(p);
    p.stoppedLine = 'unsaid';
    p.utteranceId = sayReading(p, forError);
  };

  /**
   * Ends a pending confirmation once. Its state is final before the effect runs. False, and
   * nothing reported, when it is no longer the pending one: it has ended already.
   */
  const close = (p: Pending, ending: Ending): boolean => {
    if (pending !== p) return false;
    pending = null;
    p.hold = null;
    stopGuard(p);
    stopWait(p);
    p.expiryTimer?.cancel();
    p.expiryTimer = null;
    dropAllUnsent(p);
    if (ending.kind === 'consented') {
      deps.effects.consented(snapshot(p, 'consumed'));
    } else {
      const state: ReadbackState = ending.reason === 'expired' ? 'expired' : 'cancelled';
      deps.effects.ended(snapshot(p, state), ending.reason);
    }
    return true;
  };

  /** Arms a reading confirmation whose guard window has passed, if the readback still finished. */
  const armIfDue = (p: Pending, at: number): void => {
    if (p.state !== 'reading' || p.utteranceId === null || p.armAt === null) return;
    if (at < p.armAt) return;
    if (answerOf(p.utteranceId) !== 'finished') {
      stopGuard(p);
      return;
    }
    p.guardTimer?.cancel();
    p.guardTimer = null;
    p.state = 'armed';
  };

  /** The tracker reported that the readback in flight finished: the guard window starts now. */
  const startGuard = (p: Pending): void => {
    if (!trackerHeard) return;
    if (p.state !== 'reading' || p.utteranceId === null || p.armAt !== null) return;
    const readback = p.utteranceId;
    p.armAt = now() + deps.guardMs;
    p.guardTimer = deps.scheduler.schedule(deps.guardMs, () => {
      guarded(() => {
        p.guardTimer = null;
        if (pending !== p || p.utteranceId !== readback) return;
        armIfDue(p, now());
      });
    });
  };

  /**
   * Starts, or starts again, the wait for the replay after an interruption. The signal given now
   * alone sets how long it is: the caller may still be speaking, or has just finished. When it
   * ends, the readback is read again, or, at the limit of interrupted readbacks, the stopped line
   * is said once, and once more if the platform refused it while a wait was running; while the
   * confirmation is marked it is read again at that limit too, since no reading of it has been said
   * since one rendered to no words, and so none was interrupted. It never arms anything.
   */
  const restartWait = (p: Pending, signal: InterruptionSignal): void => {
    stopWait(p);
    const waitMs = signal === 'utteranceEnded' ? deps.quietMs : holdMs;
    p.waitTimer = deps.scheduler.schedule(waitMs, () => {
      guarded(() => {
        p.waitTimer = null;
        if (pending !== p || p.state !== 'reading' || p.utteranceId !== null) return;
        if (p.withheld || p.interruptions < MAX_INTERRUPTED_READBACKS) {
          sayReadback(p);
        } else if (p.stoppedLine !== 'said') {
          const wasRefused = p.stoppedLine === 'refused';
          const render = (): string => deps.prompts.readbackStopped();
          p.stoppedLine = 'said';
          const id = say(p, render);
          p.line = wasRefused ? null : { id, render };
        }
      });
    });
  };

  /**
   * The readback in flight was cut off, or lost before it was sent: it can arm nothing now. That is
   * one interrupted readback, unless the confirmation is marked: then no reading of it has been
   * said since one rendered to no words, so the reading lost was never said, and the count stays,
   * as does the mark. Either way the reading is dropped if it has not been sent, and the replay
   * waits as the signal says. Whether the speech queue still held the reading is not asked: a
   * render that failed has left the queue without saying anything.
   */
  const loseReadback = (p: Pending, signal: InterruptionSignal): void => {
    const lost = p.utteranceId;
    if (lost === null) return;
    stopGuard(p);
    p.utteranceId = null;
    if (!p.withheld) p.interruptions += 1;
    dropUnsent(lost);
    restartWait(p, signal);
  };

  /**
   * Caller input, as the session or the flow reports it. Only a reading confirmation hears it: the
   * first signal loses the readback in flight (`loseReadback`: an interrupted readback unless the
   * confirmation is marked), and every signal starts the wait again. A signal while no readback is
   * in flight is not another interruption and changes no count.
   */
  const interrupted = (given?: InterruptionSignal): void => {
    const signal = signalOf(given);
    const p = pending;
    if (p === null || p.state !== 'reading') return;
    if (p.utteranceId !== null) loseReadback(p, signal);
    else restartWait(p, signal);
  };

  /**
   * It cannot be told whether the readback finished, or it can no longer be told
   * (`finishTakenBack`): say so, and read it again at once. The readback in flight is dropped if it
   * has not been sent; the count of interruptions stays, and so does a mark, which the reading queued
   * here ends only once it renders with words. The caller hears the readback again after their
   * words, so a hold ends.
   */
  const reprompt = (p: Pending): void => {
    p.hold = null;
    stopGuard(p);
    p.utteranceId = null;
    dropAllUnsent(p);
    say(p, () => deps.prompts.consentUncertain());
    p.utteranceId = sayReading(p, false);
    p.stoppedLine = 'unsaid';
  };

  /**
   * The point every answer to an armed confirmation passes: when it comes, and again as the last
   * thing before the consent. It asks the tracker once more about the reading that armed the
   * confirmation. While that is `finished`, this does nothing and gives false. After any other
   * answer, one the tracker fails to give included, it is no longer certain that the caller heard
   * that reading to its end: the confirmation is `reading` again and the caller is re-prompted at
   * once, so the answer that came does not count, and only the new reading can arm it. Then this
   * gives true. A confirmation that is not armed is not asked about, and gives false.
   */
  const finishTakenBack = (p: Pending): boolean => {
    if (p.state !== 'armed') return false;
    if (p.utteranceId !== null && answerOf(p.utteranceId) === 'finished') return false;
    p.state = 'reading';
    reprompt(p);
    return true;
  };

  /** A 7: the readback is read again at once, so a hold ends. */
  const repeatReadback = (p: Pending): void => {
    p.hold = null;
    stopWait(p);
    p.state = 'reading';
    sayReadback(p);
  };

  /**
   * The platform reported an error, and this utterance was the last text sent. With a readback in
   * flight only that readback is of concern: it is read again, unless it was itself read for an
   * error. With none in flight only the line said since is (`Pending.line`). What the tracker knows
   * as finished or as cut off was not refused, and is left as it is. The hold, the count of
   * interrupted readbacks and the expiry are not touched.
   */
  const refused = (id: UtteranceId): void => {
    const p = pending;
    if (p === null || p.state !== 'reading' || now() >= p.expiresAt) return;
    if (p.utteranceId !== null) {
      if (p.utteranceId !== id || p.readForError || isSettled(id)) return;
      sayReadback(p, true);
      return;
    }
    const { line } = p;
    if (line === null || line.id !== id || isSettled(id)) return;
    p.line = null;
    // While a wait runs the caller may still be speaking: nothing is said before it ends. It then
    // says the stopped line again, or tries the reading that had no words again.
    if (p.waitTimer === null) say(p, line.render);
    else p.stoppedLine = 'refused';
  };

  /** A 2: the confirmation ends as cancelled, in any state. Nothing is sent or said. */
  const cancel = (p: Pending): GateKeyResult =>
    close(p, { kind: 'ended', reason: 'cancelled' }) ? 'cancelled' : 'discarded';

  /**
   * A 1 for an armed confirmation whose finish stood as the key came. The target is read first, and
   * then the tracker is asked again, since reading the target may have let in what takes the finish
   * back. Nothing is read or asked between that answer and the consent.
   */
  const consent = (p: Pending): GateKeyResult => {
    let current: unknown;
    try {
      current = p.request.currentTargetVersion();
    } catch {
      current = null;
    }
    // Reading the target may have called back into the gate. A result never claims an effect
    // that was not reported, and only a confirmation that is still armed and unexpired consents.
    if (pending !== p) return 'discarded';
    if (current !== p.targetVersion) {
      return close(p, { kind: 'ended', reason: 'targetChanged' }) ? 'stale' : 'discarded';
    }
    if (now() >= p.expiresAt) return 'discarded';
    if (finishTakenBack(p)) return 'reprompted';
    if (p.state !== 'armed') return 'discarded';
    return close(p, { kind: 'consented' }) ? 'consented' : 'discarded';
  };

  /** True once the readbacks of a reading confirmation have stopped. */
  const replaysStopped = (p: Pending): boolean =>
    p.interruptions >= MAX_INTERRUPTED_READBACKS && p.utteranceId === null;

  try {
    deps.tracker.onChange((id) => {
      guarded(() => {
        const p = pending;
        // An armed confirmation does not act on the news: it asks again when a key comes.
        if (p === null || p.state !== 'reading' || p.utteranceId !== id) return;
        const answer = answerOf(id);
        if (answer === 'finished') startGuard(p);
        // A readback the tracker says was cut off: the caller may still be speaking.
        else if (answer === 'interrupted') loseReadback(p, 'speaking');
        else stopGuard(p);
      });
    });
  } catch (error) {
    // Without the tracker's news the gate never arms, which is the safe side.
    trackerHeard = false;
    report(error);
  }

  return Object.freeze({
    begin(request: ConfirmationRequest): Confirmation {
      checkRequest(request);
      const subject = copySubject(request.subject);
      // The pending confirmation ends as replaced. An effect may open another one from inside
      // its call: that one is replaced as well, so every confirmation opened ends exactly once.
      for (let replaced = 0; ; replaced += 1) {
        const previous = pending;
        if (previous === null) break;
        if (replaced === MAX_REPLACED_PER_BEGIN) {
          throw new Error('Confirmations kept being opened while one was being replaced.');
        }
        close(previous, { kind: 'ended', reason: 'replaced' });
      }

      const p: Pending = {
        id: nextId() as ConfirmationId,
        request,
        subject,
        targetVersion: request.targetVersion,
        expiresAt: request.expiresAt,
        state: 'reading',
        utteranceId: null,
        readForError: false,
        interruptions: 0,
        withheld: false,
        armAt: null,
        guardTimer: null,
        waitTimer: null,
        expiryTimer: null,
        spoken: [],
        stoppedLine: 'unsaid',
        line: null,
        // A new confirmation starts with no hold.
        hold: null,
      };
      if (stage !== 'open') {
        // The call is ending or over: nothing is opened, scheduled or read back.
        const refused = snapshot(p, 'cancelled');
        if (stage === 'ending') deps.effects.ended(refused, 'callEnded');
        return refused;
      }
      const at = now();
      if (at >= p.expiresAt) {
        // Expired before it opened: nothing is read back, so nothing can invite a key 1.
        const expired = snapshot(p, 'expired');
        deps.effects.ended(expired, 'expired');
        return expired;
      }
      pending = p;
      p.expiryTimer = deps.scheduler.schedule(p.expiresAt - at, () => {
        guarded(() => {
          p.expiryTimer = null;
          close(p, { kind: 'ended', reason: 'expired' });
        });
      });
      sayReadback(p);
      return snapshot(p);
    },

    pending(): Confirmation | null {
      const p = pending;
      if (p === null) return null;
      armIfDue(p, now());
      return snapshot(p);
    },

    key(key: DtmfKey): GateKeyResult {
      const p = pending;
      if (p === null) return 'not-pending';
      const at = now();
      if (at >= p.expiresAt) {
        close(p, { kind: 'ended', reason: 'expired' });
        return 'not-pending';
      }
      armIfDue(p, at);
      if (key === '*') return 'released';
      // 2 cancels in every state, before arming too, and with any answer from the tracker.
      if (key === '2') return cancel(p);
      // The first 1 while held sends nothing, whatever the answer below, and ends the hold, so
      // that the next fresh 1 can consent.
      const held = key === '1' && p.hold !== null;
      if (held) p.hold = null;
      // Every other key, held or not, counts only while the finish that armed the gate stands.
      if (finishTakenBack(p)) return 'reprompted';

      if (p.state === 'armed') {
        if (key === '1') return held ? 'held' : consent(p);
        if (key === '7') {
          repeatReadback(p);
          return 'repeating';
        }
        return 'ignored';
      }

      if (p.utteranceId !== null) {
        const answer = answerOf(p.utteranceId);
        if (answer === 'unknown') {
          reprompt(p);
          return 'reprompted';
        }
        // A readback the tracker says was cut off: the caller may still be speaking.
        if (answer === 'interrupted') loseReadback(p, 'speaking');
        else if (answer === 'finished') startGuard(p);
        return 'discarded';
      }

      // No readback is in flight. Once the replays have stopped, and while the confirmation is
      // marked (no reading of it said since one rendered to no words, readings lost since
      // included), 7 reads it again. Once the replays have stopped, `#` opens the keypad menu.
      // Every other digit (1 included) does nothing.
      const stopped = replaysStopped(p);
      if (key === '7' && (stopped || p.withheld)) {
        repeatReadback(p);
        return 'repeating';
      }
      return key === '#' && stopped ? 'released' : 'discarded';
    },

    heard(turn: Turn): void {
      const p = pending;
      if (p === null) return;
      // Whatever the value, the confirmation is held: a value that is not a turn can never be
      // understood, so only the first 1, a re-reading or the end lifts that hold.
      p.hold = { turn };
    },

    understood(turn: Turn): void {
      const p = pending;
      const hold = p?.hold ?? null;
      if (p === null || hold === null || hold.turn !== turn) return;
      if (!isCurrentTurn(turn)) return;
      // Asking the turn may have called back into the gate: only this very hold ends.
      if (pending === p && p.hold === hold) p.hold = null;
    },

    interrupted,

    end(reason: ExternalEndReason): void {
      if (!EXTERNAL_END_REASONS.includes(reason)) {
        throw new TypeError('That is not a reason a confirmation can be ended for from outside.');
      }
      const p = pending;
      if (p !== null) close(p, { kind: 'ended', reason });
    },

    stop(next: 'ending' | 'over'): void {
      if (!STOP_STAGES.includes(next)) {
        throw new TypeError('A call can only be ending or over.');
      }
      if (stage === 'over') return;
      // The stage changes first, so a confirmation opened from inside the effect is refused.
      stage = next;
      const p = pending;
      if (p !== null) close(p, { kind: 'ended', reason: 'callEnded' });
    },

    refused,
  });
}

export const createConsentGate: CreateConsentGate = (deps) => createGate(deps);
