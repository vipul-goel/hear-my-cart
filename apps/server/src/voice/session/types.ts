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
 * - nothing is sent or withdrawn without a fresh answer to a readback that has finished playing: the
 *   key 1, or a clear spoken yes;
 * - a spoken yes counts only as a final transcript that a closed list in application code takes for
 *   a yes as a whole, only once that readback has finished and the guard window has passed, only when
 *   the caller certainly began to say it after the end of the question in that readback and the guard
 *   window after it, and only while the call has said nothing since that readback but "Please say yes
 *   or no."; the language model never decides it;
 * - no partial transcript, no other spoken words, no early key and no buffered key ever count as
 *   consent;
 * - a key 1 pressed after the caller spoke, before the call has worked out what was said, sends
 *   nothing, and neither does a yes said before the call has worked out what was said earlier;
 * - when it is not certain that a readback finished playing, the gate stays closed; when that comes
 *   into doubt only once the gate is armed, neither a key 1 nor a yes sends anything;
 * - a clear spoken no cancels at any time, as a key 2 does.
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

/**
 * Highest first: the priorities of everything that the call says but the reading of the bill, which
 * comes after all of them (`SpeechPriority`).
 */
export const SPEECH_PRIORITIES = ['safety', 'outcome', 'answer', 'alert'] as const;
/**
 * - `safety`: a safety or feed-loss notice;
 * - `outcome`: the outcome of a confirmed request;
 * - `answer`: a direct answer, a prompt, a menu or a readback. In pause mode, the correction of a
 *   value already said as well (`Utterance.corrects`);
 * - `alert`: an optional alert, or the correction of a value already said. Held while the caller
 *   speaks and for the quiet window after; not spoken in pause mode;
 * - `reading`: a line in which the call reads the bill aloud by itself. It comes after every other
 *   priority, and an interrupted outcome that waits to be said again goes first. It is held while the
 *   caller speaks and for the quiet window after, as an alert is. Pause mode does not hold it, and an
 *   alert that pause mode holds does not either. The queue never says it again itself, after an
 *   interruption or a platform error: the flow is told of both (`CallFlow.linesCut`). It is dropped
 *   once the call is being ended. The `speechSent` log line names it by this word.
 *
 * A yes counts only while the question is the last thing said. So the speech queue itself holds an
 * alert, a line of the reading and a correction, whatever its priority, while the consent gate has a
 * confirmation pending, whoever queued the line and whenever. So it does an answer or an outcome that is
 * marked as one that the call says by itself (`Utterance.byItself`), as the review total of a basket
 * marked ready is. It holds nothing else for that: no safety line, and no other outcome or answer. When
 * the gate cannot say whether it has one pending, a correction and a line marked so are said, and the
 * other two are held.
 */
export type SpeechPriority = (typeof SPEECH_PRIORITIES)[number] | 'reading';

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
   * True on a question that the call itself asks back, such as "Do you mean instant coffee?" or "How
   * many should remain?". While a confirmation waits and this is the last line the call has sent, a
   * clear yes that the caller certainly began after it was sent is taken as said to this question.
   * Then it goes to the flow as speech (`CallFlow.speech`), and the consent gate is never offered it.
   * A copy of the line, said again on request or after a platform error, is marked as it is. The
   * copy after an error is sent in the question's old place, ahead of every waiting line of its
   * priority, so that an answer or a reading of the readback that was queued since stays the last
   * thing said.
   *
   * A 1 after such a question is likely meant for it as well. The words that it answers hold a
   * pending confirmation from the moment they arrive (`ConsentGate.heard`), and a flow does not report
   * them as worked out. When a flow queues the line (`FlowSpeechQueue.say`) while a turn is current,
   * the session tells the gate so. The hold then stays also through a 1 that the gate discards, since
   * the line can wait behind a reading that still plays. And the hold can have ended while the flow
   * was still at the words, when the readback was read again in a silence: the confirmation is then
   * held by that turn again. So a 1 after the question sends nothing, and has the question of the
   * confirmation asked again (`GateKeyResult`, `held`).
   *
   * It can only ever keep a yes from the gate, and have a confirmation held that was not, or held
   * longer: with it or without it, no yes counts there once another line than the readback was the
   * last one said (`SpokenReply.questionLast`), and it never ends a hold, arms a confirmation or
   * consents. It changes nothing about when or whether the line is said.
   *
   * A function, where only the words show whether the line asks anything, as when it is worded long
   * after it was queued. The speech queue asks it once for each wording that gave words, right after it
   * and before the line goes, and the line counts as a question of the call's own if it gives true. One
   * that throws counts as none. Every copy of the line is asked anew. The gate is told nothing as such a
   * line is queued: what it asks is asked only while no confirmation waits.
   */
  readonly asksBack?: boolean | (() => boolean);
  /**
   * On a line that is not to be said again once what it told is over, such as "Your request was not
   * withdrawn.": whether it may still be said, as things stand now. Always true until the line has
   * been worded once, and false when that cannot be told. The conversation's view of the queue asks
   * it each time the line is rendered, and says how the request stands in its place when it gives
   * false (`dialog/controller/watched-session.ts`). The speech queue never asks it.
   */
  readonly stillTrue?: () => boolean;
  /**
   * On the line that tells of a verified request: the clock time at which the request was settled as
   * verified. The speech queue takes the `correction` latency from it once the socket has taken the
   * line (`metrics/types.ts`). It changes nothing about when or whether the line is said.
   */
  readonly verifiedAt?: number;
  /**
   * True on the correction of a value that the call has already said (`facts/record.ts`), at either of
   * its two priorities. The call says it by itself, so the speech queue holds it while a confirmation
   * is pending. At the `answer` priority this mark alone tells it from an answer that the caller asked
   * for, and it is sent after every such answer that waits. At `safety` and `outcome`, and on a line of
   * the consent gate, it does nothing: none of those is ever held. It can only have a line held or sent
   * later, and it is no consent.
   */
  readonly corrects?: boolean;
  /**
   * True on a line at the `answer` or the `outcome` priority that the call says by itself and that can
   * wait until a question has its answer: the review total of a basket that the cashier marked ready,
   * and the line that an edit withdrew it. The speech queue holds it while a confirmation is pending,
   * as it holds a correction. It is no correction: nothing that was said before is wrong for it.
   * With nothing pending it goes at its priority and in its place, as it would without this mark. Once
   * it had to wait, it goes after every answer, and before any alert, so that it follows what the call
   * says to the end of the question. At every other priority, and on a line of the consent gate, the
   * mark does nothing. A copy of the line after a platform error has it too; one that the caller asks
   * to hear again (`SpeechQueue.repeat`) is an answer, and has not. It can only have a line held or
   * sent later, and it is no consent.
   */
  readonly byItself?: boolean;
  /**
   * For every line that a confirmation can hold (`SpeechPriority`): called by the speech queue, as it
   * sends what it can, each time it passes this line over because a confirmation is pending, also when
   * the line had its words already. None of them was heard then. The line stays in the queue, and is
   * worded anew once the confirmation is over. What it was to tell may have been told by then, or the
   * bill may be back to what it was; `render` may give no words for that, and the queue drops the line
   * with no warning. Called for a copy of the line after a platform error too, and not for one that
   * `repeat` says again. It takes notes and no other step. One that throws is passed by.
   */
  readonly heldBack?: () => void;
  /**
   * True for a line that is queued in the place of one that was held back (`heldBack`), as when the
   * bill changed once more meanwhile. It may have nothing left to tell either: then it is dropped with
   * no warning, as that one would have been. It changes nothing about when the line is sent.
   */
  readonly heldBefore?: boolean;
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
 * oldest first within a priority. The queue never talks over the caller with an alert or a line of
 * the reading, keeps an outcome that was interrupted and says it again at the next pause in the
 * conversation before any of those, and queues unsent speech again after a platform error, a line of
 * the reading excepted. While a confirmation is pending it sends no alert, no line of the reading, no
 * correction of a value already said and no line marked as one that the call says by itself
 * (`SpeechPriority`), and such a line holds up nothing behind it.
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
 * whatever else the object holds, so nothing a flow hands over makes a line one of the gate's, or one
 * that leaves a readback the last thing said.
 */
export interface FlowSpeechQueue extends SpeechQueue {
  say(utterance: Utterance, options?: FlowSayOptions): UtteranceId;
  /**
   * Optional: without it, no question asked back is known to be the last thing said. Whether the last
   * line the call has sent is a question that the call itself has asked back (`Utterance.asksBack`).
   * It is read from the same record as `SpokenReply.questionLast`, and it is no consent.
   */
  readonly askedBackLast?: () => boolean;
  /**
   * Optional: without it such a line is not said. Queues a line at the `answer` priority that is said
   * beside the conversation and is no part of it, such as "One moment." while a question is worked
   * out, or the line that an earlier request was cancelled before the readback of a new one. It is
   * never the last answer that `repeat` says again, is not the reply that the reply latency
   * measures, and is not said again after a platform error. While speech is paused, or once the end
   * of the call was asked, it is not queued.
   */
  readonly sayAside?: (render: () => string) => UtteranceId;
  /**
   * Optional: without it no utterance is known to have gone unheard. True only when it is certain
   * that the caller's voice cut the utterance off before any of it was heard, and neither has a key
   * come nor an outcome or a safety line been sent since (`call/unheard.ts`). In any doubt, false. A
   * report of playback and nothing else: it is never consent and says nothing about a confirmation.
   */
  cutUnheard?(id: UtteranceId): boolean;
  /**
   * Optional: without it, every line that `waiting` counts may be one. Whether something waits that
   * the queue says before a line of the reading: a line of another priority, also in its coalescing
   * window, or an interrupted outcome that it keeps. An alert that pause mode holds is none, since the
   * reading does not wait for it. One that waits for a confirmation is: the reading waits for the same.
   */
  readonly aheadOfReading?: () => boolean;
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
   * Optional: only a tracker that is told of the parts of a line can have it. When this beginning of an
   * utterance's text had been played to its end, by the server's clock: the time at which that was
   * reported. Null whenever that is not known for certain: for an utterance whose answer is not
   * `finished`, or no longer; when nothing was reported at exactly that place of the text, as when one
   * part holds the beginning and more; when it is not certain which lines the parts belong to; and for
   * an empty beginning or one that the text does not begin with. It is never estimated.
   */
  playedUpTo?(id: UtteranceId, beginning: string): number | null;
  /**
   * Optional: only a tracker that is told how the speech goes on can have it. Whether this utterance is
   * certainly still to be heard, or being heard now. True only while the tracker has given no answer for
   * it, nor taken one back, and one of these holds:
   * - it waits for its sound with nothing in doubt: since it was sent nothing has come that leaves it
   *   open whether it was played or cut off, and no key came while it and the lines it waits with did;
   * - it belongs to the stretch of speech that is open now. Since that opened, no key has come, nothing
   *   that leaves a doubt, and no `agentSpeaking` off; what was reported as played in it fits the lines
   *   sent for it; and no key came while its lines waited for it to open.
   *
   * In any doubt it is false, and so it is for an utterance that the tracker was not told of. An
   * utterance whose words have all been reported is still being heard by this until its stretch closes.
   *
   * It is no answer: `answer` gives `unknown` for such an utterance all the same, and nothing that
   * arms the consent gate, or that a key or a silence does, goes by it. The gate asks it for a yes that
   * did not count, and only for which line the caller then hears and whether that is one more reading
   * for a doubt.
   */
  stillToBeHeard?(id: UtteranceId): boolean;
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
 * is `unknown` from then on, and the listeners are called again.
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

export const SPEECH_STARTS = ['after', 'early', 'unknown'] as const;
/**
 * When the caller began an utterance, held against a moment of the call. It is judged from the signs
 * of speech that the platform gave and from when the words came, by one of two rules
 * (`call/certainly-after.ts`): one for the first words after speech starts afresh
 * (`InputModes.speechStartsAfresh`), and one for a yes to a question.
 * - `after`: certainly after the moment, as long as the platform keeps to the times that the rule
 *   relies on. It promises none of them.
 * - `early`: the first sign of it came before the moment, or so soon after it that the speech may be
 *   from before.
 * - `unknown`: neither can be told. A yes is `after` once its words come so late that those of one
 *   begun before the moment would have arrived. For the first words after speech starts afresh that
 *   alone is never enough, however late they come.
 */
export type SpeechStart = (typeof SPEECH_STARTS)[number];

/**
 * One final transcript as the consent gate is given it: what it is as an answer, and what the call
 * knows of when it was said, never its words. The call session alone builds one.
 */
export interface SpokenReply {
  /**
   * The turn the call session began for the transcript. It tells a hold by an earlier turn from one
   * by this reply.
   */
  readonly turn: Turn;
  readonly answer: YesNoAnswer;
  /**
   * When the caller began the utterance, by the rule for a yes, against this moment, a time of the
   * call's clock. The gate names the moment: the end of the question of the reading that armed the
   * confirmation, or of the whole reading, and the guard window after it. Only `after` lets a yes
   * count.
   */
  readonly began: (moment: number) => SpeechStart;
  /**
   * Whether this reading is still the last thing the call has said, so that the words can only be an
   * answer to it. True only when the call has sent no other line since that reading, whoever queued
   * it, but for the line that asks for a yes or a no to that same reading (`GateSpeech.sayFor`). A
   * line that waits and has not been sent does not count. In any doubt, false.
   */
  readonly questionLast: (reading: UtteranceId) => boolean;
}

/** What the gate tells of a confirmation as a reading of it is rendered. */
export interface ReadingContext {
  /**
   * Whether the playback tracker has given any answer but `unknown` for a reading of this
   * confirmation. Until it has, nothing shows that it ever will on this call, and then neither a 1
   * nor a yes could count, whatever the caller does. The tracker is asked at this call, and an answer
   * that it gave once is not forgotten. It is a report, and no part of what a consent has to meet.
   */
  readonly playbackKnown: () => boolean;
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
   * Renders the readback. It ends with its question, which a yes, a no, 1 and 2 answer, and one
   * sentence on how to answer it. What follows the question holds no question mark: the gate takes
   * the last one of the reading for the end of the question, which a yes must have begun after
   * (`ConsentGate.answered`). A reading without one has no question of its own there, and a yes must
   * have begun after the whole of it. Rendered again for every replay, when the speech queue sends it,
   * with what the gate can tell then. A reading that renders to no words (anything but a string that
   * is not empty) is never sent, and the gate treats it as no reading (`ConsentGate`).
   */
  readonly readback: (reading: ReadingContext) => string;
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
   * is `reading` again whenever the readback is read again: for a key (`repeating`, `reprompted` or
   * `held`), for a yes that did not count, for words that the call flow reports so
   * (`ConsentGate.understood`), or in a silence of the call. When the tracker takes back that the
   * readback finished, it stays `armed` until such a key, a yes or a silence comes, and neither a 1
   * nor a yes can consent on it.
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
  /**
   * Present, and true, only while the gate has given up on a confirmation that still waits: it has
   * said that it still cannot tell whether the question was heard, reads nothing more of its own
   * accord, and no yes can count until a reading has been heard to its end
   * (`MAX_UNCERTAIN_READINGS`). Left out in every other case, and in what is reported of a
   * confirmation that was consented to or that ended.
   */
  readonly gaveUp?: true;
}

/** After this many interrupted readbacks of one confirmation the gate stops replaying. */
export const MAX_INTERRUPTED_READBACKS = 3;

/**
 * How many times in a row the gate reads a confirmation again because it cannot be told whether the
 * reading before finished, when a yes came or nobody spoke. After that it says so, and reads no more
 * of its own accord. A key that has the readback read again for that reason is not counted. A yes that
 * found the question cut off is counted as well, but only while the tracker has answered nothing but
 * `unknown` for every reading of the confirmation: for all that is known then, no reading can count on
 * this call, and the caller has to hear so at some time. Until the gate has given up, neither kind of
 * yes is counted while the tracker is certain that the question is still to be heard or being heard
 * (`PlaybackTracker.stillToBeHeard`): the reading in flight or, when none is, any reading of the
 * confirmation. Then it came too early, and the caller only has to let the question finish.
 */
export const MAX_UNCERTAIN_READINGS = 2;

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
 * - `cancelled`: the caller said a clear no, pressed 2, or opened the keypad menu after the replays
 *   stopped;
 * - `expired`: its time ran out;
 * - `paused`: the caller paused speech interpretation;
 * - `replaced`: another confirmation was opened;
 * - `targetChanged`: the target's version is no longer the one that was read back;
 * - `callEnded`, `laneReset`: the call or the lane's basket is gone.
 * A clear no is the only speech that is itself a reason. A change asked for in speech replaces a
 * confirmation once it has become a draft of its own.
 */
export type ConfirmationEndReason = (typeof CONFIRMATION_END_REASONS)[number];

/**
 * The reasons something other than the gate itself can give: every reason but `expired`, which
 * only the gate's own clock decides. The gate gives `cancelled` itself for a 2 and for a clear no; a
 * call flow gives it when the caller opens the keypad menu after the replays stopped.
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
 * moment the caller has said something until the call has worked out what it was, and after a
 * question that the call has asked back about it (`ConsentGate.heard`).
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
 *   the answer to every digit other than 2 and 7, and to `#` unless the replays have stopped. It is
 *   the answer as well, whatever the tracker answers, to every key except `*` and 2 after a `held` 1,
 *   7 and `#` included, until the speech queue has rendered the reading that the held 1 brought: such
 *   a key changes nothing at all, and no line is said for it, since the question is on its way.
 * - `reprompted`: the key did nothing and never counts later, and because it is not certain that the
 *   readback finished, the caller is told that nothing was sent, or withdrawn, and the readback is
 *   read again at once. This is the answer to every key except `*` and 2, 1, 7 and `#` included, in
 *   two cases: before arming, while the tracker's answer for the readback in flight is `unknown`,
 *   but for a key after a `held` 1 that is `discarded` as above; and once the gate had armed, when
 *   its answer for the readback that armed it is no longer `finished`, whatever it is instead. In
 *   the second case the confirmation is `reading` again, also when the target's version had changed
 *   before the key. It is also the answer to such a key with no readback in flight once the gate
 *   has given up reading of its own accord (`MAX_UNCERTAIN_READINGS`), since no replay comes then:
 *   but once the replays have stopped `#` is released and 7 repeats, as ever, and 7 repeats while
 *   the confirmation is marked. Not an interruption.
 * - `ignored`: armed, and the key is not 1, 2, 7 or `*`. Nothing happens; it is not read as a
 *   hotkey.
 * - `consented`: armed and 1: the one consent. `consented` was reported to the effects once. The
 *   tracker's answer was still `finished` as the last thing the gate asked before it.
 * - `stale`: armed and 1, but the target's version changed: nothing sent, ended `targetChanged`.
 * - `held`: armed and 1, with the finish still standing, but the confirmation is held: nothing is
 *   sent or withdrawn. The caller is told so (`SessionPrompts.answerNotCounted`) and hears the
 *   question again at once, as after a yes that did not count. The confirmation stays pending, is
 *   `reading` again and is no longer held, so only an answer after that new reading can count. Not
 *   an interruption.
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
  'not-last-said',
  'stale',
] as const;
/**
 * What the gate did with a spoken answer. Fixed words, so a log line may hold one.
 *
 * - `not-pending`: no confirmation is pending, or its time is up; the answer is not the gate's.
 * - `unclear`: neither a clear yes nor a clear no. Nothing changed in the gate.
 * - `cancelled`: a clear no, in whatever state. The confirmation ended `cancelled`.
 * - `consented`: a clear yes that counted: the one consent.
 *
 * The others are a clear yes that did not count, so nothing was sent or withdrawn. For each but
 * `stale` the confirmation stays pending and is `reading`, and the caller is told so and hears the
 * question again at once, or, at the limit of such readings, why nothing can come of an answer
 * (`ConsentGate.answered`):
 * - `not-armed`: the gate had not armed. When the yes came over the readback, or in the guard window
 *   after it, the caller hears that it may have come too early (`SessionPrompts.answerTooEarly`), as
 *   for `began-early` and `start-unknown`. So it is too where the tracker answers `unknown` for the
 *   readback and is certain that it is still to be heard or being heard
 *   (`PlaybackTracker.stillToBeHeard`), unless the gate has given up.
 * - `uncertain`: the tracker cannot tell whether the readback finished, nor that it still plays. Either
 *   the gate had not armed, or it had and the tracker has taken the finish back since. Once the gate
 *   has given up it is the answer also while the readback certainly still plays.
 * - `began-early`: the gate is armed, but the first sign of the yes came before the moment that it must
 *   have begun after (`ConsentGate.answered`), or so soon after it that the speech may be from before.
 * - `start-unknown`: the gate is armed, but the yes came so soon after that moment, or so soon after
 *   other words, that it may have been begun before.
 * - `held`: the gate is armed, but an earlier utterance is not worked out yet, so the yes must not
 *   confirm the older draft.
 * - `not-last-said`: the gate is armed, but the call has said something else since the readback, so
 *   the yes may be about that.
 * - `stale`: the target's version changed. The confirmation ended `targetChanged`. It is the answer as
 *   well when the confirmation ended for any other reason while its target was being read, or while the
 *   tracker was asked about a readback that had not finished.
 *
 * For an armed gate the first of these that holds is given, in this order: `uncertain`, `held`,
 * `began-early` or `start-unknown`, `not-last-said`, `stale`. It is armed here as well for a yes that
 * is still about a reading lost to an unfinished prompt (`ConsentGate.answered`).
 */
export type GateAnswerResult = (typeof GATE_ANSWER_RESULTS)[number];

/** Why a clear yes did not count. */
export const UNCOUNTED_YES_REASONS = [
  'not-armed',
  'uncertain',
  'began-early',
  'start-unknown',
  'held',
  'not-last-said',
  'stale',
] as const satisfies readonly GateAnswerResult[];
export type UncountedYesReason = (typeof UNCOUNTED_YES_REASONS)[number];

/** What the gate did with an answer to a pending confirmation: every result but `not-pending`. */
export type PendingAnswerResult = Exclude<GateAnswerResult, 'not-pending'>;

/** The lines the session itself speaks. The call flow supplies the wording from its templates. */
export interface SessionPrompts {
  /**
   * It cannot be told whether the readback finished playing, so nothing was sent, or the request was
   * not withdrawn, as the subject has it. Said before the readback is read again.
   */
  consentUncertain(subject: ConfirmationSubject['kind']): string;
  /**
   * A clear yes did not count, for any reason but that one and the next, or a 1 did not because words
   * of the caller or a question back were open (`held`): nothing was sent yet, or nothing was
   * withdrawn yet, as the subject has it. Said before the readback is read again.
   */
  answerNotCounted(subject: ConfirmationSubject['kind']): string;
  /**
   * A clear yes did not count since it may have come too early: it began too early or it is not known
   * when it began (`began-early`, `start-unknown`), or it cut the readback off, or came while that
   * was still being said or in the guard window after it (`not-armed`). It says so, and that nothing
   * was sent or withdrawn, as the subject has it. Said in place of `answerNotCounted`, and as that
   * line in everything but its words.
   */
  answerTooEarly(subject: ConfirmationSubject['kind']): string;
  /**
   * Optional: without it nothing is said there. Asks for a yes or a no, once the caller has been
   * silent for a while after the question. It is about the question just heard, so it says nothing
   * of what the question is.
   */
  yesOrNo?(): string;
  /**
   * Optional: without it nothing is said there. The readback was read again as often as the gate does
   * so (`MAX_UNCERTAIN_READINGS`), and it still cannot be told whether the caller heard the question
   * to its end: so the request cannot be sent, or cannot be withdrawn. It names no key, since a 1
   * could not count either.
   */
  stillUncertain?(subject: ConfirmationSubject['kind']): string;
  /**
   * The readback was interrupted for the third time: nothing was sent, or the request was not
   * withdrawn, as the subject has it; 7 reads it again, 2 cancels the request or keeps it, and the
   * keypad menu is available, on a flow that has one. While factual replies are withheld, the offer
   * for 7 is to try again. That is so for a draft; an offer to withdraw keeps its words. A flow that
   * takes a spoken repeat and a spoken no may say those words before the keys, as the conversation
   * flow does while speech is not paused.
   */
  readbackStopped(subject: ConfirmationSubject['kind']): string;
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

export const READ_AGAIN_REASONS = ['unclear', 'answered', 'asked', 'repeat'] as const;
/**
 * Why what the caller said has the question of the pending confirmation read again
 * (`ConsentGate.understood`).
 * - `unclear`: the words asked for nothing the call can take up. It is read at once, in every state,
 *   but not once the gate reads no more of its own accord (`MAX_UNCERTAIN_READINGS`).
 * - `answered`: the words were understood, and the call has given its answer to them, a refusal among
 *   them, while the confirmation went on waiting. It is read as for `unclear`: at once, in every
 *   state, but not once the gate reads no more of its own accord. It is no failure of the caller's.
 * - `asked`: the caller asked for the question in another form, which its next reading has. It is
 *   read at once, in every state.
 * - `repeat`: the caller asked to hear it again. The gate does what it does for a 7. Where a 7 does
 *   nothing, an interrupted readback waits to be read again, and that reading comes without this.
 */
export type ReadAgainReason = (typeof READ_AGAIN_REASONS)[number];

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
 * it closed. While armed, 1 or a clear spoken yes consents once and 7 repeats. 2 or a clear spoken
 * no cancels at any time while a confirmation is pending, before it armed too. While the call works
 * out what the caller has just said, the confirmation is held: a 1 sends nothing, and neither does a
 * later yes (`heard`). Each has the question asked again, and only an answer after that can count. A
 * 1 and a yes reach the consent on one path; a yes has to meet more before it (`answered`).
 *
 * The tracker can take `finished` back once the confirmation is armed. The gate asks it again at
 * every key except `*` and 2, at every yes, and once more right before the consent. With any other
 * answer then, nothing is sent, the caller is told so, and the readback is read again (`reprompted`,
 * `uncertain`); only that reading can arm the confirmation again. Until a key or a yes comes, or the
 * call has been silent for a while, nothing is said, and it stays `armed`.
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
   * Offers a spoken answer to the gate: one final transcript, already judged. Only the call session
   * may call it, for a final prompt from the call's socket.
   *
   * With nothing pending, or once its time is up, nothing happens (`not-pending`). A clear no ends
   * the confirmation as `cancelled` in every state, whatever the tracker answers, whoever holds it
   * and whenever the caller began. What is neither a yes nor a no changes nothing (`unclear`).
   *
   * A clear yes consents only if all of these hold: the confirmation is armed; the tracker still
   * answers `finished` for its readback; no turn but the reply's own holds it; the caller certainly
   * began after the moment below (`SpokenReply.began`); and the readback is the last thing the call
   * has said (`SpokenReply.questionLast`). Then it takes the path of a 1: the target's version is
   * still the one that was read back, the time is not up, and the tracker's answer is still
   * `finished` as the last thing the gate asks before the consent. That the readback is the last
   * thing said is asked again there too.
   *
   * That moment is the end of the readback's question and the guard window after it, when the tracker
   * knows when the question had been played (`PlaybackTracker.playedUpTo`). In any doubt it is the end
   * of the whole readback and the guard window, which is when the confirmation arms, and it is never
   * later. Each reading has its own. Only a yes is judged by it: a 1 counts from the arming on.
   *
   * In one case a yes finds the confirmation armed that nothing else would. An unfinished prompt can
   * come in the guard window of a readback that has finished. It costs the confirmation that reading,
   * as every interruption does (`interrupted`), but it is mostly the beginning of the answer. So a yes
   * that comes once that window is over, and before anything more was said or queued for the
   * confirmation, is held against that reading by all of the above, as if the prompt had not come. When
   * it consents, the question is not read again. This is not so when the caller has pressed 1 or 7 since
   * the prompt, when the platform has reported a real interruption since, or when the readbacks have
   * stopped with that prompt (`MAX_INTERRUPTED_READBACKS`).
   *
   * Any other yes sends nothing, then or later (`GateAnswerResult`). `stale` ends the confirmation.
   * For every other, the caller hears at once why nothing happened and then the question again, as a
   * new reading, in every state of the confirmation, and only an answer after that reading can count.
   * It is no interrupted readback: the count, the target version and the expiry stay, and a hold
   * ends. When it cannot be told whether the reading before finished, that is done at most
   * `MAX_UNCERTAIN_READINGS` times in a row, silences of the call included, and so are the yeses that
   * found the question cut off on a call whose tracker has told nothing of any reading; a yes after
   * that gets the line that says so (`SessionPrompts.stillUncertain`) and no reading, until a reading
   * is known to have finished or the confirmation ends. Before that, a yes that came while the
   * tracker was certain that the reading in flight still plays, or any reading when none is in flight
   * (`PlaybackTracker.stillToBeHeard`), is none of these, however many there are.
   */
  answered(reply: SpokenReply): GateAnswerResult;
  /**
   * The caller said something, and the call has the words: a final caller utterance, given as
   * the turn the call session began for it. The session calls this for each final prompt it
   * hands to the call flow, before the flow's `speech`, and never while speech interpretation is
   * paused. A clear yes or no to the pending confirmation is not among them: the session gives it to
   * `answered` alone. A partial prompt or an `interrupt` message is not given: until the utterance is
   * complete the call does not have the words.
   *
   * A confirmation pending now (`reading` or `armed`) is held by this turn; a later call makes its
   * turn the holding one. With nothing pending this does nothing, and a confirmation opened
   * afterwards starts with no hold. While a confirmation is held, 1 sends nothing: armed, it is
   * answered `held`, and the caller is told that nothing was sent, or withdrawn, and hears the
   * readback again; not yet armed, or armed by a readback of which the tracker no longer answers
   * `finished`, it gets the answer it would get anyway (`discarded` or `reprompted`). A yes said in a
   * later turn sends nothing either.
   *
   * The hold ends when the flow calls `understood` with the holding turn while that turn is still
   * current; when the readback is read again for a key (`repeating`, `reprompted` or `held`), for a
   * yes that did not count or in a silence of the call; at a 1 that is `discarded`, unless the flow
   * has asked something back since the hold was set (`Utterance.asksBack`), or that 1 comes before
   * the reading that a `held` 1 brought was sent (`GateKeyResult`); and when the confirmation ends,
   * for any reason. The replay after an interruption does not end it, and no call of `interrupted`
   * does. Words whose turn ended
   * before they were worked out, as at a key, are never reported: so a silence that finds an armed
   * confirmation still held has the readback read again, in place of the line that asks for a yes or
   * a no.
   *
   * A hold that a reading in a silence ended while the flow was still working out the words of the
   * turn comes back when the flow then answers them with a question of its own to the caller: as that
   * line is queued, the session has a confirmation that nothing holds held by the current turn, with
   * all that is said here of a hold that the flow has asked something back for. That only ever adds a
   * hold, and such a hold has nothing read as the flow ends it (`understood` with a reason).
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
   *   it did not report names 1 for a confirmation waiting for its answer, also when the line is an
   *   earlier answer said again for that turn, except the menu's keys said in answer to speech
   *   heard in menu mode while the call is in the context of a confirmation, which name that
   *   context's keys, 1 among them, in any state, also when said again. While a confirmation is
   *   pending, most words are reported with a reason. With `answered`: a turn that counts as worked
   *   out by the above, that the resolver answered, and after which the confirmation that waited
   *   before it still waits: an answer about the bill, a refusal of something understood, a refused
   *   change or the line that a request is already open, the request's status with no new offer, a
   *   watch and its end, an alert setting, and help, by its closed list or as the resolver reads
   *   it. One such turn is reported without a reason: a change refused because the checkout is
   *   closed or the call is not connected to one, since what waits could not be sent then either.
   *   Whatever failed, with `unclear`: words that asked for nothing the call can take up, those
   *   that get the recovery line among them; with `asked`: a caller who asks which keys there are,
   *   by its closed list; and with `repeat`: a repeat, by that list or as the resolver reads it.
   * - The probe flow reports its one question once the language service has answered or failed,
   *   before the fixed line that follows, and at once a turn whose words it does not take up.
   * A flow may call this for a turn that is no longer current, whatever happened to the turn; the
   * gate ignores it.
   *
   * When the pending confirmation is held by this turn and the turn is still current, the hold
   * ends. Anything else does nothing and never throws: an older turn, a turn that is no longer
   * current, any turn while nothing is held, or a value that is not a turn at all.
   *
   * With a reason (`ReadAgainReason`), the question of the confirmation is then read again as well, as
   * a new reading after the flow's own answer. That arms, ends and consents nothing: an armed
   * confirmation is `reading` again from then on, so only an answer after the new reading can count.
   * It is no interrupted readback, so the count, the target version and the expiry stay. As it needs
   * the hold that the words set when they arrived (`heard`), words of the caller have the question
   * read again once at most, and nothing but words of the caller does: a flow cannot have it read of
   * its own accord, and a hold that came back with a question back of the flow has nothing read as it
   * ends. A reason that is none of these is passed by.
   */
  understood(turn: Turn, then?: ReadAgainReason): void;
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
   * caller is told that nothing was sent, or withdrawn; while the confirmation is marked it is read
   * again at that limit too. So one caller utterance that the platform reports as an `interrupt`
   * and, when it is complete, as a final prompt is one interrupted readback when that final prompt
   * arrives within the hold limit (the wait that follows `speaking`) and nothing was read in
   * between. Until that wait ends the gate reads nothing of its own accord; only a 7 pressed after
   * the readbacks have stopped or while the confirmation is marked, or a new confirmation, reads
   * sooner. The wait ends as described above even if the utterance has not ended. When it has then
   * read the readback again, the next signal the gate is given for that utterance cuts into that
   * reading, and counts as another interrupted readback unless that reading has armed the
   * confirmation by then or the confirmation is still marked; the wait that follows is the one
   * that signal sets.
   *
   * A confirmation that is `armed` stays armed. The gate treats a tracker answer of `interrupted`
   * for the readback in flight as a `speaking` signal; for the readback that armed a confirmation,
   * it finds that answer at a key (`reprompted`) or a yes (`uncertain`). No signal consents, ends a
   * confirmation or makes the gate arm: arming needs the tracker's `finished` for the readback in
   * flight and the guard window after it. Once the gate has given up reading of its own accord
   * (`MAX_UNCERTAIN_READINGS`), nothing is read when the wait ends.
   *
   * The session tells the gate of an unfinished prompt in a way of its own, which a flow does not
   * have. It does all that is said above for `speaking`. When it comes in the guard window of a
   * readback that has finished, the gate also remembers that reading for a yes (`answered`). A call of
   * this method never has it remember one, and ends what it remembers: with `speaking` always, and with
   * `utteranceEnded` until that guard window is over.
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
 * `onMessage` either, so a key reaches the gate only from the call's socket, through the session's
 * own routing. Nor has it `heard`: only the session tells the gate that the caller spoke, from the
 * final prompts the socket delivers. The flow lifts a hold with `understood`. It can have a
 * confirmation held in one way alone: by a question back that it queues while a turn is current
 * (`Utterance.asksBack`), which holds one that nothing holds, or keeps the hold that stands through a
 * 1 that the gate discards, and no more. Nor has it `answered`,
 * so no flow can hand the gate a spoken answer: a yes and a no reach the gate only from the socket
 * too.
 */
export type FlowConsentGate = Omit<ConsentGate, 'key' | 'heard' | 'answered'>;

/**
 * What a call flow sees of the playback tracker, inside its view of the session: the shapes it
 * recorded. The tracker hears of an inbound message only from the call's socket, and of a sent
 * utterance only from the speech queue once the socket accepted it. The flow cannot ask it for an
 * answer: that an utterance has finished is told to a flow that takes it (`CallFlow.lineSent`), and
 * so is that it was cut off (`CallFlow.linesCut`).
 */
export type FlowPlaybackView = Pick<PlaybackTracker, 'observedShapes'>;

/** The speech queue as the consent gate has it. */
export interface GateSpeech extends Pick<SpeechQueue, 'say' | 'cancel'> {
  /**
   * Optional: without it the line is not said. Queues the line that asks for a yes or a no to this
   * reading. It is the one line that leaves that reading the last thing the call has said
   * (`SpokenReply.questionLast`), and only the gate can say it: no flow is given this.
   */
  readonly sayFor?: (reading: UtteranceId, utterance: Utterance) => UtteranceId;
}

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
  readonly speech: GateSpeech;
  readonly prompts: Omit<SessionPrompts, 'feedLoss'>;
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
   * the signs of the caller's speech and from when the words of this utterance and of the one before
   * it came. Left out in every other case, and on a call whose flow has not said so. Such words may
   * have been meant for the part of the call before, so the flow must not use them for the part it is
   * in now. More than one utterance in a row can be marked (`InputModes.speechStartsAfresh`).
   */
  readonly begunBefore?: boolean;
  /**
   * Optional. Given only when the last line the call had sent, as the words came, is a question of the
   * call's own (`Utterance.asksBack`): whether the caller certainly began this utterance after that line
   * was sent, by the rule of `call/certainly-after.ts`. False in every doubt. A flow that asks several
   * questions can tell by it whether a yes is meant for that one, or may have been begun for the one
   * before it. It is no consent, and the consent gate is not told of it.
   */
  readonly begunAfterQuestion?: boolean;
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
   * began after this call. That is certain in two cases only (call/certainly-after.ts, which has the
   * times). Either the platform reported its start in time and not soon after the words of another,
   * and its own words came so late that no words from before this call could still be on their way.
   * Or the words of another came so long after this call that they were certainly spoken after it.
   * After such words none is marked until the flow says this again; until then every one whose start
   * is not known is, however late it comes. One dropped while speech interpretation is paused counts
   * here like any other, and a final prompt without a word is none. Both cases rely on times that the
   * platform does not promise; they are named there. Nothing else changes: no mode, no entry, no turn
   * and no confirmation.
   */
  speechStartsAfresh?(): void;
  /**
   * Optional: without it, nothing is known of it. Whether the caller is speaking now, as the
   * platform's event about the caller's speech last said (`clientSpeaking` with `on`), with no other
   * such event and no final prompt since. A partial prompt changes nothing here, and pause mode does
   * not either. An event that the platform never sends leaves it true, so whoever waits for the
   * caller to be done waits for a limited time only (`SPEAKING_AT_MOST_MS`).
   */
  callerSpeaking?(): boolean;
}

/**
 * How long the caller is taken to go on speaking after the last sign of it, in milliseconds, while the
 * platform reports that they speak: its report that they have stopped can be lost. The reading of the
 * bill waits for no longer than this, and neither does the speech queue with an alert or an outcome that
 * was cut off. Each counts from the last sign, so that the waits run together and do not add up.
 */
export const SPEAKING_AT_MOST_MS = 10_000;

/* ------------------------------------------------------------------------------------------ *
 * The call session and the call flow
 * ------------------------------------------------------------------------------------------ */

/**
 * What cut lines of the call off, as far as the session knows (`LinesCut`):
 * - `playback`: the playback tracker's answer for the line became `interrupted`, whether the voice or
 *   a key cut it off;
 * - `voice`: an `interrupt` that can be about anything that was still to be heard, as one for the
 *   caller's voice is;
 * - `key`: an `interrupt` that reports what a key cut off (call/key-cut.ts);
 * - `refused`: the platform reported an error, which is taken to be about the line that was sent last,
 *   asides left out. The speech queue may say that line again itself (`CallSpeechQueue.platformError`).
 */
export const LINES_CUT_BY = ['playback', 'voice', 'key', 'refused'] as const;
export type LinesCutBy = (typeof LINES_CUT_BY)[number];

/** Lines of the call that were cut off or refused, for `CallFlow.linesCut`. */
export interface LinesCut {
  readonly by: LinesCutBy;
  /**
   * The lines, oldest first and never none, each named by what `CallFlow.lineSent` gave back for it.
   * For `voice` it is every line that was still to be heard as far as the session knows: every line
   * whose end was not reported, however long ago it was sent, among the lines that the session keeps
   * (`lineSent`). So on a call whose tracker reports no end it names lines that were over long before.
   * For `key` it is those of them that were sent before the key.
   */
  readonly lines: readonly (() => void)[];
}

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
   * A final caller utterance. Not called while speech interpretation is paused, nor for a clear yes
   * or no to a pending confirmation, whose words stay with the session (`gateAnswer`). A yes to a
   * question that the flow itself has asked back is no such answer, and comes here
   * (`Utterance.asksBack`). The session has already told the gate (`ConsentGate.heard`), so a pending
   * confirmation is held by this turn: the flow calls `session.gate.understood` with `turn.turn` once
   * it has worked out what was said, or at once when it takes up none of the words, as
   * `ConsentGate.understood` says for each flow; without that call the hold lasts as
   * `ConsentGate.heard` says. Once the turn is no longer current, it may call it whatever happened to
   * the turn; the gate ignores that call.
   */
  speech(turn: SpeechTurn, session: FlowSession): void;
  /**
   * The one fresh consent for a confirmation this flow opened. A flow that learns only later what the
   * consent led to, as from a register that has yet to answer, calls `answerToCome` before it returns,
   * and calls what that gives back once it has queued what it says to the answer. Until then, and for
   * a few seconds at most, the speech queue goes on holding what it holds for a pending confirmation,
   * so that the caller hears first what became of their answer. It changes nothing else: the gate has
   * nothing pending meanwhile. The session always gives it; a stand-in for it may leave it out.
   */
  consented(
    confirmation: Confirmation,
    session: FlowSession,
    answerToCome?: () => () => void,
  ): void;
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
   * just said, or after a question that it had asked back: nothing was sent, and the confirmation is
   * still pending and `reading` again. The gate itself has the caller told so and reads the question
   * again, so the flow says nothing for it; that reading is worded after this report. Another key can
   * come before the reading has been sent: unless it is a 2 or a star, it is `discarded`, with that
   * same readback in flight (`utteranceId`), and nothing is said for it either.
   */
  gateKey?(result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSession): void;
  /**
   * Optional. The caller answered a pending confirmation with a clear yes or no: what the gate did
   * with it, and the confirmation as it stood right afterwards, or null when the answer ended it. It
   * is the counterpart of `gateKey`, and comes in place of `speech` for that utterance, whose words
   * are not given. When the answer also led to `consented` or `confirmationEnded`, that call comes
   * first. An unclear answer comes as `speech`, as all other words do, and not here.
   *
   * This is a report, never consent: nothing is sent, withdrawn or cancelled because of it. The gate
   * itself has the caller told when a yes did not count, and reads the question again; that reading
   * is worded after this report.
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
   * - a key, or a spoken yes or no, on which the consent gate failed, which goes nowhere else.
   *
   * Called once for each, after the session has done everything else it does for that input, so one
   * utterance or one entry can give several calls. Not called for what the flow is given as `speech`,
   * `key`, `digitsCollected`, `gateKey` or `gateAnswer`, nor for a key or an answer the gate consumed
   * when the flow has no `gateKey` or `gateAnswer`, nor once the call is over. It is never consent,
   * and it starts and invalidates no turn.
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
  /**
   * Optional. Lines that the call has sent were cut off, or refused by the platform: which ones, and
   * by what (`LinesCut`). Only a line that `lineSent` was asked about can be named, and none that was
   * reported as finished. It comes after the session has done everything else it does for the same
   * message, `callerActive` excepted, which follows it, and it is called as the methods here are, one
   * at a time and in order, never once the call is over.
   *
   * A tracker that answers `interrupted` for a line does so as the very `interrupt` that cut it off
   * comes in: the line is then named for `playback` alone, and not again for `voice` or `key`. On a
   * call whose tracker gives no answer a line can be named more than once, and so can the line that
   * was sent last when platform errors come in a row. Not told of: a line that was cut off without
   * any message of the platform, since the session does not know of it.
   *
   * This is a report and nothing else, as `lineSent` is: what is cut off, what is said again and what
   * the consent gate makes of it are the same with it and without it.
   */
  linesCut?(cut: LinesCut, session: FlowSession): void;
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
 * - `prompt`: while speech interpretation is paused every prompt is dropped: its words go nowhere,
 *   the gate, the turns and the speech queue hear nothing of it, and the caller is reported active.
 *   Otherwise a partial prompt is reported to the gate as one, which takes it as an interruption with
 *   the signal `speaking`. That matters only while a confirmation is `reading`. In the guard window of
 *   a readback that has finished it loses that readback too, and the gate remembers it for a yes alone
 *   (`ConsentGate.answered`). It is never an answer, holds nothing and starts no turn, and the caller
 *   is reported active. A final prompt starts a new turn, which invalidates the earlier one. While a
 *   confirmation is pending, `CallSessionDeps.readAnswer` judges it, and the gate is offered the
 *   answer first (`ConsentGate.answered`). When it is a clear yes or no, whatever the gate made of it,
 *   the words go nowhere else: the gate is told of no interruption and holds nothing for it, no
 *   language model ever has them, and a flow that has a `gateAnswer` is told what the gate did. The one
 *   exception is a clear yes to a question that the call itself has asked back (`Utterance.asksBack`):
 *   when that question is the last line sent and the caller certainly began after it was sent, the
 *   gate is never offered the yes, on any tracker and in any state. That yes, like every other final
 *   prompt, is no consent: it is reported to the gate as an interruption with the signal
 *   `utteranceEnded`; the gate is told that the caller spoke in that turn (`heard`), which holds a
 *   pending confirmation; and only then does the turn go to the flow's `speech`. An answer on which
 *   the gate fails counts as consumed, and the caller is reported active.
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
 *   `clientSpeaking` are each also a sign of the caller utterance that the next final prompt with a
 *   word in it ends, paused or not. When the first of them came is kept, and whether it reports that
 *   the caller began to speak, as only two do: that `info` with the value `on`, and a partial prompt
 *   with the turn state `start`. A final prompt is no sign, whatever its turn state. When the last one
 *   with a word in it came is kept too; one without a word changes none of this. From these it is
 *   judged whether an utterance began after the flow said that speech starts afresh
 *   (`InputModes.speechStartsAfresh`), and whether a yes began after the question that it answers:
 *   after the moment that the gate names (`SpokenReply.began`), or after a question that the call has
 *   asked back was sent. A yes is judged above all by when its words came, and needs no report that the
 *   caller began to speak.
 * - `error`: recorded without values; unsent speech is queued again, a line of the reading excepted,
 *   and the consent gate reads its readback again itself when that was the text sent last; three in a
 *   row give the feed-loss notice.
 * Every inbound message is also shown to the playback tracker. A flow that has a `linesCut` is told
 * which lines an `interrupt` or an `error` was about, as far as the session knows.
 *
 * On a call whose spoken answers count (`CallSessionDeps.readAnswer`) the session also notices when
 * the call has been silent for a while with a confirmation pending, and tells the gate, which may
 * ask for a yes or a no then or read the question again (call/silence.ts).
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
   * session (`FlowSession`) does not have, and of sends only from the speech queue. The answers that
   * reach a flow are `finished` (`CallFlow.lineSent`) and `interrupted` (`CallFlow.linesCut`), and
   * they are told, not asked for.
   */
  readonly playback: FlowPlaybackView;
  /**
   * What the flow sees of the consent gate: all but `key`, `heard` and `answered`. A key and a spoken
   * answer reach the gate only through `onMessage`, from the call's socket, which the flow's view of
   * the session does not have. Only the session's routing of a final prompt calls `heard` and
   * `answered`.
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
   * spoken, and speech is sent as not interruptible by the caller's voice. The reading of the bill
   * goes on.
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
   * and never by the language model. Left out, speech is never an answer: a yes sends nothing, a no
   * cancels nothing, and the call asks for neither when it is silent. One that throws has found no
   * answer in the words (`unclear`).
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
