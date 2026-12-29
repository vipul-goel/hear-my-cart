import type {
  DraftId,
  LineId,
  Request,
  RequestId,
  RequestStatus,
  Version,
} from '@hear-my-cart/contracts';
import { err, type Result } from '@hear-my-cart/domain/kernel';
import type { DraftDiscardReason } from '@hear-my-cart/domain/requests';

import type {
  BasketNotice,
  BasketView,
  CallMessage,
  DraftFacts,
  DraftRefusal,
  SpokenItem,
  SubmitRefusal,
  WithdrawRefusal,
} from '../../../services/facade.js';
import {
  MAX_INTERRUPTED_READBACKS,
  UNCOUNTED_YES_REASONS,
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationId,
  type ConfirmationRequest,
  type ConfirmationSubject,
  type ConsumedKeyResult,
  type FlowSession,
  type PendingAnswerResult,
  type ReadAgainReason,
  type ReadingContext,
  type Utterance,
  type UtteranceId,
} from '../../session/types.js';
import {
  ANSWER_KEYS,
  ANSWER_KEYS_ALONE,
  draftReadback,
  withdrawOffer,
  type QuestionEnding,
} from '../../templates/readback/index.js';
import { statedByRefusal } from '../resolve/index.js';
import type { CreateDraftDialog, DialogDeps, DraftDialog, ProposedChange } from '../types.js';
import {
  OFFER_FAILED,
  READBACK_FAILED,
  READBACK_WITHHELD,
  draftEndedText,
  draftRefusalText,
  keyResultText,
  namedCancelText,
  submitRefusalText,
  withdrawRefusalText,
  withdrawalEndedText,
  type KeyLine,
  type StillWaiting,
} from './spoken.js';
import { waitingStage, type Waiting, type WaitingStage } from './waiting.js';

/*
 * The draft dialog of one call: a validated change becomes a draft, its readback is read through
 * the consent gate, and a request is sent only from `consented`, after one fresh key 1 or one clear
 * spoken yes once the readback has finished. The same gate offers to withdraw an open request that
 * is still unapproved.
 *
 * What it keeps to:
 * - Only `consented` sends or withdraws, and only for a confirmation this dialog opened that the
 *   gate reports as consumed and no longer holds as pending: it calls `submit` for a draft, or
 *   `withdraw` for a withdrawal, once, with that confirmation as the consent. It keeps the IDs of
 *   the confirmations it opened; a consent or an ending for any other ID does nothing, and neither
 *   does a report of a confirmation the gate has not closed. Nothing else here calls either. Of each
 *   consent to withdraw it tells the conversation once whether the request was withdrawn, as soon as
 *   that is known (`withdrawn`).
 * - A refused draft opens nothing. It leaves an earlier draft and its confirmation as they were,
 *   unless the earlier draft is no longer current (the book replaced it before the refusal): then
 *   that confirmation ends without a word as `replaced`, since a yes or a 1 for it could only fail.
 * - A draft ends by consent, by 2, a clear spoken no or the keypad menu (`cancelled`), by pause, by
 *   its own expiry, by a new draft (`replaced`), when its target line changes, and when the call ends
 *   or the lane is reset. No other words end one, but for a change they ask for: the gate replays an
 *   interrupted readback by itself.
 * - The question of a confirmation is read as it is, and names no key, but for these cases, looked at
 *   as each reading is sent (`endingOf`). While speech is paused only a key can be an answer, so it
 *   is read with the keys alone. Once the caller has asked which keys there are, or once
 *   `KEYS_AFTER_FAILED_ANSWERS` answers in a row have come to nothing, it is read with the keys that
 *   answer it as well, until a question about the bill is answered. Answers that came to nothing
 *   bring the keys only when the playback tracker has told anything of a reading of this
 *   confirmation: until then a 1 could not count either, and is not offered. Such an answer is a
 *   clear yes that the gate did not count (`gateAnswer`), or words that asked for nothing the call can
 *   take up (`asking`).
 * - A draft's readback states facts of the bill, so no reading of it is said while the call's view
 *   of the bill is not available, the condition under which a question about the bill is not
 *   answered either. Such a reading renders to no words, which the gate treats as no reading: it
 *   says `READBACK_WITHHELD` in its place, never arms on that line, and tries the reading again at
 *   7, after the caller speaks, and whenever the question is to be asked again. Until a reading
 *   renders with words, the gate counts no reading it loses to the caller's speech as an interrupted
 *   readback, since none was said. The draft and its confirmation stay meanwhile.
 * - A withdraw offer is bound to the open request as it stands when it is made, and only while
 *   that request is unapproved. It ends by consent, by 2, a clear spoken no or the keypad menu
 *   (`cancelled`), by pause, by its own expiry after `WITHDRAW_OFFER_MS`, by another confirmation
 *   (`replaced`), when the call ends or the lane is reset, and as `targetChanged` when the request's
 *   status changes or the cashier approves it. Its words are said only while the request still stands
 *   as offered, so no reading or replay offers a request that was approved before the call heard of
 *   it. While it no longer stands, any key the gate takes ends it at once, and so does a clear yes,
 *   or anything the caller says that has its question read again, before the gate's own words are
 *   sent: a 2 and a no as `cancelled`, and any other as `targetChanged`. The keys the gate leaves to
 *   the call are not reported here: the hash key, once the replays have stopped, and a star that
 *   pauses speech end it as ever, and a star that turns speech on again leaves it waiting.
 * - It hears the call's basket and messages from the moment it is built:
 *   - a change of the target line, or a view made whole again that shows the line changed or gone,
 *     ends the pending draft confirmation as `targetChanged`;
 *   - a status announcement of the offered request at another version, or the notice that the
 *     cashier approved it (`approvedWaiting`, since an approval itself is not announced), ends the
 *     pending withdraw offer as `targetChanged`;
 *   - the lane's end, or the end of the link, ends the pending confirmation as `laneReset`.
 *   Inside such a delivery it only reads, ends a confirmation, discards a draft and queues words.
 *   The gate's own check of the target version at consent stays as the second guard.
 * - `gateKey` is a report, never consent. It first ends a withdraw offer whose request no longer
 *   stands as offered, as above, and says nothing about the key. Otherwise, a 1 the gate held is
 *   answered with words saying it did not count, then naming the request still waiting and the
 *   keys that act on it as the confirmation stands when the line is sent, as `waiting` gives it
 *   (below). The gate holds a 1 only while armed, so the line names 1, 2 and 7 unless the
 *   confirmation has changed by then: once the replays have stopped it names 7, 2 and the hash key,
 *   and while it is being read again, after a 7, or counts as being read, it names no request and
 *   no key. A key the gate did not act on while the draft's reading was not read, as above, with
 *   no reading read since and none in flight, is answered with `READBACK_WITHHELD` again, for every
 *   such key. A reading the gate lost to the caller's speech in that time was never sent, and the
 *   gate counts no interrupted readback for it, so after such a loss those words still stand. A
 *   key that came too early, or while an interrupted readback waits to be read again, or after the
 *   replays stopped, is answered as well, once per reading of the readback. Should the gate's count
 *   of interrupted readbacks move while nothing has been read since `READBACK_WITHHELD`, which the
 *   gate as built never does, a reading would have been counted that was never sent: below the
 *   limit, a key then gets a line that gives no reason and names no key, once per reading as well,
 *   never the line for a key that came too early or for an interrupted message. Every such line
 *   shares one coalescing key, so a burst of keys gives one line. A line still waiting is dropped
 *   once the confirmation ends, and one with `READBACK_WITHHELD` once a 7 or a re-prompt starts a
 *   later reading; as that line is sent, it is said only if those words still stand, with no
 *   reading in flight. The line for a held 1 answers no speech turn until the conversation tells
 *   of a repeat asked for in speech that went to the last answer again after the line was first
 *   worded (`answers.again`), whether or not that repeat says this line; from then, it answers the
 *   turn of the latest such repeat, and names the request and its keys only once that turn is
 *   known to have been reported to the gate as worked out (`asAnswered`). For a draft, the line
 *   for a held 1 and the line after the replays stopped name 7 by what a 7 does as the line is
 *   sent: while the call cannot check the bill then, a 7 gets `READBACK_WITHHELD`, so they say "7
 *   to try again" in place of the words for hearing the request again. The line for a held 1
 *   reads the view before the confirmation, since reading it can end the confirmation. An offer's
 *   lines read no view, and their words do not change.
 * - `gateAnswer` is a report as well, of a clear yes or no, and never consent. For a yes that did not
 *   count it ends a withdraw offer that no longer stands, as above, and otherwise counts the answer
 *   as one that came to nothing. It says nothing: the gate has said so, and reads the question again,
 *   which is worded after this. For a no that cancelled a draft after the call had asked back
 *   another question, it has the line for that ending name the request that is gone, since the
 *   caller may have meant the other question.
 * - `waiting` gives the confirmation waiting now as a line said now words it, for the controller's
 *   refusals and its help, and here for the refusal of a draft and the line for a held 1
 *   (`stageOf`): the gate's own state, except that a draft whose reading was not read, as above,
 *   with no reading read since (a reading lost before it was sent is not read), counts as being
 *   read, also once the replays have stopped, since the gate then tries that reading again by
 *   itself once the caller has spoken; and an offer whose request no longer stands as offered
 *   counts as being read in every state, since any key the gate takes ends it. Lines name no key
 *   for either. It only reads: the gate's pending confirmation, this dialog's records, and for an
 *   offer the open request.
 * - It says only: why a draft was refused, followed in the same line, while a confirmation of this
 *   dialog waits for its answer, by what is still waiting and the keys that act on it, as `waiting`
 *   gives it when the line is sent (nothing while it is being read, nothing after `notLinked` or
 *   `basketClosed`, when that request could not be sent either, nothing after a reason with no
 *   words of its own, and nothing in answer to a speech turn that is not known by then to have
 *   been reported to the gate as worked out, since a 1 might not count, also when a later spoken
 *   repeat says the line again in answer to its own turn: `answers`; for a draft still waiting,
 *   "7 to try again" while the view read for the line shows that the bill cannot be checked); why
 *   a send or a withdrawal was refused (never a word of success: the request's status is the
 *   controller's to say); how a confirmation ended without consent; and what happened to a key.
 *   The readback, the withdraw offer and what is said for a yes that did not count are the gate's.
 * - Every failure of a step it takes is logged (`draftDialogFailed`) and counted (`failures`). A
 *   read that fails on its own (of the view, the open request, the current draft or the gate's
 *   pending confirmation) is neither logged nor counted: it answers as if there were nothing there,
 *   except that a consent or an end reported while the gate cannot be read counts as not the
 *   gate's, so that nothing is done (`heldByGate`). The conversation takes a failure logged while
 *   it handles a speech turn (as the turn arrives, or while its answer is acted on) as a failed
 *   step of that turn, which it then does not report to the gate as worked out. A failure logged at
 *   any other time, such as for a key, marks no turn.
 * - Log lines carry fixed words only: never a key, a transcript, spoken text or an amount.
 */

/** How long a withdraw offer stays open: as long as a draft. */
export const WITHDRAW_OFFER_MS = 45_000;

/**
 * From this many failed answers in a row, the question of a confirmation is read with the keys that
 * answer it as well (docs/FEATURES.md, section 6.5): the call has then failed to understand twice.
 * That is so only on a call on which a 1 can count, as far as is known (`endingOf`).
 */
export const KEYS_AFTER_FAILED_ANSWERS = 2;

/** The one coalescing key of every line about a key the gate took. */
export const KEY_RESULT_COALESCE_KEY = 'draftKeyResult';

/** The request states a withdrawal is offered in: before the cashier approved. */
const UNAPPROVED: ReadonlySet<RequestStatus> = new Set<RequestStatus>([
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
]);

/** What the gate made of a clear yes that did not count and left its confirmation pending. */
const ASKED_AGAIN: ReadonlySet<PendingAnswerResult> = new Set<PendingAnswerResult>(
  UNCOUNTED_YES_REASONS.filter((reason) => reason !== 'stale'),
);

/** Words read when the view could not be read: they state no fact about the bill. */
const NO_VIEW: BasketView = Object.freeze({ available: false, reason: 'gap' });

/** The refusals of a send that mean the target line is no longer the one read back. */
const TARGET_REFUSALS: ReadonlySet<SubmitRefusal> = new Set<SubmitRefusal>([
  'targetChanged',
  'lineChanged',
  'lineNotActive',
  'lineNotFound',
  'staleVersion',
]);

/** What the dialog knows of the readings of a draft's readback. */
interface DraftReadings {
  /**
   * The gate's count of interrupted readbacks at the moment it said the words in place of a
   * reading with no words; null until then, and again once a reading renders with words. The gate
   * marks its confirmation at that same rendering and keeps the mark until a reading renders with
   * words, which clears this too; while the mark stands it counts no reading it loses to the
   * caller's speech, so its count stays at this value. A count that has moved on all the same
   * would mean that a reading was counted that was never sent: one that was sent would have
   * rendered, and reset or set this again (`lostUnsent`).
   */
  withheldAt: number | null;
  /**
   * True when the words were said in place of a reading while the gate's count could not be read,
   * so `withheldAt` stayed null; false again once a count is recorded or a reading renders with
   * words. With no count to compare, `stageOf` takes the words as still standing while no reading
   * is in flight, as the gate's mark does: a line then names no key.
   */
  withheldUncounted: boolean;
}

/**
 * What became of the answers to the question of a confirmation, for how its next reading ends
 * (`endingOf`). An answered question about the bill sets both back.
 */
interface Asking {
  /**
   * The answers in a row that came to nothing: a clear yes that the gate did not count, or words
   * that asked for nothing the call can take up.
   */
  failed: number;
  /** Whether the caller has asked which keys there are. */
  keysAsked: boolean;
}

/** A draft confirmation this dialog opened. */
interface DraftRecord {
  readonly kind: 'draft';
  readonly draftId: DraftId;
  readonly lineId: LineId;
  readonly lineVersion: Version;
  readonly item: SpokenItem;
  readonly readings: DraftReadings;
  readonly asking: Asking;
}

/** A withdraw offer this dialog opened. */
interface WithdrawalRecord {
  readonly kind: 'withdrawal';
  readonly requestId: RequestId;
  readonly version: Version;
  readonly item: SpokenItem | null;
  readonly asking: Asking;
}

type Opened = DraftRecord | WithdrawalRecord;

/** True when the subject is the one the record was opened for. */
function names(record: Opened, subject: ConfirmationSubject): boolean {
  if (record.kind === 'draft')
    return subject.kind === 'draft' && subject.draftId === record.draftId;
  return subject.kind === 'withdrawal' && subject.requestId === record.requestId;
}

/** The answer to a speech turn that the conversation is acting on, or has acted on. */
interface Answer {
  /**
   * True once the conversation has said that it reported the turn to the gate as worked out, false
   * once it has said that it did not; null until it has said.
   */
  reported: boolean | null;
}

/**
 * The confirmation waiting for its answer, as a line in answer to a speech turn words it: as it
 * stands once the turn is known to have been reported to the gate as worked out, and for a line
 * that answers no speech turn; otherwise as being read, so that the line is said alone and names no
 * key, since the gate may still hold the confirmation for that turn and a 1 would then not count.
 * The turn is the one the line was said for, if any, until the conversation tells of a repeat
 * asked for in speech that went to the last answer again after the line was first worded
 * (`answers.again`), whether or not that repeat says this line; from then, the turn of the latest
 * such repeat (`answerAsSaid`). For the refusal of a draft (`Waiting`) and the line for a held 1
 * (`StillWaiting`) alike.
 */
function asAnswered<W extends { readonly stage: WaitingStage }>(
  answer: Answer | null,
  waiting: W | null,
): W | null {
  if (waiting === null || answer === null || answer.reported === true) return waiting;
  return { ...waiting, stage: 'reading' };
}

export const createDraftDialog: CreateDraftDialog = (deps: DialogDeps): DraftDialog => {
  const { facades, logger, clock } = deps;

  /** Every confirmation this dialog opened that has not been reported consented or ended. */
  const opened = new Map<ConfirmationId, Opened>();
  /** The confirmation being opened, while `begin` runs: it may report its end before it returns. */
  let opening: { readonly record: Opened; claimed: boolean } | null = null;
  /**
   * The session the dialog was last handed, read for its gate only: one view of the session for
   * the whole call, or, for a consent or the end of a confirmation, another view of it, which
   * words the lines that name 6 as they are sent (`../controller/key-places.ts`). Both views have
   * the call's one gate.
   */
  let last: FlowSession | null = null;
  /** The key-result line said last, while it may still be waiting to be sent. */
  let keyLine: UtteranceId | null = null;
  /** The key-result line said last with the words said in place of a reading. */
  let withheldLine: UtteranceId | null = null;
  /** Which reading of which confirmation the last line about an early key was for. */
  let keyLineFor: string | null = null;
  /**
   * The line that says a draft was cancelled, from the report of that ending until the report of the
   * key or the answer that ended it: whether it names the request that is gone.
   */
  let cancelledLine: { named: boolean } | null = null;
  /** How many failures this dialog has logged (`draftDialogFailed`, `DraftDialog.failures`). */
  let failuresLogged = 0;
  /** The answer to a speech turn the conversation is acting on now, from `begin` to `end`. */
  let answering: Answer | null = null;
  /**
   * The last repeat asked for in speech that went to the last answer again, rather than to help, as
   * the conversation told it (`answers.again`): the answer to its turn, and how many such repeats
   * there have been.
   */
  let spokenRepeat: { readonly answer: Answer | null; readonly count: number } = {
    answer: null,
    count: 0,
  };

  /**
   * The answer a line of this dialog is worded by, each time the queue renders it to send it
   * (`asAnswered`): `own`, the answer to the turn it was said for (null for a line that answers no
   * speech turn), the first time; at any later time, once the conversation has told of a repeat
   * asked for in speech that went to the last answer again, rather than to help, since the first
   * time (`answers.again`), the answer to the turn of the latest such repeat, which the line may
   * then be said again for.
   */
  const answerAsSaid = (own: Answer | null): (() => Answer | null) => {
    let firstAt: number | null = null;
    return () => {
      if (firstAt === null) {
        firstAt = spokenRepeat.count;
        return own;
      }
      return spokenRepeat.count > firstAt ? spokenRepeat.answer : own;
    };
  };

  const log = (fields: Readonly<Record<string, string>>, message: string): void => {
    try {
      logger.info(fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  const failed = (step: string): void => {
    failuresLogged += 1;
    try {
      logger.warn({ event: 'draftDialogFailed', step }, 'the draft dialog failed at a step');
    } catch {
      // A failing log line never stops the call.
    }
  };

  const viewNow = (): BasketView | null => {
    try {
      return facades.query.view();
    } catch {
      return null;
    }
  };

  /**
   * Whether the call can check the bill with this view: the condition under which a draft's
   * reading renders with words (`draftReadbackNow`). A view that could not be read, or whose
   * availability cannot be read, cannot check it. Logs nothing.
   */
  const canCheck = (view: BasketView | null): boolean => {
    try {
      return view !== null && view.available;
    } catch {
      return false;
    }
  };

  /**
   * Whether the call can check the bill now, read as a line about a draft is sent, so that the
   * words for 7 say what a 7 would do then (`canCheckBill` in `./spoken.ts`). It reads the view,
   * which can end the confirmation (a view made whole again may show the line changed), so a line
   * reads it before it reads the confirmation.
   */
  const billCheckable = (): boolean => canCheck(viewNow());

  const openRequest = (): Request | null => {
    try {
      return facades.request.open();
    } catch {
      return null;
    }
  };

  /** The item a line holds, from the view now, on the bill or removed; null when it cannot say. */
  const itemOf = (lineId: LineId): SpokenItem | null => {
    const view = viewNow();
    if (view === null || !view.available) return null;
    const line =
      view.lines.find((candidate) => candidate.lineId === lineId) ??
      view.removed.find((candidate) => candidate.lineId === lineId);
    return line?.item ?? null;
  };

  /**
   * Queues a line. `states` says what its words state of the bill (`Utterance.states`), for a line
   * that says so.
   */
  const say = (session: FlowSession, render: () => string, states?: Utterance['states']): void => {
    try {
      session.speech.say({
        priority: 'answer',
        render,
        ...(states === undefined ? {} : { states }),
      });
    } catch {
      failed('say');
    }
  };

  /** Says a key-result line; its id, or null when it could not be queued. */
  const sayKeyLine = (session: FlowSession, render: () => string): UtteranceId | null => {
    try {
      keyLine = session.speech.say({
        priority: 'answer',
        render,
        coalesceKey: KEY_RESULT_COALESCE_KEY,
      });
      return keyLine;
    } catch {
      failed('say');
      return null;
    }
  };

  /** A key-result line still waiting is not said once its confirmation has ended. */
  const dropKeyLine = (session: FlowSession): void => {
    const waiting = keyLine;
    keyLine = null;
    withheldLine = null;
    if (waiting === null) return;
    try {
      session.speech.cancel(waiting);
    } catch {
      failed('cancel');
    }
  };

  /**
   * A later reading has started: a key-result line still waiting with the words said in place of
   * an earlier reading is dropped, since the gate's own speech for that reading follows: the
   * readback, or those words again in its place; and if that reading is lost, the same for the
   * reading the gate tries again after the caller's speech. Said while a reading is under way, or
   * after one was said with words, the line would be untrue. A newer key-result line has already
   * taken its place in the queue, and stays.
   */
  const dropWithheldLine = (session: FlowSession): void => {
    const waiting = withheldLine;
    withheldLine = null;
    if (waiting !== null && waiting === keyLine) dropKeyLine(session);
  };

  const discard = (draftId: DraftId, reason: DraftDiscardReason): void => {
    try {
      facades.draft.discard(draftId, reason);
    } catch {
      failed('discard');
    }
  };

  const currentDraftId = (): DraftId | null => {
    try {
      return facades.draft.current()?.draft.draftId ?? null;
    } catch {
      return null;
    }
  };

  /** True while the open request is the offered one, at the offered version, and unapproved. */
  const standsAsOffered = (record: WithdrawalRecord): boolean => {
    const current = openRequest();
    return (
      current?.requestId === record.requestId &&
      current.version === record.version &&
      UNAPPROVED.has(current.status)
    );
  };

  /**
   * After `begin` failed: a confirmation the gate made pending for this subject before it failed is
   * not one this dialog keeps, so nothing could act on it. It ends at once, for a reason this
   * dialog says nothing about, instead of taking keys until it expires.
   */
  const endUnkept = (session: FlowSession, record: Opened): void => {
    try {
      const pending = session.gate.pending();
      if (pending === null || opened.has(pending.id) || !names(record, pending.subject)) return;
      session.gate.end('replaced');
    } catch {
      failed('end');
    }
  };

  /**
   * Opens a confirmation at the gate and keeps its ID; null when the gate refused the request. An
   * ending the gate reports from inside `begin`, before its ID is known, is claimed by subject.
   */
  const open = (
    session: FlowSession,
    record: Opened,
    request: ConfirmationRequest,
  ): Confirmation | null => {
    const outer = opening;
    const slot = { record, claimed: false };
    opening = slot;
    let confirmation: Confirmation | null;
    try {
      confirmation = session.gate.begin(request);
    } catch {
      confirmation = null;
    }
    opening = outer;
    if (confirmation === null) {
      endUnkept(session, record);
      return null;
    }
    if (!slot.claimed) opened.set(confirmation.id, record);
    return confirmation;
  };

  /** The record of a confirmation this dialog opened, taken so that it is acted on once. */
  const take = (confirmation: Confirmation): Opened | null => {
    const record = opened.get(confirmation.id);
    if (record === undefined) return null;
    opened.delete(confirmation.id);
    return record;
  };

  /** As `take`, and the ending of a confirmation `begin` is still opening. */
  const takeEnded = (confirmation: Confirmation, reason: ConfirmationEndReason): Opened | null => {
    const known = take(confirmation);
    if (known !== null) return known;
    const slot = opening;
    if (slot === null || slot.claimed) return null;
    if (reason !== 'expired' && reason !== 'callEnded') return null;
    if (!names(slot.record, confirmation.subject)) return null;
    slot.claimed = true;
    return slot.record;
  };

  /** True while the record is kept: its confirmation has not been reported consented or ended. */
  const keeps = (record: Opened): boolean => {
    const slot = opening;
    if (slot?.record === record) return !slot.claimed;
    return [...opened.values()].includes(record);
  };

  /** The record of the pending confirmation, when this dialog opened it. */
  const pendingRecord = (): Opened | null => {
    const session = last;
    if (session === null) return null;
    let pending: Confirmation | null;
    try {
      pending = session.gate.pending();
    } catch {
      return null;
    }
    return pending === null ? null : (opened.get(pending.id) ?? null);
  };

  /** Ends the pending confirmation, which the caller checked is this dialog's. */
  const endPending = (reason: 'targetChanged' | 'laneReset' | 'replaced'): void => {
    const session = last;
    if (session === null) return;
    try {
      session.gate.end(reason);
    } catch {
      failed('end');
    }
  };

  /**
   * A pending draft confirmation of this dialog whose draft is no longer the call's current one
   * could only fail at a yes or a 1: it ends without a word.
   */
  const endIfDraftGone = (): void => {
    const record = pendingRecord();
    if (record?.kind === 'draft' && currentDraftId() !== record.draftId) endPending('replaced');
  };

  /**
   * A pending withdraw offer whose request no longer stands as offered ends now: no answer can
   * withdraw the request, and a reading of the offer has no words. A reading sent from then on cannot
   * arm the gate, and the gate's own check of the request's version refuses a yes or a 1 after one
   * said before. The gate drops its own lines for the offer that are still unsent, and the ending
   * says that the status changed. The offer stays when the gate cannot be read here, or fails to end
   * it. True when it was one.
   */
  const endIfOfferGone = (): boolean => {
    const offered = pendingRecord();
    if (offered?.kind !== 'withdrawal' || standsAsOffered(offered)) return false;
    endPending('targetChanged');
    return true;
  };

  /** An answer to the question of this confirmation came to nothing. */
  const answerFailed = ({ asking }: Opened): void => {
    asking.failed += 1;
  };

  /** Whether speech is paused now. When that cannot be read, it is taken as heard. */
  const speechPaused = (session: FlowSession): boolean => {
    try {
      return session.paused();
    } catch {
      return false;
    }
  };

  /**
   * How the question of this confirmation ends in the reading that is sent now:
   * - with the keys alone while speech is paused, since nothing said can be an answer then;
   * - with the keys beside yes and no, once the caller has asked which keys there are;
   * - the same once answers have failed, but only when the tracker has told anything of a reading of
   *   this confirmation. On a call whose tracker never does, a 1 can count no more than a yes;
   * - otherwise with the question itself.
   */
  const endingOf = (
    session: FlowSession,
    { asking }: Opened,
    reading: ReadingContext,
  ): QuestionEnding => {
    if (speechPaused(session)) return ANSWER_KEYS_ALONE;
    if (asking.keysAsked) return ANSWER_KEYS;
    const failed = asking.failed >= KEYS_AFTER_FAILED_ANSWERS;
    return failed && reading.playbackKnown() ? ANSWER_KEYS : '';
  };

  /**
   * True when the gate still holds this confirmation as pending. The gate stops holding a
   * confirmation before it reports its consent or its end, so such a report is not the gate's.
   * When the gate cannot be asked, the answer is true, so that nothing is done.
   */
  const heldByGate = (session: FlowSession, confirmation: Confirmation): boolean => {
    try {
      return session.gate.pending()?.id === confirmation.id;
    } catch {
      return true;
    }
  };

  /* Sending and withdrawing: from `consented` only. */

  const send = (consent: Confirmation, record: DraftRecord, session: FlowSession): void => {
    let result: Result<Request, SubmitRefusal>;
    try {
      result = facades.request.submit(consent);
    } catch {
      failed('submit');
      discard(record.draftId, 'cancelled');
      say(session, () => submitRefusalText(null, record.item));
      return;
    }
    if (result.ok) {
      log({ event: 'requestSent' }, 'a request was sent');
      return;
    }
    const reason = result.error;
    log({ event: 'requestSendRefused', reason }, 'a request was not sent');
    discard(record.draftId, TARGET_REFUSALS.has(reason) ? 'targetChanged' : 'cancelled');
    say(session, () => submitRefusalText(reason, record.item));
  };

  /**
   * Asks for the withdrawal once, and acts once when the answer settles. Whether the request was
   * withdrawn is told last (`withdrawn`), once what this dialog says for it is queued.
   */
  const withdraw = (
    consent: Confirmation,
    session: FlowSession,
    withdrawn: (went: boolean) => void,
  ): void => {
    const refused = (reason: WithdrawRefusal | null): void => {
      say(session, () => withdrawRefusalText(reason));
      withdrawn(false);
    };
    let answer: Promise<Result<Request, WithdrawRefusal>>;
    try {
      answer = Promise.resolve(facades.request.withdraw(consent));
    } catch {
      failed('withdraw');
      refused(null);
      return;
    }
    void answer.then(
      (result) => {
        if (result.ok) {
          log({ event: 'requestWithdrawn' }, 'a request was withdrawn');
          withdrawn(true);
          return;
        }
        log({ event: 'withdrawalRefused', reason: result.error }, 'a request was not withdrawn');
        refused(result.error);
      },
      () => {
        failed('withdraw');
        refused(null);
      },
    );
  };

  /* How a confirmation ended without consent. */

  const draftEnded = (
    record: DraftRecord,
    reason: ConfirmationEndReason,
    session: FlowSession,
  ): void => {
    switch (reason) {
      case 'cancelled':
      case 'paused':
      case 'targetChanged':
        discard(record.draftId, reason);
        break;
      case 'replaced':
        // A new draft has already replaced this one. Anything else that replaced the readback
        // leaves a draft no key can send: it ends too.
        if (currentDraftId() === record.draftId) discard(record.draftId, 'cancelled');
        break;
      default:
        // `expired`: the book's own deadline ends the draft. `callEnded`, `laneReset`: the book
        // ends it with the call or the lane.
        break;
    }
    const words = draftEndedText(reason, record.item);
    if (words === null) return;
    if (reason !== 'cancelled') {
      say(session, () => words);
      return;
    }
    // The report of what ended it comes right after this one, before the line is sent (`gateAnswer`).
    const line = { named: false };
    cancelledLine = line;
    say(session, () => (line.named ? namedCancelText(record.item) : words));
  };

  const withdrawalEnded = (
    record: WithdrawalRecord,
    reason: ConfirmationEndReason,
    session: FlowSession,
  ): void => {
    if (withdrawalEndedText(reason, true) === null) return;
    say(session, () => {
      const stillOpen = openRequest()?.requestId === record.requestId;
      return withdrawalEndedText(reason, stillOpen) ?? '';
    });
  };

  /* What the call hears about its basket and its lane. */

  const onNotice = (notice: BasketNotice): void => {
    const record = pendingRecord();
    if (record?.kind !== 'draft') return;
    if (notice.kind === 'applied') {
      const { event } = notice;
      if (event.kind === 'lineChanged' && event.payload.after.lineId === record.lineId) {
        endPending('targetChanged');
      }
      return;
    }
    // A view made whole again holds no history of what changed while it was not: the target line
    // is compared as it stands, on the bill at the version that was read back.
    const { view } = notice;
    if (!view.available) return;
    const line = view.lines.find((candidate) => candidate.lineId === record.lineId);
    if (line?.version !== record.lineVersion) endPending('targetChanged');
  };

  const onMessage = (message: CallMessage): void => {
    if (message.kind === 'link') {
      if (message.link === null && pendingRecord() !== null) endPending('laneReset');
      return;
    }
    const { announcement } = message;
    if (announcement.kind === 'laneEnded') {
      if (pendingRecord() !== null) endPending('laneReset');
      return;
    }
    const record = pendingRecord();
    if (record?.kind !== 'withdrawal') return;
    switch (announcement.kind) {
      case 'requestStatus': {
        const { request } = announcement;
        if (request.requestId === record.requestId && request.version !== record.version) {
          endPending('targetChanged');
        }
        return;
      }
      case 'approvedWaiting':
        // An approval is not announced as a status: this notice is how the call hears of it.
        if (announcement.requestId === record.requestId) endPending('targetChanged');
        return;
      default:
        return;
    }
  };

  try {
    facades.query.onNotice((notice) => {
      try {
        onNotice(notice);
      } catch {
        failed('notice');
      }
    });
  } catch {
    failed('subscribe');
  }
  try {
    facades.session.onMessage((message) => {
      try {
        onMessage(message);
      } catch {
        failed('message');
      }
    });
  } catch {
    failed('subscribe');
  }

  /* The dialog. */

  /**
   * A draft's readback, as each reading is sent. It states facts of the bill, so while the call's
   * view of the bill is not available it renders to no words, and the gate says `READBACK_WITHHELD`
   * in its place. Reading the view can end the confirmation (a view made whole again may show the
   * line changed): nothing is read for a confirmation that has ended.
   */
  const draftReadbackNow = (
    session: FlowSession,
    record: DraftRecord,
    facts: DraftFacts,
    reading: ReadingContext,
  ): string => {
    const view = viewNow();
    if (view === null || !view.available || !keeps(record)) return '';
    const words = draftReadback(facts, endingOf(session, record, reading));
    if (words !== '') {
      record.readings.withheldAt = null;
      record.readings.withheldUncounted = false;
    }
    return words;
  };

  /**
   * The gate's count of interrupted readbacks of the draft's confirmation now; null when it is not
   * the pending confirmation or the gate cannot be read. Asked while the gate renders a reading:
   * with no readback in flight, reading the gate changes nothing.
   */
  const interruptionsOf = (session: FlowSession, record: DraftRecord): number | null => {
    try {
      const now = session.gate.pending();
      return now !== null && names(record, now.subject) ? now.interruptions : null;
    } catch {
      return null;
    }
  };

  /**
   * True while the draft's confirmation stands as it did when the words were last said in place of
   * a reading, because the bill could not be checked: still reading, with no reading in flight, and
   * the gate's count of interrupted readbacks where it was then. A reading lost to the caller's
   * speech since leaves it true: nothing was read, and the gate counts no such loss and keeps its
   * mark. Then a 7 reads it again, as the words said in its place promise. A reading that renders
   * with words clears the record, and so ends this.
   */
  const withheldNow = (record: DraftRecord, now: Confirmation): boolean =>
    record.readings.withheldAt !== null &&
    now.state === 'reading' &&
    now.utteranceId === null &&
    now.interruptions === record.readings.withheldAt;

  /** The same, for the draft's confirmation as the gate holds it now: asked as a line is sent. */
  const stillWithheld = (
    session: FlowSession,
    id: ConfirmationId,
    record: DraftRecord,
  ): boolean => {
    try {
      const now = session.gate.pending();
      return now?.id === id && withheldNow(record, now);
    } catch {
      return false;
    }
  };

  /**
   * The state a line said now words the dialog's pending confirmation in (`waiting`): the gate's
   * own state (`waitingStage`), with two exceptions that a line names no key for.
   * - A draft whose reading was not read, with no reading read since (`withheldNow`), is being
   *   read, also once the replays have stopped: the gate then tries that reading again by itself
   *   when the wait after the caller's speech ends. This follows the gate's own mark: set as the
   *   reading it waits on renders to no words, which `readbackWithheld` records here, and ended
   *   only when a reading renders with words, which clears the record here too. Starting a later
   *   reading ends neither. While that reading is in flight the gate's own state gives the stage;
   *   if it is lost to the caller's speech, which the gate does not count while its mark stands,
   *   `withheldNow` holds again; if it renders to no words, the record is set again. If the gate's
   *   count could not be read as the words were said, the words count as standing while no
   *   reading is in flight, until a reading renders with words (`withheldUncounted`).
   * - An offer whose request no longer stands as offered is being read, in every state. Its
   *   readings render to no words, which the gate marks the same way, though nothing is said in
   *   their place and so nothing is recorded here; and any key the gate takes ends it (`gateKey`).
   */
  const stageOf = (record: Opened, now: Confirmation): WaitingStage => {
    if (record.kind === 'withdrawal') {
      return standsAsOffered(record) ? waitingStage(now) : 'reading';
    }
    const uncounted =
      record.readings.withheldUncounted && now.state === 'reading' && now.utteranceId === null;
    return withheldNow(record, now) || uncounted ? 'reading' : waitingStage(now);
  };

  /**
   * The dialog's pending confirmation as a line said now words it (`waiting`): what waits, the item
   * its request is for, and the state it is in (`stageOf`). Null when nothing is pending, when the
   * pending confirmation is not one this dialog opened, or when the gate cannot be read. It reads
   * only: no gate call but `pending`, and nothing kept or changed.
   */
  const waitingNow = (session: FlowSession): Waiting | null => {
    try {
      const now = session.gate.pending();
      if (now === null) return null;
      const record = opened.get(now.id);
      if (record === undefined || !names(record, now.subject)) return null;
      return { subject: record.kind, item: record.item, stage: stageOf(record, now) };
    } catch {
      return null;
    }
  };

  const propose = (
    change: ProposedChange,
    session: FlowSession,
  ): Result<DraftFacts, DraftRefusal> => {
    let made: Result<DraftFacts, DraftRefusal>;
    try {
      made = facades.draft.create(change.lineId, change.proposal);
    } catch {
      failed('create');
      made = err('unavailable');
    }
    if (!made.ok) {
      const reason = made.error;
      const item = itemOf(change.lineId);
      log({ event: 'draftRefused', reason }, 'a draft was refused');
      // A refusal leaves the earlier draft, unless the book had already replaced it.
      endIfDraftGone();
      // One line: the refusal, then what still waits for its answer as it stands when the line is
      // sent, unless the line answers a speech turn not known by then to have been reported to the
      // gate as worked out, its own or, said again, a later spoken repeat's: then the refusal alone
      // (`asAnswered`). The view is read first, since reading it can end the confirmation; it also
      // decides the words for 7 of a draft still waiting. The line says what its words state of the
      // bill, from that same view.
      const answer = answerAsSaid(answering);
      let shown: BasketView = NO_VIEW;
      say(
        session,
        () => {
          const view = viewNow() ?? NO_VIEW;
          shown = view;
          const checkable = canCheck(view);
          const waiting = asAnswered(answer(), waitingNow(session));
          return draftRefusalText(view, reason, item, waiting, checkable);
        },
        () => statedByRefusal(shown, reason, item),
      );
      return made;
    }

    const facts = made.value;
    const { draftId, lineId, lineVersion, expiresAt } = facts.draft;
    const record: DraftRecord = {
      kind: 'draft',
      draftId,
      lineId,
      lineVersion,
      item: facts.line.item,
      readings: { withheldAt: null, withheldUncounted: false },
      asking: { failed: 0, keysAsked: false },
    };
    // A readback that cannot state the draft exactly is never opened: nothing could ask for a yes.
    const confirmation =
      draftReadback(facts) === ''
        ? null
        : open(session, record, {
            subject: { kind: 'draft', draftId },
            targetVersion: lineVersion,
            currentTargetVersion: () => facades.draft.targetVersion(draftId),
            readback: (reading) => draftReadbackNow(session, record, facts, reading),
            // The gate asks for these only when the reading it waits on rendered to no words.
            readbackWithheld: () => {
              const count = interruptionsOf(session, record);
              record.readings.withheldAt = count;
              record.readings.withheldUncounted = count === null;
              return READBACK_WITHHELD;
            },
            expiresAt,
          });
    if (confirmation !== null) {
      // A confirmation that ended as it opened (the call is ending, or the draft's time is up) has
      // been or will be reported as ended, which says so.
      if (confirmation.state === 'reading') log({ event: 'draftReadBack' }, 'a draft is read back');
      return made;
    }
    failed('readback');
    discard(draftId, 'cancelled');
    // The new draft replaced any earlier one in the book, so a confirmation still pending for an
    // earlier draft could send nothing: it ends as replaced.
    endIfDraftGone();
    say(session, () => READBACK_FAILED);
    return err('unavailable');
  };

  const offerWithdrawal = (request: Request, session: FlowSession): void => {
    if (!UNAPPROVED.has(request.status)) return;
    // The offer is bound to the open request as it stands now, which may be newer than the copy
    // it was given.
    const now = openRequest();
    if (now?.requestId !== request.requestId || !UNAPPROVED.has(now.status)) return;
    const { requestId, version } = now;
    const record: WithdrawalRecord = {
      kind: 'withdrawal',
      requestId,
      version,
      item: itemOf(now.lineId),
      asking: { failed: 0, keysAsked: false },
    };
    const confirmation = open(session, record, {
      subject: { kind: 'withdrawal', requestId },
      targetVersion: version,
      currentTargetVersion: () => {
        const current = openRequest();
        return current?.requestId === requestId ? current.version : null;
      },
      // Rendered as each reading is sent: an offer for a request approved since is never read, even
      // before the call hears of the approval. A key or an answer meanwhile ends the offer
      // (`endIfOfferGone`).
      readback: (reading) =>
        standsAsOffered(record)
          ? withdrawOffer(record.item, endingOf(session, record, reading))
          : '',
      expiresAt: clock.now() + WITHDRAW_OFFER_MS,
    });
    if (confirmation !== null) {
      if (confirmation.state === 'reading') {
        log({ event: 'withdrawalOffered' }, 'a withdrawal is offered');
      }
      return;
    }
    failed('offer');
    say(session, () => OFFER_FAILED);
  };

  /**
   * What the line for a held 1 names of the confirmation, read as the line is sent: the item its
   * request is for, and the state it is in, as `waiting` gives it (`stageOf`). Null when it is no
   * longer the pending confirmation or the gate cannot be read; the line then names no key.
   */
  const stillWaitingNow = (
    session: FlowSession,
    id: ConfirmationId,
    record: Opened,
  ): StillWaiting | null => {
    try {
      const now = session.gate.pending();
      return now?.id === id ? { item: record.item, stage: stageOf(record, now) } : null;
    } catch {
      return null;
    }
  };

  /**
   * True when nothing has been read of the draft since the words were last said in place of a
   * reading of it, and the gate's count of interrupted readbacks has moved since. A reading sent
   * in that time would have rendered: with words, which ends this, or with none, replaced by those
   * words again, which records the count then and so ends this too. So a reading counted in that
   * time was never sent, and no message was interrupted. The gate as built never makes this true:
   * from those words until a reading renders with words it keeps its mark and counts no reading it
   * loses. This stays as a guard, so that a count that differs from the one recorded never gets
   * the line for an interrupted message.
   */
  const lostUnsent = (record: Opened, now: Confirmation): boolean =>
    record.kind === 'draft' &&
    record.readings.withheldAt !== null &&
    now.interruptions !== record.readings.withheldAt;

  /**
   * The line for a key the gate did not act on while the confirmation is reading, when the words
   * said in place of a draft's reading do not stand (`gateKey` answers such keys with those words
   * first). With a reading in flight, the key came before that message finished. With none, once
   * the replays have stopped, the key gets the line for that. Before then, the reading is tried
   * again by itself when the wait after the caller's speech ends, and the key came after a message
   * that was said and interrupted, unless a reading counted since those words was never sent
   * (`lostUnsent`, which the gate as built never makes true). Then no message was interrupted, and
   * none is sure to come: while the bill cannot be checked, what is said when the wait ends is the
   * words said in place of a reading, not the readback, and a key after them does not count
   * either. So that key gets a line that gives no reason and names no key.
   */
  const keyLineOf = (pending: Confirmation, record: Opened): KeyLine => {
    if (pending.utteranceId !== null) return 'early';
    if (pending.interruptions >= MAX_INTERRUPTED_READBACKS) return 'stopped';
    return lostUnsent(record, pending) ? 'lost' : 'interrupted';
  };

  return Object.freeze({
    propose(change: ProposedChange, session: FlowSession): Result<DraftFacts, DraftRefusal> {
      last = session;
      try {
        return propose(change, session);
      } catch {
        failed('propose');
        return err('unavailable');
      }
    },

    offerWithdrawal(request: Request, session: FlowSession): void {
      last = session;
      try {
        offerWithdrawal(request, session);
      } catch {
        failed('offer');
      }
    },

    consented(
      confirmation: Confirmation,
      session: FlowSession,
      withdrawn: (went: boolean) => void = () => undefined,
    ): void {
      last = session;
      /** Whether the request facade was asked: only then is there an answer to wait for. */
      let asked = false;
      try {
        // Only the gate's report of the one consent sends anything: it gives the confirmation as
        // consumed, and no longer holds it as pending.
        if (confirmation.state !== 'consumed' || heldByGate(session, confirmation)) return;
        const record = take(confirmation);
        if (record === null) return;
        dropKeyLine(session);
        if (!names(record, confirmation.subject)) {
          failed('consent');
          return;
        }
        asked = true;
        if (record.kind === 'draft') send(confirmation, record, session);
        else withdraw(confirmation, session, withdrawn);
      } catch {
        failed('consent');
      } finally {
        if (!asked && confirmation.subject.kind === 'withdrawal') withdrawn(false);
      }
    },

    confirmationEnded(
      confirmation: Confirmation,
      reason: ConfirmationEndReason,
      session: FlowSession,
    ): void {
      last = session;
      cancelledLine = null;
      try {
        // The gate reports an ending with the confirmation closed, cancelled or expired, and no
        // longer pending.
        if (confirmation.state !== 'cancelled' && confirmation.state !== 'expired') return;
        if (heldByGate(session, confirmation)) return;
        const record = takeEnded(confirmation, reason);
        if (record === null) return;
        dropKeyLine(session);
        if (record.kind === 'draft') draftEnded(record, reason, session);
        else withdrawalEnded(record, reason, session);
      } catch {
        failed('ending');
      }
    },

    gateKey(result: ConsumedKeyResult, pending: Confirmation | null, session: FlowSession): void {
      last = session;
      cancelledLine = null;
      try {
        // First, whatever the gate did with the key, short of ending the offer itself: a withdraw
        // offer whose request no longer stands as offered ends now. Only a key the gate took comes
        // here: a star, or the hash key once the replays have stopped, goes to the call, and a star
        // that turns speech on again ends nothing.
        if (endIfOfferGone()) return;
        // A 7 or a re-prompt started a later reading: a line still waiting with the words said in
        // place of an earlier reading is not said after it.
        if (result === 'repeating' || result === 'reprompted') dropWithheldLine(session);
        if (pending === null) return;
        const record = opened.get(pending.id);
        if (record === undefined) return;
        if (result === 'held') {
          // Which request still waits, and which keys act on it, as it stands when this is sent.
          // The line answers no speech turn until the conversation tells of a repeat asked for in
          // speech that went to the last answer again after the line was first worded
          // (`answers.again`), whether or not that repeat says this line; from then, it answers
          // the turn of the latest such repeat (`asAnswered`). For a draft, the bill as the line
          // is sent decides the words for 7, read before the confirmation, since reading the view
          // can end it; an offer's words do not depend on it, and its line reads no view.
          const { id } = pending;
          const answer = answerAsSaid(null);
          sayKeyLine(session, () => {
            const checkable = record.kind !== 'draft' || billCheckable();
            const waiting = asAnswered(answer(), stillWaitingNow(session, id, record));
            return keyResultText('held', record.kind, waiting, checkable);
          });
          return;
        }
        // Every other result is said elsewhere or not at all: a consent, a 2 and a stale 1 end the
        // confirmation, which `confirmationEnded` speaks for; a re-prompt is the session's; a key
        // the gate ignored or that reads the readback again needs no words.
        if (result !== 'discarded' || pending.state !== 'reading') return;
        // The draft's reading was not read, because the bill could not be checked, and no reading
        // has been read since: every key the gate did not act on meanwhile gets the words said in
        // its place, also once the replays have stopped and after readings lost to the caller's
        // speech before they were sent, which the gate does not count; never the line for an
        // early key or an interrupted message, which would be untrue there. As the line is sent,
        // it is said only if all of that is still so and no reading is in flight. Should the
        // gate's count move since those words with nothing read, which the gate as built never
        // does, a key gets the line that gives no reason (`lostUnsent`), or the line for the
        // replays having stopped once they have.
        if (record.kind === 'draft' && withheldNow(record, pending)) {
          const draft = record;
          const { id } = pending;
          withheldLine = sayKeyLine(session, () =>
            stillWithheld(session, id, draft) ? READBACK_WITHHELD : '',
          );
          return;
        }
        const reading = pending.utteranceId ?? `after${String(pending.interruptions)}`;
        const token = `${pending.id}:${reading}`;
        if (token === keyLineFor) return;
        keyLineFor = token;
        const line = keyLineOf(pending, record);
        // Of these lines only the one after the replays stopped names 7. For a draft, the bill as
        // it is sent decides its words for 7; the other lines, and an offer's, read no view.
        const namesSeven = line === 'stopped' && record.kind === 'draft';
        sayKeyLine(session, () =>
          keyResultText(line, record.kind, null, !namesSeven || billCheckable()),
        );
      } catch {
        failed('key');
      }
    },

    gateAnswer(
      result: PendingAnswerResult,
      pending: Confirmation | null,
      session: FlowSession,
    ): void {
      last = session;
      const cancelled = cancelledLine;
      cancelledLine = null;
      try {
        if (result === 'cancelled') {
          // After a question the call has asked back, the caller may have meant the no for that
          // one: the line that waits says which request is gone.
          if (cancelled !== null && session.speech.askedBackLast?.() === true)
            cancelled.named = true;
          return;
        }
        // A yes that counted, or that found the target changed, ended the confirmation: that is
        // spoken for already. Any other did not count: the gate says so and reads the question
        // again, worded after this report. But an offer whose request no longer stands as offered
        // ends now, as it does for a key.
        if (!ASKED_AGAIN.has(result) || endIfOfferGone()) return;
        const record = pending === null ? undefined : opened.get(pending.id);
        if (record === undefined) return;
        answerFailed(record);
        dropWithheldLine(session);
      } catch {
        failed('answer');
      }
    },

    asking: Object.freeze({
      again(reason: ReadAgainReason, session: FlowSession): void {
        last = session;
        try {
          if (endIfOfferGone()) return;
          const record = pendingRecord();
          if (record === null) return;
          if (reason === 'unclear') answerFailed(record);
          else if (reason === 'asked') record.asking.keysAsked = true;
          dropWithheldLine(session);
        } catch {
          failed('question');
        }
      },
      answered(): void {
        const asking = pendingRecord()?.asking;
        if (asking === undefined) return;
        asking.failed = 0;
        asking.keysAsked = false;
      },
    }),

    waiting(session: FlowSession): Waiting | null {
      // Reads only: no gate call but `pending`, and nothing kept or changed.
      return waitingNow(session);
    },

    failures: Object.freeze({
      get count(): number {
        return failuresLogged;
      },
    }),

    answers: Object.freeze({
      begin(): void {
        answering = { reported: null };
      },
      end(reported: boolean): void {
        const answer = answering;
        answering = null;
        if (answer !== null) answer.reported = reported;
      },
      again(): void {
        spokenRepeat = { answer: answering, count: spokenRepeat.count + 1 };
      },
    }),
  });
};
