/**
 * The cashier adapter: the cashier's authority over one lane's register, and the only path by
 * which a basket changes or a cashier decides a request. The rules it keeps, and the results it
 * answers, are listed on `CashierAdapter` in ../ports.ts; these notes say how it keeps them.
 *
 * - Every action first finds the open lane the capability names; a lane that is not open is
 *   `sessionExpired`, and so is a capability of any kind but a lane's. `act` never throws: a
 *   failure is a rejected promise.
 * - Actions take effect in the order `act` is called. Every action but Heartbeat, CardRendered and
 *   a Ready or End refused at once (below) is a task of a basket generation's serial queue, the
 *   queue the register writes use, so no action overtakes one that came before it:
 *   - a register write, in the queue of the generation it names, through its lane's executor;
 *   - ApplyRequest, Discuss, Decline and CloseReview, in the queue of the generation they name
 *     when the lane holds it (otherwise `staleGeneration` at once);
 *   - Ready, End, Reset and Issue code, in the queue of the lane's current generation as it is
 *     when `act` is called; the generation check and every read happen inside the task;
 *   - AcceptPair and RejectPair, in the queue of the generation they name when the lane holds it,
 *     otherwise straight to pairing.
 *   Inside its task each action is one synchronous step of the core. A task whose lane closed
 *   while it waited is answered `sessionExpired` and changes nothing.
 * - Heartbeat and CardRendered never wait in a queue, so a slow write holds up neither a
 *   heartbeat nor a receipt. One called while the core performs a step (by a bus listener) is
 *   taken just after that step returns, and answered then.
 * - End names the basket state it was pressed in. In the step that would end the lane, an End that
 *   names another state than the basket's is `staleVersion`, after the checks of the generation and
 *   of a CLOSED basket and before that of an open request. It stores, publishes and announces
 *   nothing, and has no effect later.
 * - Ready, and an End that names READY on a READY basket, do not wait for an approved write. When
 *   the press names the current generation and its open request is APPROVED_PENDING or UNCERTAIN,
 *   the lane refuses it at once, outside the queue, and it has no effect later. Only a refusal is
 *   ever stored there: if the lane would allow the press, nothing is stored and it joins the queue.
 *   Such a press made while the core performs a step is judged just after that step, and joins the
 *   queue then if the step settled the request: the one exception to the order above, for it takes
 *   its place in the queue of the generation current then, behind anything sent before it was
 *   judged. Every other Ready or End joins the queue when `act` is called.
 * - An open lane gets an executor and a command ledger of its own at its first register command,
 *   over the core's one serial queue and register port (./lane-commands.ts). The adapter alone
 *   hands commands to the executors, each to the executor of the lane it acts on, and the lane's
 *   records are forgotten when it closes.
 * - A register write is minted a new command ID and run once through the executor of its lane;
 *   the register port checks its guards inside the write. Its answer is the write's one ledger
 *   record.
 * - ApplyRequest reads what the request is bound to and approves in one step, then hands the one
 *   command the approval emits to the executor of the lane whose generation emitted it, without
 *   awaiting it: the write joins the queue only then, behind every task already waiting there. What
 *   it reads is the line, or for an addition the active line of its item, if there is one. A topic
 *   asks for nothing that an approval could carry out, so the book refuses it.
 * - An approved addition is refused again inside its write when its item has come on the bill since,
 *   by a scan that was waiting in the queue before it: the item keeps its one line.
 * - A receipt's fault is read once per receipt: a delayed one is answered when it is processed, a
 *   dropped one `unknown`.
 * - Ready and End take the open request of the current generation's book in the step that reduces
 *   them. End and Reset run, as one step, the lane step and its effects, then (End from SCANNING,
 *   and Reset) the old book's `terminate`, then pairing's `basketClosed` or `laneReset`;
 *   reconciliation follows. While the lane's `laneEnded` is delivered, the old book is not
 *   terminated yet, so the request service still names its open request.
 * - Issue code passes pairing the current book's `checkCodeIssue`, taken in the same step.
 * - Reconciliation runs in the record hook of the lane's executor for every write of a
 *   generation, after every lane step that changed a basket, when a request turns UNCERTAIN (the
 *   request service) and when a source turns live again (the store).
 */
import { isAddition, isLineBound, type CommandResult, type Request } from '@hear-my-cart/contracts';
import { findLine } from '@hear-my-cart/domain/basket';
import type { RegisterCommand } from '@hear-my-cart/domain/commands';
import type { BasketScope, Step } from '@hear-my-cart/domain/effects';
import type { LedgerRecord, SerialQueue } from '@hear-my-cart/domain/executor';
import type { IdSource, Result, Scheduler } from '@hear-my-cart/domain/kernel';
import { reduceLane, type LaneAction, type LaneRefusal } from '@hear-my-cart/domain/lane';
import {
  checkCodeIssue,
  findRequest,
  type RequestAction,
  type RequestRefusal,
} from '@hear-my-cart/domain/requests';

import type { AppLogger } from '../../logging/index.js';
import type {
  CashierAction,
  CashierAdapter,
  CashierCapability,
  FaultSwitch,
  PairingService,
  PairingServiceRefusal,
  ReceiptFault,
} from '../ports.js';
import { itemNow, type RequestsCore } from '../requests/index.js';
import type { GenerationEntry, LaneEntry, StoreCore } from '../store/index.js';
import type { LaneCommands } from './lane-commands.js';
import {
  ALREADY_APPLIED,
  APPLIED,
  LANE_REFUSAL_REASONS,
  PAIRING_REFUSAL_REASONS,
  REQUEST_REFUSAL_REASONS,
  SESSION_EXPIRED,
  STALE_GENERATION,
  UNKNOWN,
  rejected,
  writeResult,
} from './results.js';

type ActionOf<T extends CashierAction['type']> = Extract<CashierAction, { readonly type: T }>;
type WriteAction = ActionOf<'LoadSample' | 'Scan' | 'SetQuantity' | 'ApplyRiceOffer'>;
type DecisionAction = ActionOf<'Discuss' | 'Decline' | 'CloseReview'>;
type OfferAction = ActionOf<'AcceptPair' | 'RejectPair'>;
type UnqueuedAction = ActionOf<'Heartbeat' | 'CardRendered'>;
type CloseAction = ActionOf<'Ready' | 'End'>;

const DECISIONS = Object.freeze({
  Discuss: 'discuss',
  Decline: 'decline',
  CloseReview: 'closeReview',
} as const satisfies Record<DecisionAction['type'], string>);

const NO_RECEIPT_FAULT: ReceiptFault = Object.freeze({ kind: 'none' });

export interface CashierAdapterDeps {
  readonly store: StoreCore;
  readonly requests: RequestsCore;
  /**
   * The lanes' executors: an open lane gets its own at its first register command, and every
   * register command runs through its own lane's.
   */
  readonly commands: LaneCommands;
  readonly queue: SerialQueue;
  readonly pairing: PairingService;
  readonly scheduler: Scheduler;
  /** Null in production. */
  readonly faults: FaultSwitch | null;
  readonly ids: IdSource;
  readonly logger: AppLogger;
}

function requestResult(step: Step<unknown, RequestRefusal>): CommandResult {
  switch (step.outcome) {
    case 'applied':
      return APPLIED;
    case 'ignored':
      return ALREADY_APPLIED;
    case 'rejected':
      return rejected(REQUEST_REFUSAL_REASONS[step.reason]);
  }
}

function laneResult(step: Step<unknown, LaneRefusal>): CommandResult {
  switch (step.outcome) {
    case 'applied':
      return APPLIED;
    case 'ignored':
      return ALREADY_APPLIED;
    case 'rejected':
      return rejected(LANE_REFUSAL_REASONS[step.reason]);
  }
}

function pairingResult(result: Result<null, PairingServiceRefusal>): CommandResult {
  return result.ok ? APPLIED : rejected(PAIRING_REFUSAL_REASONS[result.error]);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error('The cashier action failed.');
}

/** The register command for a cashier's own write, bound to a generation. */
function writeCommand(
  action: WriteAction,
  scope: BasketScope,
  commandId: RegisterCommand['commandId'],
): RegisterCommand {
  const common = {
    commandId,
    basketId: scope.basketId,
    generation: scope.generation,
    requestId: null,
  };
  switch (action.type) {
    case 'LoadSample':
      return { type: 'LoadSample', ...common };
    case 'Scan':
      return { type: 'Scan', ...common, sku: action.sku };
    case 'SetQuantity':
      return {
        type: 'SetQuantity',
        ...common,
        lineId: action.lineId,
        expectedLineVersion: action.expectedLineVersion,
        absoluteQuantity: action.absoluteQuantity,
      };
    case 'ApplyRiceOffer':
      return {
        type: 'ApplyRiceOffer',
        ...common,
        lineId: action.lineId,
        expectedLineVersion: action.expectedLineVersion,
      };
  }
}

export function createCashierAdapter(deps: CashierAdapterDeps): CashierAdapter {
  const { store, requests, commands, queue, pairing, scheduler, faults, ids, logger } = deps;

  /**
   * One step of an action, as a task of the generation's queue: it runs after every task already
   * waiting there, as one step of the core, and does nothing if the lane closed meanwhile.
   */
  function queued(
    lane: LaneEntry,
    scope: BasketScope,
    step: () => CommandResult,
  ): Promise<CommandResult> {
    return queue.run(scope, () => (lane.open ? store.atomic(step) : SESSION_EXPIRED));
  }

  /*
   * Register writes
   */

  /** The executor's record hook: reconciles the open request of the write's generation. */
  function recorded(command: RegisterCommand): () => void {
    return () => {
      try {
        const generation = store.generation(command);
        if (generation !== null) requests.reconcile(generation);
      } catch (error: unknown) {
        logger.error({ err: error }, 'Reconciling after a register write failed.');
      }
    };
  }

  /** Runs a command once, through the executor of the lane it belongs to. */
  function execute(lane: LaneEntry, command: RegisterCommand): Promise<LedgerRecord> {
    return commands.executorOf(lane).execute(command, recorded(command));
  }

  function write(lane: LaneEntry, action: WriteAction): Promise<CommandResult> {
    const latest = store.current(lane);
    if (action.generation !== latest.scope.generation) return Promise.resolve(STALE_GENERATION);
    const command = writeCommand(action, latest.scope, ids.commandId());
    return execute(lane, command).then((record) =>
      lane.open ? writeResult(record) : SESSION_EXPIRED,
    );
  }

  /*
   * Card decisions
   */

  /**
   * The approval of a request, with what the register shows now of what it is bound to; null when
   * the line it is bound to is not in the basket.
   */
  function approvalOf(
    { basket }: GenerationEntry,
    request: Request,
    { requestId, requestVersion: expectedVersion }: ActionOf<'ApplyRequest'>,
  ): Extract<RequestAction, { readonly type: 'approve' }> | null {
    if (isLineBound(request)) {
      const line = findLine(basket, request.lineId);
      return line === null ? null : { type: 'approve', requestId, expectedVersion, line };
    }
    if (isAddition(request)) {
      return { type: 'approve', requestId, expectedVersion, item: itemNow(basket, request) };
    }
    return { type: 'approve', requestId, expectedVersion };
  }

  function applyRequest(lane: LaneEntry, action: ActionOf<'ApplyRequest'>): Promise<CommandResult> {
    const generation = store.generationOf(lane, action.generation);
    if (generation === null) return Promise.resolve(STALE_GENERATION);
    return queued(lane, generation.scope, () => {
      const entry = findRequest(generation.book, action.requestId);
      if (entry === null) return rejected('notFound');
      const approval = approvalOf(generation, entry.request, action);
      if (approval === null) return rejected('notFound');
      const { step, commands: approved } = requests.step(generation, approval);
      if (step.outcome === 'rejected' && step.reason === 'lineChanged') {
        // The bound line changed, or the item of an addition came on the bill, before the approval:
        // a request that the bill already meets is settled.
        requests.reconcile(generation);
      }
      for (const command of approved) {
        // Not awaited: the write joins this same queue now, behind every task already waiting,
        // through the executor of the lane whose generation emitted it.
        execute(generation.lane, command).catch((error: unknown) => {
          logger.error({ err: error }, 'An approved register write failed.');
        });
      }
      return requestResult(step);
    });
  }

  function decide(lane: LaneEntry, action: DecisionAction): Promise<CommandResult> {
    const generation = store.generationOf(lane, action.generation);
    if (generation === null) return Promise.resolve(STALE_GENERATION);
    return queued(lane, generation.scope, () =>
      requestResult(
        requests.step(generation, {
          type: DECISIONS[action.type],
          requestId: action.requestId,
          expectedVersion: action.requestVersion,
        }).step,
      ),
    );
  }

  /*
   * Receipts and heartbeats: never queued
   */

  function receipt(lane: LaneEntry, action: ActionOf<'CardRendered'>): CommandResult {
    if (!lane.open) return SESSION_EXPIRED;
    const generation = store.generationOf(lane, action.generation);
    if (generation === null) return STALE_GENERATION;
    const entry = findRequest(generation.book, action.requestId);
    if (entry === null) return rejected('notFound');
    // A receipt proves the rendering of the card at the version shown; a QUEUED card has one.
    const { request } = entry;
    if (request.status === 'QUEUED' && request.version !== action.requestVersion) {
      return rejected('staleVersion');
    }
    return requestResult(
      requests.step(generation, { type: 'receipt', requestId: action.requestId }).step,
    );
  }

  function cardRendered(lane: LaneEntry, action: ActionOf<'CardRendered'>): Promise<CommandResult> {
    const fault = faults?.receiptFault(lane.label) ?? NO_RECEIPT_FAULT;
    switch (fault.kind) {
      case 'none':
        return Promise.resolve(store.atomic(() => receipt(lane, action)));
      case 'drop':
        return Promise.resolve(UNKNOWN);
      case 'delay':
        return new Promise((resolve) => {
          let release = (): void => undefined;
          const handle = scheduler.schedule(fault.delayMs, () => {
            release();
            try {
              resolve(store.atomic(() => receipt(lane, action)));
            } catch (error: unknown) {
              logger.error({ err: error }, 'A held render receipt failed.');
              resolve(UNKNOWN);
            }
          });
          release = store.hold(lane, () => {
            handle.cancel();
            resolve(SESSION_EXPIRED);
          });
        });
    }
  }

  function heartbeat(lane: LaneEntry): CommandResult {
    if (!lane.open) return SESSION_EXPIRED;
    store.atomic(() => {
      store.heartbeat(lane);
    });
    return APPLIED;
  }

  /** Takes an action just after the step the core is performing, if its lane is still open. */
  function afterStep(lane: LaneEntry, take: () => Promise<CommandResult>): Promise<CommandResult> {
    return Promise.resolve().then(() => (lane.open ? take() : SESSION_EXPIRED));
  }

  /** Heartbeat and CardRendered: taken now, or just after the step the core is performing. */
  function unqueued(lane: LaneEntry, action: UnqueuedAction): Promise<CommandResult> {
    if (store.performing()) return afterStep(lane, () => unqueued(lane, action));
    return action.type === 'Heartbeat'
      ? Promise.resolve(heartbeat(lane))
      : cardRendered(lane, action);
  }

  /*
   * Lane steps, Issue code and pairing offers
   */

  /** A task of the queue of the lane's current generation, as it is now. */
  function laneTask(lane: LaneEntry, step: () => CommandResult): Promise<CommandResult> {
    return queued(lane, store.current(lane).scope, step);
  }

  function laneStep(lane: LaneEntry, action: LaneAction): Step<unknown, LaneRefusal> {
    const step = reduceLane(store.laneState(lane), action, store.ctx());
    // A blocked Ready or End is refused with a state that records the request it announced.
    if (step.outcome !== 'ignored') store.commitLane(lane, step.state, step.effects);
    return step;
  }

  function refusedByPairing(result: Result<null, PairingServiceRefusal>, step: string): void {
    if (!result.ok) logger.warn({ refusal: result.error, step }, 'Pairing refused a lane step.');
  }

  /** Ready or End as the lane takes it, with the open request of the current generation's book. */
  function closing(lane: LaneEntry, action: CloseAction): LaneAction {
    return {
      type: action.type === 'Ready' ? 'ready' : 'end',
      generation: action.generation,
      openRequest: store.current(lane).book.open?.request.requestId ?? null,
    };
  }

  /**
   * True for Ready, and for an End that names READY on a READY basket, when it names the current
   * generation and that generation's open request is APPROVED_PENDING or UNCERTAIN.
   */
  function heldByApproval(lane: LaneEntry, action: CloseAction): boolean {
    const { scope, basket, book } = store.current(lane);
    return (
      action.generation === scope.generation &&
      (action.type === 'Ready' || (basket.state === 'READY' && action.state === 'READY')) &&
      checkCodeIssue(book).settlingRequest !== null
    );
  }

  /** Refuses Ready or End outside the queue. Null, with nothing stored, if the lane allows it. */
  function refuseNow(lane: LaneEntry, action: CloseAction): CommandResult | null {
    const step = reduceLane(store.laneState(lane), closing(lane, action), store.ctx());
    if (step.outcome !== 'rejected') return null;
    store.commitLane(lane, step.state, step.effects);
    return laneResult(step);
  }

  /** Ready and End: refused at once while an approval holds them, otherwise taken in their turn. */
  function close(lane: LaneEntry, action: CloseAction): Promise<CommandResult> {
    if (heldByApproval(lane, action)) {
      if (store.performing()) return afterStep(lane, () => close(lane, action));
      const refused = store.atomic(() => refuseNow(lane, action));
      if (refused !== null) return Promise.resolve(refused);
    }
    return laneTask(lane, () =>
      action.type === 'Ready' ? ready(lane, action) : end(lane, action),
    );
  }

  function ready(lane: LaneEntry, action: ActionOf<'Ready'>): CommandResult {
    const latest = store.current(lane);
    const step = laneStep(lane, closing(lane, action));
    if (step.outcome === 'applied') requests.reconcile(latest);
    return laneResult(step);
  }

  /** True when End names the current generation and a state its open basket is not in. */
  function pressedInAnotherState(lane: LaneEntry, action: ActionOf<'End'>): boolean {
    const { scope, basket } = store.current(lane);
    return (
      action.generation === scope.generation &&
      basket.state !== 'CLOSED' &&
      action.state !== basket.state
    );
  }

  function end(lane: LaneEntry, action: ActionOf<'End'>): CommandResult {
    // Before the lane step, which would announce an open request or end the lane the other way.
    if (pressedInAnotherState(lane, action)) return rejected('staleVersion');
    const latest = store.current(lane);
    const cancels = latest.basket.state === 'SCANNING';
    const step = laneStep(lane, closing(lane, action));
    if (step.outcome === 'applied') {
      if (cancels) requests.step(latest, { type: 'terminate', reason: 'laneCancelled' });
      refusedByPairing(pairing.basketClosed(lane.label, latest.scope), 'basketClosed');
      requests.reconcile(latest);
    }
    return laneResult(step);
  }

  function reset(lane: LaneEntry, action: ActionOf<'Reset'>): CommandResult {
    const old = store.current(lane);
    const step = laneStep(lane, { type: 'reset', generation: action.generation });
    if (step.outcome === 'applied') {
      requests.step(old, { type: 'terminate', reason: 'laneReset' });
      refusedByPairing(pairing.laneReset(lane.label, store.current(lane).scope), 'laneReset');
      requests.reconcile(old);
    }
    return laneResult(step);
  }

  function issueCode(lane: LaneEntry, action: ActionOf<'IssueCode'>): CommandResult {
    const check = checkCodeIssue(store.current(lane).book);
    return pairingResult(pairing.issueCode(lane.label, action.generation, check));
  }

  function offer(lane: LaneEntry, action: OfferAction): Promise<CommandResult> {
    const answer = (): CommandResult =>
      pairingResult(
        action.type === 'AcceptPair'
          ? pairing.cashierAccept(lane.label, action.generation, action.offerId)
          : pairing.cashierReject(lane.label, action.generation, action.offerId),
      );
    const generation = store.generationOf(lane, action.generation);
    // A generation the lane does not hold: pairing refuses it, with nothing to wait for.
    if (generation === null) return Promise.resolve(store.atomic(answer));
    return queued(lane, generation.scope, answer);
  }

  function dispatch(lane: LaneEntry, action: CashierAction): Promise<CommandResult> {
    switch (action.type) {
      case 'LoadSample':
      case 'Scan':
      case 'SetQuantity':
      case 'ApplyRiceOffer':
        return write(lane, action);
      case 'ApplyRequest':
        return applyRequest(lane, action);
      case 'Discuss':
      case 'Decline':
      case 'CloseReview':
        return decide(lane, action);
      case 'Ready':
      case 'End':
        return close(lane, action);
      case 'Reset':
        return laneTask(lane, () => reset(lane, action));
      case 'IssueCode':
        return laneTask(lane, () => issueCode(lane, action));
      case 'AcceptPair':
      case 'RejectPair':
        return offer(lane, action);
      case 'Heartbeat':
      case 'CardRendered':
        return unqueued(lane, action);
      default:
        return Promise.reject(new Error('The cashier adapter does not know this action.'));
    }
  }

  const adapter: CashierAdapter = {
    act(capability: CashierCapability, action: CashierAction): Promise<CommandResult> {
      try {
        // The type allows one kind; the value is checked too, so that no other right that carries
        // a lane's name, such as a solo demo's, is taken for the lane's.
        const kind: string = capability.kind;
        const lane = kind === 'lane' ? store.laneOf(capability.lane) : null;
        if (lane === null) return Promise.resolve(SESSION_EXPIRED);
        return dispatch(lane, action);
      } catch (error: unknown) {
        return Promise.reject(asError(error));
      }
    },
  };
  return Object.freeze(adapter);
}
