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
   * Not queued once the request's call has ended.
   */
  | { readonly kind: 'approvedWaiting'; readonly requestId: RequestId }
  /** Ready or End was refused because of this open request. Queued once per request. */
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
  /** The lane was cancelled or reset, or its session ended: the shopper must pair again. */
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

/** Queue an announcement for the call the target names. Dropped when no call is there. */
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
