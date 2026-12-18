import type {
  BasketId,
  BlockedCloseAction,
  CallHandle,
  DraftId,
  EpochMs,
  Event,
  Generation,
  LaneLabel,
  LanePairingStatus,
  PairingCode,
  PairingOfferId,
  PairingVoidReason,
  Request,
  RequestCard,
  RequestId,
} from '@hear-my-cart/contracts';
import type { RegisterCommand } from './commands/api.js';
import type { IdSource, RandomSource } from './kernel/index.js';

/*
 * The contract every domain reducer keeps.
 *
 * A reducer takes its current state, an action and a `DomainContext`, and returns a `Step`: the
 * new state plus a list of effects, an unchanged state for an action with nothing to do, or a
 * refusal with a typed reason. Reducers never read a clock, draw randomness, start a timer or
 * write anywhere: the server performs the effects, in list order, after the step returns.
 *
 * Effects are plain data with no functions inside, so a test can compare them with `toEqual` and
 * a step can be logged or replayed.
 *
 * Order across reducers. The server performs every effect of one step, in list order, before it
 * feeds any event that step published into another reducer. When a lane step closes a basket
 * generation (End) or replaces it (Reset), the server performs, in this order: the lane step's
 * effects; then, for End from SCANNING or Reset, the `terminate` of that generation's request
 * book (`laneCancelled` or `laneReset`) and its effects; then pairing's `basketClosed` naming the
 * generation End closed, or `laneReset` naming the generation Reset started, and its effects. The
 * server reduces and performs these steps as one serial step: no other action for that lane, its
 * request books or pairing runs between them. End from READY gives the request book no `terminate`,
 * since the lane refuses it while a request is open. A submit of a draft left there is refused on
 * the CLOSED basket, and the draft ends at its own deadline at the latest: when the call's link
 * ends, the server asks on its scheduler's next turn to discard that call's own draft
 * (`discardDraft`, `cancelled`), which can be refused. An announcement to a basket goes to the call
 * linked to that generation when the announce effect is performed (see `AnnounceEffect`). So the
 * End or Reset words, and the request book's words on a request that End or Reset expired, reach
 * the call that was linked when the lane step returned; then its link ends, and nothing said
 * afterwards about that generation reaches a call. An APPROVED_PENDING or UNCERTAIN request is not
 * expired and `terminate` says nothing about it: what the request book says about it later goes to
 * a generation that no call is linked to and none can link to (End's closed flag refuses every code
 * for it, and Reset's codes are for the new generation), so it is reconciled without new
 * disclosures to the shopper (F08 in docs/FEATURES.md).
 *
 * When a linked call hangs up, the server gives the request book of the generation the call was
 * linked to its `terminate` (`callEnded`) before it gives pairing `callEnded`. So before the lane
 * is free, the book has expired an open request the cashier had not approved, and has stopped
 * announcing about one already approved. With every Issue code the server passes `checkCodeIssue`
 * of the request book of the lane's current basket generation, taken in the same serial step that
 * reduces the Issue code, after every action already given to that book, and never reused. Pairing
 * refuses the code `callLinked` while a call is linked, and otherwise `requestSettling` while that
 * book's open request is APPROVED_PENDING or UNCERTAIN. That refusal does not depend on the order
 * in which the hang-up reaches the two books: it is decided only when no call is linked, from a
 * check taken in the same serial step, and the check names such a request whether or not the book
 * has heard the hang-up.
 *
 * No later call is linked to a generation while an approved request of a call that hung up is open
 * there, provided the request book's `terminate` (`callEnded`) is performed before pairing's
 * `callEnded`, as required above. For a request already approved when pairing frees the lane, the
 * order does not matter: no code was open while its call was linked, and the check names the
 * request until it settles, so no code is issued there while it is open. The order matters only for
 * a request not yet approved then: a call linked later hears nothing about it only because that
 * `terminate` has already expired it, so it can no longer be approved. The order is required
 * because neither `approve` nor `cashierAccept` reads the other book: if pairing freed the lane
 * first, a code could be issued while the request was still unapproved, and the call it links could
 * hear about the request once the cashier approved it.
 */

/** What every reducer receives besides its state and action. */
export interface DomainContext {
  /** The current time, read once by the caller from the injected clock. */
  readonly now: EpochMs;
  /** Mints new identifiers. */
  readonly ids: IdSource;
  /** Draws random numbers, for example pairing codes. A cryptographic source in production. */
  readonly random: RandomSource;
}

/** A basket generation: the scope of an event sequence, a request book and the serial queue. */
export interface BasketScope {
  readonly basketId: BasketId;
  readonly generation: Generation;
}

/*
 * Steps
 */

/** The action was accepted. `state` is the new state; `effects` may be empty. */
export interface Applied<S> {
  readonly outcome: 'applied';
  readonly state: S;
  readonly effects: readonly Effect[];
}

/**
 * The action had nothing to do and was dropped without complaint: a repeated receipt, a
 * deadline for a state already left, a second Check with shopper. `state` is the input state.
 */
export interface Ignored<S> {
  readonly outcome: 'ignored';
  readonly state: S;
}

/**
 * The action was refused and nothing it asked for happened. `state` is the input state and
 * `effects` is empty, except where a module's rules report the refusal itself: a lane records and
 * announces a Ready or End blocked by an open request, and pairing returns its book with a failed
 * code entry counted against the call, and with any code voided because its time limit had
 * already passed. A caller that keeps its old state on a refusal loses those changes.
 */
export interface Rejected<S, R> {
  readonly outcome: 'rejected';
  readonly state: S;
  readonly reason: R;
  readonly effects: readonly Effect[];
}

/** The result of one reducer call. */
export type Step<S, R> = Applied<S> | Ignored<S> | Rejected<S, R>;

/*
 * Events
 */

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/**
 * An event before the basket's event log numbers it: the log adds `eventId`, `sequence` and
 * `emittedAt`. Every other envelope field, the kind and the payload are already set.
 */
export type EventDraft = DistributiveOmit<Event, 'eventId' | 'sequence' | 'emittedAt'>;

/*
 * Timers. A timer is named by data; `timerKey` gives the same key for the same timer, so the
 * server can cancel the handle it started. Starting a timer that is already running restarts it.
 * Cancelling a timer that is not running is harmless.
 */

/** The deadlines of a submitted request. Their lengths are constants in the requests module. */
export const REQUEST_DEADLINES = [
  'receiptNotice',
  'preApprovalExpiry',
  'approvedNotice',
  'uncertain',
] as const;
export type RequestDeadline = (typeof REQUEST_DEADLINES)[number];

/** A deadline of one submitted request. */
export interface RequestTimer extends BasketScope {
  readonly kind: 'request';
  readonly deadline: RequestDeadline;
  readonly requestId: RequestId;
}

/** The 45-second expiry of one draft. */
export interface DraftTimer extends BasketScope {
  readonly kind: 'draft';
  readonly draftId: DraftId;
}

/** The deadlines of one pairing code, named by the offer ID minted when the code was issued. */
export const PAIRING_DEADLINES = ['codeValidity', 'acceptance'] as const;
export type PairingDeadline = (typeof PAIRING_DEADLINES)[number];

/** A deadline of one issued pairing code. */
export interface PairingTimer {
  readonly kind: 'pairing';
  readonly deadline: PairingDeadline;
  readonly lane: LaneLabel;
  readonly offerId: PairingOfferId;
}

/** The staleness deadline of a lane's register source, restarted by every heartbeat. */
export interface SourceTimer {
  readonly kind: 'source';
  readonly lane: LaneLabel;
}

export type DomainTimer = RequestTimer | DraftTimer | PairingTimer | SourceTimer;

/**
 * A stable key for a timer: equal timers give equal keys, different timers different keys. The
 * parts are joined with `|`, which no identifier, lane label, number or deadline name contains.
 */
export function timerKey(timer: DomainTimer): string {
  switch (timer.kind) {
    case 'request':
      return [
        'request',
        timer.basketId,
        String(timer.generation),
        timer.requestId,
        timer.deadline,
      ].join('|');
    case 'draft':
      return ['draft', timer.basketId, String(timer.generation), timer.draftId].join('|');
    case 'pairing':
      return ['pairing', timer.lane, timer.offerId, timer.deadline].join('|');
    case 'source':
      return ['source', timer.lane].join('|');
  }
}

/*
 * Announcements: what the shopper's call should hear. The domain names the occasion; the voice
 * side chooses the words from its templates, reads every amount from a fresh snapshot, and sets
 * the speech priority.
 */

export type Announcement =
  /**
   * A request was created or changed status. Not queued for APPROVED_PENDING, which is spoken
   * only by the 2-second notice below, nor for any change of a request whose call ended while it
   * was APPROVED_PENDING or UNCERTAIN (the request book's `callEnded`).
   */
  | { readonly kind: 'requestStatus'; readonly request: Request }
  /** Five seconds after QUEUED without a render receipt: the screen acknowledgement is outstanding. */
  | { readonly kind: 'receiptOutstanding'; readonly requestId: RequestId }
  /**
   * Two seconds after approval without a result: the cashier approved and the register is awaited.
   * Not queued once the request's call has ended (the request book's `callEnded`).
   */
  | { readonly kind: 'approvedWaiting'; readonly requestId: RequestId }
  /**
   * Ready or End was refused because of this open request. Queued once per request, by the lane.
   * For a request whose call ended (the request book's `callEnded`) it reaches no later call: with
   * the hang-up order above, no later call can be linked to that generation while that request is
   * open.
   */
  | {
      readonly kind: 'closeBlocked';
      readonly requestId: RequestId;
      readonly action: BlockedCloseAction;
    }
  /** The basket was marked ready: the review total can be read. */
  | { readonly kind: 'basketReady' }
  /** A ready basket was edited and is scanning again: the earlier review total no longer stands. */
  | { readonly kind: 'reviewWithdrawn' }
  /** End from READY: the simulated checkout is complete. Never a payment. */
  | { readonly kind: 'checkoutCompleted' }
  /**
   * The lane was cancelled or reset, or its session ended: the shopper must pair again. The lane's
   * End or Reset step says a cancellation or a reset to the basket's call; pairing says the end of
   * the lane's session to the linked call. Each end is announced once. At End from SCANNING or
   * Reset, a request of that generation still APPROVED_PENDING or UNCERTAIN stays open, and nothing
   * said about it afterwards reaches a call. So the words for the lane's `laneEnded`, queued in the
   * serial step of the End or Reset for the call linked when the lane step's effects are performed,
   * must also tell the shopper that this request is unresolved (F08 in docs/FEATURES.md, and the
   * Sessions row of docs/TRD.md section 14). The request is the one
   * `checkCodeIssue(book).settlingRequest` names for that generation's request book, read in that
   * same serial step: the announcement carries only the reason. The check names no request the
   * cashier has not approved. In the same serial step the request book's `terminate` makes such a
   * request EXPIRED, with the same reason as this announcement, and queues its `requestStatus` for
   * the basket, which reaches the same call after it.
   */
  | {
      readonly kind: 'laneEnded';
      readonly reason: 'laneCancelled' | 'laneReset' | 'sessionEnded';
    }
  /** The cashier accepted the pending caller: the link is live. */
  | { readonly kind: 'pairingLinked' }
  /** After the shopper confirmed, the pairing did not complete. Reveals nothing about the basket. */
  | { readonly kind: 'pairingNotCompleted' };

export type AnnouncementKind = Announcement['kind'];

/** Who should hear an announcement: the call linked to a basket generation, or one call. */
export type AnnouncementTarget =
  | ({ readonly kind: 'basket' } & BasketScope)
  | { readonly kind: 'call'; readonly callHandle: CallHandle };

/*
 * What a lane's register shows about pairing. Sent only to the register of that lane and
 * generation; the code appears nowhere else.
 */
export type PairingScreen =
  | {
      readonly kind: 'state';
      readonly status: LanePairingStatus;
      /** Present exactly while the status is `issued`. */
      readonly code: PairingCode | null;
      readonly codeExpiresAt: EpochMs | null;
      /** Present exactly while the status is `void`. */
      readonly voidReason: PairingVoidReason | null;
    }
  | {
      readonly kind: 'offer';
      readonly offerId: PairingOfferId;
      /** When the cashier's acceptance window closes. */
      readonly expiresAt: EpochMs;
    };

/** Where a call is linked: a lane and one generation of its basket. */
export interface CallLink extends BasketScope {
  readonly lane: LaneLabel;
}

/*
 * The effect union.
 */

/** Start (or restart) a named timer that fires `delayMs` from the step's `now`. */
export interface StartTimerEffect {
  readonly type: 'startTimer';
  readonly timer: DomainTimer;
  readonly delayMs: number;
}

/** Cancel a named timer. Harmless when it is not running. */
export interface CancelTimerEffect {
  readonly type: 'cancelTimer';
  readonly timer: DomainTimer;
}

/**
 * Show a request card on the register of the card's basket generation, or hand it to the
 * simulated inbox in solo mode. `new` for the first showing; `update` for a later change to the
 * card with the same request ID.
 */
export interface CardEffect {
  readonly type: 'card';
  readonly delivery: 'new' | 'update';
  readonly basketId: BasketId;
  readonly card: RequestCard;
}

/** Append an event to the basket generation's log and publish it on the bus. */
export interface PublishEffect {
  readonly type: 'publish';
  readonly event: EventDraft;
}

/**
 * Queue an announcement for the call the target names. A basket target names the call linked to
 * that generation when the server performs this effect; when no call is there the announcement is
 * dropped. Once queued for a call it stays queued when that call's link later ends.
 */
export interface AnnounceEffect {
  readonly type: 'announce';
  readonly to: AnnouncementTarget;
  readonly announcement: Announcement;
}

/** Run one conditional register write through the executor. Never retried by the server. */
export interface CommandEffect {
  readonly type: 'command';
  readonly command: RegisterCommand;
}

/** Update what a lane's register shows about pairing. */
export interface PairingScreenEffect {
  readonly type: 'pairingScreen';
  readonly lane: LaneLabel;
  readonly generation: Generation;
  readonly screen: PairingScreen;
}

/** Link a call to a lane's basket generation, or (with `link: null`) remove its link. */
export interface LinkEffect {
  readonly type: 'link';
  readonly callHandle: CallHandle;
  readonly link: CallLink | null;
}

export type Effect =
  | StartTimerEffect
  | CancelTimerEffect
  | CardEffect
  | PublishEffect
  | AnnounceEffect
  | CommandEffect
  | PairingScreenEffect
  | LinkEffect;

export type EffectType = Effect['type'];
