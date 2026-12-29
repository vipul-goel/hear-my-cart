import type {
  CallHandle,
  DraftId,
  InputMode,
  PlaybackTracker as ConfiguredTracker,
  ReadbackState,
  RequestId,
  TurnId,
  Version,
} from '@hear-my-cart/contracts';
import type { Clock, Scheduler } from '@hear-my-cart/domain/kernel';

import type { IntentProvider } from '../../ai/types.js';
import type { AppConfig, TimingConfig } from '../../config/index.js';
import type { AppLogger } from '../../logging/index.js';
import type { MetricsRecorder } from '../../metrics/types.js';
import type { Question } from '../../services/facade.js';
import type {
  AcceptedCall,
  CallEndSource,
  DtmfKey,
  ObservedShape,
  RelayCallHandler,
  RelayCallMessage,
  RelayMessageCodec,
  RelaySocketPort,
} from '../twilio/types.js';

/*
 * The contracts of the call session: input modes and turns, the speech queue, the playback
 * tracker and the consent gate, and the call flow that sits on top of them.
 *
 * The rules these contracts exist to keep:
 * - every word spoken is template output, rendered after validation; model text is never spoken;
 * - nothing is sent or withdrawn without a fresh key 1 after a readback has finished playing;
 * - no spoken word, partial transcript, early key or buffered key ever counts as consent;
 * - a key 1 pressed after the caller spoke, before the call has worked out what was said, sends
 *   nothing;
 * - when it is not certain that a readback finished playing, the gate stays closed; when that comes
 *   into doubt only once the gate is armed, a key 1 sends nothing.
 */

/* ------------------------------------------------------------------------------------------ *
 * Speech
 * ------------------------------------------------------------------------------------------ */

declare const utteranceIdBrand: unique symbol;
/**
 * One spoken message of one call. Unique within the call, never reused: a replay is a new
 * utterance. Short and safe to log.
 */
export type UtteranceId = string & { readonly [utteranceIdBrand]: true };

/** Highest first. */
export const SPEECH_PRIORITIES = ['safety', 'outcome', 'answer', 'alert'] as const;
/**
 * - `safety`: a safety or feed-loss notice;
 * - `outcome`: the outcome of a confirmed request;
 * - `answer`: a direct answer, a prompt, a menu or a readback;
 * - `alert`: an optional alert. Held while the caller speaks and for the quiet window after;
 *   not spoken in pause mode.
 */
export type SpeechPriority = (typeof SPEECH_PRIORITIES)[number];

/** Something to say. */
export interface Utterance {
  readonly priority: SpeechPriority;
  /**
   * Produces the text when the utterance is about to be sent, so amounts come from the latest
   * state. Template output only: complete, short, and never text from the model or the caller.
   */
  readonly render: () => string;
  /**
   * Utterances with the same key that are queued within the coalescing window are spoken once:
   * one logical change gives one announcement. The one spoken is the one of the highest priority
   * among them, with its own words and at its own priority, and among several of that priority
   * the latest. So an outcome and an alert under one key give the outcome, whichever came first.
   * An utterance that gives way to a waiting one of higher priority is never sent: `say` returns
   * an id for it that no message is sent under.
   */
  readonly coalesceKey?: string;
  /**
   * The questions about the bill whose answers the words last rendered give, for the call's record
   * of spoken facts (`facts/types.ts`): data beside `render`, never read out of the words. None
   * when those words state no such fact, as when they only say why it cannot be given: the view
   * they were worked out from was not available, or the store's prices or discounts are incomplete
   * (`statedFrom` in `facts/index.ts` has the rule for each question). Absent on a line that states
   * none, and on one that states a fact and does not say which. It is asked right after a rendering
   * that gave words, in the same step, and tells what that rendering read: it asks no facade
   * itself. The speech queue never asks it.
   */
  readonly states?: () => readonly Question[];
  /**
   * On the line that tells of a verified request: the clock time at which the request was settled as
   * verified. The speech queue takes the `correction` latency from it once the socket has taken the
   * line (`metrics/types.ts`). It changes nothing about when or whether the line is said.
   */
  readonly verifiedAt?: number;
}

/** An utterance whose last text token has been handed to the socket. */
export interface SentUtterance {
  readonly id: UtteranceId;
  readonly priority: SpeechPriority;
  /** The text as sent. Never logged. */
  readonly text: string;
  /** Clock time at which the last token was sent. */
  readonly sentAt: number;
}

/**
 * The order in which a call speaks. One utterance is sent at a time, highest priority first,
 * oldest first within a priority. The queue never talks over the caller with an alert, keeps an
 * outcome that was interrupted and says it again at the next pause in the conversation before
 * any alert, and queues unsent speech again after a platform error.
 */
export interface SpeechQueue {
  /** Queues an utterance and returns the id it is sent under. */
  say(utterance: Utterance): UtteranceId;
  /**
   * Queues the last direct answer again, rendered from the latest state as it is sent, after the
   * interrupted outcomes the queue kept. The last direct answer is the last `answer` the socket
   * took that is not the consent gate's. Returns the id of the repeated answer, or null when no
   * answer is repeated:
   * - with no such answer yet, the kept outcomes are still queued, and null is given for the answer
   *   alone;
   * - once the queue has sent the end of the call, or the call is over, nothing is queued, kept
   *   outcomes included. Until the end is sent, also once it was asked, the queue repeats as ever;
   * - in the view of the session that the conversation hands its dialogs
   *   (`dialog/controller/watched-session.ts`), once the end of the call was asked through that
   *   view, the queue is not asked: nothing is repeated, and the kept outcomes stay with the queue,
   *   which says them itself as it ends the call.
   */
  repeat(): UtteranceId | null;
  /** Drops an utterance that has not been sent yet. False when it was already sent or is unknown. */
  cancel(id: UtteranceId): boolean;
  /** How many utterances are waiting to be sent. */
  waiting(): number;
}

/** What a call flow may ask for one line, beside the line itself. */
export interface FlowSayOptions {
  /**
   * `feedLoss`: the line is a feed-loss notice. It takes the place of every feed-loss notice still
   * waiting to be sent, whoever queued it: one queued with this option, the call session's own
   * after platform errors in a row, and a copy of either queued again after a platform error. The
   * session's own takes the place of one queued with this option in the same way. So at most one
   * waits. A notice already sent is not taken back, and does not keep a later one from being said.
   *
   * The notice replaced is dropped at once, as this line is queued, and does not come back. So when
   * the flow then takes its own line back (`cancel`), or the line renders to no words, no feed-loss
   * notice is said at all.
   *
   * Honoured for a line at the `safety` priority alone: at any other priority it does nothing, and
   * the line is queued as it would be without it. A line the queue never sends, as once the end of
   * the call has been sent, takes the place of nothing.
   */
  readonly replaces?: 'feedLoss';
}

/**
 * The speech queue as a call flow sees it, inside its view of the session (`FlowSession`). A line
 * queued here is never the consent gate's: the session reads `replaces` alone from the options,
 * whatever else the object holds, so nothing a flow hands over makes a line one of the gate's.
 */
export interface FlowSpeechQueue extends SpeechQueue {
  say(utterance: Utterance, options?: FlowSayOptions): UtteranceId;
  /**
   * Optional: without it such a line is not said. Queues a line at the `answer` priority that is said
   * beside the conversation and is no part of it, such as "One moment." while a question is worked
   * out. It is never the last answer that `repeat` says again, is not the reply that the reply
   * latency measures, and is not said again after a platform error. While speech is paused, or once
   * the end of the call was asked, it is not queued.
   */
  readonly sayAside?: (render: () => string) => UtteranceId;
  /**
   * Optional: without it no utterance is known to have gone unheard. True only when it is certain
   * that the caller's voice cut the utterance off before any of it was heard, and neither has a key
   * come nor an outcome or a safety line been sent since (`call/unheard.ts`). In any doubt, false. A
   * report of playback and nothing else: it is never consent and says nothing about a confirmation.
   */
  cutUnheard?(id: UtteranceId): boolean;
}

/* ------------------------------------------------------------------------------------------ *
 * Playback
 * ------------------------------------------------------------------------------------------ */

export const PLAYBACK_ANSWERS = ['finished', 'not-finished', 'interrupted', 'unknown'] as const;
/**
 * The answer to "has this utterance finished playing?".
 * - `finished`: yes, on evidence;
 * - `not-finished`: not yet: queued, being sent or still playing;
 * - `interrupted`: it was cut off and will not finish;
 * - `unknown`: there is no way to tell. Treated exactly like "no".
 */
export type PlaybackAnswer = (typeof PLAYBACK_ANSWERS)[number];

/**
 * `scripted` exists for tests and for calls typed at a terminal in development (dev/typed-call). It
 * can never be configured, and a phone call never uses it.
 */
export type PlaybackTrackerVariant = ConfiguredTracker | 'scripted';

/**
 * Answers one question: has this utterance finished playing? Sending the last token of an
 * utterance is never taken as proof that it did.
 */
export interface PlaybackTracker {
  readonly variant: PlaybackTrackerVariant;
  /** The speech queue reports every utterance it has handed to the socket in full. */
  utteranceSent(utterance: SentUtterance): void;
  /** The session reports every inbound message of the call, in arrival order. */
  observe(message: RelayCallMessage): void;
  answer(id: UtteranceId): PlaybackAnswer;
  /**
   * Registers a listener that is called with an utterance's id whenever its answer may have
   * changed. Returns the function that removes it.
   */
  onChange(listener: (id: UtteranceId) => void): () => void;
  /** The shapes of the event messages seen so far, with every value removed. */
  observedShapes(): readonly ObservedShape[];
  /**
   * Optional. When the caller began the utterance whose final prompt came last, by the server's
   * clock, or null when that is not known for certain. A tracker without it never knows. Nothing in
   * the session asks it yet.
   */
  callerSpeechStartedAt?(): number | null;
}

/**
 * The tracker for tests and typed calls: an utterance is `not-finished` from the moment it is sent
 * until the tracker's owner says otherwise. It ignores every inbound message.
 */
export interface ScriptedPlaybackTracker extends PlaybackTracker {
  readonly variant: 'scripted';
  /** Every utterance reported as sent, oldest first. */
  sent(): readonly SentUtterance[];
  /** The utterance sent most recently, or null. */
  lastSent(): SentUtterance | null;
  /**
   * Declares that an utterance finished playing: the given one, or the one sent most recently.
   * Throws when the utterance was never sent.
   */
  finish(id?: UtteranceId): void;
  /**
   * Declares that an utterance was cut off: the given one, or the one sent most recently.
   * Throws when the utterance was never sent.
   */
  interrupt(id?: UtteranceId): void;
}

/** The tracker that always answers `unknown`: the default on live calls. */
export type CreateFailClosedPlaybackTracker = () => PlaybackTracker;
export type CreateScriptedPlaybackTracker = () => ScriptedPlaybackTracker;

export interface EventPlaybackTrackerDeps {
  readonly clock: Clock;
  readonly logger: AppLogger;
}
/**
 * The tracker over the platform's events about speech, with what those events say of the caller's
 * own speech. Nothing in the session uses that yet.
 */
export interface EventPlaybackTracker extends PlaybackTracker {
  readonly variant: 'event';
  /**
   * When the caller began the utterance whose final prompt came last, by the server's clock. Null
   * before the first final prompt, and whenever the events do not show it for certain
   * (playback/caller-speech.ts). The event it is taken from comes a little after the speech began.
   */
  callerSpeechStartedAt(): number | null;
}

/**
 * The tracker that derives its answers from the platform's speaker and tokens-played events, by the
 * order in which live calls have shown them. It answers `unknown` whenever an event is missing,
 * repeated, out of order or not in exactly the expected form. When that shows only after it has
 * answered `finished`, and before anything sent since has begun to play, it takes the answer back: it
 * is `unknown` from then on, and the listeners are called again. The values it expects have not been
 * seen on a live call yet.
 */
export type CreateEventPlaybackTracker = (deps: EventPlaybackTrackerDeps) => EventPlaybackTracker;

/** Builds the tracker the configuration names. */
export type CreatePlaybackTracker = (
  variant: ConfiguredTracker,
  deps: EventPlaybackTrackerDeps,
) => PlaybackTracker;

/* ------------------------------------------------------------------------------------------ *
 * Consent
 * ------------------------------------------------------------------------------------------ */

/** What a confirmation would do: send the request of a draft, or withdraw an open request. */
export type ConfirmationSubject =
  | { readonly kind: 'draft'; readonly draftId: DraftId }
  | { readonly kind: 'withdrawal'; readonly requestId: RequestId };

export const YES_NO_ANSWERS = ['yes', 'no', 'unclear'] as const;
/**
 * What a final transcript is as the answer to a yes or no question. Application code decides it from
 * a closed list (`dialog/spoken`), never the language model. A fixed word: safe to log.
 */
export type YesNoAnswer = (typeof YES_NO_ANSWERS)[number];

/**
 * One final transcript as the consent gate is given it: what it is as an answer and when it began,
 * never its words. Nothing builds or takes one yet: a spoken yes confirms nothing today.
 */
export interface SpokenReply {
  /**
   * The turn the call session began for the transcript. It tells a hold by an earlier turn from one
   * by this reply.
   */
  readonly turn: Turn;
  readonly answer: YesNoAnswer;
  /** When the caller began to speak, by the server's clock. Null when that is not known. */
  readonly startedAt: number | null;
}

/** What the call flow hands to the gate to open a confirmation. */
export interface ConfirmationRequest {
  readonly subject: ConfirmationSubject;
  /**
   * The version the readback was built from: the target line's version for a draft, the
   * request's version for a withdrawal.
   */
  readonly targetVersion: Version;
  /**
   * Reads the target's version now, or null when the target no longer exists. The gate asks at
   * the moment of consent; any answer other than `targetVersion` means nothing is sent.
   */
  readonly currentTargetVersion: () => Version | null;
  /**
   * Renders the readback. It ends with the instruction to press 1 after the prompt. Rendered
   * again for every replay, when the speech queue sends it. A reading that renders to no words
   * (anything but a string that is not empty) is never sent, and the gate treats it as no reading
   * (`ConsentGate`).
   */
  readonly readback: () => string;
  /**
   * The words said in place of a reading that renders to no words. Without them, or when they
   * throw or are no words, nothing is said in its place.
   */
  readonly readbackWithheld?: () => string;
  /** Clock time at which the subject expires; a draft lives 45 seconds. */
  readonly expiresAt: number;
}

declare const confirmationIdBrand: unique symbol;
/** One confirmation of one call. Never reused. Short and safe to log. */
export type ConfirmationId = string & { readonly [confirmationIdBrand]: true };

/**
 * A confirmation as it stands. It is single-use and bound to its call, subject, target version
 * and the readback utterance named here.
 */
export interface Confirmation {
  readonly id: ConfirmationId;
  readonly call: CallHandle;
  readonly subject: ConfirmationSubject;
  readonly targetVersion: Version;
  /**
   * `reading` until the bound readback has finished playing and the guard window has passed,
   * then `armed`; `consumed` after the one consent; `cancelled` or `expired` otherwise. An armed one
   * is `reading` again when a key has the readback read again (`repeating` or `reprompted`). When
   * the tracker takes back that the readback finished, it stays `armed` until such a key comes, and
   * no 1 can consent on it.
   */
  readonly state: ReadbackState;
  /**
   * The readback this confirmation is waiting for or armed by. Null when no readback is in
   * flight: between an interruption and the replay, after the replays stopped, and from the moment
   * the reading it waited on rendered to no words until a later reading is queued.
   */
  readonly utteranceId: UtteranceId | null;
  /**
   * How many readbacks of this confirmation were interrupted. A reading lost while the
   * confirmation is marked (`ConsentGate`) was never said, and is not counted.
   */
  readonly interruptions: number;
  readonly expiresAt: number;
}

/** After this many interrupted readbacks of one confirmation the gate stops replaying. */
export const MAX_INTERRUPTED_READBACKS = 3;

export const CONFIRMATION_END_REASONS = [
  'cancelled',
  'expired',
  'paused',
  'replaced',
  'targetChanged',
  'callEnded',
  'laneReset',
] as const;
/**
 * Why a confirmation ended without consent.
 * - `cancelled`: the caller pressed 2, or opened the keypad menu after the replays stopped;
 * - `expired`: its time ran out;
 * - `paused`: the caller paused speech interpretation;
 * - `replaced`: another confirmation was opened;
 * - `targetChanged`: the target's version is no longer the one that was read back;
 * - `callEnded`, `laneReset`: the call or the lane's basket is gone.
 * Speech alone is never a reason.
 */
export type ConfirmationEndReason = (typeof CONFIRMATION_END_REASONS)[number];

/**
 * The reasons something other than the gate itself can give: every reason but `expired`, which
 * only the gate's own clock decides. The gate gives `cancelled` itself for a 2; a call flow gives
 * it when the caller opens the keypad menu after the replays stopped.
 */
export type ExternalEndReason = Exclude<ConfirmationEndReason, 'expired'>;

export const GATE_KEY_RESULTS = [
  'not-pending',
  'released',
  'discarded',
  'reprompted',
  'ignored',
  'consented',
  'stale',
  'held',
  'cancelled',
  'repeating',
] as const;
/**
 * What the gate did with a key.
 *
 * The replays of a confirmation have stopped when its interrupted readbacks have reached
 * `MAX_INTERRUPTED_READBACKS` and no readback is in flight. A confirmation is held from the
 * moment the caller has said something until the call has worked out what it was
 * (`ConsentGate.heard`).
 *
 * "Armed" below means that the tracker still answers `finished` for the readback that armed the
 * confirmation, as the gate asks it again at the key. With any other answer, an armed confirmation
 * gives `reprompted` for every key except `*` and 2, held or not.
 *
 * - `not-pending`: no confirmation is pending; the key is not the gate's.
 * - `released`: a confirmation is pending and the key is one the gate leaves to the call flow:
 *   the pause key `*` at any time, and, once the replays have stopped, `#` (the keypad menu).
 * - `discarded`: the key arrived before the gate armed. It did nothing and never counts later.
 *   Before arming this is the answer to every key except `*` and 2, 1 and 7 included, unless the
 *   key is `reprompted`; once the replays have stopped it is the answer to every digit other than
 *   2 and 7; while the confirmation is marked (`ConsentGate`) and no readback is in flight it is
 *   the answer to every digit other than 2 and 7, and to `#` unless the replays have stopped.
 * - `reprompted`: the key did nothing and never counts later, and because it is not certain that the
 *   readback finished, the caller is told that nothing was sent and the readback is read again at
 *   once. This is the answer to every key except `*` and 2, 1, 7 and `#` included, in two cases:
 *   before arming, while the tracker's answer for the readback in flight is `unknown`; and once the
 *   gate had armed, when its answer for the readback that armed it is no longer `finished`, whatever
 *   it is instead. In the second case the confirmation is `reading` again, also when the target's
 *   version had changed before the key. Not an interruption.
 * - `ignored`: armed, and the key is not 1, 2, 7 or `*`. Nothing happens; it is not read as a
 *   hotkey.
 * - `consented`: armed and 1: the one consent. `consented` was reported to the effects once. The
 *   tracker's answer was still `finished` as the last thing the gate asked before it.
 * - `stale`: armed and 1, but the target's version changed: nothing sent, ended `targetChanged`.
 * - `held`: armed and 1, with the finish still standing, but the confirmation is held: nothing sent,
 *   and it stays pending and armed. The gate says nothing itself. That 1 ends the hold, so the next
 *   1 can consent.
 * - `cancelled`: 2, at any time while a confirmation is pending: before it armed, while its
 *   readback is read or waits to be read again, after the replays stopped, and armed. Ended
 *   `cancelled`; nothing is sent or withdrawn, and the caller is not re-prompted.
 * - `repeating`: 7, armed, after the replays stopped, or while the confirmation is marked
 *   (`ConsentGate`) and no readback is in flight: the readback is read again at once and the gate
 *   arms only after that finishes.
 * Every result except `not-pending` and `released` means the key was consumed.
 */
export type GateKeyResult = (typeof GATE_KEY_RESULTS)[number];

/** What the gate did with a key it consumed: every result except `not-pending` and `released`. */
export type ConsumedKeyResult = Exclude<GateKeyResult, 'not-pending' | 'released'>;

export const GATE_ANSWER_RESULTS = [
  'not-pending',
  'unclear',
  'cancelled',
  'consented',
  'not-armed',
  'uncertain',
  'began-early',
  'start-unknown',
  'held',
  'stale',
] as const;
/**
 * What the gate did with a spoken answer. Fixed words, so a log line may hold one. No gate gives any
 * of them yet: a spoken yes confirms nothing today.
 *
 * - `not-pending`: no confirmation is pending; the answer is not the gate's.
 * - `unclear`: neither a clear yes nor a clear no. Nothing was sent.
 * - `cancelled`: a clear no, armed or not. The confirmation ended `cancelled`.
 * - `consented`: a clear yes that counted: the one consent.
 *
 * The others are a clear yes that did not count, so nothing was sent or withdrawn:
 * - `not-armed`: the gate had not armed.
 * - `uncertain`: the gate had not armed, and the tracker cannot tell whether the readback finished.
 * - `began-early`: the gate is armed, but the caller began to speak before it armed.
 * - `start-unknown`: the gate is armed, but it is not known when the caller began to speak.
 * - `held`: an earlier utterance is not worked out yet, so the yes must not confirm the older draft.
 * - `stale`: the target's version changed. The confirmation ended `targetChanged`.
 */
export type GateAnswerResult = (typeof GATE_ANSWER_RESULTS)[number];

/** Why a clear yes did not count. */
export const UNCOUNTED_YES_REASONS = [
  'not-armed',
  'uncertain',
  'began-early',
  'start-unknown',
  'held',
  'stale',
] as const satisfies readonly GateAnswerResult[];
export type UncountedYesReason = (typeof UNCOUNTED_YES_REASONS)[number];

/** What the gate did with an answer to a pending confirmation: every result but `not-pending`. */
export type PendingAnswerResult = Exclude<GateAnswerResult, 'not-pending'>;

/** The lines the session itself speaks. The call flow supplies the wording from its templates. */
export interface SessionPrompts {
  /**
   * It cannot be told whether the readback finished playing, so nothing was sent. Said before
   * the readback is read again.
   */
  consentUncertain(): string;
  /**
   * The readback was interrupted for the third time: nothing was sent; 7 reads the request
   * again, 2 cancels it, and the keypad menu is available. While factual replies are withheld, the
   * offer for 7 is to try again. That is so for a draft; an offer to withdraw keeps its words.
   */
  readbackStopped(): string;
  /** The feed-loss notice, after three platform errors in a row. */
  feedLoss(): string;
}

export const INTERRUPTION_SIGNALS = ['speaking', 'utteranceEnded'] as const;
/**
 * What is known about the caller input that cut into a readback.
 * - `speaking`: the caller has started to speak, or is still speaking, and the end of the
 *   utterance has not been reported: an `interrupt` message or a partial prompt.
 * - `utteranceEnded`: a final prompt: the caller's utterance is complete.
 */
export type InterruptionSignal = (typeof INTERRUPTION_SIGNALS)[number];

/**
 * The longest the gate waits for the end of the caller's utterance before it reads an interrupted
 * readback again, in milliseconds, counted from the last `speaking` signal. The platform reports
 * the start of caller speech at once and the finished utterance only when it is complete, so
 * until then the caller may still be talking. When the quiet window is longer than this, the
 * quiet window is used.
 */
export const REPLAY_HOLD_LIMIT_MS = 5000;

/** What the gate reports. Each is called synchronously, at most once per confirmation. */
export interface ConsentEffects {
  /** The one fresh consent. This call is the only way a request is sent or withdrawn. */
  consented(confirmation: Confirmation): void;
  /** The confirmation ended without consent. */
  ended(confirmation: Confirmation, reason: ConfirmationEndReason): void;
}

/**
 * The only path from a draft to a sent request, and from an open request to a withdrawal.
 *
 * One confirmation is pending at a time. It arms only when the tracker answers `finished` for
 * its readback and the guard window has then passed without interruption; any other answer keeps
 * it closed. While armed, 1 consents once and 7 repeats. 2 cancels at any time while a
 * confirmation is pending, before it armed too. While the call works out what the caller has
 * just said, the confirmation is held and a 1 sends nothing (`heard`).
 *
 * The tracker can take `finished` back once the confirmation is armed. The gate asks it again at
 * every key except `*` and 2, and once more right before the consent. With any other answer then,
 * nothing is sent, the caller is told so, and the readback is read again (`reprompted`); only that
 * reading can arm the confirmation again. Until a key comes nothing is said, and it stays `armed`.
 *
 * A reading that renders to no words is no reading. When the reading the pending confirmation
 * waits on renders to no words, the first time it is rendered, the confirmation has no readback
 * in flight from then on: it stays `reading`, its guard window stops, its count of interrupted
 * readbacks stays as it was, and it can arm only once a later reading with words has finished
 * and the guard window has passed. In that reading's place, as the same utterance, the gate says
 * the words the request gives for this (`readbackWithheld`): a line it never arms on, said once
 * for each reading it replaces. When the platform refuses it, it is said once more, but not when
 * that reading was itself read for a platform error, and not while the wait after the caller's
 * speech runs: when that wait ends, the reading is tried again as ever.
 *
 * From then on the confirmation is marked: no reading of it has been said since. The mark lasts
 * until a reading of the confirmation renders with words, the first time it is rendered, while the
 * confirmation is still pending. Queuing a reading does not end it, whether the end of a wait, a
 * 7 or a re-prompt queues it. While the mark stands, a reading the confirmation loses was never
 * said, so it is no interrupted readback: the count stays, the mark stays, and the wait for the
 * replay starts as for any loss. With no readback in flight, 7 reads it again, 2 cancels and `*`
 * is released as always, and every other key does what it does while no readback is in flight;
 * caller speech only starts the wait again, and when the wait ends the reading is tried again,
 * also once the replays have stopped. A confirmation whose readings always have words is never
 * marked: each reading it loses counts, sent or not. A second rendering of a reading changes
 * nothing, and neither does a rendering with no words of a reading the confirmation no longer
 * waits on.
 */
export interface ConsentGate {
  /**
   * Opens a confirmation and queues its readback. A confirmation that is still pending ends as
   * `replaced` first. The new confirmation is not held.
   */
  begin(request: ConfirmationRequest): Confirmation;
  /** The pending confirmation (`reading` or `armed`), or null. */
  pending(): Confirmation | null;
  /** Offers a key to the gate. */
  key(key: DtmfKey): GateKeyResult;
  /**
   * Optional. Offers a spoken answer to the gate: one final transcript, already judged. Only the
   * call session may call it, for a final prompt from the call's socket. No gate has it and nothing
   * calls it yet: a spoken yes confirms nothing today.
   */
  answered?(reply: SpokenReply): GateAnswerResult;
  /**
   * The caller said something, and the call has the words: a final caller utterance, given as
   * the turn the call session began for it. The session calls this for each final prompt it
   * hands to the call flow, before the flow's `speech`, and never while speech interpretation is
   * paused. A partial prompt or an `interrupt` message is not given: until the utterance is
   * complete the call does not have the words.
   *
   * A confirmation pending now (`reading` or `armed`) is held by this turn; a later call makes its
   * turn the holding one. With nothing pending this does nothing, and a confirmation opened
   * afterwards starts with no hold. While a confirmation is held, 1 sends nothing: armed, it is
   * answered `held` and the confirmation stays pending and armed; not yet armed, or armed by a
   * readback of which the tracker no longer answers `finished`, it gets the answer it would get
   * anyway (`discarded` or `reprompted`).
   *
   * The hold ends when the flow calls `understood` with the holding turn while that turn is still
   * current; at the first 1 pressed while held, whatever the gate answers for it, so that the
   * next fresh 1 can consent; when a key has the readback read again (`repeating` or
   * `reprompted`); and when the confirmation ends, for any reason. The replay after an
   * interruption does not end it, and no call of `interrupted` does.
   *
   * It never ends, arms, re-reads, replays or consents anything.
   */
  heard(turn: Turn): void;
  /**
   * The call flow has worked out what the caller said in this turn, or takes up none of its words
   * at all, for example in a menu that takes only keys. Each flow says which of its answers leave
   * the words worked out:
   * - The conversation flow reports a current turn that it answered at once, without the resolver,
   *   or that the resolver answered with anything but these: `abandoned`; a question back that the
   *   call asks; the recovery line, for any reason (after the language service failed, after a
   *   reply that could not be used, after the resolver failed inside itself, or after a second
   *   question back on the same task). In both cases it reports the turn only when no step logged a
   *   failure as the turn arrived or while its answer was acted on: neither the conversation itself
   *   (`conversationFailed`) nor the draft dialog (`draftDialogFailed`), as when a step of drafting
   *   a change or offering a withdrawal for the turn fails. A question back that is not asked,
   *   because the line that a request is already open is said in its place, counts as worked out,
   *   and so does a refusal, the line that the bill cannot be checked now among them. It does not
   *   report a current turn that the resolver dropped, that it answered with a question back it
   *   asked or with the recovery line, or that such a step failed on: those words are not worked
   *   out, and a 1 may be the caller's answer to the question. No line it says in answer to a turn
   *   it did not report names 1 for a confirmation waiting for its key, also when the line is an
   *   earlier answer said again for that turn, except the menu's keys said in answer to speech
   *   heard in menu mode while the call is in the context of a confirmation, which name that
   *   context's keys, 1 among them, in any state, also when said again.
   * - The probe flow reports its one question once the language service has answered or failed,
   *   before the fixed line that follows, and at once a turn whose words it does not take up.
   * A flow may call this for a turn that is no longer current, whatever happened to the turn; the
   * gate ignores it.
   *
   * When the pending confirmation is held by this turn and the turn is still current, the hold
   * ends. Anything else does nothing and never throws: an older turn, a turn that is no longer
   * current, any turn while nothing is held, or a value that is not a turn at all.
   */
  understood(turn: Turn): void;
  /**
   * Caller input cut into the readback, or is still going on. A confirmation that is `reading`
   * loses the readback in flight at once, and that reading can no longer arm the gate. That is one
   * interrupted readback, unless the confirmation is marked (see above): then the reading lost was
   * never said, and the count stays. A call while no readback is in flight is not another
   * interruption.
   *
   * Every call starts the wait for the replay again, and the latest call alone decides how long
   * it is:
   * - `speaking` (also when no signal is given): the gate waits for the end of the utterance. If
   *   no other call follows, the wait ends `REPLAY_HOLD_LIMIT_MS` after this call, or `quietMs`
   *   after it when that is longer.
   * - `utteranceEnded`: the wait ends `quietMs` after this call.
   * When the wait ends the readback is read again, or, at the limit of interrupted readbacks, the
   * caller is told that nothing was sent; while the confirmation is marked it is read again at
   * that limit too. So one caller utterance that the platform reports as an `interrupt` and, when
   * it is complete, as a final prompt is one interrupted readback when that final prompt arrives
   * within the hold limit (the wait that follows `speaking`) and nothing was read in between.
   * Until that wait ends the gate reads nothing of its own accord; only a 7 pressed after the
   * readbacks have stopped or while the confirmation is marked, or a new confirmation, reads
   * sooner. The wait ends as described above even if the utterance has not ended. When it has then
   * read the readback again, the next signal the gate is given for that utterance cuts into that
   * reading, and counts as another interrupted readback unless that reading has armed the
   * confirmation by then or the confirmation is still marked; the wait that follows is the one
   * that signal sets.
   *
   * A confirmation that is `armed` stays armed. The gate treats a tracker answer of `interrupted`
   * for the readback in flight as a `speaking` signal; for the readback that armed a confirmation,
   * it finds that answer at a key (`reprompted`). Speech never consents and never ends a
   * confirmation, and no signal makes the gate arm: arming needs the tracker's `finished` for the
   * readback in flight and the guard window after it.
   */
  interrupted(signal?: InterruptionSignal): void;
  /**
   * Ends the pending confirmation for a reason from outside the gate, `cancelled` included, as the
   * gate's own endings do: it is reported as ended once, with that reason; a readback or line not
   * yet sent is dropped and every timer of the gate stops; nothing is sent or withdrawn. No-op
   * when none is pending. `expired` is refused with a TypeError: only the gate's clock expires a
   * confirmation.
   */
  end(reason: ExternalEndReason): void;
}

/**
 * What a call flow sees of the consent gate, inside its view of the session (`FlowSession`):
 * `begin`, `end`, `interrupted`, `pending` and `understood`. It has no `key`, and that view has no
 * `onMessage` either, so a key reaches the gate only from the call's socket, through the
 * session's own routing. Nor has it `heard`: only the session tells the gate that the caller
 * spoke, from the final prompts the socket delivers. The flow lifts a hold with `understood`. Nor has
 * it `answered`, so no flow can hand the gate a spoken answer.
 */
export type FlowConsentGate = Omit<ConsentGate, 'key' | 'heard' | 'answered'>;

/**
 * What a call flow sees of the playback tracker, inside its view of the session: the shapes it
 * recorded. The tracker hears of an inbound message only from the call's socket, and of a sent
 * utterance only from the speech queue once the socket accepted it. The flow cannot ask it for an
 * answer: that an utterance has finished is told to a flow that takes it (`CallFlow.lineSent`).
 */
export type FlowPlaybackView = Pick<PlaybackTracker, 'observedShapes'>;

export interface ConsentGateDeps {
  readonly call: CallHandle;
  readonly clock: Clock;
  /** The guard window and the expiry are timers on this scheduler. */
  readonly scheduler: Scheduler;
  /** The guard window after playback, in milliseconds. */
  readonly guardMs: number;
  /**
   * The quiet window after caller speech, in milliseconds: how long after the end of the
   * caller's utterance an interrupted readback is read again. See `ConsentGate.interrupted`.
   */
  readonly quietMs: number;
  readonly tracker: PlaybackTracker;
  readonly speech: Pick<SpeechQueue, 'say' | 'cancel'>;
  readonly prompts: Pick<SessionPrompts, 'consentUncertain' | 'readbackStopped'>;
  readonly effects: ConsentEffects;
}

export type CreateConsentGate = (deps: ConsentGateDeps) => ConsentGate;

/* ------------------------------------------------------------------------------------------ *
 * Turns and input modes
 * ------------------------------------------------------------------------------------------ */

/**
 * One piece of caller speech being handled. A later turn, an interruption, a pause, a reset or
 * the end of the call invalidates it, and an invalidated turn can no longer act.
 */
export interface Turn {
  readonly id: TurnId;
  /** Aborted when the turn is invalidated. A model request for the turn takes this signal. */
  readonly signal: AbortSignal;
  isCurrent(): boolean;
  /** Runs `action` only while the turn is current. Returns whether it ran. */
  act(action: () => void): boolean;
}

export const TURN_INVALIDATIONS = [
  'interruption',
  'pause',
  'newInput',
  'reset',
  'callEnded',
] as const;
export type TurnInvalidation = (typeof TURN_INVALIDATIONS)[number];

/** Keeps a call to one live turn at a time. */
export interface TurnSerialiser {
  /** The live turn, or null. */
  current(): Turn | null;
  /** Invalidates the live turn as `newInput` and starts the next one. */
  begin(): Turn;
  /** Invalidates the live turn without starting another. */
  invalidate(reason: TurnInvalidation): void;
}

/** A final caller utterance handed to the call flow as one turn. */
export interface SpeechTurn {
  readonly turn: Turn;
  /** The transcript. Untrusted and never logged. */
  readonly text: string;
  /**
   * The input mode when the speech arrived. Only speech that arrives in `conversation` mode may
   * be sent to the model.
   */
  readonly mode: InputMode;
  /**
   * Optional. True unless the caller certainly began this utterance after the flow last said that
   * speech starts afresh (`InputModes.speechStartsAfresh`), as call/certainly-after.ts judges it from
   * the signs of the caller's speech and from when the words came. Left out in every other case, and
   * on a call whose flow has not said so. Such words may have been meant for the part of the call
   * before, so the flow must not use them for the part it is in now. More than one utterance in a row
   * can be marked, though rarely (`InputModes.speechStartsAfresh`).
   */
  readonly begunBefore?: boolean;
}

/** A run of digits to collect before any key is read as a hotkey. */
export type DigitCollection =
  | {
      /**
       * A code of exactly `length` digits, complete on the last digit. `*` clears the entry. `#` is
       * not taken: it goes to the call flow's `key`, and the digits stay.
       */
      readonly mode: 'codeDigits';
      readonly length: number;
      /**
       * Clears a partial code when no digit has come for this long after its last digit. `#` is
       * no digit: it neither adds to the code nor starts this time again.
       */
      readonly idleClearMs?: number;
    }
  | {
      /**
       * A quantity, complete on `#`. `maxDigits` is the most digits a valid quantity has. A longer
       * entry is never cut short, because that would change the number the caller entered: it is
       * handed over whole, up to a fixed limit, and the call flow refuses it.
       */
      readonly mode: 'quantityDigits';
      readonly maxDigits: number;
    };

/** A completed entry. The digits are caller input: never logged. */
export interface CollectedDigits {
  readonly mode: 'codeDigits' | 'quantityDigits';
  /** The digits entered; may be empty for a quantity ended with `#` alone. */
  readonly digits: string;
}

/** One input mode is active at a time. */
export interface InputModes {
  mode(): InputMode;
  /** Switches to `menu` or `conversation`, dropping any partial entry. */
  setMode(mode: Extract<InputMode, 'menu' | 'conversation'>): void;
  /**
   * Switches to collecting digits. The entry takes every key, but for `#` in a code entry, which
   * goes to the call flow's `key`. A completed entry goes to the call flow's `digitsCollected`, and
   * the mode stays as it is until the flow changes it.
   */
  collect(collection: DigitCollection): void;
  /**
   * Optional. The flow says that speech starts afresh here: what the caller says from now on is
   * for another part of the call than before, as when the call reaches its basket. An utterance that
   * ends from now on is handed to the flow marked (`SpeechTurn.begunBefore`), unless it certainly
   * began after this call. After one that ended inside the window from now (the guard window, and 300
   * ms at least), the next one can be marked too. Once one has ended at the end of that window or
   * later, none after it is marked until the flow says this again. One dropped while speech
   * interpretation is paused counts here like any other. Nothing else changes: no mode, no entry, no
   * turn and no confirmation.
   */
  speechStartsAfresh?(): void;
}

/* ------------------------------------------------------------------------------------------ *
 * The call session and the call flow
 * ------------------------------------------------------------------------------------------ */

/**
 * The conversation on top of a session: the welcome, menus, questions and requests. The session
 * calls these one at a time, in order. A method must not throw; work that takes time (a model
 * request) is started here and acts later through its turn.
 */
export interface CallFlow {
  readonly prompts: SessionPrompts;
  /** The call is connected. Called once, by `CallSession.start`. */
  started(session: FlowSession): void;
  /** A key that neither the consent gate nor a digit entry took, `#` in a code entry included. */
  key(key: DtmfKey, session: FlowSession): void;
  /** A completed digit entry. */
  digitsCollected(entry: CollectedDigits, session: FlowSession): void;
  /**
   * Optional. A partial code entry was cleared because no digit came within its idle time
   * (`idleClearMs`) after the last one: nothing was handed over, and the entry starts again from
   * no digits. A `#` or a `*` is no digit: `#` goes to `key` and does not start the idle time again,
   * and `*` clears the entry itself. Not called for `*` (`digitsRestarted` is), for a change of mode
   * or collection, or when the call is over.
   */
  digitsCleared?(session: FlowSession): void;
  /**
   * Optional. The caller pressed star in a digit entry in progress, of a code or of a quantity: the
   * entry is empty and goes on, whether it held digits or not. The bare fact is all the flow gets,
   * not how many digits there were, and it is never logged. `callerActive` follows it, as for every
   * key that an entry took without being completed. Not called when the call is over.
   */
  digitsRestarted?(session: FlowSession): void;
  /**
   * A final caller utterance. Not called while speech interpretation is paused. The session has
   * already told the gate (`ConsentGate.heard`), so a pending confirmation is held by this turn:
   * the flow calls `session.gate.understood` with `turn.turn` once it has worked out what was
   * said, or at once when it takes up none of the words, as `ConsentGate.understood` says for each
   * flow; without that call the hold lasts as `ConsentGate.heard` says. Once the turn is no longer
   * current, it may call it whatever happened to the turn; the gate ignores that call.
   */
  speech(turn: SpeechTurn, session: FlowSession): void;
  /** The one fresh consent for a confirmation this flow opened. */
  consented(confirmation: Confirmation, session: FlowSession): void;
  /** A confirmation this flow opened ended without consent. */
  confirmationEnded(
    confirmation: Confirmation,
    reason: ConfirmationEndReason,
    session: FlowSession,
  ): void;
  /**
   * Optional. The consent gate consumed a key: what the gate did with it, and the confirmation as
   * it stood right afterwards, or null when the key ended it. The key itself is not given. When
   * the key also led to `consented` or `confirmationEnded`, that call comes first.
   *
   * This is a report, so that a flow can tell the caller what happened to a key, such as that an
   * early key was ignored. It is never consent: nothing is sent, withdrawn or cancelled because
   * of it. A `discarded` key with a readback in flight (`utteranceId` not null) came before the
   * gate armed; with none in flight the readback had been interrupted, unless the confirmation is
   * marked (`ConsentGate`): then no reading of it has been said since one rendered to no words,
   * and none was interrupted. A `cancelled` key is a 2, armed or not, and `confirmationEnded` came
   * first. A `held` key is a 1 that came while the call was still working out what the caller had
   * just said: nothing was sent, the confirmation is still pending and armed, and the next 1 can
   * consent.
   */
  gateKey?(result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSession): void;
  /**
   * Optional. What the gate did with a spoken answer to a pending confirmation, and the confirmation
   * as it stood right afterwards, or null when the answer ended it: the counterpart of `gateKey`.
   * When the answer also led to `consented` or `confirmationEnded`, that call comes first.
   *
   * This is a report, never consent: nothing is sent, withdrawn or cancelled because of it. Nothing
   * calls it yet, since no spoken answer is given to the gate.
   */
  gateAnswer?(
    result: PendingAnswerResult,
    pending: Confirmation | null,
    session: FlowSession,
  ): void;
  /**
   * Optional. The caller is active, in a way that reaches the flow through no other method, but for
   * a star that `digitsRestarted` was called for just before. The bare fact is all the flow gets: not
   * what was said or pressed, and not which of these it was:
   * - a partial prompt, whether or not speech interpretation is paused;
   * - a final prompt while speech interpretation is paused: its words are dropped;
   * - an `interrupt` message, paused or not, unless it reports what a key cut off: that key was
   *   handled as every key is, and the `interrupt` adds nothing to it;
   * - an `info` message whose own `name` is `clientSpeaking`, the platform's event about the
   *   caller's speech, paused or not. It counts whatever else it says: that speech began, that it
   *   ended, or neither;
   * - a key that a digit entry took and that did not complete it: a digit, or the star that clears
   *   the entry;
   * - a key on which the consent gate failed, which goes nowhere else.
   *
   * Called once for each, after the session has done everything else it does for that input, so one
   * utterance or one entry can give several calls. Not called for what the flow is given as `speech`,
   * `key`, `digitsCollected` or `gateKey`, nor for a key the gate consumed when the flow has no
   * `gateKey`, nor once the call is over. It is never consent, and it starts and invalidates no turn.
   */
  callerActive?(session: FlowSession): void;
  /**
   * Optional. The socket has just taken an utterance in full, whoever queued it: the flow, the
   * consent gate or the session itself. The flow is not told which. It is given the words as they
   * were sent, which every line of the flow got from the flow itself, so that it knows a line of
   * its own from any other; a stand-in for the session may leave them out. What it gives
   * back is called if the playback tracker's answer for that utterance becomes `finished`, so that
   * the flow can count from there. The fail-closed tracker, the default on a phone call, never gives
   * that answer; the event tracker does when the platform's events show it.
   *
   * `lineSent` itself is asked as a line's `render` is, from inside the speech queue and in the same
   * step as the rendering, so it only notes where the flow stands: it says nothing and takes no
   * step. What it gave back is called as the methods here are, one at a time and in order, at most
   * once for an utterance, and never once the call is over. It is not called for any other answer:
   * not for `interrupted`, and not for an utterance that was answered `interrupted` before. Nor is
   * it when many more utterances have been sent since, as the session keeps only the latest.
   *
   * This is a report of playback and nothing else, and it proves nothing: the tracker can take its
   * answer back shortly after, when what follows puts the end of the line in doubt, and the flow is
   * not told of that. It is never consent and no input of the caller: the gate takes its own answers
   * from the tracker, and nothing here opens, arms or consumes a confirmation.
   */
  lineSent?(words?: string): () => void;
  /** The call is over. Called once; nothing can be said any more. */
  ended(source: CallEndSource, session: FlowSession): void;
}

/**
 * One call: the relay socket's handler and everything the call flow works with.
 *
 * How inbound messages are routed. Where the caller is reported active, a flow that has a
 * `callerActive` is told that bare fact, and nothing of what was said or pressed:
 * - `dtmf`: a key is new caller input, so the live turn is invalidated first, whoever takes the
 *   key. Then the key goes to the consent gate; unless the gate answers `not-pending` or
 *   `released` the key is consumed, and a flow that has a `gateKey` is told what the gate did
 *   with it. Otherwise to a digit entry in progress; a key that does not complete the entry has the
 *   caller reported active, and for star, which clears the entry, a flow that has a
 *   `digitsRestarted` is told so first. Otherwise to the flow's `key`. A key on which the gate fails
 *   counts as consumed, and the caller is reported active.
 * - `prompt`: never consent. While speech interpretation is paused every prompt is dropped: its
 *   words go nowhere, the gate, the turns and the speech queue hear nothing of it, and the caller is
 *   reported active. Otherwise any prompt is reported to the gate as an interruption, which matters
 *   only while a confirmation is `reading`: a partial prompt with the signal `speaking`, a final
 *   prompt with `utteranceEnded`. A partial prompt holds nothing and starts no turn; the caller is
 *   reported active. A final prompt then starts a new turn, which invalidates the earlier one; the
 *   gate is told that the caller spoke in that turn (`heard`), which holds a pending confirmation;
 *   only then does the turn go to the flow's `speech`.
 * - `interrupt`: reported to the gate as an interruption with the signal `speaking`, paused or
 *   not, and invalidates the live turn. It holds nothing. The caller is reported active. One that
 *   reports what a key cut off (call/key-cut.ts) is about what was sent before that key alone. So the
 *   gate is told of it only when the last line it queued, a readback or any other, was sent before
 *   the key, or when it has none; no outcome sent after the key is said again for this, a turn begun
 *   after it goes on, and the caller is not reported active for it, since the key was handled as
 *   every key is.
 * - `info`: evidence for the playback tracker, and for what a key cut off (call/key-cut.ts). For one
 *   whose own `name` is `clientSpeaking` the caller is also reported active, paused or not.
 * - `observed`: evidence for the playback tracker only.
 * - A partial prompt, an `interrupt` that reports no key, and an `info` whose own `name` is
 *   `clientSpeaking` are each also a sign of the caller utterance that the next final prompt ends,
 *   paused or not. When the first of them came is kept, and whether it was that `info` with the value
 *   `on`, which alone reports that the caller began to speak. When the last final prompt came is kept
 *   too. From these it is judged whether an utterance began after the flow said that speech starts
 *   afresh (`InputModes.speechStartsAfresh`).
 * - `error`: recorded without values; unsent speech is queued again, and the consent gate reads its
 *   readback again itself when that was the text sent last; three in a row give the feed-loss
 *   notice.
 * Every inbound message is also shown to the playback tracker.
 */
export interface CallSession extends RelayCallHandler {
  /** The call's internal handle: the only identifier of the call the flow sees. */
  readonly handle: CallHandle;
  readonly turns: TurnSerialiser;
  readonly input: InputModes;
  readonly speech: FlowSpeechQueue;
  /**
   * What the flow sees of the playback tracker: the event shapes it recorded, and nothing else.
   * The tracker hears of inbound messages only through `onMessage`, which the flow's view of the
   * session (`FlowSession`) does not have, and of sends only from the speech queue. The one answer
   * that reaches a flow is `finished`, and it is told, not asked for (`CallFlow.lineSent`).
   */
  readonly playback: FlowPlaybackView;
  /**
   * What the flow sees of the consent gate: all but `key`, `heard` and `answered`. A key reaches the
   * gate only through `onMessage`, from the call's socket; the flow's view of the session has
   * neither. Only the session's routing of a final prompt calls `heard`.
   */
  readonly gate: FlowConsentGate;
  /** True once the call is over. */
  readonly ended: boolean;
  /** Starts the conversation: calls the flow's `started`. Once. */
  start(): void;
  /** True while speech interpretation is paused. */
  paused(): boolean;
  /**
   * Pauses or resumes speech interpretation. Pausing invalidates the live turn and ends a
   * pending confirmation as `paused`. While paused, every prompt is dropped, alerts are not
   * spoken, and speech is sent as not interruptible by the caller's voice.
   */
  setPaused(paused: boolean): void;
  /**
   * Ends the call deliberately: a pending confirmation ends as `callEnded` at once, and once the
   * speech already queued has been sent the platform's `end` message is sent. Idempotent. From
   * this call on, and after the call is over, `gate.begin` opens nothing and reads nothing back.
   */
  end(): void;
}

/**
 * What every call flow method is handed: the session without the relay's handler (`onMessage`,
 * `onClosed`) and without `start`. It is one frozen object, the same on every call; `ended` is
 * read when asked, and every other member is the session's own part or control.
 */
export type FlowSession = Omit<CallSession, 'onMessage' | 'onClosed' | 'start'>;

export interface CallSessionDeps {
  readonly call: AcceptedCall;
  readonly port: RelaySocketPort;
  readonly messages: Pick<RelayMessageCodec, 'outbound'>;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  /** Lines carry the call's handle and never a key, a transcript or spoken text. */
  readonly logger: AppLogger;
  readonly timing: Pick<TimingConfig, 'consentGuardMs' | 'alertQuietMs' | 'coalesceMs'>;
  readonly tracker: PlaybackTracker;
  readonly flow: CallFlow;
  /**
   * Judges a final transcript as the answer to a pending confirmation of this kind, by a closed list
   * and never by the language model. Left out, speech is never an answer. The session does not read
   * it yet, so with it too a spoken yes confirms nothing today.
   */
  readonly readAnswer?: (transcript: string, subject: ConfirmationSubject['kind']) => YesNoAnswer;
  /** Takes the call's two latencies. Left out, none is recorded. */
  readonly metrics?: MetricsRecorder;
}

/** Builds the session of one call. Nothing is said until `start`. */
export type CreateCallSession = (deps: CallSessionDeps) => CallSession;

export interface CallFlowDeps {
  /** The call's internal handle. */
  readonly call: CallHandle;
  readonly config: AppConfig;
  readonly logger: AppLogger;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly intents: IntentProvider;
}

/** Builds the call flow the configuration names for one call. */
export type CreateCallFlow = (deps: CallFlowDeps) => CallFlow;
