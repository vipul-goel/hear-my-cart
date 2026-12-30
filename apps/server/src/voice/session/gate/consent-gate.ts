import type { DraftId, ReadbackState, RequestId, Version } from '@hear-my-cart/contracts';
import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type { DtmfKey } from '../../twilio/types.js';
import { createIdSequence } from '../ids.js';
import {
  CONFIRMATION_END_REASONS,
  MAX_INTERRUPTED_READBACKS,
  MAX_UNCERTAIN_READINGS,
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
  type GateAnswerResult,
  type GateKeyResult,
  type InterruptionSignal,
  type PlaybackAnswer,
  type ReadAgainReason,
  type ReadingContext,
  type SpeechStart,
  type SpokenReply,
  type Turn,
  type UtteranceId,
} from '../types.js';

/*
 * The consent gate: the only path from a draft to a sent request and from an open request to a
 * withdrawal. When it is not certain, it stays closed.
 *
 * A confirmation is `reading` until the tracker answers `finished` for the readback in flight and
 * the guard window has then passed; only then is it `armed`, and only an armed confirmation
 * consents, to a key 1 or a clear spoken yes, before it expires and while its target still has the
 * version that was read back. In one case a readback that is in flight no more arms it as well, for a
 * single yes (`standsForYes`, below). Time alone never arms it: the guard window starts at the moment
 * the tracker reported the finish, and arming checks that answer again. A tracker that refuses the
 * gate's listener leaves it closed for good.
 *
 * A spoken answer comes from the call session alone (`answered`). A closed list has judged it by
 * then, and the gate never has its words. A no ends the confirmation as a 2 does, in every state. A
 * yes and a 1 reach the consent on one path, `consent`, and nothing else reports one. A yes has more
 * to meet before that, since it is less certain what it answers than for a key. No earlier words of
 * the caller may still wait to be worked out. The caller must certainly have begun after the end of
 * the question and the guard window after it (below), which a rule outside the gate judges
 * (`SpokenReply.began`). And the call must have said nothing else since the readback
 * (`SpokenReply.questionLast`): a yes after the answer to a question, or after an alert, may be about
 * that. A yes that falls short of any of this is not kept. The caller hears that nothing was sent, or
 * withdrawn, and, when it may have come too early, that too (`cameOverReading`, `heardYes`), and then
 * the question again, in every state, so that the next answer is one to a question just heard. Which
 * of these lines is said changes nothing else. What is neither a yes nor a no changes nothing here.
 * The call flow, which works out the words, can then report them as ones that have the question read
 * again (`understood`): once at most for what the caller said, and that only ever takes the gate
 * further from a consent. So the question comes back too after words that the call has understood and
 * answered while the confirmation waits: the caller hears the answer, and then the question again.
 *
 * The moment that a yes must have begun after is worked out as the yes is judged, for the reading that
 * armed the confirmation alone (`momentOf`). The question of a reading is followed by one sentence on
 * how to answer it, with no question mark in it. So its question goes up to the last question mark of
 * the words that the reading was sent with. When the tracker knows when they had been played up to
 * there (`PlaybackTracker.playedUpTo`), the moment is that time and the guard window. In every other
 * case it is `armAt`, the end of the whole reading and the guard window, and it is never later.
 * It is no reason to arm sooner, and a 1 has nothing to do with it: whoever answers over the words
 * after the question finds a gate that is not armed.
 *
 * The tracker can take a finish back when something that comes later puts it in doubt. An armed
 * confirmation does not act on that news: it stays `armed`, and nothing is said, until a key or a yes
 * comes, or the call has been silent for a while. Every key but `*` and 2, and every yes, then has
 * the gate ask the tracker again about the reading that armed it, before anything else is made of
 * the answer (`finishTakenBack`). With any answer of the tracker but `finished`, it is not certain
 * that the caller heard that reading to its end: the confirmation is `reading` again, nothing is
 * sent, and the caller is told so and hears the readback again at once. Only the new reading can arm
 * it. That is no interruption: the count, the target version and the expiry stay, and a hold ends, as
 * with any re-prompt. The target's version is read only after that, so a target that has changed as
 * well ends the confirmation at the next answer that finds it armed; and the tracker is asked once
 * more after the version was read, as the last thing before the consent.
 *
 * What counts is the answer at the key or the yes: one that was taken back and is `finished` again by
 * then stands. The event tracker never gives an answer again that it took back, and takes none back
 * for a key, a prompt or `clientSpeaking`, nor for a later line that opens in its order. An
 * `interrupt` does take one back while nothing plays, unless it is clear that the caller's voice has
 * cut off a later line before any of it was heard (playback/event.ts).
 *
 * Never stuck, and never going round for ever. On a call whose tracker never answers `finished`, a
 * yes can never count. When a yes comes, or nobody speaks, and it cannot be told whether the reading
 * finished, the gate says so and reads the question again; but at most `MAX_UNCERTAIN_READINGS` times
 * in a row (`readForDoubt`). Then it says that it still cannot tell, once for a silence and each time
 * for a yes, and reads nothing more of its own accord (`gaveUp`): not for those, nor for words the
 * flow could not take up or has answered, nor when a wait after the caller's speech ends. The reading
 * in flight stays the one the confirmation waits on, so a tracker that does report its finish still
 * arms the gate, which has not given up from then on; a key still has the question read again; and
 * the expiry still ends it all. The count starts again when an answer or a silence finds the finish
 * of an armed confirmation standing.
 *
 * A yes that found the question cut off is within the same limit while the tracker has answered
 * nothing but `unknown` for every reading of the confirmation (`notCounted`), so that a caller who
 * always answers before the question is over hears in the end that nothing can come of it. The tracker
 * is asked about all of them as that yes comes. Once it has told anything of one, it can tell on this
 * call, and such a yes is not counted: the caller only has to let the question finish. The request
 * can ask for the same as a reading of it is rendered (`ReadingContext`). That is a report: which
 * keys the question names is the request's to say, and nothing here goes by it.
 *
 * A yes can also come while the message goes on: the platform has not cut it off, and the tracker
 * answers `unknown` as long as it plays. When the tracker is certain that the reading is still to be
 * heard or being heard (`PlaybackTracker.stillToBeHeard`), nothing is in doubt but the yes: it came
 * too early. The caller hears that, and the question again, and it is not counted, however many there
 * are. The same holds when an unfinished prompt has just cost the confirmation that reading. The
 * tracker is asked for this at those two yeses alone (`heardYes`, `notCounted`), and not once the gate
 * has given up. It decides which line is said and whether the yes is counted, and nothing else: such a
 * yes never counts as consent, and what a key or a silence does goes by `answer` as ever.
 *
 * When the call has been silent for a while, nobody speaking, the session tells the gate (`silent`).
 * An armed confirmation whose question is the last thing said asks for a yes or a no, once for each
 * reading. That line changes nothing here, and is the one line after which the question still counts
 * as the last thing said. It is said only where a yes would count. So when something else was said
 * since the question, or words of the caller that were never worked out still hold the confirmation
 * (below), as when a key ended the turn they were in, the question is read again instead. That is
 * done only once until the caller gives a sign again, so that alerts that go on cannot have it read
 * over and over.
 *
 * Caller input that cuts into a reading confirmation loses the readback in flight at once, sent or
 * not, and that reading can never arm the gate, but for a single yes in the one case below. It counts
 * as one interrupted readback, unless the confirmation is marked (below). The replay then waits for
 * the end of the caller's utterance.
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
 * finish that armed it still stands, a key or a yes asks the tracker alone (above).
 *
 * An unfinished prompt that comes in the guard window costs the readback too, although that has been
 * played to its end by then: it counts as interrupted, and is read again once the wait is over. But
 * such a prompt is mostly the beginning of the answer. So the gate remembers that reading, for a yes
 * alone (`unfinishedPrompt`). A yes that comes after the guard window, and before the question is read
 * again, is judged as if the reading had not been lost (`standsForYes`). It has to meet all that any
 * yes has to meet, and the unfinished prompt is a sign of when it was begun: so it can count only when
 * the question itself was over some time before the rest of the reading. When it counts, the reading
 * that was to come is never said. When it does not, the question is asked again as after any such yes.
 *
 * Nothing else looks at what is remembered. Every key and a no get what they get after any other
 * interruption, and so do the count, the wait, the stopped line and `pending`. What is remembered goes
 * as soon as something comes between the question and a yes to it: a new reading or a line of the
 * gate, once it is queued; a 1 or a 7; the tracker taking the finish back; an `interrupt`, or a call of
 * `interrupted` by the flow with `speaking`, at any time; and, while the guard window still runs, a
 * final prompt or a platform error as well. Of a reading whose loss is the last before the readbacks
 * stop nothing is remembered.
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
 * does not end the mark, whatever queues it (the end of a wait, a 7, a re-prompt, a yes that did not
 * count), since nothing of that reading is said until the queue sends it. The mark ends when a
 * reading of the confirmation renders with words, the first time the queue renders it, while the
 * confirmation is still pending; it is set again when the reading it then waits on renders to no
 * words. While it stands:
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
 * A key 2 and a spoken no cancel the pending confirmation in every state, before it armed too:
 * nothing is sent, nothing is said by the gate and nothing is read again.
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
 * tracker take back the finish of an armed confirmation, the next key or yes finds that (above).
 *
 * The stopped line, the words said in place of a reading and the line that says that it still cannot
 * be told are said again in the same way, once, as a new utterance on which nothing arms. When the
 * caller has spoken since and a wait runs, nothing is said for the error before that wait ends: then
 * the stopped line is said again, or the reading that had no words is tried again as ever. Once the
 * gate has given up nothing is said when a wait ends, for an error either: what the caller said has
 * an answer of its own.
 *
 * When the caller has said something, the call session tells the gate with the turn it began for
 * those words (`heard`), before the call flow sees them. The pending confirmation is then held by
 * that turn until the flow has worked out what was said (`understood`, with that turn while it is
 * current). While it is held, neither a 1 nor a yes said in a later turn sends anything. Whatever
 * has the readback read again (a 7, a re-prompt, an answer that did not count, a silence) ends the
 * hold too, and so does the end of the confirmation. The replay after an interruption and the
 * interruption signals leave it as it is. A hold only ever stops a consent; by itself it never
 * starts, ends or reads anything. But the words that hold the confirmation are the only ones that can
 * have its question read again (`understood`), and an answer or a silence that finds an armed
 * confirmation still held has it read again.
 *
 * A 1 that finds the confirmation held, armed, and with the finish that armed it standing, is
 * answered as a yes that did not count (`held`): the caller hears that nothing was sent, or
 * withdrawn, and then the question again. So a key pressed twice sends nothing with its second press
 * either: only an answer after that new reading was heard to its end can count. Until the speech
 * queue has rendered that reading, every key but `*` and 2 changes nothing and adds no line, whatever
 * the tracker answers for a reading that was not sent yet (`Reading.forHeldOne`): the question is on
 * its way, which is also what a 7 asks for. In every other state the hold changes nothing about what
 * a 1 gets. One that comes to nothing there, with nothing read for it, ends the hold, unless the call
 * has asked something back (below).
 *
 * The call's answer to the words can be a question of its own to the caller ("How many should
 * remain?"). A 1 after that question is more likely meant for it than for the confirmation. So the
 * session tells the gate as such a question is queued (`askedBack`), and the hold is marked. The
 * question back can wait behind a reading that still plays: a 1 pressed during that reading comes to
 * nothing, and it leaves a marked hold as it is, so that a 1 pressed once the question back was said
 * is still answered as one that finds the confirmation held. A marked hold ends in every other way
 * that a hold ends.
 *
 * By then nothing may hold the confirmation any more. A silence can come while the call is still
 * working out the words, when that takes very long. The reading in that silence ends the hold as any
 * reading does, and nothing tells the turn, which stays the current one. So a confirmation that
 * nothing holds as the question back is queued is held again by that turn, as if the words had just
 * arrived, and that hold is marked as well. That is all it does. It never ends or replaces a hold, so
 * in every order of the reading and the question back a confirmation is held at least as long as
 * without it. The hold it adds has nothing read as the flow ends it: the words can have the question
 * read again once, through the hold they had when they arrived, and not once more for each question
 * back.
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

/** What the call session knows as it tells the gate that the call has been silent for a while. */
export interface SilentCall {
  /** When the caller last gave a sign of any kind, a time of the call's clock; null for never. */
  readonly callerAt: number | null;
  /** Whether that sign was a sound of the caller that no words have followed. */
  readonly wordless: boolean;
  /** As `SpokenReply.questionLast`: whether this reading is the last thing the call has said. */
  readonly questionLast: (reading: UtteranceId) => boolean;
}

/** The gate, plus what the call session alone tells it. */
export interface CallConsentGate extends ConsentGate {
  /**
   * Nobody has spoken for a while: neither the call nor the caller (call/silence.ts). What the gate
   * says then, if anything, depends on how the pending confirmation stands:
   * - armed, with its question the last thing said and no words of the caller still open: the line
   *   that asks for a yes or a no, once for each reading. When the caller has made a sound since that
   *   line, and no words came of it, the question is read again;
   * - armed, with something else said since the question, or held by words of the caller that were
   *   never worked out: the question again, with no line before it, but not a second time before the
   *   caller has given a sign. As every reading does, it ends the hold;
   * - reading, or armed until its finish was taken back, while the tracker answers `unknown` for the
   *   readback: that it could not be confirmed, and the question again, within the limit that yeses
   *   share (`MAX_UNCERTAIN_READINGS`), and after that, once, that it still cannot be told;
   * - with no readback in flight and none that comes by itself: nothing, unless the caller has made a
   *   sound since the gate last spoke, and no words came of it. Then the line is said that stands in
   *   place of the readback: the reading that had no words is tried again, or the stopped line, or
   *   the one that it still cannot be told, is said again.
   *
   * With nothing pending, or a time that is up, it does nothing. It ends and consents nothing, and
   * arms nothing that was not due already. Once it has had the question read again, only an answer
   * after that reading can count.
   */
  silent(call: SilentCall): void;
  /**
   * The call flow has queued a question of its own to the caller (`Utterance.asksBack`), in answer to
   * the words of this turn, the current one. Mostly the confirmation is still held by that turn. The
   * hold then stays as it is, whoever holds the confirmation, and from now on a 1 that is answered
   * `discarded` leaves it: the question back can wait behind a reading that still plays, and a 1
   * pressed during that reading must not let the next one, meant for the question back, count for the
   * confirmation. The hold ends in every other way that one ends.
   *
   * Nothing holds the confirmation when its question was read again in a silence while the words were
   * being worked out, which ended the hold: the question back can come after that reading was queued,
   * while it plays, or once it was heard to its end and has armed the confirmation. The confirmation
   * is then held by this turn from now on, as `heard` holds it when the words arrive, with the same
   * mark.
   *
   * It only ever adds a hold, or keeps one longer. With nothing pending it does nothing. It ends,
   * arms, reads and consents nothing, and never throws, whatever the value given: one that is not a
   * turn holds the confirmation until a reading or its end. Nor does it give the flow a reading: when
   * the flow reports the turn with a reason (`understood`), a hold added here ends and nothing is
   * read, since the words had their hold, and with it their one reading, before.
   */
  askedBack(turn: Turn): void;
  /**
   * An unfinished prompt came: the caller is speaking, and the end of the utterance is not known. The
   * gate does what it does for `interrupted` with the signal `speaking`, in every state. It arms, ends
   * and consents nothing.
   *
   * One thing is added. When the readback that it costs the confirmation was reported `finished`, the
   * tracker still answers that, and the gate had not armed yet, a yes can still be about that reading
   * until the gate says something more. Such a yes is judged as if the reading had stayed and had armed
   * the gate as its guard window ended (`answered`). No key, no other words and no silence ever is.
   */
  unfinishedPrompt(): void;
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
   * utterance, and the refused one can never arm the gate. The stopped line, the words said in place
   * of a reading, or the line that it still cannot be told, are said again at once when no wait
   * runs. When one runs, as the caller has spoken since, nothing is said before it ends: then the
   * stopped line is said again, or the reading that had no words is tried again, with those words in
   * its place only if it has none again. What was itself said for an error is not said again for
   * another, the words in place of a reading read for one included.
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
   * tracker is asked about it again at a key, a yes or a silence (`finishTakenBack`). One that was lost
   * comes back for a single yes alone (`standsForYes`).
   */
  utteranceId: UtteranceId | null;
  /** The latest reading queued, whatever has become of it since; null before the first one. */
  latest: Reading | null;
  /** Every reading of it that was said, whatever has become of it since: those that had words. */
  readonly readings: UtteranceId[];
  /**
   * True once the tracker has given any answer but `unknown` for one of those readings
   * (`playbackKnown`). It stays true, also when the tracker takes that answer back.
   */
  playbackKnown: boolean;
  interruptions: number;
  /**
   * The mark: true from the moment the reading this confirmation waited on rendered to no words
   * until a reading of it renders with words (`renderReading`). Queuing a reading does not end it.
   * While it is true no reading of this confirmation has been said since, so a reading it loses is
   * no interrupted readback (`loseReadback`).
   */
  withheld: boolean;
  /**
   * How many times in a row it was read again, for a yes or in a silence, because it could not be
   * told whether the reading before had finished, or whether that can be told at all
   * (`readForDoubt`).
   */
  doubts: number;
  /**
   * True once the gate has said that it still cannot be told: from then on it reads nothing of its own
   * accord, until the tracker reports that a reading has finished.
   */
  gaveUp: boolean;
  /** Whether the line that asks for a yes or a no was said for the latest reading. */
  yesOrNoAsked: boolean;
  /**
   * When the question was last read again in a silence because a yes could not have counted: something
   * else had been said since, or words of the caller still held the confirmation.
   */
  readInSilenceAt: number | null;
  /** When the gate last queued a line or a reading of this confirmation. */
  saidAt: number;
  /**
   * When the guard window after the readback's reported finish ends; null until the finish is
   * reported. It stays while the confirmation is armed: a yes must have begun after it, unless it is
   * known when the question itself had been played (`momentOf`).
   */
  armAt: number | null;
  /**
   * The reading that an unfinished prompt cost the confirmation last, when that reading had been heard
   * to its end and only its guard window was still to pass (`unfinishedPrompt`). It is there while no
   * readback is in flight, and only a yes ever looks at it (`standsForYes`). Null in every other case,
   * and from then on as soon as something has come between that reading and a yes to it: a reading or
   * a line of the gate, a 1 or a 7, the tracker taking the finish back, caller input that the gate was
   * told of as `speaking` but for unfinished prompts, and until the guard window is over the end of an
   * utterance and a platform error too.
   */
  heardForYes: HeardReading | null;
  guardTimer: TimerHandle | null;
  waitTimer: TimerHandle | null;
  expiryTimer: TimerHandle | null;
  /** Everything said for this confirmation, so what is still unsent can be dropped at its end. */
  readonly spoken: UtteranceId[];
  /**
   * The stopped line since the last readback: not said; said; or refused by the platform while a
   * wait was running, so that it is said again when that wait ends. It is `refused` as well when the
   * words said in place of a reading, or the line that it still cannot be told, were what was refused
   * in a wait, though the stopped line was not said. That changes nothing: the confirmation is then
   * marked, so the end of the wait tries the reading again, or the gate has given up, so nothing is
   * said when it ends; and every reading queued sets this back to `unsaid`.
   */
  stoppedLine: 'unsaid' | 'said' | 'refused';
  /**
   * The stopped line, the words said in place of a reading, or the line that it still cannot be told,
   * while a platform error can have it said again: not once it was refused, and not once a later
   * reading is queued.
   */
  line: Line | null;
  /**
   * The hold of the caller's words the call is still working out, or has asked something back about.
   * Null when the confirmation is not held.
   */
  hold: Hold | null;
}

/** What keeps a 1, and a yes of a later turn, from counting for a confirmation. */
interface Hold {
  /**
   * The value `heard` was given, whatever it is, or the one `askedBack` was given while nothing held
   * the confirmation.
   */
  readonly turn: unknown;
  /**
   * True for the hold that `heard` set: that one alone can have the question read again as it ends
   * (`understood` with a reason).
   */
  readonly reads: boolean;
  /**
   * The mark of `askedBack`: whether the call has asked something back since the hold was set. A 1
   * that comes to nothing, with nothing read for it, then leaves the hold.
   */
  askedBack: boolean;
}

/** One reading of the readback, as the gate queued it. */
interface Reading {
  /** The utterance it was queued as; null until `say` has returned. */
  id: UtteranceId | null;
  /**
   * Whether it has been rendered since its utterance was known, which the queue does as it sends it:
   * until then the reading is still to come.
   */
  rendered: boolean;
  /**
   * Its words up to the end of its question, and when it was rendered with them, which the queue does
   * as it sends it. Null until then and when its words hold no question. Null as well once it has been
   * rendered again, since it is not known then which of its words were sent.
   */
  asked: { readonly question: string; readonly at: number } | null;
  /**
   * Whether it is read for a platform error: then neither it nor anything said in its place is said
   * again for one.
   */
  readonly forError: boolean;
  /**
   * Whether it is read for a 1 that found the confirmation held. Until it is rendered, every key but
   * `*` and 2 has its answer in this reading, and does nothing (`press`).
   */
  forHeldOne: boolean;
}

/** A reading that was heard to its end, as it is remembered for a yes (`Pending.heardForYes`). */
interface HeardReading {
  readonly id: UtteranceId;
  /** When the guard window after it ends. */
  readonly armAt: number;
}

type Ending =
  | { readonly kind: 'consented' }
  | { readonly kind: 'ended'; readonly reason: ConfirmationEndReason };

/**
 * What became of an answer on its way to the consent. `consented` and `stale` are the ends of the
 * confirmation; `doubted` found the finish taken back, and `not-last-said` something else said since
 * the question; `gone` found the confirmation over, out of time or read again since the answer came.
 */
type ConsentOutcome = 'consented' | 'stale' | 'doubted' | 'not-last-said' | 'gone';

function isWholeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** Whether a rendering has words the speech queue sends: a string that is not empty. */
function hasWords(text: unknown): text is string {
  return typeof text === 'string' && text.length > 0;
}

/** The words of a reading up to its last question mark, that one included; null when it has none. */
function questionOf(words: unknown): string | null {
  if (!hasWords(words)) return null;
  const end = words.lastIndexOf('?') + 1;
  return end === 0 ? null : words.slice(0, end);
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
      // Said only of a confirmation that still waits (`Confirmation.gaveUp`).
      ...(p.gaveUp && (state === 'reading' || state === 'armed') ? { gaveUp: true as const } : {}),
    });

  /**
   * The tracker's answer; a tracker that fails answers `unknown`. That it has told anything of a
   * reading of the pending confirmation is remembered.
   */
  const answerOf = (id: UtteranceId): PlaybackAnswer => {
    let answer: PlaybackAnswer;
    try {
      answer = deps.tracker.answer(id);
    } catch {
      return 'unknown';
    }
    if (answer !== 'unknown' && pending?.readings.includes(id) === true)
      pending.playbackKnown = true;
    return answer;
  };

  /**
   * Whether the tracker has told anything of a reading of this confirmation, now or before. Unless it
   * has already, it is asked now about every one of them: it may know by now what it did not know
   * when that reading was lost.
   */
  const playbackKnown = (p: Pending): boolean => {
    p.playbackKnown ||= p.readings.some((id) => answerOf(id) !== 'unknown');
    return p.playbackKnown;
  };

  /**
   * Whether the tracker is certain that an utterance is still to be heard or being heard. A tracker
   * that cannot be asked, one that fails and one that gives anything but true is not. It may call back
   * into the gate, so whoever asks looks afterwards whether the confirmation is still the pending one.
   */
  const isStillToBeHeard = (id: UtteranceId): boolean => {
    try {
      return deps.tracker.stillToBeHeard?.(id) === true;
    } catch {
      return false;
    }
  };

  /** Whether the tracker knows that an utterance finished playing or was cut off. */
  const isSettled = (id: UtteranceId): boolean => {
    const answer = answerOf(id);
    return answer === 'finished' || answer === 'interrupted';
  };

  /** Drops an utterance that has not been sent yet. True only when it is certain that it was. */
  const dropUnsent = (id: UtteranceId): boolean => {
    try {
      return deps.speech.cancel(id);
    } catch (error) {
      report(error);
      return false;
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
    p.saidAt = now();
    p.heardForYes = null;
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
   * and changes nothing of this; so does a first rendering with no words of a reading the confirmation
   * no longer waits on. That first rendering is also the one whose question a yes is held against
   * (`Reading.asked`).
   */
  const renderReading = (p: Pending, reading: Reading): string => {
    const { id } = reading;
    const first = id !== null && !reading.rendered;
    if (id !== null) reading.rendered = true;
    const context: ReadingContext = { playbackKnown: () => playbackKnown(p) };
    const words = p.request.readback(context);
    const question = first ? questionOf(words) : null;
    reading.asked = question === null ? null : { question, at: now() };
    // Rendering may have called back into the gate: only a confirmation still pending changes.
    if (!first || pending !== p) return words;
    if (hasWords(words)) {
      p.withheld = false;
      p.readings.push(id);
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
    const reading: Reading = {
      id: null,
      rendered: false,
      asked: null,
      forError,
      forHeldOne: false,
    };
    p.latest = reading;
    p.yesOrNoAsked = false;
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

  /**
   * The tracker reported that the readback in flight finished: the guard window starts now. If the
   * gate had given up, it had said that this could not be told: that is over.
   */
  const startGuard = (p: Pending): void => {
    if (!trackerHeard) return;
    if (p.state !== 'reading' || p.utteranceId === null || p.armAt !== null) return;
    const readback = p.utteranceId;
    p.gaveUp = false;
    p.armAt = now() + deps.guardMs;
    p.guardTimer = deps.scheduler.schedule(deps.guardMs, () => {
      guarded(() => {
        p.guardTimer = null;
        if (pending !== p || p.utteranceId !== readback) return;
        armIfDue(p, now());
      });
    });
  };

  /** Says that the replays have stopped. A platform error can have it said once more. */
  const sayStopped = (p: Pending): void => {
    const wasRefused = p.stoppedLine === 'refused';
    const render = (): string => deps.prompts.readbackStopped(p.subject.kind);
    p.stoppedLine = 'said';
    const id = say(p, render);
    p.line = wasRefused ? null : { id, render };
  };

  /**
   * Starts, or starts again, the wait for the replay after an interruption. The signal given now
   * alone sets how long it is: the caller may still be speaking, or has just finished. When it
   * ends, the readback is read again, or, at the limit of interrupted readbacks, the stopped line
   * is said once, and once more if the platform refused it while a wait was running; while the
   * confirmation is marked it is read again at that limit too, since no reading of it has been said
   * since one rendered to no words, and so none was interrupted. Once the gate has given up reading
   * of its own accord nothing is said. It never arms anything.
   */
  const restartWait = (p: Pending, signal: InterruptionSignal): void => {
    stopWait(p);
    const waitMs = signal === 'utteranceEnded' ? deps.quietMs : holdMs;
    p.waitTimer = deps.scheduler.schedule(waitMs, () => {
      guarded(() => {
        p.waitTimer = null;
        if (pending !== p || p.state !== 'reading' || p.utteranceId !== null || p.gaveUp) return;
        if (p.withheld || p.interruptions < MAX_INTERRUPTED_READBACKS) sayReadback(p);
        else if (p.stoppedLine !== 'said') sayStopped(p);
      });
    });
  };

  /**
   * The readback in flight is lost: it was cut off, or not sent yet, or its guard window was still
   * running. It can arm nothing now, but for a single yes in one case (`standsForYes`). That is one
   * interrupted readback, unless the confirmation is marked: then no reading of it has been said since
   * one rendered to no words, so the reading lost was never said, and the count stays, as does the
   * mark. Either way the reading is dropped if it has not been sent, and the replay waits as the
   * signal says. Whether the speech queue still held the reading is not asked: a render that failed
   * has left the queue without saying anything.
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
  const cutIn = (signal: InterruptionSignal): void => {
    const p = pending;
    if (p === null || p.state !== 'reading') return;
    if (p.utteranceId !== null) loseReadback(p, signal);
    else restartWait(p, signal);
  };

  /**
   * As the session reports an `interrupt` or a final prompt, and as a flow reports either. What is
   * remembered for a yes (`Pending.heardForYes`) goes with it, but not with the end of an utterance
   * after the guard window, which an armed confirmation leaves as it is too.
   */
  const interrupted = (given?: InterruptionSignal): void => {
    const signal = signalOf(given);
    const heard = pending?.heardForYes ?? null;
    if (pending !== null && heard !== null && (signal === 'speaking' || now() < heard.armAt)) {
      pending.heardForYes = null;
    }
    cutIn(signal);
  };

  /**
   * The readback in flight as a yes may still be about it once an unfinished prompt has cost the
   * confirmation that reading: it was reported finished, the tracker still answers that, and the gate
   * has not armed yet. Null for any other, and for one that was never said.
   */
  const heardToItsEnd = (p: Pending): HeardReading | null => {
    const { utteranceId: id, armAt } = p;
    if (p.state !== 'reading' || id === null || armAt === null || p.withheld) return null;
    return answerOf(id) === 'finished' ? { id, armAt } : null;
  };

  /**
   * An unfinished prompt, as the session reports it (`CallConsentGate.unfinishedPrompt`). It cuts in
   * like every other signal, and then the reading that it cost is remembered for a yes, unless that was
   * the last one that may be lost: from then on the readbacks have stopped.
   */
  const unfinishedPrompt = (): void => {
    const p = pending;
    const heard = p === null ? null : heardToItsEnd(p);
    cutIn('speaking');
    if (p === null || heard === null || p.utteranceId !== null) return;
    if (p.interruptions < MAX_INTERRUPTED_READBACKS) p.heardForYes = heard;
  };

  /**
   * Has the question read again at once, as a new reading, in whatever state the confirmation is,
   * with this line before it if there is one. Whatever armed it, and every answer given so far, is
   * past: only an answer after the new reading can count. The readback in flight is dropped if it has
   * not been sent, and so is every other line of the confirmation that waits. It is no interruption,
   * so the count stays, and so does a mark, which the reading queued here ends only once it renders
   * with words. The caller hears the question again after their words, so a hold ends, and so does
   * the wait for a replay.
   */
  const askAgain = (p: Pending, line: (() => string) | null): void => {
    p.hold = null;
    stopWait(p);
    p.state = 'reading';
    stopGuard(p);
    p.utteranceId = null;
    dropAllUnsent(p);
    if (line !== null) say(p, line);
    p.stoppedLine = 'unsaid';
    p.utteranceId = sayReading(p, false);
  };

  /**
   * A key came, and it cannot be told whether the readback finished, or it can no longer be told
   * (`finishTakenBack`): say so, and read it again. However often, since each time a key asked.
   */
  const reprompt = (p: Pending): void => {
    askAgain(p, () => deps.prompts.consentUncertain(p.subject.kind));
  };

  /**
   * Says that it still cannot be told whether the question was heard, so that nothing can come of it
   * now. From here on the gate reads nothing of its own accord. The reading in flight stays the one
   * the confirmation waits on: if the tracker does report its finish, that arms the gate as ever. One
   * that has not been sent yet is dropped, and then none is in flight.
   */
  const giveUp = (p: Pending): void => {
    p.hold = null;
    stopWait(p);
    stopGuard(p);
    if (p.utteranceId !== null && dropUnsent(p.utteranceId)) p.utteranceId = null;
    dropAllUnsent(p);
    p.gaveUp = true;
    const render = (): string => deps.prompts.stillUncertain?.(p.subject.kind) ?? '';
    p.line = { id: say(p, render), render };
  };

  /**
   * Has the question read again when no key asked for it, with this line before it: a yes came, or
   * nobody spoke, and it cannot be told whether the reading before finished, nor, for a yes, that it
   * certainly still plays. At most `MAX_UNCERTAIN_READINGS` times in a row; after that the gate gives
   * up and says so.
   */
  const readWithinLimit = (p: Pending, line: () => string): void => {
    if (p.gaveUp || p.doubts >= MAX_UNCERTAIN_READINGS) {
      giveUp(p);
      return;
    }
    p.doubts += 1;
    askAgain(p, line);
  };

  /** As `reprompt`, when no key asked for it, and within that limit. */
  const readForDoubt = (p: Pending): void => {
    readWithinLimit(p, () => deps.prompts.consentUncertain(p.subject.kind));
  };

  /**
   * The point every answer to an armed confirmation passes: when it comes, and again as the last
   * thing before the consent. It asks the tracker once more about the reading that armed the
   * confirmation. While that is `finished`, this gives false, and whatever was in doubt before is
   * past: the count of readings read for a doubt starts again. After any other answer, one the
   * tracker fails to give included, it is no longer certain that the caller heard that reading to its
   * end: the confirmation is `reading` again and the caller is told so at once, as `tell` does it, so
   * the answer that came does not count, and only the new reading can arm it. Then this gives true. A
   * confirmation that is not armed is not asked about, and gives false.
   */
  const finishTakenBack = (p: Pending, tell: (p: Pending) => void): boolean => {
    if (p.state !== 'armed') return false;
    if (p.utteranceId !== null && answerOf(p.utteranceId) === 'finished') {
      p.doubts = 0;
      return false;
    }
    p.state = 'reading';
    tell(p);
    return true;
  };

  /** A 7: the readback is read again at once. */
  const repeatReadback = (p: Pending): void => {
    askAgain(p, null);
  };

  /**
   * The platform reported an error, and this utterance was the last text sent. When it is the
   * readback in flight, that is read again, unless it was itself read for an error. Otherwise only
   * the line said since the last reading is of concern (`Pending.line`): there is one with no
   * readback in flight, or once the gate has given up. What the tracker knows as finished or as cut
   * off was not refused, and is left as it is. The hold, the count of interrupted readbacks and the
   * expiry are not touched.
   */
  const refused = (id: UtteranceId): void => {
    const p = pending;
    if (p === null || p.state !== 'reading' || now() >= p.expiresAt) return;
    if (p.heardForYes?.id === id && now() < p.heardForYes.armAt) p.heardForYes = null;
    if (p.utteranceId === id) {
      if (p.latest?.forError !== true && !isSettled(id)) sayReadback(p, true);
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

  /** A 2 or a clear no: the confirmation ends as cancelled, in any state. Nothing is sent or said. */
  const cancel = (p: Pending): boolean => close(p, { kind: 'ended', reason: 'cancelled' });

  /**
   * Whether the question of the confirmation is still the last thing the call has said. Without a
   * reading, or when the answer cannot be had, it is not.
   */
  const questionLast = (p: Pending, by: Pick<SpokenReply, 'questionLast'>): boolean => {
    try {
      return p.utteranceId !== null && by.questionLast(p.utteranceId) === true;
    } catch {
      return false;
    }
  };

  /**
   * The one way to the consent, for a 1 (`reply` null) and for a yes, of an armed confirmation whose
   * finish stood as the answer came. The target is read first, and then the tracker is asked again,
   * since reading the target may have let in what takes the finish back. Nothing is read or asked
   * between that answer and the consent. For a yes it is asked again just before that whether the
   * question is still the last thing said. An answer counts for the reading it came after alone: when
   * another one has armed the confirmation by then, nothing comes of it.
   */
  const consent = (p: Pending, reply: SpokenReply | null): ConsentOutcome => {
    const answered = p.utteranceId;
    let current: unknown;
    try {
      current = p.request.currentTargetVersion();
    } catch {
      current = null;
    }
    // Reading the target may have called back into the gate. A result never claims an effect
    // that was not reported, and only a confirmation that is still armed and unexpired consents.
    if (pending !== p) return 'gone';
    if (current !== p.targetVersion) {
      return close(p, { kind: 'ended', reason: 'targetChanged' }) ? 'stale' : 'gone';
    }
    if (now() >= p.expiresAt) return 'gone';
    const last = reply === null || questionLast(p, reply);
    if (finishTakenBack(p, reply === null ? reprompt : readForDoubt)) return 'doubted';
    if (p.state !== 'armed' || p.utteranceId !== answered) return 'gone';
    if (!last) return 'not-last-said';
    return close(p, { kind: 'consented' }) ? 'consented' : 'gone';
  };

  /** A 1 for an armed confirmation whose finish stood as the key came. */
  const consentToKey = (p: Pending): GateKeyResult => {
    const outcome = consent(p, null);
    if (outcome === 'consented' || outcome === 'stale') return outcome;
    return outcome === 'doubted' ? 'reprompted' : 'discarded';
  };

  /** True once the readbacks of a reading confirmation have stopped. */
  const replaysStopped = (p: Pending): boolean =>
    p.interruptions >= MAX_INTERRUPTED_READBACKS && p.utteranceId === null;

  /**
   * The line before the question that is asked again because an answer did not count, and not because
   * of a doubt about the readback: that nothing came of the answer, and for a yes that may have come
   * too early that this is why.
   */
  const notCountedLine =
    (p: Pending, tooEarly = false) =>
    (): string =>
      tooEarly
        ? deps.prompts.answerTooEarly(p.subject.kind)
        : deps.prompts.answerNotCounted(p.subject.kind);

  /**
   * Whether the question is about to be read again for a 1 that found the confirmation held: the
   * speech queue has not rendered that reading yet, so the caller has heard nothing since that 1.
   */
  const waitsForHeldOne = ({ state, latest, utteranceId }: Pending): boolean =>
    state === 'reading' &&
    latest !== null &&
    latest.forHeldOne &&
    !latest.rendered &&
    latest.id === utteranceId;

  /** What the gate does with a key while this confirmation is pending and its time is not up. */
  const press = (p: Pending, key: DtmfKey): GateKeyResult => {
    if (key === '*') return 'released';
    // 2 cancels in every state, before arming too, and with any answer from the tracker.
    if (key === '2') return cancel(p) ? 'cancelled' : 'discarded';
    // A 1 or a 7 that finds the readback lost gets the answer below, and the caller waits for the
    // question to be read again: no yes after it is about the reading that was lost.
    if (key === '1' || key === '7') p.heardForYes = null;
    // A key after a held 1 whose answer is still on its way: the question comes anyway, which is also
    // what a 7 asks for. The tracker is not asked: it cannot tell anything of a reading that was not
    // sent, and may answer `unknown`.
    if (waitsForHeldOne(p)) return 'discarded';
    // Every other key, held or not, counts only while the finish that armed the gate stands.
    if (finishTakenBack(p, reprompt)) return 'reprompted';

    if (p.state === 'armed') {
      if (key === '1') {
        if (p.hold === null) return consentToKey(p);
        // Words of the caller, or a question of the call's own, are open: this 1 may be about them.
        // Only an answer after a new reading can count.
        askAgain(p, notCountedLine(p));
        if (p.latest !== null) p.latest.forHeldOne = true;
        return 'held';
      }
      if (key === '7') {
        repeatReadback(p);
        return 'repeating';
      }
      return 'ignored';
    }

    // A 1 that comes to nothing here ends the hold, unless the call has asked something back: that
    // question may still wait behind the reading, and the next 1 may be meant for it. A re-prompt
    // below ends a hold of either kind, since the caller then hears the question again.
    if (key === '1' && p.hold?.askedBack === false) p.hold = null;

    if (p.utteranceId !== null) {
      const answer = answerOf(p.utteranceId);
      // Once the gate has given up, no replay comes for a readback that was cut off either.
      if (answer === 'unknown' || (answer === 'interrupted' && p.gaveUp)) {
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
    // Every other digit (1 included) does nothing, unless the gate has given up: then no replay
    // comes by itself, so the key has the readback read again as with a readback in flight.
    const stopped = replaysStopped(p);
    if (key === '7' && (stopped || p.withheld)) {
      repeatReadback(p);
      return 'repeating';
    }
    if (key === '#' && stopped) return 'released';
    if (!p.gaveUp) return 'discarded';
    reprompt(p);
    return 'reprompted';
  };

  /**
   * The moment that a yes to the reading in flight must have begun after, once that reading has been
   * found `finished` and the guard window after it ends at `armAt`: the end of its question and the
   * guard window, when the tracker knows when the question had been played. In any doubt it is
   * `armAt`: when the reading has no question of its own or was rendered again, when the tracker does
   * not know or fails, and when it gives anything but a time from the sending of the reading to its
   * reported finish. So it is never later than `armAt`.
   */
  const momentOf = ({ latest, utteranceId }: Pending, armAt: number): number => {
    const asked = latest?.id === utteranceId ? (latest?.asked ?? null) : null;
    if (utteranceId === null || asked === null) return armAt;
    const finishedAt = armAt - deps.guardMs;
    try {
      const playedAt: unknown = deps.tracker.playedUpTo?.(utteranceId, asked.question);
      const known = isWholeNumber(playedAt) && playedAt >= asked.at && playedAt <= finishedAt;
      return known ? playedAt + deps.guardMs : armAt;
    } catch {
      return armAt;
    }
  };

  /** When the caller began this reply, against that moment; unknown in any doubt. */
  const startOf = (p: Pending, reply: SpokenReply): SpeechStart => {
    if (p.armAt === null) return 'unknown';
    try {
      return reply.began(momentOf(p, p.armAt));
    } catch {
      return 'unknown';
    }
  };

  /**
   * Whether a yes came over the readback of a confirmation that is not armed, by the tracker's answer
   * for the reading in flight (null when there is none), so that it may have come too early. For the
   * answer `unknown` this is not asked: then it is so when the tracker is certain that the reading still
   * plays (`heardYes`). For any other:
   * - the reading is still to be heard, was cut off, or has finished with its guard window running;
   * - none is in flight, since one was cut off, and the caller has not been told that the replays have
   *   stopped.
   * It is not so while the confirmation is marked, since no reading of it has been said then. It says
   * only which line the caller hears, and changes nothing about what the yes comes to.
   */
  const cameOverReading = (p: Pending, answer: PlaybackAnswer | null): boolean => {
    if (p.withheld) return false;
    if (answer === null) return p.stoppedLine === 'unsaid';
    if (answer === 'finished') return p.armAt !== null;
    return answer === 'not-finished' || answer === 'interrupted';
  };

  /**
   * A yes that did not count, and not because of a doubt about the readback: the caller is told that
   * nothing came of it, or that it may have come too early (`tooEarly`), and hears the question again.
   * Once the gate has given up, the line that says why nothing can come of it is said again instead.
   *
   * One yes of these is within the limit for such a doubt all the same: the one that found a reading
   * cut off, while the tracker has told nothing of any reading (`playbackKnown`). On a call whose
   * tracker never tells anything the caller would otherwise hear the question again and again, and
   * never why. While the confirmation is marked no reading was cut off, since none has been said. Nor
   * is it within the limit while the tracker is certain that a reading of the confirmation still
   * plays, as when an unfinished prompt came just before the yes: the gate has lost that reading, but
   * the platform has not cut it off, and the caller only has to let the question finish.
   *
   * `stale` when asking the tracker has ended the confirmation: then nothing is said for it.
   */
  const notCounted = (p: Pending, reason: GateAnswerResult, tooEarly = false): GateAnswerResult => {
    const line = notCountedLine(p, tooEarly);
    const cutOff = p.state === 'reading' && p.utteranceId === null && !p.withheld;
    const inDoubt =
      !p.gaveUp && cutOff && !playbackKnown(p) && !p.readings.some((id) => isStillToBeHeard(id));
    if (pending !== p) return 'stale';
    if (p.gaveUp) giveUp(p);
    else if (inDoubt) readWithinLimit(p, line);
    else askAgain(p, line);
    return reason;
  };

  /**
   * A yes has come, and the confirmation is not armed. Whether the reading that an unfinished prompt
   * cost it is still remembered (`Pending.heardForYes`), with its guard window over and the tracker
   * still answering `finished` for it. Then the confirmation is armed by that reading again, as it
   * would have been on time without the prompt, and the wait for the replay stops. That is for this one
   * yes alone, which is judged at once: whatever comes of it, the confirmation is over then or has its
   * question read again, so nothing after it finds the confirmation armed by that reading. The count of
   * interrupted readbacks stays.
   */
  const standsForYes = (p: Pending): boolean => {
    const heard = p.heardForYes;
    if (heard === null || now() < heard.armAt || answerOf(heard.id) !== 'finished') return false;
    // Asking the tracker may have called back into the gate: only what is still remembered counts.
    if (pending !== p || p.heardForYes !== heard) return false;
    p.heardForYes = null;
    stopWait(p);
    p.utteranceId = heard.id;
    p.armAt = heard.armAt;
    p.state = 'armed';
    return true;
  };

  /**
   * A clear yes while this confirmation is pending and its time is not up. What it has to meet is
   * asked here in one order, and the first that it does not meet is the reason given
   * (`GateAnswerResult`). Only then does it go on to the consent, on the way that a 1 takes.
   */
  const heardYes = (p: Pending, reply: SpokenReply): GateAnswerResult => {
    if (finishTakenBack(p, readForDoubt)) return 'uncertain';
    if (p.state !== 'armed' && !standsForYes(p)) {
      const reading = p.utteranceId;
      const answer = reading === null ? null : answerOf(reading);
      if (answer !== 'unknown') return notCounted(p, 'not-armed', cameOverReading(p, answer));
      // `unknown` is also the answer while the reading plays. When that is certain the yes came too
      // early, and there is no doubt to count. Once the gate has given up it is not asked.
      const stillPlays = !p.gaveUp && reading !== null && isStillToBeHeard(reading);
      if (pending !== p) return 'stale';
      if (stillPlays && p.utteranceId === reading) return notCounted(p, 'not-armed', true);
      readForDoubt(p);
      return 'uncertain';
    }
    if (p.hold !== null && p.hold.turn !== reply.turn) return notCounted(p, 'held');
    const start = startOf(p, reply);
    if (start === 'early') return notCounted(p, 'began-early', true);
    if (start !== 'after') return notCounted(p, 'start-unknown', true);
    if (!questionLast(p, reply)) return notCounted(p, 'not-last-said');

    const outcome = consent(p, reply);
    switch (outcome) {
      case 'consented':
      case 'stale':
        return outcome;
      case 'doubted':
        return 'uncertain';
      case 'not-last-said':
        return notCounted(p, 'not-last-said');
      default:
        // Reading the target ended the confirmation, or took so long that its time is up, or has had
        // the question read again. Nothing was sent.
        if (pending !== p) return 'stale';
        if (now() < p.expiresAt) return notCounted(p, 'not-armed');
        close(p, { kind: 'ended', reason: 'expired' });
        return 'not-pending';
    }
  };

  /**
   * The words that held this confirmation are worked out, and have its question read again
   * (`ReadAgainReason`). Once the gate has given up it reads none for words that did not ask for it.
   */
  const readFor = (p: Pending, reason: ReadAgainReason): void => {
    const at = now();
    if (at >= p.expiresAt) return;
    armIfDue(p, at);
    if (reason === 'repeat') press(p, '7');
    else if (reason === 'asked') askAgain(p, null);
    else if ((reason === 'unclear' || reason === 'answered') && !p.gaveUp) askAgain(p, null);
  };

  /** Asks for a yes or a no to the question that was just read, once for each reading. */
  const askYesOrNo = (p: Pending): void => {
    p.yesOrNoAsked = true;
    const { sayFor } = deps.speech;
    if (p.utteranceId === null || sayFor === undefined || deps.prompts.yesOrNo === undefined)
      return;
    const render = (): string => deps.prompts.yesOrNo?.() ?? '';
    p.spoken.push(sayFor(p.utteranceId, { priority: 'answer', render }));
    p.saidAt = now();
  };

  /** Nobody has spoken for a while (`CallConsentGate.silent`). */
  const silent = (call: SilentCall): void => {
    const p = pending;
    if (p === null || now() >= p.expiresAt) return;
    armIfDue(p, now());
    /** Whether the caller has given a sign at or after this time. */
    const calledSince = (at: number): boolean => call.callerAt !== null && call.callerAt >= at;
    /** Whether the caller has made a sound since the gate last spoke, of which no words came. */
    const unanswered = call.wordless && calledSince(p.saidAt);

    if (finishTakenBack(p, readForDoubt)) return;
    if (p.state === 'armed') {
      // A yes could not count now, so none is asked for: words of the caller are still open, or
      // something else was said since the question.
      if (p.hold !== null || !questionLast(p, call)) {
        if (p.readInSilenceAt !== null && !calledSince(p.readInSilenceAt)) return;
        askAgain(p, null);
        p.readInSilenceAt = now();
      } else if (!p.yesOrNoAsked) {
        askYesOrNo(p);
      } else if (unanswered) {
        askAgain(p, null);
      }
      return;
    }
    if (p.gaveUp) {
      if (unanswered) giveUp(p);
      return;
    }
    if (p.utteranceId !== null) {
      // One that has not been sent yet is about to be heard: a wait can end as the silence does.
      // Any answer of the tracker but this one is news of a readback that goes on, or is over.
      if (p.latest?.rendered === true && answerOf(p.utteranceId) === 'unknown') readForDoubt(p);
      return;
    }
    if (!unanswered) return;
    if (p.withheld) {
      // A wait that runs tries the reading again itself.
      if (p.waitTimer === null) askAgain(p, null);
    } else if (replaysStopped(p) && p.stoppedLine === 'said') {
      sayStopped(p);
    }
  };

  try {
    deps.tracker.onChange((id) => {
      guarded(() => {
        const p = pending;
        // A yes can be about a reading that was lost only while that is known to have finished.
        if (p?.heardForYes?.id === id && answerOf(id) !== 'finished') p.heardForYes = null;
        // An armed confirmation does not act on the news: it asks again when an answer comes.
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
        latest: null,
        readings: [],
        playbackKnown: false,
        interruptions: 0,
        withheld: false,
        doubts: 0,
        gaveUp: false,
        yesOrNoAsked: false,
        readInSilenceAt: null,
        saidAt: now(),
        armAt: null,
        heardForYes: null,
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
      return press(p, key);
    },

    answered(reply: SpokenReply): GateAnswerResult {
      const p = pending;
      if (p === null) return 'not-pending';
      const at = now();
      if (at >= p.expiresAt) {
        close(p, { kind: 'ended', reason: 'expired' });
        return 'not-pending';
      }
      const { answer } = reply;
      if (answer === 'no') return cancel(p) ? 'cancelled' : 'not-pending';
      if (answer !== 'yes') return 'unclear';
      armIfDue(p, at);
      return heardYes(p, reply);
    },

    heard(turn: Turn): void {
      const p = pending;
      if (p === null) return;
      // Whatever the value, the confirmation is held: a value that is not a turn can never be
      // understood, so only a 1, a re-reading or the end lifts that hold.
      p.hold = { turn, reads: true, askedBack: false };
    },

    understood(turn: Turn, then?: ReadAgainReason): void {
      const p = pending;
      const hold = p?.hold ?? null;
      if (p === null || hold === null || hold.turn !== turn) return;
      if (!isCurrentTurn(turn)) return;
      // Asking the turn may have called back into the gate: only this very hold ends.
      if (pending !== p || p.hold !== hold) return;
      p.hold = null;
      // The question is read again for words of the caller, once: not for a hold that came back
      // with a question of the call, whose words had their hold ended before.
      if (then !== undefined && hold.reads) readFor(p, then);
    },

    askedBack(turn: Turn): void {
      const p = pending;
      if (p === null) return;
      // A hold that stands is never replaced or ended here, whoever set it: it is only marked.
      if (p.hold === null) p.hold = { turn, reads: false, askedBack: true };
      else p.hold.askedBack = true;
    },

    interrupted,
    unfinishedPrompt,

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
    silent,
  });
}

export const createConsentGate: CreateConsentGate = (deps) => createGate(deps);
