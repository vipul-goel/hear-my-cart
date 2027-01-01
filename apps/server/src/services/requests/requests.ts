/**
 * The request service: the request book of every basket generation the store holds. The rules it
 * keeps are listed on `RequestService` in ../ports.ts; these notes say how it keeps them, and what
 * the cashier adapter reaches through `RequestsCore`.
 *
 * - Every request action goes through `step`: the requests reducer, then the store, which keeps
 *   the book the step returned before it performs the step's effects. A register command an
 *   approval emits comes back to the caller unperformed. This module has no path to the executor
 *   or to the commands module, and sees the store's lanes and generations read only: it stores
 *   request books and nothing else. Only the cashier adapter runs a command.
 * - A draft, a discard and a submit act on the current generation of an open lane, and read what
 *   the register shows of the target and the basket state from the store in the same synchronous
 *   step. The target is a line for a change, a review and a topic about a line. For an addition it
 *   is the item (`itemNow`): its active line, or that it has none, and the basket revision. A topic
 *   alone has none. A withdrawal is a task of the generation's serial queue, the one the register
 *   writes and approvals use, so it races an approval fairly. The hang-up of a call acts on any
 *   generation the store holds.
 * - No request changes inside a step of the core. A draft, a discard, a submit or a hang-up
 *   called while the core performs a step (by a bus listener) throws and changes nothing; the
 *   listener acts once the step has returned. A withdrawal waits for its turn in the queue.
 * - Reconciliation reads the open request, the generation's basket as it shows now, the record of
 *   the request's command in its lane's ledger and the lane's source health, and settles a verdict,
 *   all in one synchronous step. It runs when a request turns UNCERTAIN, and whenever the cashier
 *   adapter or the store asks: after a register write is recorded, after a lane step, and when a
 *   source turns live again. An addition has no line to look for: its evidence is the active line
 *   the basket has of its item. A topic has nothing to settle, so every one of these leaves it as it
 *   is.
 * - Deadlines arrive from the store's timers, never through the serial queue, so a slow write
 *   never holds one up.
 */
import {
  isAddition,
  isLineBound,
  type Basket,
  type CommandId,
  type Draft,
  type DraftId,
  type LaneLabel,
  type Line,
  type LineId,
  type Request,
  type RequestCard,
  type RequestId,
  type Sku,
  type Variant,
  type Version,
} from '@hear-my-cart/contracts';
import { activeLineFor, findLine } from '@hear-my-cart/domain/basket';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import type { BasketScope, DraftTimer, RequestTimer, Step } from '@hear-my-cart/domain/effects';
import { err, ok, type Result } from '@hear-my-cart/domain/kernel';
import { reconcile as reconcileRequest, type ReconcileInput } from '@hear-my-cart/domain/reconcile';
import {
  cardFor,
  findRequest,
  reduceRequests,
  type AddItemProposal,
  type CardFacts,
  type DraftDiscardReason,
  type ItemFacts,
  type ItemNow,
  type LineTopicProposal,
  type PlainTopicProposal,
  type Proposal,
  type RequestAction,
  type RequestBook,
  type RequestRefusal,
} from '@hear-my-cart/domain/requests';

import type { AppLogger } from '../../logging/index.js';
import type { RequestService, RequestServiceRefusal } from '../ports.js';
import type { GenerationEntry, LaneEntry, RegisterCommandOf, StoreCore } from '../store/index.js';

/** Runs a task in a basket generation's serial queue: the queue the register writes use. */
export interface QueueRunner {
  run<T>(scope: BasketScope, task: () => T | Promise<T>): Promise<T>;
}

/**
 * The ledger record of a command of the lane, read only: null while the lane holds none, and
 * always null once the lane has closed.
 */
export type CommandRecordReader = (
  commandId: CommandId,
  lane: LaneEntry,
) => ReconcileInput['command'];

/**
 * What the request service may do with the store: read lanes and generations, which it sees read
 * only, store request books, and take its steps as steps of the core. It can store no basket and
 * take no lane step.
 */
export type RequestsStore = Pick<
  StoreCore,
  'ctx' | 'performing' | 'atomic' | 'laneOf' | 'generation' | 'current' | 'observed' | 'commitBook'
>;

export interface RequestsCoreDeps {
  readonly store: RequestsStore;
  readonly catalog: Catalog;
  readonly queue: QueueRunner;
  readonly commandRecord: CommandRecordReader;
  readonly logger: AppLogger;
}

export type RequestStep = Step<RequestBook, RequestRefusal>;

export interface RequestStepResult {
  readonly step: RequestStep;
  /** The register commands the step emitted, unperformed: only an approval emits one. */
  readonly commands: readonly RegisterCommandOf[];
}

export interface RequestsCore {
  readonly port: RequestService;
  /**
   * Reduces one action on a generation's book, stores the result and performs its effects. When
   * the open request turned UNCERTAIN, reconciles it at once.
   */
  step(generation: GenerationEntry, action: RequestAction): RequestStepResult;
  /** Reconciles the generation's open request now, and settles any verdict. */
  reconcile(generation: GenerationEntry): void;
  /** Reconciles the open request of every generation the lane holds. */
  reconcileLane(lane: LaneEntry): void;
  /** A request or draft deadline fired. */
  deadline(timer: RequestTimer | DraftTimer): void;
}

/** What the register shows now of the item an addition names. */
export function itemNow(
  basket: Basket,
  item: { readonly sku: Sku; readonly variant: Variant },
): ItemNow {
  return {
    activeLine: activeLineFor(basket, item.sku, item.variant),
    revision: basket.revision,
  };
}

function turnedUncertain(before: RequestBook, after: RequestBook): boolean {
  const now = after.open;
  if (now === null || now.request.status !== 'UNCERTAIN') return false;
  const was = before.open;
  return !(
    was !== null &&
    was.request.requestId === now.request.requestId &&
    was.request.status === 'UNCERTAIN'
  );
}

export function createRequestsCore(deps: RequestsCoreDeps): RequestsCore {
  const { store, catalog, queue, commandRecord, logger } = deps;

  function step(generation: GenerationEntry, action: RequestAction): RequestStepResult {
    const before = generation.book;
    const result = reduceRequests(before, action, store.ctx());
    const commands =
      result.outcome === 'ignored'
        ? []
        : store.commitBook(generation, result.state, result.effects);
    if (commands.length > 0 && action.type !== 'approve') {
      logger.error(
        { action: action.type },
        'A request step other than an approval emitted a write.',
      );
    }
    if (turnedUncertain(before, generation.book)) reconcile(generation);
    return { step: result, commands };
  }

  function reconcile(generation: GenerationEntry): void {
    if (store.generation(generation.scope) !== generation) return;
    const entry = generation.book.open;
    if (entry === null) return;
    const { commandId, requestId } = entry.request;
    const verdict = reconcileRequest({
      entry,
      snapshot: store.observed(generation),
      command: commandId === null ? null : commandRecord(commandId, generation.lane),
      sourceHealth: generation.lane.source.health,
    });
    if (verdict.verdict === 'pending') return;
    const settled = step(generation, { type: 'settle', requestId, settlement: verdict });
    if (settled.step.outcome !== 'applied') {
      logger.error(
        { outcome: settled.step.outcome, verdict: verdict.verdict },
        'The request book did not take a verdict reconcile returned.',
      );
    }
  }

  function reconcileLane(lane: LaneEntry): void {
    for (const generation of [...lane.generations]) reconcile(generation);
  }

  function deadline(timer: RequestTimer | DraftTimer): void {
    const generation = store.generation(timer);
    if (generation !== null) step(generation, { type: 'deadline', timer });
  }

  /*
   * The port
   */

  /** The generation, when it is the current generation of an open lane. */
  function currentOf(scope: BasketScope): GenerationEntry | null {
    const generation = store.generation(scope);
    if (generation === null) return null;
    return store.current(generation.lane) === generation ? generation : null;
  }

  /** What the card shows that the line does not hold, from the catalog. */
  function factsFor(line: Line): CardFacts {
    const item = catalog.item(line.sku, line.variant);
    const offer = catalog.offerFor(line.sku, line.variant);
    const eligible = line.quantity > 0 && line.discountPaise === 0;
    return {
      itemName: item?.name ?? '',
      offerDiscountPaise: eligible && offer !== null ? offer.discountPaise : null,
    };
  }

  /** What the card of an addition shows of its item; null when the catalog does not have it. */
  function itemFactsFor({ sku, variant }: AddItemProposal): ItemFacts | null {
    const item = catalog.item(sku, variant);
    if (item === null) return null;
    return { itemName: item.name, size: item.size, unitPricePaise: item.unitPricePaise };
  }

  /** The draft the book holds after it was asked for one, or why it took none. */
  function draftedBy(
    generation: GenerationEntry,
    action: Extract<RequestAction, { readonly type: 'draft' }>,
  ): Result<Draft, RequestServiceRefusal> {
    const { step: drafted } = step(generation, action);
    if (drafted.outcome === 'rejected') return err(drafted.reason);
    const stored = generation.book.draft;
    return stored === null ? err('draftNotFound') : ok(stored.draft);
  }

  /**
   * The submit of a stored draft, with what the register shows of its target now; null when the
   * line it is bound to is not in the basket.
   */
  function submitOf(
    { basket }: GenerationEntry,
    draft: Draft,
  ): Extract<RequestAction, { readonly type: 'submit' }> | null {
    const { draftId } = draft;
    const basketState = basket.state;
    if (isLineBound(draft)) {
      const line = findLine(basket, draft.lineId);
      return line === null ? null : { type: 'submit', draftId, line, basketState };
    }
    if (isAddition(draft)) {
      return { type: 'submit', draftId, item: itemNow(basket, draft), basketState };
    }
    return { type: 'submit', draftId, basketState };
  }

  /** A listener may not change a request inside a step of the core: it acts after the step. */
  function outsideSteps(change: string): void {
    if (store.performing()) {
      throw new Error(
        `The request service refuses ${change} while the register core performs a step: ` +
          'a bus listener must act after the step returns.',
      );
    }
  }

  const port: RequestService = {
    openRequest(scope: BasketScope): Request | null {
      return store.generation(scope)?.book.open?.request ?? null;
    },

    request(scope: BasketScope, requestId: RequestId): Request | null {
      const generation = store.generation(scope);
      if (generation === null) return null;
      return findRequest(generation.book, requestId)?.request ?? null;
    },

    openCards(label: LaneLabel): readonly RequestCard[] {
      const lane = store.laneOf(label);
      if (lane === null) return Object.freeze([]);
      // Generations are held oldest first, and each has at most one open request.
      return Object.freeze(
        lane.generations.flatMap((generation) =>
          generation.book.open === null ? [] : [cardFor(generation.book.open)],
        ),
      );
    },

    draft(
      scope: BasketScope,
      lineId: LineId,
      proposal: Proposal | LineTopicProposal,
    ): Result<Draft, RequestServiceRefusal> {
      outsideSteps('a draft');
      const generation = currentOf(scope);
      if (generation === null) return err('unknownBasket');
      const line = findLine(generation.basket, lineId);
      if (line === null) return err('lineNotFound');
      return draftedBy(generation, {
        type: 'draft',
        line,
        proposal,
        facts: factsFor(line),
        basketState: generation.basket.state,
      });
    },

    draftItem(scope: BasketScope, proposal: AddItemProposal): Result<Draft, RequestServiceRefusal> {
      outsideSteps('a draft');
      const generation = currentOf(scope);
      if (generation === null) return err('unknownBasket');
      return draftedBy(generation, {
        type: 'draft',
        item: itemNow(generation.basket, proposal),
        proposal,
        facts: itemFactsFor(proposal),
        basketState: generation.basket.state,
      });
    },

    draftTopic(
      scope: BasketScope,
      proposal: PlainTopicProposal,
    ): Result<Draft, RequestServiceRefusal> {
      outsideSteps('a draft');
      const generation = currentOf(scope);
      if (generation === null) return err('unknownBasket');
      return draftedBy(generation, {
        type: 'draft',
        proposal,
        basketState: generation.basket.state,
      });
    },

    discardDraft(
      scope: BasketScope,
      draftId: DraftId,
      reason: DraftDiscardReason,
    ): Result<null, RequestServiceRefusal> {
      outsideSteps('a discard');
      const generation = currentOf(scope);
      if (generation === null) return err('unknownBasket');
      const { step: discarded } = step(generation, { type: 'discardDraft', draftId, reason });
      return discarded.outcome === 'rejected' ? err(discarded.reason) : ok(null);
    },

    submit(scope: BasketScope, draftId: DraftId): Result<Request, RequestServiceRefusal> {
      outsideSteps('a submit');
      const generation = currentOf(scope);
      if (generation === null) return err('unknownBasket');
      const stored = generation.book.draft;
      if (stored === null || stored.draft.draftId !== draftId) return err('draftNotFound');
      const action = submitOf(generation, stored.draft);
      if (action === null) return err('lineNotFound');
      const { step: submitted } = step(generation, action);
      if (submitted.outcome === 'rejected') return err(submitted.reason);
      const open = generation.book.open;
      return open === null ? err('notFound') : ok(open.request);
    },

    withdraw(
      scope: BasketScope,
      requestId: RequestId,
      expectedVersion: Version,
    ): Promise<Result<Request, RequestServiceRefusal>> {
      return queue.run(scope, () =>
        store.atomic((): Result<Request, RequestServiceRefusal> => {
          const generation = currentOf(scope);
          if (generation === null) return err('unknownBasket');
          const { step: withdrawn } = step(generation, {
            type: 'withdraw',
            requestId,
            expectedVersion,
          });
          if (withdrawn.outcome === 'rejected') return err(withdrawn.reason);
          const entry = findRequest(generation.book, requestId);
          return entry === null ? err('notFound') : ok(entry.request);
        }),
      );
    },

    callEnded(scope: BasketScope): void {
      outsideSteps('a hang-up');
      const generation = store.generation(scope);
      if (generation !== null) step(generation, { type: 'terminate', reason: 'callEnded' });
    },
  };

  return Object.freeze({
    port: Object.freeze(port),
    step,
    reconcile,
    reconcileLane,
    deadline,
  });
}
