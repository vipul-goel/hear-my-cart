import type { Basket, Draft, DraftId, Line, LineId, Request } from '@hear-my-cart/contracts';
import { createBasket, findLine, loadSample } from '@hear-my-cart/domain/basket';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import type { BasketScope, DomainContext } from '@hear-my-cart/domain/effects';
import { appendEvents, createEventLog, type Snapshot } from '@hear-my-cart/domain/events';
import {
  createIdSource,
  err,
  ok,
  type Clock,
  type IdSource,
  type RandomSource,
  type Result,
  type Scheduler,
} from '@hear-my-cart/domain/kernel';
import { FIRST_GENERATION } from '@hear-my-cart/domain/lane';
import { MAX_PAIRING_ATTEMPTS } from '@hear-my-cart/domain/pairing';
import {
  createRequestBook,
  reduceRequests,
  type CardFacts,
  type DraftDiscardReason,
  type Proposal,
  type RequestBook,
} from '@hear-my-cart/domain/requests';

import type { AppLogger } from '../../logging/index.js';
import { createDraftFacade } from '../../services/draft/index.js';
import type {
  CallBasketSource,
  CallStanding,
  LaneReadback,
  PairingStepRefusal,
  RequestFacade,
  SessionFacade,
  SoloSignalRefusal,
  SoloStartRefusal,
  SubmitRefusal,
  Unsubscribe,
  VoiceFacades,
  WithdrawRefusal,
} from '../../services/facade.js';
import type { RequestService, RequestServiceRefusal } from '../../services/ports.js';
import { createQueryFacade } from '../../services/query/index.js';

/*
 * The four facades of the typed call, over a demo basket that exists only in this process.
 *
 * - The basket is the catalog's sample, loaded into a solo basket of its own when the facades are
 *   made. The call has no basket until `startSolo`, and the basket never changes on its own: no
 *   register is connected, so no event ever arrives.
 * - The query and draft facades are the server's own, over a basket source that gives the call
 *   this basket once the solo demo starts. Drafts go to a request book of the basket, through the
 *   domain's request reducer, read and refused as the request service reads and refuses them. The
 *   book's deadlines are not run: nothing reads the book but those two calls, and the draft facade
 *   keeps each draft's time itself.
 * - The request facade sends nothing anywhere: there is no request, and `submit` and `withdraw`
 *   are refused as `notLinked`, because no register is connected in this build.
 * - The session facade starts unpaired. `startSolo` succeeds once and gives the call the demo
 *   basket. This typed call has no lane to pair with, so no code is ever accepted here: a code
 *   entry is refused as `codeNotAccepted` and counted against the call, as the pairing service
 *   counts it, until the attempts run out; the lane steps find nothing reserved. There is no
 *   simulated cashier yet, so the solo signals are refused as `nothingWaiting`. No message is
 *   ever delivered to the call.
 *
 * Every rule of the facade contracts holds: no method throws, a refusal changes nothing but the
 * failed attempts a code entry counts, and listeners hear of the solo start synchronously, in
 * order, while they only read.
 */

export interface DemoFacadesDeps {
  /** The store's catalog: the sample lines come from it. */
  readonly catalog: Catalog;
  readonly clock: Clock;
  /** The draft facade keeps each draft's time on it. */
  readonly scheduler: Scheduler;
  /** Draws the basket's, lines' and drafts' identifiers. */
  readonly random: RandomSource;
  /** Hears of a listener that failed. */
  readonly logger: AppLogger;
}

/** The demo basket: the catalog's sample, in a solo basket of its own. */
interface DemoBasket {
  readonly scope: BasketScope;
  readonly basket: Basket;
  /** The sequence of the last event the basket includes. */
  readonly sequence: number;
}

const UNPAIRED: CallStanding = Object.freeze({ state: 'unpaired', failedAttempts: 0 });
const SOLO: CallStanding = Object.freeze({ state: 'solo' });

/** Ends a subscription that delivers nothing. */
const NOTHING_TO_END: Unsubscribe = () => undefined;

function sameScope(a: BasketScope, b: BasketScope): boolean {
  return a.basketId === b.basketId && a.generation === b.generation;
}

/**
 * Loads the catalog's sample into a new solo basket and numbers its events. A catalog whose
 * sample cannot be loaded is a fault of the bundled fixture: it throws, before any call starts.
 */
function loadDemoBasket(catalog: Catalog, ids: IdSource, ctx: DomainContext): DemoBasket {
  const scope: BasketScope = Object.freeze({
    basketId: ids.basketId(),
    generation: FIRST_GENERATION,
  });
  const started = createBasket({
    id: scope.basketId,
    generation: scope.generation,
    mode: 'solo',
    lane: null,
  });
  const loaded = loadSample(started.basket, catalog, ids.commandId(), ids);
  if (!loaded.ok) throw new Error(`The demo basket could not be loaded (${loaded.error}).`);
  const appended = appendEvents(
    createEventLog(scope),
    [...started.events, ...loaded.value.events],
    ctx,
  );
  if (!appended.ok) throw new Error(`The demo basket's events were refused (${appended.error}).`);
  return Object.freeze({
    scope,
    basket: loaded.value.basket,
    sequence: appended.value.log.nextSequence - 1,
  });
}

/** Builds the facades of the typed call. */
export function createDemoFacades(deps: DemoFacadesDeps): VoiceFacades {
  const { catalog, clock, scheduler, random, logger } = deps;
  const ids = createIdSource(random);
  const ctx = (): DomainContext => ({ now: clock.now(), ids, random });

  const demo = loadDemoBasket(catalog, ids, ctx());
  let book: RequestBook = createRequestBook(demo.scope);
  let standing: CallStanding = UNPAIRED;
  const scopeListeners = new Set<{ readonly listener: (scope: BasketScope | null) => void }>();

  /** True once the solo demo has started: the call's scope is the demo basket. */
  const hasBasket = (): boolean => standing.state === 'solo';
  const holds = (scope: BasketScope): boolean => hasBasket() && sameScope(scope, demo.scope);

  const reportFailedListener = (): void => {
    try {
      logger.error({ event: 'demoListenerFailed' }, 'a listener of the demo basket failed');
    } catch {
      // A failing log line changes nothing.
    }
  };

  /** Tells every scope listener, in subscription order. A listener that throws stops no other. */
  const tellScope = (scope: BasketScope | null): void => {
    for (const subscription of [...scopeListeners]) {
      try {
        subscription.listener(scope);
      } catch {
        reportFailedListener();
      }
    }
  };

  const source: CallBasketSource = Object.freeze({
    scope: (): BasketScope | null => (hasBasket() ? demo.scope : null),
    onScope(listener: (scope: BasketScope | null) => void): Unsubscribe {
      const subscription = { listener };
      scopeListeners.add(subscription);
      return () => {
        scopeListeners.delete(subscription);
      };
    },
    snapshot(scope: BasketScope): Snapshot | null {
      if (!holds(scope)) return null;
      return Object.freeze({ basket: demo.basket, sequence: demo.sequence, sourceHealth: 'live' });
    },
    // The basket never changes: no register is connected, so no event ever arrives.
    events: (): Unsubscribe => NOTHING_TO_END,
  });

  /** What a card would show that the line does not hold, as the request service takes it. */
  const factsFor = (line: Line): CardFacts => {
    const offer = catalog.offerFor(line.sku, line.variant);
    const eligible = line.quantity > 0 && line.discountPaise === 0;
    return {
      itemName: catalog.item(line.sku, line.variant)?.name ?? '',
      offerDiscountPaise: eligible && offer !== null ? offer.discountPaise : null,
    };
  };

  /** The request book's side of drafts, read and refused as the request service does. */
  const drafts: Pick<RequestService, 'draft' | 'discardDraft'> = Object.freeze({
    draft(
      scope: BasketScope,
      lineId: LineId,
      proposal: Proposal,
    ): Result<Draft, RequestServiceRefusal> {
      if (!holds(scope)) return err('unknownBasket');
      const line = findLine(demo.basket, lineId);
      if (line === null) return err('lineNotFound');
      const step = reduceRequests(
        book,
        {
          type: 'draft',
          line,
          proposal,
          facts: factsFor(line),
          basketState: demo.basket.state,
        },
        ctx(),
      );
      if (step.outcome === 'rejected') return err(step.reason);
      book = step.state;
      return book.draft === null ? err('draftNotFound') : ok(book.draft.draft);
    },
    discardDraft(
      scope: BasketScope,
      draftId: DraftId,
      reason: DraftDiscardReason,
    ): Result<null, RequestServiceRefusal> {
      if (!holds(scope)) return err('unknownBasket');
      const step = reduceRequests(book, { type: 'discardDraft', draftId, reason }, ctx());
      if (step.outcome === 'rejected') return err(step.reason);
      book = step.state;
      return ok(null);
    },
  });

  const query = createQueryFacade({ catalog, source });
  const draft = createDraftFacade({ catalog, source, query, requests: drafts, scheduler });

  const request: RequestFacade = Object.freeze({
    open: (): Request | null => null,
    latest: (): Request | null => null,
    submit: (): Result<Request, SubmitRefusal> => err('notLinked'),
    withdraw: (): Promise<Result<Request, WithdrawRefusal>> =>
      Promise.resolve<Result<Request, WithdrawRefusal>>(err('notLinked')),
  });

  /** A lane step: nothing is ever reserved, since no code is ever accepted. */
  const laneStep = (): Result<null, PairingStepRefusal> =>
    standing.state === 'solo' ? err('solo') : err('notReserved');

  const session: SessionFacade = Object.freeze({
    standing: (): CallStanding => standing,
    enterCode(): Result<LaneReadback, PairingStepRefusal> {
      if (standing.state === 'solo') return err('solo');
      if (standing.state !== 'unpaired') return err('callBusy');
      if (standing.failedAttempts >= MAX_PAIRING_ATTEMPTS) return err('attemptsExhausted');
      standing = Object.freeze({ state: 'unpaired', failedAttempts: standing.failedAttempts + 1 });
      return err('codeNotAccepted');
    },
    confirmLane: laneStep,
    rejectLane: laneStep,
    startSolo(): Result<null, SoloStartRefusal> {
      if (standing.state !== 'unpaired') return err('callBusy');
      standing = SOLO;
      tellScope(demo.scope);
      return ok(null);
    },
    soloSignal: (): Result<null, SoloSignalRefusal> =>
      standing.state === 'solo' ? err('nothingWaiting') : err('notSolo'),
    // No message is ever delivered to the call.
    onMessage: (): Unsubscribe => NOTHING_TO_END,
  });

  return Object.freeze({ query, draft, request, session });
}
