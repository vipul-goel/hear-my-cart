/**
 * The service ports of the cashier register: what the register's routes, the development seam
 * and, later, the voice facades may call, and what each service needs from the others.
 *
 * Every service keeps its state inside the object its factory returns; nothing is held at module
 * level, so two apps in one process share nothing. Time, timers and randomness come from the
 * factory's dependencies. Every service is synchronous except where a method returns a promise.
 *
 * Who may call what:
 * - Only the cashier adapter writes to a register. Only the register socket calls the app's, for a
 *   lane's authenticated session, and only the solo module calls the one of a demo's own register.
 *   Voice code never reaches either.
 * - The register socket reads the store, the request service and the pairing service, subscribes
 *   to the bus, and authenticates through the session store. It derives a capability only from an
 *   authenticated session, never from anything a browser sent.
 * - The lane endpoint opens lanes through `RegisterServices.openLane`; the session store closes
 *   them through `RegisterServices.closeLane` when a session ends.
 * - Reducer effects are performed by the service that reduced them, in list order, and every
 *   message they cause is delivered synchronously before the call that caused it returns. A
 *   service stores the state a step returns before it performs that step's effects, so a listener
 *   that reads a service while a message is delivered sees the state the message describes.
 *
 * The domain's ordering duties (packages/domain/src/effects.ts) are the services' too: End and
 * Reset are reduced and performed as one serial step (the lane step's effects, then for End from
 * SCANNING or Reset the request book's `terminate`, then pairing's `basketClosed` or
 * `laneReset`); every Issue code goes with the request book's `checkCodeIssue`, taken in the same
 * serial step; on a hang-up the request book's `terminate` (`callEnded`) comes before pairing's
 * `callEnded`.
 */
import type {
  BasketMode,
  CallHandle,
  CashierCommand,
  CommandResult,
  Draft,
  DraftId,
  EpochMs,
  Event,
  Generation,
  LaneLabel,
  LineId,
  PairingOfferId,
  Request,
  RequestCard,
  RequestId,
  Version,
} from '@hear-my-cart/contracts';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import type { CommandRejection } from '@hear-my-cart/domain/commands';
import type {
  Announcement,
  AnnouncementTarget,
  BasketScope,
  CallLink,
  EventDraft,
  PairingScreen,
} from '@hear-my-cart/domain/effects';
import type { Snapshot } from '@hear-my-cart/domain/events';
import type { Clock, RandomSource, Result, Scheduler } from '@hear-my-cart/domain/kernel';
import type { CallPairing, PairingRefusal } from '@hear-my-cart/domain/pairing';
import type {
  AddItemProposal,
  CodeIssueCheck,
  DraftDiscardReason,
  LineTopicProposal,
  PlainTopicProposal,
  Proposal,
  RequestRefusal,
} from '@hear-my-cart/domain/requests';

import type { AppConfig } from '../config/index.js';
import type { AppLogger } from '../logging/index.js';

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Ends a subscription. Calling it again does nothing. */
export type Unsubscribe = () => void;

/*
 * Authority
 */

/**
 * What a cashier may act on: one lane's register. For a staffed lane the server builds it only from
 * an authenticated session; no command carries a lane, a role or a price. A solo demo builds one
 * inside the solo module, for its own register, which no staffed lane is in.
 */
export interface CashierCapability {
  readonly kind: 'lane';
  readonly lane: LaneLabel;
}

/**
 * A register command as the services receive it: the protocol command without its action ID,
 * which the register socket keeps and answers. `ExtendSession` belongs to the session store and
 * never reaches the cashier adapter.
 */
export type CashierAction = Exclude<
  DistributiveOmit<CashierCommand, 'actionId'>,
  { readonly type: 'ExtendSession' }
>;

/*
 * Event bus
 */

/**
 * What the bus delivers to a lane's register, in the order the services performed it. The
 * register socket turns these into protocol events.
 */
export type LaneMessage =
  /**
   * A numbered event of any basket generation of the lane: basket changes, the `basketStarted`
   * of a generation Reset started, source health, request, pairing and blocked-close events.
   */
  | { readonly kind: 'event'; readonly event: Event }
  /** A request card to show (`new`) or to update (`update`), of any generation of the lane. */
  | { readonly kind: 'card'; readonly delivery: 'new' | 'update'; readonly card: RequestCard }
  /** What the register shows about pairing for one generation. Only this lane ever sees it. */
  | { readonly kind: 'pairing'; readonly generation: Generation; readonly screen: PairingScreen }
  /** The idle-session warning: when the session expires unless extended, or null to withdraw it. */
  | { readonly kind: 'sessionWarning'; readonly expiresAt: EpochMs | null }
  /** The lane was closed: its session ended. Always the last message of a lane. */
  | { readonly kind: 'laneClosed' };

/** What the bus delivers to one call. */
export type CallMessage =
  /** An announcement queued for this call, directly or as the call linked to its basket. */
  | { readonly kind: 'announcement'; readonly announcement: Announcement }
  /** The call was linked to a basket generation, or its link ended (null). */
  | { readonly kind: 'link'; readonly link: CallLink | null };

/**
 * Delivers what the services perform, and numbers the events of each basket generation.
 *
 * Rules the implementation keeps:
 * - Each basket generation has its own log. A `basketStarted` draft opens the log of a new
 *   generation at sequence 0; each later event of the generation takes the next sequence. A draft
 *   the log refuses is a programming mistake and throws.
 * - The bus learns a generation's lane from its `basketStarted`, and delivers every event of the
 *   generation to that lane's subscribers and to the generation's own subscribers.
 * - A basket announcement goes to the call linked to that generation when `announce` is called,
 *   by the links `link` recorded; with no call linked it is dropped. A call announcement goes to
 *   that call. Nothing is queued for a call that has no subscriber.
 * - Listeners run synchronously, in subscription order, before the call that delivered returns.
 *   A listener that throws is reported to the logger and the others still run; the caller of the
 *   bus never sees the error. A listener may subscribe or unsubscribe while it runs; that takes
 *   effect from the next delivery.
 * - Nothing of one lane reaches another lane's subscribers.
 */
export interface EventBus {
  /** Numbers one event on its generation's log, delivers it, and returns it. */
  publish(draft: EventDraft): Event;
  /** Delivers a request card to the lane's register. */
  card(lane: LaneLabel, delivery: 'new' | 'update', card: RequestCard): void;
  /** Delivers what the lane's register shows about pairing for one generation. */
  pairingScreen(lane: LaneLabel, generation: Generation, screen: PairingScreen): void;
  /** Delivers the idle-session warning of the lane's session, or its withdrawal (null). */
  sessionWarning(lane: LaneLabel, expiresAt: EpochMs | null): void;
  /** Delivers an announcement to the call the target names now. */
  announce(to: AnnouncementTarget, announcement: Announcement): void;
  /** Records a call's link to a basket generation, or its end (null), and tells the call. */
  link(callHandle: CallHandle, link: CallLink | null): void;
  /**
   * Delivers `laneClosed` to the lane's subscribers, then forgets them, the logs of every
   * generation of the lane and every link to them. Idempotent.
   */
  closeLane(lane: LaneLabel): void;
  subscribeLane(lane: LaneLabel, listener: (message: LaneMessage) => void): Unsubscribe;
  /** Every numbered event of one basket generation, for a consumer's projection. */
  subscribeBasket(scope: BasketScope, listener: (event: Event) => void): Unsubscribe;
  subscribeCall(callHandle: CallHandle, listener: (message: CallMessage) => void): Unsubscribe;
}

/*
 * Basket store
 */

/**
 * The state of every open lane, keyed by lane and basket generation: each generation's basket,
 * request book and event sequence, and the lane's register source health.
 *
 * Rules the implementation keeps:
 * - A lane opens at `FIRST_GENERATION` with an empty SCANNING basket at revision 0, publishes its
 *   `basketStarted`, and starts with a live source that turns stale only after heartbeats start
 *   and stop.
 * - The last basket of every generation is kept while the lane is open, so an approved request is
 *   still reconciled after End or Reset. A kept generation never changes again.
 * - Nothing one lane holds is reachable through another lane's label.
 */
export interface BasketStore {
  /**
   * Opens a lane at its first generation and returns that generation. A label that is already
   * open is a programming mistake and throws: the caller draws labels and checks `hasLane`.
   */
  openLane(lane: LaneLabel): BasketScope;
  hasLane(lane: LaneLabel): boolean;
  /**
   * The lane's current generation: its basket, the last event sequence the basket includes, and
   * the source health now. Null for a lane that is not open.
   */
  current(lane: LaneLabel): Snapshot | null;
  /** The last basket of a generation the store still holds, current or kept; otherwise null. */
  snapshot(scope: BasketScope): Snapshot | null;
  /**
   * Forgets a lane: the baskets, request books and event logs of every generation, its source
   * health, every timer they hold and the records of its register commands; then closes the lane
   * on the bus. Idempotent.
   */
  closeLane(lane: LaneLabel): void;
}

/*
 * Cashier adapter
 */

/**
 * The cashier's authority over a register: the only path by which a basket changes or a cashier
 * decides a request.
 *
 * Rules the implementation keeps:
 * - It acts only on the lane the capability names. A lane that is not open (its session ended)
 *   gives `sessionExpired`.
 * - Register writes (`LoadSample`, `Scan`, `SetQuantity`, `ApplyRiceOffer`, and the command an
 *   approval binds) run once each through their lane's executor, in the generation's serial
 *   queue, and the guards are checked again inside the write against the basket as it is then. A
 *   possibly applied write is never sent again.
 * - Card decisions (`ApplyRequest`, `Discuss`, `Decline`, `CloseReview`) and receipts
 *   (`CardRendered`) name a request of any generation the lane still holds, at the version shown.
 *   `ApplyRequest` checks what the request is bound to inside the same serial queue as the write it
 *   then runs: the line, or for an addition that its item has no active line. An addition approved
 *   so runs the one write no cashier command names, `AddItem`. `CloseReview` closes a price or
 *   discount review and a topic. An `ApplyRequest` of a topic and a `CloseReview` of an addition are
 *   `notAllowed`.
 * - `Ready` and `End` read the open request of the current generation's request book in the same
 *   step. While it is APPROVED_PENDING or UNCERTAIN, `Ready`, and an `End` that names READY on a
 *   READY basket, are refused at once, without waiting for its write. An `End` that names another
 *   state than the basket's when its turn comes is `staleVersion` and changes nothing. `End` and
 *   `Reset` follow the order in this module's header. `IssueCode` passes pairing the request book's
 *   check, taken in the same serial step.
 * - `Heartbeat` starts the lane's register source on its first arrival and restarts the staleness
 *   deadline on every later one. When the source turns live again, every open request of the lane
 *   is reconciled.
 * - Reconciliation runs in the record hook of the lane's executor, when a request turns UNCERTAIN,
 *   after every committed change of the request's generation, and when the source turns live
 *   again.
 * - Every definite rejection from the register is one of the domain's command rejections, so an
 *   approved request ends FAILED or STALE rather than UNCERTAIN when the write was refused.
 * - With a fault switch, the lane's commit fault applies to each register write and its receipt
 *   fault to each `CardRendered`, as `FaultSwitch` describes.
 *
 * Results, as the register socket sends them in the `Ack`:
 * - A register write: `applied` when it committed, `unknown` when its outcome could not be
 *   confirmed, otherwise `rejected`. `ApplyRequest`: `applied` once the request is
 *   APPROVED_PENDING and its command is with the executor; the write's own outcome reaches the
 *   card. `CardRendered`: `applied` when the request moved to DELIVERED. A delayed receipt is
 *   answered once it is processed, and a dropped one `unknown`. `Heartbeat`: `applied`.
 * - Every other action: `applied` when its step was applied; a step the domain ignores (a second
 *   Check with shopper, a receipt for a request already delivered or closed) is `alreadyApplied`.
 * - Rejection reasons, from the domain's refusals: `staleGeneration`, `basketClosed`,
 *   `requestOpen`, `requestSettling`, `callLinked` and `unknownItem` as named; `lineChanged`,
 *   `lineRemoved`, `itemOnBill`, `staleVersion` and `staleOffer` give `staleVersion`;
 *   `lineNotFound`, `notFound`, `wrongScope` and `unknownLane` give `notFound`;
 *   `quantityOutOfRange` and `amountUnsafe` give `outOfRange`; `noChange` and `codeOpen` give
 *   `alreadyApplied`; every other refusal (`notAtRevisionZero`, `emptySample`,
 *   `offerNotApplicable`, `notAllowed` among them) gives `notAllowed`. A lane that is not open
 *   gives `sessionExpired`.
 */
export interface CashierAdapter {
  act(capability: CashierCapability, action: CashierAction): Promise<CommandResult>;
}

/*
 * Request service
 */

/** Why the request service refused a request-side action. */
export type RequestServiceRefusal =
  | RequestRefusal
  /** The scope is not the current generation of an open lane. */
  | 'unknownBasket'
  /** The line is not in the basket. */
  | 'lineNotFound';

/**
 * The request lifecycle of every open lane: drafts, submitted requests, cards, receipts and
 * deadlines. Cashier decisions and receipts arrive through the cashier adapter; this port is what
 * the register socket, the development seam and the voice facades call.
 *
 * Rules the implementation keeps:
 * - One request book per basket generation. A draft or a submit reads its target and the basket
 *   state from the store in the same serial step, after every action already given to that book.
 *   The target is the line, for a change, a review or a topic about a line; for an addition, the
 *   item's active line, if it has one, and the basket revision; for a topic alone, nothing.
 * - A topic never settles by what the bill shows: only the cashier, the shopper, its deadline or the
 *   end of the call or the basket closes it.
 * - Every card effect goes to the lane's register through the bus, with the same request ID for
 *   the request's whole life. Deadlines run on the scheduler and each fires once.
 * - A terminal request never changes again: a late receipt, deadline or verdict is ignored.
 */
export interface RequestService {
  /** The open request of a basket generation, or null. */
  openRequest(scope: BasketScope): Request | null;
  /** A request of a basket generation the store holds, open or closed; null when unknown. */
  request(scope: BasketScope, requestId: RequestId): Request | null;
  /** The card of every open request of the lane, of every generation it holds, oldest first. */
  openCards(lane: LaneLabel): readonly RequestCard[];
  /** Prepares a draft on a line of the lane's current generation, or of a topic about that line. */
  draft(
    scope: BasketScope,
    lineId: LineId,
    proposal: Proposal | LineTopicProposal,
  ): Result<Draft, RequestServiceRefusal>;
  /**
   * Prepares a draft of an addition to the lane's current generation. `unknownItem` for an item the
   * catalog does not have, `itemOnBill` for one that has an active line.
   */
  draftItem(scope: BasketScope, proposal: AddItemProposal): Result<Draft, RequestServiceRefusal>;
  /** Prepares a draft of a topic alone in the lane's current generation. */
  draftTopic(
    scope: BasketScope,
    proposal: PlainTopicProposal,
  ): Result<Draft, RequestServiceRefusal>;
  discardDraft(
    scope: BasketScope,
    draftId: DraftId,
    reason: DraftDiscardReason,
  ): Result<null, RequestServiceRefusal>;
  /** Submits the stored draft: the consent gate accepted a fresh 1 for it. */
  submit(scope: BasketScope, draftId: DraftId): Result<Request, RequestServiceRefusal>;
  /** The shopper's withdrawal. A task of the generation's serial queue, so it races approval fairly. */
  withdraw(
    scope: BasketScope,
    requestId: RequestId,
    expectedVersion: Version,
  ): Promise<Result<Request, RequestServiceRefusal>>;
  /**
   * The call linked to this generation hung up: the book's `terminate` (`callEnded`). Called before
   * the pairing service's `callEnded` for that call.
   */
  callEnded(scope: BasketScope): void;
}

/** What makes and discards drafts, and nothing that sends one: what a call's draft facade is given. */
export type DraftService = Pick<
  RequestService,
  'draft' | 'draftItem' | 'draftTopic' | 'discardDraft'
>;

/*
 * Pairing service
 */

/** A caller's rate-limit key: a keyed hash of the caller's number. Never the number itself. */
export type CallerKey = string & { readonly __callerKey: true };

/** Why the pairing service refused an action. */
export type PairingServiceRefusal =
  | PairingRefusal
  /** The caller is over the pairing-attempt limit; no code was checked. */
  | 'rateLimited';

export type PairingStepResult = Result<null, PairingServiceRefusal>;

/** What the register shows about pairing, for the lane's current generation. */
export interface LanePairingView {
  readonly generation: Generation;
  readonly state: Extract<PairingScreen, { readonly kind: 'state' }>;
  /** The pending caller's offer while the cashier can accept it; otherwise null. */
  readonly offer: Extract<PairingScreen, { readonly kind: 'offer' }> | null;
}

/**
 * Codes, reservations, dual confirmation and links between calls and lanes, through the domain's
 * pairing rules. It keeps the book a refused step returns. Its effects go to the bus (events,
 * screens, announcements, links) and its deadlines to the scheduler.
 *
 * Rules the implementation keeps:
 * - The cashier has the configured acceptance window to accept a confirmed caller.
 * - Code entries are rate limited per caller key (`config.rateLimit`); the caller's number and its
 *   key are never logged, and a code's digits appear only in this lane's pairing screens.
 */
export interface PairingService {
  /** The lane's first generation started, after its `basketStarted`. */
  laneOpened(lane: LaneLabel, scope: BasketScope): PairingStepResult;
  /** End closed the lane's current generation: inside End's serial step, after the lane's. */
  basketClosed(lane: LaneLabel, scope: BasketScope): PairingStepResult;
  /** Reset started the generation `scope` names: inside Reset's serial step, last. */
  laneReset(lane: LaneLabel, scope: BasketScope): PairingStepResult;
  /** The lane's session ended. Tells a linked call, voids an open code and forgets the lane. */
  laneClosed(lane: LaneLabel): PairingStepResult;
  /** The cashier's Issue code, with the request book's check from the same serial step. */
  issueCode(lane: LaneLabel, generation: Generation, requests: CodeIssueCheck): PairingStepResult;
  cashierAccept(
    lane: LaneLabel,
    generation: Generation,
    offerId: PairingOfferId,
  ): PairingStepResult;
  cashierReject(
    lane: LaneLabel,
    generation: Generation,
    offerId: PairingOfferId,
  ): PairingStepResult;
  /** The lane's pairing for its current generation, or null for a lane pairing does not know. */
  laneView(lane: LaneLabel): LanePairingView | null;
  /** The rate-limit key of a caller's number, from a keyed hash with a server secret. */
  callerKey(callerNumber: string): CallerKey;
  /** A full code typed on a call's keypad, exactly as typed. Null caller: the number is withheld. */
  enterCode(callHandle: CallHandle, code: string, caller: CallerKey | null): PairingStepResult;
  shopperConfirm(callHandle: CallHandle): PairingStepResult;
  shopperReject(callHandle: CallHandle): PairingStepResult;
  /** The call hung up. After the request service's `callEnded` for its generation. */
  callEnded(callHandle: CallHandle): PairingStepResult;
  /** A call's pairing: unpaired with no attempts for a call it does not know. */
  callPairing(callHandle: CallHandle): CallPairing;
  /** The basket generation a call is linked to, or null. */
  linkOf(callHandle: CallHandle): CallLink | null;
}

/*
 * Sessions
 */

/** A browser's private cashier session. Its only authority is its capability. */
export interface CashierSession {
  readonly capability: CashierCapability;
}

export interface OpenedSession {
  readonly session: CashierSession;
  /**
   * The `Set-Cookie` value that carries the session: an opaque, signed, random value, HttpOnly,
   * SameSite=Strict, Path=/, and Secure in production. Never logged, never in a URL or a body.
   */
  readonly setCookie: string;
}

/**
 * Cashier sessions, one per lane.
 *
 * Rules the implementation keeps:
 * - A session expires after `timing.sessionIdleMs` without a cashier action; `timing.sessionWarnMs`
 *   before that the lane's register is sent a warning through the bus. A cashier action or
 *   `ExtendSession` restarts the timer and withdraws a warning. Heartbeats and receipts are not
 *   cashier actions.
 * - The idle timer does not run while a call is linked to the lane: the store learns of links from
 *   the lane's events on the bus.
 * - When a session expires, the store closes its lane through `RegisterServices.closeLane`, which
 *   delivers `laneClosed` to the lane's register.
 */
export interface SessionStore {
  open(lane: LaneLabel): OpenedSession;
  /**
   * The live session a request's `Cookie` header names, or null for a missing, unsigned, unknown
   * or expired one. Never throws.
   */
  authenticate(cookieHeader: string | undefined): CashierSession | null;
  /** A cashier action or `ExtendSession`: restarts the idle timer. False when the session is gone. */
  touch(session: CashierSession): boolean;
  /** When the session expires unless extended, while a warning stands; otherwise null. */
  warning(session: CashierSession): EpochMs | null;
}

/*
 * Faults (never in production)
 */

/**
 * A fault for the register writes of one lane.
 * - `delay`: wait on the scheduler, then write.
 * - `reject`: write nothing; report the rejection.
 * - `appliedUnconfirmed`: write, then report `unknown`: a lost confirmation.
 * - `lost`: write nothing and report `unknown`.
 */
export type CommitFault =
  | { readonly kind: 'none' }
  | { readonly kind: 'delay'; readonly delayMs: number }
  | { readonly kind: 'reject'; readonly rejection: CommandRejection }
  | { readonly kind: 'appliedUnconfirmed' }
  | { readonly kind: 'lost' };

/**
 * A fault for the render receipts of one lane.
 * - `delay`: hold the receipt on the scheduler, then process it.
 * - `drop`: discard it.
 */
export type ReceiptFault =
  | { readonly kind: 'none' }
  | { readonly kind: 'delay'; readonly delayMs: number }
  | { readonly kind: 'drop' };

/**
 * Faults set by tests through the development seam. A fault applies to every later write or
 * receipt of its lane, read once when that write or receipt starts, until it is changed. The
 * register plugin creates a switch only outside production; in production there is none.
 */
export interface FaultSwitch {
  commitFault(lane: LaneLabel): CommitFault;
  receiptFault(lane: LaneLabel): ReceiptFault;
  /** @throws RangeError for a delay that is not a whole number of milliseconds, zero or more. */
  setCommitFault(lane: LaneLabel, fault: CommitFault): void;
  /** @throws RangeError for a delay that is not a whole number of milliseconds, zero or more. */
  setReceiptFault(lane: LaneLabel, fault: ReceiptFault): void;
  /** Sets both of the lane's faults back to `none`. */
  clear(lane: LaneLabel): void;
}

/*
 * The services together
 */

/** What every service factory receives. */
export interface ServiceDeps {
  readonly config: Pick<AppConfig, 'mode' | 'timing' | 'rateLimit' | 'sessionSecret'>;
  readonly logger: AppLogger;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
}

export type EventBusDeps = ServiceDeps;

export interface PairingServiceDeps extends ServiceDeps {
  readonly bus: EventBus;
}

/**
 * The request service and the cashier adapter share one serial queue per basket generation. An
 * open lane gets a command ledger and an executor of its own at its first register command, over
 * that queue and the core's one register port, which writes to the store's baskets. The lane's
 * records are forgotten when it closes.
 */
export interface RegisterCoreDeps extends ServiceDeps {
  readonly catalog: Catalog;
  readonly bus: EventBus;
  readonly pairing: PairingService;
  /** Null in production. */
  readonly faults: FaultSwitch | null;
  /**
   * The mode of every basket the core opens, fixed as the core is built. Left out, as the register's
   * services leave it out: staffed. A core built for the solo demo opens baskets with no lane and a
   * source that is always live; the label its lane was opened with is then in none of its snapshots
   * or events. So no core ever holds baskets of both modes.
   */
  readonly mode?: BasketMode;
}

export interface RegisterCore {
  readonly store: BasketStore;
  readonly requests: RequestService;
  readonly cashier: CashierAdapter;
}

export interface SessionStoreDeps extends ServiceDeps {
  readonly bus: EventBus;
  /** Closes a lane and everything in it, when its session expires. */
  readonly closeLane: (lane: LaneLabel) => void;
}

export type CreateEventBus = (deps: EventBusDeps) => EventBus;
export type CreatePairingService = (deps: PairingServiceDeps) => PairingService;
export type CreateRegisterCore = (deps: RegisterCoreDeps) => RegisterCore;
export type CreateSessionStore = (deps: SessionStoreDeps) => SessionStore;

/** Everything the register plugin builds, shared with the plugins registered after it. */
export interface RegisterServices {
  /** The demo store's catalog, from the bundled fixture. */
  readonly catalog: Catalog;
  readonly bus: EventBus;
  readonly store: BasketStore;
  readonly requests: RequestService;
  readonly pairing: PairingService;
  readonly cashier: CashierAdapter;
  /** Null in production: nothing there can set a fault. */
  readonly faults: FaultSwitch | null;
  /** Opens a lane: the store's first generation, then pairing's `laneOpened`. */
  readonly openLane: (lane: LaneLabel) => BasketScope;
  /** Closes a lane: pairing's `laneClosed`, then the store's `closeLane`. Idempotent. */
  readonly closeLane: (lane: LaneLabel) => void;
}

export interface RegisterServicesDeps extends ServiceDeps {
  /** Null in production. */
  readonly faults: FaultSwitch | null;
}
