import {
  isAddition,
  isLineBound,
  isLineChange,
  type DraftId,
  type LineId,
  type Request,
  type RequestId,
  type RequestStatus,
  type Version,
} from '@hear-my-cart/contracts';
import { err, type Result } from '@hear-my-cart/domain/kernel';
import type { DraftDiscardReason } from '@hear-my-cart/domain/requests';

import {
  isLineDraftFacts,
  type AddItemDraftFacts,
  type BasketNotice,
  type BasketView,
  type CallMessage,
  type DraftFacts,
  type DraftRefusal,
  type ItemKey,
  type LineDraftFacts,
  type LineTopicDraftFacts,
  type PlainTopicDraftFacts,
  type SpokenItem,
  type SubmitRefusal,
  type TopicToRaise,
  type WithdrawRefusal,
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
  type Utterance,
  type UtteranceId,
} from '../../session/types.js';
import {
  ANSWER_KEYS,
  ANSWER_KEYS_ALONE,
  ANSWER_TO_SEND,
  ANSWER_TO_WITHDRAW,
  draftReadback,
  offeredReadback,
  withdrawOffer,
  type KeysEnding,
  type WithdrawnKind,
} from '../../templates/readback/index.js';
import { statedByRefusal } from '../resolve/index.js';
import type {
  CashierAsk,
  CreateDraftDialog,
  DialogDeps,
  DraftDialog,
  OfferDropped,
  ProposedChange,
} from '../types.js';
import {
  OFFER_FAILED,
  READBACK_FAILED,
  draftEndedText,
  draftRefusalText,
  keyResultText,
  namedCancelText,
  readbackWithheld,
  statusSentence,
  submitRefusalText,
  unreadKeyText,
  withdrawRefusalText,
  withdrawalEndedText,
  type KeyLine,
} from './spoken.js';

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
 * - The question of a confirmation is followed by one sentence on how to answer it. That says what to
 *   say and names no key, but for these cases, looked at as each reading is sent (`endingOf`). While
 *   speech is paused only a key can be an answer, so the sentence names the keys alone. Once the
 *   caller has asked which keys there are, or once `KEYS_AFTER_FAILED_ANSWERS` answers in a row have
 *   come to nothing, it names the keys beside yes and no. The first lasts until a question about the
 *   bill is answered; so does the second, or until the call has answered other words of the caller or
 *   asked something back (`asking`).
 *   An answer that came to nothing is a clear yes that the gate did not count (`gateAnswer`), a 1
 *   that it held (`gateKey`), or words that asked for nothing the call can take up (`asking`). Two of
 *   them in a row bring the keys on every call, whatever its playback tracker tells of the readings,
 *   so that a caller whose answers fail always hears how else the question can be answered.
 * - A draft's readback states facts of the bill, so no reading of it is said while the call's view
 *   of the bill is not available, the condition under which a question about the bill is not
 *   answered either. Such a reading renders to no words, which the gate treats as no reading: it
 *   says the words of `readbackWithheld` in its place, never arms on that line, and tries the reading
 *   again at 7 or a repeat asked for, after the caller speaks, and whenever the question is to be
 *   asked again. By the state as it is sent, that line has the same three forms as the question, for
 *   the same reasons: how to go on in words, with no key; the keys as well; and the keys alone. Until
 *   a reading renders with words, the gate counts no reading it loses to the caller's speech as an
 *   interrupted readback, since none was said. The draft and its confirmation stay meanwhile.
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
 *   stands as offered, as above, and says nothing about the key. Otherwise, a 1 the gate held, since
 *   words of the caller or a question back of the call were open, counts as an answer that came to
 *   nothing, as a yes that did not count does, and gets no line here: the gate has said that nothing
 *   was sent, or that the request was not withdrawn, and reads the question again, which is worded
 *   after this. Until that reading is sent, a key the gate did not act on gets no line either,
 *   whichever it is: the question is on its way, and answers that key too. This dialog words the
 *   reading itself as it is sent, so it knows by that when the time is over (`Asking.forHeldOne`).
 *   A key the gate did not act on while the draft's reading was not read, as above, with no reading
 *   read since and none in flight, is answered for every such key, by the bill as the line is sent
 *   (`unreadKeyText`): with the words in place of the reading again while the call still cannot
 *   check it, and once it can, that the key did not count and how to hear the request again; either
 *   names the keys. A reading the gate lost to the caller's speech in that time was never sent, and
 *   the gate counts no interrupted readback for it, so after such a loss the request still waits
 *   unread. A key that came too early, or while an interrupted readback waits to be read again, or
 *   after the replays stopped, is answered as well, once per reading of the readback. Should the
 *   gate's count of interrupted readbacks move while nothing has been read since those words, which
 *   the gate as built never does, a reading would have been counted that was never sent: below the
 *   limit, a key then gets a line that gives no reason and names no key, once per reading as well,
 *   never the line for a key that came too early or for an interrupted message. Every such line
 *   shares one coalescing key, so a burst of keys gives one line. A line still waiting is dropped
 *   once the confirmation ends, and one for a request that waits unread once a key or words of the
 *   caller start a later reading; as that line is sent, it is said only if the request still waits
 *   unread, with no reading in flight. For a draft, the line after the replays stopped names 7 by
 *   what a 7 does as the line is sent: while the call cannot check the bill then, a 7 gets the words
 *   in place of a reading, so it says "7 to try again" in place of the words for hearing the request
 *   again. An offer's lines read no view, and their words do not change.
 * - `gateAnswer` is a report as well, of a clear yes or no, and never consent. For a yes that did not
 *   count it ends a withdraw offer that no longer stands, as above, and otherwise counts the answer
 *   as one that came to nothing. It says nothing: the gate has said so, and reads the question again,
 *   which is worded after this. For a no that cancelled a draft after the call had asked back
 *   another question, it has the line for that ending name the request that is gone, since the
 *   caller may have meant the other question.
 * - `asking` tells of words that have the question read again, right before the gate reads it: words
 *   that asked for nothing the call can take up count as an answer that came to nothing, and the row
 *   of them is at least two long after two questions back; the caller may have asked for the keys;
 *   and once the call has answered them, whatever failed before is past. Any of them ends a withdraw
 *   offer that no longer stands, as above. It is told of a question back too (`askedBack`): whatever
 *   failed before is past then as well, and nothing ends. It also says how many answers in a row have
 *   come to nothing (`failedInARow`), for the conversation's own line for such words where no
 *   question follows it.
 * - It says only: why a draft was refused, the same whether a confirmation waits or not, since the
 *   conversation decides whether the question of one that waits is read again after it (`propose`);
 *   why a send or a withdrawal was refused (never a word of success: the request's status is the
 *   controller's to say); how a confirmation ended without consent; which request a new one was read
 *   back in place of (next point); and what happened to a key. The readback, the withdraw offer
 *   and what is said for a yes or a held 1 that did not count are the gate's.
 * - A draft that ends as `replaced`, since a new one is read back in its place, is named as cancelled
 *   ahead of the first reading of the new one, in a line of its own that is said once and never again
 *   (`sayGone`). Not when the new one corrects it: the same line of the bill, with the quantity or
 *   the removal changed, or the same kind of review (`corrects`). The gate waits on the reading
 *   alone, so an answer during that line comes too early, as one during the reading does.
 * - A line that says that a request was not withdrawn never says "Nothing was sent.", since that
 *   request was sent. Each is queued with a say on whether it still holds (`notWithdrawn`): it is
 *   said again only while that request is open and unapproved.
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
 * The words said in place of a draft's readback name their keys from then on too (`keysDue`), and so
 * does the conversation's line for such an answer once the gate has given up on the question
 * (`../controller/conversation.ts`, "Failures in a row"). It is so on every call, whatever its
 * playback tracker tells of the readings.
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

type ProposalKind = ProposedChange['proposal']['kind'];

/** The changes of which one can correct the other: how many of an item are left, none included. */
const CHANGES_QUANTITY: ReadonlySet<string> = new Set<ProposalKind>(['setQuantity', 'remove']);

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

/** What became of the answers to the question of a confirmation. */
interface Asking {
  /**
   * The answers in a row that came to nothing: a clear yes that the gate did not count, a 1 that it
   * held, or words that asked for nothing the call can take up. The words that get the offer of the
   * keypad, after two questions back, make it two at least. None again once the call has answered a
   * question about the bill, has given any other answer after which the question is read again, or
   * has asked the caller something back. It words the next reading (`endingOf`).
   */
  failed: number;
  /**
   * Whether the caller has asked which keys there are, until a question about the bill is answered.
   * It words the next reading too.
   */
  keysAsked: boolean;
  /**
   * The reading that the gate has queued for a 1 it held, until that reading is sent, which this
   * dialog sees as it words it (`readbackSent`). A key that the gate did not act on until then is
   * answered by it, whichever key it is. Null at every other time.
   */
  forHeldOne: UtteranceId | null;
}

/** What is known of the answers to a question that has just been asked for the first time. */
const nothingAnswered = (): Asking => ({ failed: 0, keysAsked: false, forHeldOne: null });

/** A draft confirmation this dialog opened. */
interface DraftRecord {
  readonly kind: 'draft';
  readonly draftId: DraftId;
  /** The line the draft is bound to; null for an addition and for a topic about no line. */
  readonly lineId: LineId | null;
  readonly lineVersion: Version | null;
  /** The item it names: of its line, or of the store for an addition; null for a topic alone. */
  readonly item: SpokenItem | null;
  /**
   * What it asks for: another quantity, the removal, a review of the price or the discount, an item
   * of the store to be added, or a topic for the cashier.
   */
  readonly asks: ProposalKind | 'addItem' | 'topic';
  /** The item of the store that an addition is to add; null for every other draft. */
  readonly added: ItemKey | null;
  /**
   * True for the one draft that the call made by itself: a topic offered after a question whose
   * answer it does not have. Only such a record can be dropped (`DraftDialog.offer`).
   */
  readonly offered: boolean;
  /** Why an offer was dropped, from the moment the gate is asked to end it; null otherwise. */
  dropped: OfferDropped | null;
  /** The words of the reading of an offer that was rendered last; null before the first. */
  read: string | null;
  readonly readings: DraftReadings;
  readonly asking: Asking;
}

/** A withdraw offer this dialog opened. */
interface WithdrawalRecord {
  readonly kind: 'withdrawal';
  readonly requestId: RequestId;
  readonly version: Version;
  readonly item: SpokenItem | null;
  /** What the request is, for the words of the offer. */
  readonly words: WithdrawnKind;
  readonly asking: Asking;
}

type Opened = DraftRecord | WithdrawalRecord;

/** A confirmation being opened, while the gate's `begin` runs. */
interface Opening {
  readonly record: Opened;
  /** True once the gate has reported its end from inside `begin`. */
  claimed: boolean;
}

/** A line queued to name the request that a new one takes the place of (`sayGone`). */
interface GoneLine {
  readonly gone: DraftRecord;
  /** True once the gate has reported that request's confirmation as ended by the new one. */
  replaced: boolean;
}

const sameItem = (one: ItemKey, other: ItemKey): boolean =>
  one.sku === other.sku && one.variant === other.variant;

/**
 * What the call says when an offer of its own ends by itself, word for word: after the caller's
 * silence, when its time is up, and when its item has changed on the bill. It states no fact of the
 * bill, and names no request to ask for again, since the caller asked for none.
 */
export const OFFER_LAPSED = 'All right, nothing was sent.';

/**
 * True when a new request corrects the one that waited, or asks for the same once more: both are
 * about the same line of the bill, and both change its quantity or remove it, or both ask for the
 * same kind of review. It is told by the two drafts, never by the caller's words.
 */
function corrects(next: DraftRecord, gone: DraftRecord): boolean {
  // Bound to no line: an addition corrects an addition of the same item, and a topic corrects none.
  if (next.lineId === null || gone.lineId === null) {
    return next.added !== null && gone.added !== null && sameItem(next.added, gone.added);
  }
  if (next.lineId !== gone.lineId) return false;
  return (
    next.asks === gone.asks || (CHANGES_QUANTITY.has(next.asks) && CHANGES_QUANTITY.has(gone.asks))
  );
}

/** True when the subject is the one the record was opened for. */
function names(record: Opened, subject: ConfirmationSubject): boolean {
  if (record.kind === 'draft')
    return subject.kind === 'draft' && subject.draftId === record.draftId;
  return subject.kind === 'withdrawal' && subject.requestId === record.requestId;
}

export const createDraftDialog: CreateDraftDialog = (deps: DialogDeps): DraftDialog => {
  const { facades, logger, clock } = deps;

  /** Every confirmation this dialog opened that has not been reported consented or ended. */
  const opened = new Map<ConfirmationId, Opened>();
  /** The confirmation being opened, while `begin` runs: it may report its end before it returns. */
  let opening: Opening | null = null;
  /**
   * The session the dialog was last handed, read for its gate only: one view of the session for
   * the whole call, or, for a consent or the end of a confirmation, another view of it, which
   * words the lines that name 6 as they are sent (`../controller/key-places.ts`). Both views have
   * the call's one gate.
   */
  let last: FlowSession | null = null;
  /** The key-result line said last, while it may still be waiting to be sent. */
  let keyLine: UtteranceId | null = null;
  /** The key-result line said last for a request that waited unread (`unreadKeyText`). */
  let withheldLine: UtteranceId | null = null;
  /** Which reading of which confirmation the last line about an early key was for. */
  let keyLineFor: string | null = null;
  /**
   * The line that says a draft was cancelled, from the report of that ending until the report of the
   * key or the answer that ended it: whether it names the request that is gone.
   */
  let cancelledLine: { named: boolean } | null = null;
  /** The line queued last to name a request that a new one takes the place of. */
  let goneLine: GoneLine | null = null;
  /** How many failures this dialog has logged (`draftDialogFailed`, `DraftDialog.failures`). */
  let failuresLogged = 0;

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
   * Whether the call can check the bill now, read as a line about a draft is sent, so that the line
   * says that the bill cannot be checked only when that is so, and its words for 7 say what a 7 would
   * do then (`canCheckBill` in `./spoken.ts`): the condition under which a draft's reading renders
   * with words (`draftReadbackNow`). A view that cannot be read, or whose availability cannot be read,
   * cannot check it. Logs nothing.
   */
  const billCheckable = (): boolean => {
    try {
      return viewNow()?.available === true;
    } catch {
      return false;
    }
  };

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
   * A line as this dialog says it when nobody gives its last sentence about the status another
   * form: in words, "You can ask for its status.", which name no key, and with the key only while
   * speech is paused as the line is sent. Whether a line answers a key is the conversation's to
   * know: it gives the sentence its form after this (`statusSentence`, `../controller/key-places.ts`).
   * The one thing this dialog can tell is how a change was asked for (`askedByKeys`): the refusal
   * of one that came by keys names the key (`byKeys`).
   */
  const inOwnForm = (session: FlowSession, line: string, byKeys: boolean): string => {
    let paused: boolean;
    try {
      paused = session.paused();
    } catch {
      paused = false;
    }
    return statusSentence(line, paused || byKeys ? 'key' : 'words');
  };

  /**
   * Whether a change that is proposed now was asked for by keys: no turn of the caller's speech is
   * live, as one is for every change that was said. Taken as said when that cannot be read.
   */
  const askedByKeys = (session: FlowSession): boolean => {
    try {
      return session.turns.current() === null;
    } catch {
      return false;
    }
  };

  /**
   * Queues a line. `states` says what its words state of the bill (`Utterance.states`), for a line
   * that says so. `byKeys` is true for a line that answers keys (`inOwnForm`).
   */
  const say = (
    session: FlowSession,
    render: () => string,
    { states, stillTrue }: Pick<Utterance, 'states' | 'stillTrue'> = {},
    byKeys = false,
  ): void => {
    try {
      session.speech.say({
        priority: 'answer',
        render: () => inOwnForm(session, render(), byKeys),
        ...(states === undefined ? {} : { states }),
        ...(stillTrue === undefined ? {} : { stillTrue }),
      });
    } catch {
      failed('say');
    }
  };

  /**
   * One line that says that this request was not withdrawn: its words, and whether it may still be
   * said (`Utterance.stillTrue`). It is said once, however the request stands by then. It is said
   * again only while that request is the open one and unapproved: not once it has been withdrawn,
   * approved or closed, not once another request was sent, of which the words would then be taken to
   * speak, and not while the request cannot be read.
   */
  const notWithdrawn = (
    requestId: RequestId,
    words: () => string,
  ): Required<Pick<Utterance, 'render' | 'stillTrue'>> => {
    let worded = false;
    return {
      render: () => {
        worded = true;
        return words();
      },
      stillTrue: () => {
        if (!worded) return true;
        const open = openRequest();
        return open?.requestId === requestId && UNAPPROVED.has(open.status);
      },
    };
  };

  /** Queues a line that says that this request was not withdrawn (`notWithdrawn`). */
  const sayNotWithdrawn = (
    session: FlowSession,
    requestId: RequestId,
    words: () => string,
  ): void => {
    const { render, stillTrue } = notWithdrawn(requestId, words);
    say(session, render, { stillTrue });
  };

  /** Says a key-result line; its id, or null when it could not be queued. */
  const sayKeyLine = (
    session: FlowSession,
    line: Pick<Utterance, 'render' | 'stillTrue'>,
  ): UtteranceId | null => {
    try {
      keyLine = session.speech.say({
        ...line,
        priority: 'answer',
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
   * A later reading has started: a key-result line still waiting for a request that waited unread
   * (`unreadKeyText`) is dropped, since the gate's own speech for that reading follows: the
   * readback, or the words in its place; and if that reading is lost, the same for the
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
   * A new request is about to be opened. When one of this dialog's waits for its answer, the new one
   * takes its place, and a line of its own says that the old one is gone. It is queued before the
   * gate is asked to open the new one, so that it goes ahead of the first reading, which the gate
   * queues as it opens. It is an aside, no part of what the gate waits on: it is said once, and
   * nothing says it again, neither a repeat, a platform error nor the caller's voice cutting it off.
   *
   * It has words only once the gate has reported that the old one ended by being replaced, which it
   * does before the line is sent, and only while the new request waits, looked at as it is sent. It is
   * said also while the call cannot check the bill, and so cannot read the new request back: it states
   * no fact of the bill, and the words said in place of that reading do not tell that the old request
   * is gone. A request that the new one corrects is not named (`corrects`). Gives what takes the line
   * back, for a new request that did not open.
   */
  const sayGone = (session: FlowSession, next: Opened): (() => void) => {
    const gone = pendingRecord();
    const nothing = (): void => undefined;
    if (next.kind !== 'draft' || gone?.kind !== 'draft' || corrects(next, gone)) return nothing;
    // An offer of the call's own was asked for by nobody: nothing says that it is gone.
    if (gone.offered) return nothing;
    const line: GoneLine = { gone, replaced: false };
    let id: UtteranceId | undefined;
    try {
      id = session.speech.sayAside?.(() =>
        line.replaced && keeps(next) ? namedCancelText(gone.item) : '',
      );
    } catch {
      failed('say');
    }
    if (id === undefined) return nothing;
    const queued = id;
    goneLine = line;
    return () => {
      try {
        session.speech.cancel(queued);
      } catch {
        failed('cancel');
      }
    };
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
    const slot: Opening = { record, claimed: false };
    const takeBackGoneLine = sayGone(session, record);
    opening = slot;
    let confirmation: Confirmation | null;
    try {
      confirmation = session.gate.begin(request);
    } catch {
      confirmation = null;
    }
    opening = outer;
    // With no reading of the new request to come, the one it was to replace is not named.
    if (confirmation?.state !== 'reading') takeBackGoneLine();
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

  /**
   * An answer to the question of this confirmation came to nothing: one more in the row, which is
   * then at least `atLeast` long, as the call's own row of failures is counted.
   */
  const answerFailed = ({ asking }: Opened, atLeast = 1): void => {
    asking.failed = Math.max(atLeast, asking.failed + 1);
  };

  /** A reading of the question is being sent: it no longer answers a key that comes from now on. */
  const readbackSent = ({ asking }: Opened): void => {
    asking.forHeldOne = null;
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
   * Whether a line about what waits names its keys beside what to say, while speech is on: once the
   * caller has asked which keys there are, and once `KEYS_AFTER_FAILED_ANSWERS` answers in a row have
   * come to nothing. It is the same on every call, whatever its tracker tells of a reading.
   */
  const keysDue = ({ asking }: Opened): boolean =>
    asking.keysAsked || asking.failed >= KEYS_AFTER_FAILED_ANSWERS;

  /**
   * What follows the question of this confirmation in the reading that is sent now, always one of:
   * - the keys alone while speech is paused, since nothing said can be an answer then;
   * - the keys beside yes and no, once they are due (`keysDue`);
   * - otherwise what to say, which is worded for a request or for an offer (`inWords`).
   */
  const endingOf = <InWords extends string>(
    session: FlowSession,
    record: Opened,
    inWords: InWords,
  ): InWords | KeysEnding => {
    if (speechPaused(session)) return ANSWER_KEYS_ALONE;
    return keysDue(record) ? ANSWER_KEYS : inWords;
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
    if (record.added !== null && TARGET_REFUSALS.has(reason)) {
      sayOvertaken(session, record, () => submitRefusalText(reason, record.item));
      return;
    }
    say(session, () => submitRefusalText(reason, record.item));
  };

  /**
   * An addition whose item has come on the bill since it was read back: nothing was sent, and the
   * line says what the bill shows of that item as it is sent ("Nothing was sent. The bill shows one
   * packet of filter coffee."), with what those words state of the bill. While the view does not show
   * the item on the bill (it was taken off again, or the bill cannot be checked), it says `otherwise`.
   */
  const sayOvertaken = (
    session: FlowSession,
    record: DraftRecord,
    otherwise: () => string,
  ): void => {
    let shown: BasketView = NO_VIEW;
    let onBill = false;
    say(
      session,
      () => {
        shown = viewNow() ?? NO_VIEW;
        onBill = statedByRefusal(shown, 'noChange', record.item).length > 0;
        return onBill ? draftRefusalText(shown, 'noChange', record.item) : otherwise();
      },
      { states: () => (onBill ? statedByRefusal(shown, 'noChange', record.item) : []) },
    );
  };

  /**
   * Asks for the withdrawal once, and acts once when the answer settles. Whether the request was
   * withdrawn is told last (`withdrawn`), once what this dialog says for it is queued.
   */
  const withdraw = (
    consent: Confirmation,
    { requestId }: WithdrawalRecord,
    session: FlowSession,
    withdrawn: (went: boolean) => void,
  ): void => {
    const refused = (reason: WithdrawRefusal | null): void => {
      sayNotWithdrawn(session, requestId, () => withdrawRefusalText(reason));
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
        if (goneLine?.gone === record) goneLine.replaced = true;
        break;
      default:
        // `expired`: the book's own deadline ends the draft. `callEnded`, `laneReset`: the book
        // ends it with the call or the lane.
        break;
    }
    // An offer of the call's own that was dropped: after the caller's silence the call says so in
    // one short line, and after other words of the caller it says nothing about it.
    if (reason === 'cancelled' && record.dropped !== null) {
      if (record.dropped === 'silence') say(session, () => OFFER_LAPSED);
      return;
    }
    // The caller asked for no request and no change, so an offer whose time is up, or whose item has
    // changed on the bill, ends in that same line and no other: it names no request to ask for again,
    // and the change of the item is the reading's to tell.
    if (record.offered && (reason === 'expired' || reason === 'targetChanged')) {
      // One that ended as the gate was asked to open it was never read: nothing is said of it.
      if (opening?.record !== record) say(session, () => OFFER_LAPSED);
      return;
    }
    const words = draftEndedText(reason, record.item);
    if (words === null) return;
    if (reason === 'targetChanged' && record.added !== null) {
      sayOvertaken(session, record, () => words);
      return;
    }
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
    sayNotWithdrawn(session, record.requestId, () => {
      const stillOpen = openRequest()?.requestId === record.requestId;
      return withdrawalEndedText(reason, stillOpen) ?? '';
    });
  };

  /* What the call hears about its basket and its lane. */

  const onNotice = (notice: BasketNotice): void => {
    const record = pendingRecord();
    if (record?.kind !== 'draft') return;
    const { lineId, added } = record;
    if (notice.kind === 'applied') {
      const { event } = notice;
      if (event.kind !== 'lineChanged') return;
      const { after } = event.payload;
      // The target line changed, or the item of an addition has come on the bill.
      const overtaken =
        lineId !== null
          ? after.lineId === lineId
          : added !== null && after.quantity > 0 && sameItem(after, added);
      if (overtaken) endPending('targetChanged');
      return;
    }
    // A view made whole again holds no history of what changed while it was not: the target line
    // is compared as it stands, on the bill at the version that was read back, and the item of an
    // addition by whether the bill shows it now. A line of that item that came and went meanwhile is
    // the gate's to find, by the draft's number, at the yes. A topic alone is bound to nothing.
    const { view } = notice;
    if (!view.available) return;
    if (lineId === null) {
      if (added === null) return;
      const shown = view.lines.some((line) => line.quantity > 0 && sameItem(line.item, added));
      if (shown) endPending('targetChanged');
      return;
    }
    const line = view.lines.find((candidate) => candidate.lineId === lineId);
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
   * view of the bill is not available it renders to no words, and the gate says the words of
   * `readbackWithheld` in its place. Reading the view can end the confirmation (a view made whole
   * again may show the line changed): nothing is read for a confirmation that has ended.
   */
  const draftReadbackNow = (
    session: FlowSession,
    record: DraftRecord,
    facts: DraftFacts,
  ): string => {
    readbackSent(record);
    const view = viewNow();
    if (view === null || !view.available || !keeps(record)) return '';
    const ending = endingOf(session, record, ANSWER_TO_SEND);
    // An offer of the call's own has the short line before its question in every reading. The
    // readback of an addition states the list price only while the store's list can be read.
    const words =
      record.offered && !isLineDraftFacts(facts) && !('storeItem' in facts)
        ? offeredReadback(facts, ending)
        : draftReadback(facts, ending, view.store !== null);
    if (record.offered) record.read = words === '' ? record.read : words;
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

  /** Whether speech is paused now, as a line is sent. When that cannot be told, it counts as on. */
  const pausedNow = (session: FlowSession): boolean => {
    try {
      return session.paused();
    } catch {
      return false;
    }
  };

  const propose = (
    change: ProposedChange,
    session: FlowSession,
  ): Result<LineDraftFacts, DraftRefusal> => {
    let made: Result<LineDraftFacts, DraftRefusal>;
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
      // The refusal alone, also while a confirmation waits: whether its question is read again after
      // it is the conversation's to decide. The line says what its words state of the bill, from the
      // view they were worded from. How the change was asked for is taken now, as the line is
      // queued, and not from what the caller does until it is sent.
      let shown: BasketView = NO_VIEW;
      say(
        session,
        () => {
          shown = viewNow() ?? NO_VIEW;
          return draftRefusalText(shown, reason, item);
        },
        { states: () => statedByRefusal(shown, reason, item) },
        askedByKeys(session),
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
      asks: change.proposal.kind,
      added: null,
      offered: false,
      dropped: null,
      read: null,
      readings: { withheldAt: null, withheldUncounted: false },
      asking: nothingAnswered(),
    };
    // A readback that cannot state the draft exactly is never opened: nothing could ask for a yes.
    const confirmation =
      draftReadback(facts) === ''
        ? null
        : open(session, record, {
            subject: { kind: 'draft', draftId },
            targetVersion: lineVersion,
            currentTargetVersion: () => facades.draft.targetVersion(draftId),
            readback: () => draftReadbackNow(session, record, facts),
            // The gate asks for these only when the reading it waits on rendered to no words.
            readbackWithheld: () => {
              const count = interruptionsOf(session, record);
              record.readings.withheldAt = count;
              record.readings.withheldUncounted = count === null;
              return readbackWithheld(pausedNow(session), keysDue(record));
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

  /** The catalog's item for a key of the store, from the view now; null when it cannot say. */
  const storeItemOf = (item: ItemKey): SpokenItem | null => {
    const view = viewNow();
    if (view === null || !view.available) return null;
    return view.catalog.find((candidate) => sameItem(candidate, item)) ?? null;
  };

  /**
   * A draft of an addition or of a topic, and its confirmation, which reads it back: as `propose`,
   * with the draft facade's own ways to make the two. `offered` is true for the topic that the call
   * proposes by itself: when that draft is refused or cannot be read back, nothing is said of it and
   * no failure is logged, since nobody asked for it.
   */
  const proposeAsk = (
    asked: CashierAsk,
    session: FlowSession,
    offered: boolean,
  ): Result<DraftFacts, DraftRefusal> => {
    let made: Result<AddItemDraftFacts | LineTopicDraftFacts | PlainTopicDraftFacts, DraftRefusal>;
    try {
      made =
        asked.kind === 'addition'
          ? facades.draft.createAddition(asked.item, asked.quantity)
          : facades.draft.createTopic(asked.topic);
    } catch {
      failed('create');
      made = err('unavailable');
    }
    if (!made.ok) {
      const refused = made.error;
      log({ event: 'draftRefused', reason: refused }, 'a draft was refused');
      endIfDraftGone();
      if (offered) return made;
      const item =
        asked.kind === 'addition'
          ? storeItemOf(asked.item)
          : asked.topic.lineId === null
            ? null
            : itemOf(asked.topic.lineId);
      // An item that is on the bill after all is no addition: the line says what the bill shows.
      const reason = refused === 'itemOnBill' ? 'noChange' : refused;
      let shown: BasketView = NO_VIEW;
      say(
        session,
        () => {
          shown = viewNow() ?? NO_VIEW;
          // A number that an addition cannot have is said with the limits of an addition.
          return draftRefusalText(shown, reason, item, asked.kind === 'addition');
        },
        { states: () => statedByRefusal(shown, reason, item) },
        askedByKeys(session),
      );
      return made;
    }

    const facts = made.value;
    const { draftId, expiresAt } = facts.draft;
    const line = 'line' in facts ? facts.line : null;
    const record: DraftRecord = {
      kind: 'draft',
      draftId,
      lineId: line?.lineId ?? null,
      lineVersion: line?.version ?? null,
      item: line?.item ?? ('storeItem' in facts ? facts.storeItem.item : null),
      asks: asked.kind === 'addition' ? 'addItem' : 'topic',
      added: asked.kind === 'addition' ? asked.item : null,
      offered,
      dropped: null,
      read: null,
      readings: { withheldAt: null, withheldUncounted: false },
      asking: nothingAnswered(),
    };
    // A readback that cannot state the draft exactly is never opened: nothing could ask for a yes.
    const confirmation =
      draftReadback(facts) === ''
        ? null
        : open(session, record, {
            subject: { kind: 'draft', draftId },
            targetVersion: facts.targetVersion,
            currentTargetVersion: () => facades.draft.targetVersion(draftId),
            readback: () => draftReadbackNow(session, record, facts),
            readbackWithheld: () => {
              const count = interruptionsOf(session, record);
              record.readings.withheldAt = count;
              record.readings.withheldUncounted = count === null;
              return readbackWithheld(pausedNow(session), keysDue(record));
            },
            expiresAt,
          });
    if (confirmation !== null) {
      if (confirmation.state === 'reading') {
        // Fixed words for the kind of request, and nothing of the item, the topic or the caller.
        const event = offered
          ? 'topicOffered'
          : asked.kind === 'addition'
            ? 'additionReadBack'
            : 'topicReadBack';
        log({ event }, 'a request for the cashier is read back');
        return made;
      }
      // A confirmation that ended as it opened (the call is ending, or the draft's time is up) has
      // been or will be reported as ended, which says so for a request of the caller. An offer that
      // is not being read was not made: the call is told so, and answers the question as it is.
      return offered ? err('unavailable') : made;
    }
    discard(draftId, 'cancelled');
    endIfDraftGone();
    if (offered) return err('unavailable');
    failed('readback');
    say(session, () => READBACK_FAILED);
    return err('unavailable');
  };

  /** The record of the gate's pending confirmation when it is an offer of the call's own. */
  const pendingOffer = (session: FlowSession): DraftRecord | null => {
    let pending: Confirmation | null;
    try {
      pending = session.gate.pending();
    } catch {
      return null;
    }
    const record = pending === null ? undefined : opened.get(pending.id);
    return record?.kind === 'draft' && record.offered ? record : null;
  };

  /**
   * Drops the pending offer of the call's own, and nothing else: it asks the gate to end it as
   * cancelled, which discards its draft (`draftEnded`). It sends, arms and reads nothing, and never
   * asks the request facade. True when the gate ended it.
   */
  const dropOffer = (why: OfferDropped, session: FlowSession): boolean => {
    const record = pendingOffer(session);
    if (record === null) return false;
    record.dropped = why;
    try {
      session.gate.end('cancelled');
    } catch {
      failed('end');
    }
    // The gate may tell of the end only after the step that asked for it: the record keeps why it was
    // dropped until then. It is taken back only when the gate still holds the offer.
    const ended = pendingOffer(session) !== record;
    if (!ended) record.dropped = null;
    return ended;
  };

  const offerWithdrawal = (request: Request, session: FlowSession): void => {
    if (!UNAPPROVED.has(request.status)) return;
    // The offer is bound to the open request as it stands now, which may be newer than the copy
    // it was given.
    const now = openRequest();
    if (now?.requestId !== request.requestId || !UNAPPROVED.has(now.status)) return;
    const { requestId, version } = now;
    // The offer names the item of the request where it has one: of its line, or the item of the
    // store that is to be added. A topic about no line names none.
    const item = isAddition(now) ? storeItemOf(now) : isLineBound(now) ? itemOf(now.lineId) : null;
    const record: WithdrawalRecord = {
      kind: 'withdrawal',
      requestId,
      version,
      item,
      words: isAddition(now) ? 'addition' : isLineChange(now) ? 'change' : 'topic',
      asking: nothingAnswered(),
    };
    const confirmation = open(session, record, {
      subject: { kind: 'withdrawal', requestId },
      targetVersion: version,
      currentTargetVersion: () => {
        const current = openRequest();
        return current?.requestId === requestId ? current.version : null;
      },
      // Rendered as each reading is sent: an offer for a request approved since is never read,
      // even before the call hears of the approval. A key or an answer meanwhile ends the offer
      // (`endIfOfferGone`).
      readback: () => {
        readbackSent(record);
        if (!standsAsOffered(record)) return '';
        return withdrawOffer(
          record.item,
          endingOf(session, record, ANSWER_TO_WITHDRAW),
          record.words,
        );
      },
      expiresAt: clock.now() + WITHDRAW_OFFER_MS,
    });
    if (confirmation !== null) {
      if (confirmation.state === 'reading') {
        log({ event: 'withdrawalOffered' }, 'a withdrawal is offered');
      }
      return;
    }
    failed('offer');
    sayNotWithdrawn(session, requestId, () => OFFER_FAILED);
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
   * The line for a key the gate did not act on while the confirmation is reading, when no draft
   * waits unread (`gateKey` answers a key for one that does first, `unreadKeyText`). With a reading
   * in flight, the key came before that message finished. With none, once the replays have stopped,
   * the key gets the line for that. Before then, the reading is tried again by itself when the wait
   * after the caller's speech ends, and the key came after a message that was said and interrupted,
   * unless a reading counted since those words was never sent (`lostUnsent`, which the gate as built
   * never makes true). Then no message was interrupted, and none is sure to come: while the bill
   * cannot be checked, what is said when the wait ends is the words said in place of a reading, not
   * the readback, and a key after them does not count either. So that key gets a line that gives no
   * reason and names no key.
   */
  const keyLineOf = (pending: Confirmation, record: Opened): KeyLine => {
    if (pending.utteranceId !== null) return 'early';
    if (pending.interruptions >= MAX_INTERRUPTED_READBACKS) return 'stopped';
    return lostUnsent(record, pending) ? 'lost' : 'interrupted';
  };

  return Object.freeze({
    propose(change: ProposedChange, session: FlowSession): Result<LineDraftFacts, DraftRefusal> {
      last = session;
      try {
        return propose(change, session);
      } catch {
        failed('propose');
        return err('unavailable');
      }
    },

    proposeAsk(asked: CashierAsk, session: FlowSession): Result<DraftFacts, DraftRefusal> {
      last = session;
      try {
        return proposeAsk(asked, session, false);
      } catch {
        failed('propose');
        return err('unavailable');
      }
    },

    offer: Object.freeze({
      open(topic: TopicToRaise, session: FlowSession): boolean {
        last = session;
        try {
          return proposeAsk({ kind: 'topic', topic }, session, true).ok;
        } catch {
          return false;
        }
      },
      pending(session: FlowSession, words?: string): boolean {
        try {
          const record = pendingOffer(session);
          if (record === null) return false;
          return words === undefined || (record.read !== null && record.read === words);
        } catch {
          return false;
        }
      },
      drop(why: OfferDropped, session: FlowSession): boolean {
        last = session;
        try {
          return dropOffer(why, session);
        } catch {
          failed('end');
          return false;
        }
      },
    }),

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
        else withdraw(confirmation, record, session, withdrawn);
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
        // A 7, a re-prompt or a held 1 started a later reading: a line still waiting that says the
        // request was not read is not said after it.
        if (result === 'repeating' || result === 'reprompted' || result === 'held') {
          dropWithheldLine(session);
        }
        if (pending === null) return;
        const record = opened.get(pending.id);
        if (record === undefined) return;
        if (result === 'held') {
          // The gate says that it did not count, and reads the question again, worded after this.
          answerFailed(record);
          record.asking.forHeldOne = pending.utteranceId;
          return;
        }
        // Every other result is said elsewhere or not at all: a consent, a 2 and a stale 1 end the
        // confirmation, which `confirmationEnded` speaks for; a re-prompt is the session's; a key
        // the gate ignored or that reads the readback again needs no words.
        if (result !== 'discarded' || pending.state !== 'reading') return;
        // The reading for a held 1 is still to be sent: it answers this key too, whichever it is.
        const { forHeldOne } = record.asking;
        if (forHeldOne !== null && pending.utteranceId === forHeldOne) return;
        // The draft's reading was not read, because the bill could not be checked, and no reading
        // has been read since: every key the gate did not act on meanwhile gets the line for that
        // (`unreadKeyText`), also once the replays have stopped and after readings lost to the
        // caller's speech before they were sent, which the gate does not count; never the line for
        // an early key or an interrupted message, which would be untrue there. As the line is sent,
        // the bill is read first, since that can end the confirmation. Then the line is said only if
        // all of that is still so and no reading is in flight: the words said in place of a reading
        // while the bill cannot be checked, and otherwise that the request can be heard again.
        // Should the gate's count move since those words with nothing read, which the gate as built
        // never does, a key gets the line that gives no reason (`lostUnsent`), or the line for the
        // replays having stopped once they have.
        if (record.kind === 'draft' && withheldNow(record, pending)) {
          const draft = record;
          const { id } = pending;
          withheldLine = sayKeyLine(session, {
            render: () => {
              const checkable = billCheckable();
              if (!stillWithheld(session, id, draft)) return '';
              return unreadKeyText(checkable, pausedNow(session));
            },
          });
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
        const words = (): string =>
          keyResultText(line, record.kind, !namesSeven || billCheckable());
        sayKeyLine(
          session,
          record.kind === 'draft' ? { render: words } : notWithdrawn(record.requestId, words),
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
      again(reason: ReadAgainReason, session: FlowSession, atLeast?: number): void {
        last = session;
        try {
          if (endIfOfferGone()) return;
          const record = pendingRecord();
          if (record === null) return;
          if (reason === 'unclear') answerFailed(record, atLeast);
          else if (reason === 'answered') record.asking.failed = 0;
          else if (reason === 'asked') record.asking.keysAsked = true;
          dropWithheldLine(session);
        } catch {
          failed('question');
        }
      },
      askedBack(): void {
        const asking = pendingRecord()?.asking;
        if (asking !== undefined) asking.failed = 0;
      },
      answered(): void {
        const asking = pendingRecord()?.asking;
        if (asking === undefined) return;
        asking.failed = 0;
        asking.keysAsked = false;
      },
      failedInARow(): number {
        return pendingRecord()?.asking.failed ?? 0;
      },
    }),

    failures: Object.freeze({
      get count(): number {
        return failuresLogged;
      },
    }),
  });
};
