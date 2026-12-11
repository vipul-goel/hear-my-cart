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
  type Confirmation,
  type ConfirmationEndReason,
  type ConfirmationId,
  type ConfirmationRequest,
  type ConfirmationSubject,
  type ConsumedKeyResult,
  type FlowSession,
  type UtteranceId,
} from '../../session/types.js';
import { draftReadback, withdrawOffer } from '../../templates/readback/index.js';
import type { CreateDraftDialog, DialogDeps, DraftDialog, ProposedChange } from '../types.js';
import {
  OFFER_FAILED,
  READBACK_FAILED,
  draftEndedText,
  draftRefusalText,
  keyResultText,
  submitRefusalText,
  withdrawRefusalText,
  withdrawalEndedText,
  type KeyLine,
} from './spoken.js';

/*
 * The draft dialog of one call: a validated change becomes a draft, its readback is read through
 * the consent gate, and a request is sent only from `consented`, after one fresh key 1 once the
 * readback has finished. The same gate offers to withdraw an open request that is still
 * unapproved.
 *
 * What it keeps to:
 * - Only `consented` sends or withdraws, and only for a confirmation this dialog opened that the
 *   gate reports as consumed and no longer holds as pending: it calls `submit` for a draft, or
 *   `withdraw` for a withdrawal, once, with that confirmation as the consent. It keeps the IDs of
 *   the confirmations it opened; a consent or an ending for any other ID does nothing, and neither
 *   does a report of a confirmation the gate has not closed. Nothing else here calls either.
 * - A refused draft opens nothing. It leaves an earlier draft and its confirmation as they were,
 *   unless the earlier draft is no longer current (the book replaced it before the refusal): then
 *   that confirmation ends without a word as `replaced`, since a 1 for it could only fail.
 * - A draft ends by consent, by 2 or the keypad menu (`cancelled`), by pause, by its own expiry,
 *   by a new draft (`replaced`), when its target line changes, and when the call ends or the lane
 *   is reset. Speech never ends one: the gate replays an interrupted readback by itself.
 * - A withdraw offer is bound to the open request as it stands when it is made, and only while
 *   that request is unapproved. It ends by consent, by 2 or the keypad menu (`cancelled`), by
 *   pause, by its own expiry after `WITHDRAW_OFFER_MS`, by another confirmation (`replaced`), when
 *   the call ends or the lane is reset, and as `targetChanged` when the request's status changes or
 *   the cashier approves it. Its words are said only while the request still stands as offered, so
 *   no reading or replay offers a request that was approved before the call heard of it; and any
 *   key while it no longer stands ends it at once as `targetChanged`, before the gate's own words
 *   about that key are sent.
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
 *   answered with words saying it did not count and giving the confirmation's keys again, and a
 *   key that came too early is answered as well, once per reading of the readback. Every such line
 *   shares one coalescing key, so a burst of keys gives one line, and a line still waiting is
 *   dropped once the confirmation ends.
 * - It says only: why a draft was refused, why a send or a withdrawal was refused (never a word of
 *   success: the request's status is the controller's to say), how a confirmation ended without
 *   consent, and what happened to a key. The readback and the withdraw offer are the gate's.
 * - Log lines carry fixed words only: never a key, a transcript, spoken text or an amount.
 */

/** How long a withdraw offer stays open: as long as a draft. */
export const WITHDRAW_OFFER_MS = 45_000;

/** The one coalescing key of every line about a key the gate took. */
export const KEY_RESULT_COALESCE_KEY = 'draftKeyResult';

/** The request states a withdrawal is offered in: before the cashier approved. */
const UNAPPROVED: ReadonlySet<RequestStatus> = new Set<RequestStatus>([
  'QUEUED',
  'DELIVERED',
  'DISCUSS',
]);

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

/** A draft confirmation this dialog opened. */
interface DraftRecord {
  readonly kind: 'draft';
  readonly draftId: DraftId;
  readonly lineId: LineId;
  readonly lineVersion: Version;
  readonly item: SpokenItem;
}

/** A withdraw offer this dialog opened. */
interface WithdrawalRecord {
  readonly kind: 'withdrawal';
  readonly requestId: RequestId;
  readonly version: Version;
  readonly item: SpokenItem | null;
}

type Opened = DraftRecord | WithdrawalRecord;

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
  let opening: { readonly record: Opened; claimed: boolean } | null = null;
  /** The session the dialog was last handed: the same frozen object for the whole call. */
  let last: FlowSession | null = null;
  /** The key-result line said last, while it may still be waiting to be sent. */
  let keyLine: UtteranceId | null = null;
  /** Which reading of which confirmation the last line about an early key was for. */
  let keyLineFor: string | null = null;

  const log = (fields: Readonly<Record<string, string>>, message: string): void => {
    try {
      logger.info(fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  const failed = (step: string): void => {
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

  const say = (session: FlowSession, render: () => string): void => {
    try {
      session.speech.say({ priority: 'answer', render });
    } catch {
      failed('say');
    }
  };

  const sayKeyLine = (session: FlowSession, render: () => string): void => {
    try {
      keyLine = session.speech.say({
        priority: 'answer',
        render,
        coalesceKey: KEY_RESULT_COALESCE_KEY,
      });
    } catch {
      failed('say');
    }
  };

  /** A key-result line still waiting is not said once its confirmation has ended. */
  const dropKeyLine = (session: FlowSession): void => {
    const waiting = keyLine;
    keyLine = null;
    if (waiting === null) return;
    try {
      session.speech.cancel(waiting);
    } catch {
      failed('cancel');
    }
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
   * could only fail at a 1: it ends without a word.
   */
  const endIfDraftGone = (): void => {
    const record = pendingRecord();
    if (record?.kind === 'draft' && currentDraftId() !== record.draftId) endPending('replaced');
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

  /** Asks for the withdrawal once, and acts once when the answer settles. */
  const withdraw = (consent: Confirmation, session: FlowSession): void => {
    const refused = (reason: WithdrawRefusal | null): void => {
      say(session, () => withdrawRefusalText(reason));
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
    if (words !== null) say(session, () => words);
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
      say(session, () => draftRefusalText(viewNow() ?? NO_VIEW, reason, item));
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
    };
    // A readback that cannot state the draft exactly is never opened: nothing could invite a 1.
    const confirmation =
      draftReadback(facts) === ''
        ? null
        : open(session, record, {
            subject: { kind: 'draft', draftId },
            targetVersion: lineVersion,
            currentTargetVersion: () => facades.draft.targetVersion(draftId),
            readback: () => draftReadback(facts),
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
    };
    const confirmation = open(session, record, {
      subject: { kind: 'withdrawal', requestId },
      targetVersion: version,
      currentTargetVersion: () => {
        const current = openRequest();
        return current?.requestId === requestId ? current.version : null;
      },
      // Rendered as each reading is sent: an offer for a request approved since is never read, even
      // before the call hears of the approval. A key meanwhile ends the offer (`gateKey`).
      readback: () => (standsAsOffered(record) ? withdrawOffer(record.item) : ''),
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

  const keyLineOf = (pending: Confirmation): KeyLine => {
    if (pending.utteranceId !== null) return 'early';
    return pending.interruptions >= MAX_INTERRUPTED_READBACKS ? 'stopped' : 'interrupted';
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

    consented(confirmation: Confirmation, session: FlowSession): void {
      last = session;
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
        if (record.kind === 'draft') send(confirmation, record, session);
        else withdraw(confirmation, session);
      } catch {
        failed('consent');
      }
    },

    confirmationEnded(
      confirmation: Confirmation,
      reason: ConfirmationEndReason,
      session: FlowSession,
    ): void {
      last = session;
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
      try {
        // First, whatever the gate did with the key: a withdraw offer whose request no longer
        // stands as offered has no words to read, so the gate would wait on a reading that never
        // plays. It ends now, and the gate drops its own lines for it that are still unsent: a
        // re-prompt, or the offer read again. Its ending says the status changed.
        const offered = pendingRecord();
        if (offered?.kind === 'withdrawal' && !standsAsOffered(offered)) {
          endPending('targetChanged');
          return;
        }
        if (pending === null) return;
        const record = opened.get(pending.id);
        if (record === undefined) return;
        if (result === 'held') {
          sayKeyLine(session, () => keyResultText('held', record.kind));
          return;
        }
        // Every other result is said elsewhere or not at all: a consent, a 2 and a stale 1 end the
        // confirmation, which `confirmationEnded` speaks for; a re-prompt is the session's; a key
        // the gate ignored or that reads the readback again needs no words.
        if (result !== 'discarded' || pending.state !== 'reading') return;
        const reading = pending.utteranceId ?? `after${String(pending.interruptions)}`;
        const token = `${pending.id}:${reading}`;
        if (token === keyLineFor) return;
        keyLineFor = token;
        const line = keyLineOf(pending);
        sayKeyLine(session, () => keyResultText(line, record.kind));
      } catch {
        failed('key');
      }
    },
  });
};
