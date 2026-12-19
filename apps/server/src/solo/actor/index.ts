import type {
  Basket,
  CommandResult,
  Request,
  RequestCard,
  RequestId,
  RequestStatus,
} from '@hear-my-cart/contracts';
import { err, ok, type Result, type TimerHandle } from '@hear-my-cart/domain/kernel';

import type { SoloSignal } from '../../services/facade.js';
import type { CreateSimulatedCashier, SimulatedCashierRefusal, SoloAction } from '../types.js';

/*
 * The simulated cashier of one solo demo (docs/FEATURES.md, F06 "Solo mode"; docs/TRD.md,
 * section 13). What it answers is listed on `SimulatedCashier` in ../types.ts; these notes say how.
 *
 * - All that it does is one of the four actions of its authority, which go the way of a staffed
 *   cashier's. The register checks each one again as it takes it, and may refuse it: that is no
 *   error, and the register's own announcements tell the caller how the request stands.
 * - Its inbox is the card the register showed last. The card says what can be decided: the change,
 *   where the card offers it, otherwise the review closed with no change. A request whose card it
 *   does not hold is not waiting for it.
 * - By itself it only acknowledges a new card, `RECEIPT_DELAY_MS` after the delivery. Any card that
 *   comes before that ends the wait. A full wait begins for a card that shows a QUEUED request, when
 *   the card is new or is a change of the one whose wait it has just ended; for no other card.
 * - The register takes one acknowledgement of a request, and always before the decision: one that has
 *   not been made when 9 is pressed is made then, and a request whose acknowledgement the register
 *   did not take is not decided.
 * - An answer tells what the register shows at the press. A press that repeats one whose action is
 *   still under way is answered ok and asks for nothing more.
 * - An action that fails is logged once, by its name alone, and the next press is judged afresh. A
 *   register that cannot be read is logged too, and answered as a closed checkout.
 */

/**
 * How long after its delivery a new card is acknowledged, in milliseconds. The call says "Sending
 * your request." only while the request is QUEUED, so a receipt that came at once would take that
 * line away: the caller is to hear that the request is on its way before hearing that it was
 * received. Fixed, not configuration.
 */
export const RECEIPT_DELAY_MS = 500;

type CardAction = Exclude<SoloAction['type'], 'Ready'>;

/** The register as it shows the demo at one moment. */
interface Register {
  readonly basket: Basket;
  readonly open: Request | null;
}

/** The acknowledgement of one request: under way, or taken by the register. */
interface Receipt {
  readonly requestId: RequestId;
  readonly taken: Promise<boolean>;
}

/** Open, and decided: only the register can close them now. */
const DECIDED: ReadonlySet<RequestStatus> = new Set(['APPROVED_PENDING', 'UNCERTAIN']);

function onCard(type: CardAction, card: RequestCard): SoloAction {
  const { generation, requestId, requestVersion } = card;
  return { type, generation, requestId, requestVersion };
}

/** The decision the card offers: the change before a review closed without one; null for neither. */
function decisionOn(card: RequestCard): SoloAction | null {
  if (card.actions.includes('ApplyRequest')) return onCard('ApplyRequest', card);
  return card.actions.includes('CloseReview') ? onCard('CloseReview', card) : null;
}

export const createSimulatedCashier: CreateSimulatedCashier = (deps) => {
  const { authority, logger, scheduler } = deps;
  let inbox: RequestCard | null = null;
  /** The look at the card in the inbox once its delay is over; null while no card waits for one. */
  let timer: TimerHandle | null = null;
  let receipt: Receipt | null = null;
  /** The request whose decision is under way. */
  let deciding: RequestId | null = null;
  /** True while a Ready is under way. */
  let readying = false;
  let closed = false;

  /** The error itself is left out: its text could name a request or a basket. */
  const report = (step: SoloAction['type'] | 'read'): void => {
    try {
      logger.error({ step }, 'A step of the simulated cashier failed.');
    } catch {
      // A failing log line changes nothing.
    }
  };

  /** The register now; null when the demo or its checkout is closed, or it cannot be read. */
  const look = (): Register | null => {
    if (closed) return null;
    try {
      const basket = deps.basket()?.basket ?? null;
      if (basket === null || basket.state === 'CLOSED') return null;
      return { basket, open: deps.openRequest() };
    } catch {
      report('read');
      return null;
    }
  };

  /** Never rejects: an action that failed is logged here, and answered null. */
  async function ask(action: SoloAction): Promise<CommandResult | null> {
    try {
      return await authority.act(authority.capability, action);
    } catch {
      report(action.type);
      return null;
    }
  }

  /** Acknowledges the card, unless that is done or under way. True once the register took it. */
  function acknowledge(card: RequestCard): Promise<boolean> {
    if (receipt?.requestId === card.requestId) return receipt.taken;
    const own: Receipt = {
      requestId: card.requestId,
      taken: ask(onCard('CardRendered', card)).then((result) => {
        const taken = result?.outcome === 'applied';
        if (!taken && receipt === own) receipt = null;
        return taken;
      }),
    };
    receipt = own;
    return own.taken;
  }

  /** The open request's card, if the inbox holds it. */
  const cardOf = (open: Request | null): RequestCard | null =>
    open !== null && inbox?.requestId === open.requestId ? inbox : null;

  const receive = (): void => {
    timer = null;
    const open = look()?.open ?? null;
    const card = cardOf(open);
    if (card !== null && open?.status === 'QUEUED') void acknowledge(card);
  };

  async function decide(open: Request, card: RequestCard): Promise<void> {
    if (open.status === 'QUEUED' && !(await acknowledge(card))) return;
    // The acknowledgement gave the request a new version, or it was closed in the meantime.
    const now = cardOf(look()?.open ?? null);
    const decision = now?.requestId === open.requestId ? decisionOn(now) : null;
    if (decision !== null) await ask(decision);
  }

  const advance = ({ open }: Register): Result<null, SimulatedCashierRefusal> => {
    const card = cardOf(open);
    if (open === null || card === null || DECIDED.has(open.status) || decisionOn(card) === null) {
      return err('nothingWaiting');
    }
    const { requestId } = open;
    if (deciding !== requestId) {
      deciding = requestId;
      void decide(open, card).then(() => {
        if (deciding === requestId) deciding = null;
      });
    }
    return ok(null);
  };

  const reviewTotal = ({ basket, open }: Register): Result<null, SimulatedCashierRefusal> => {
    if (open !== null) return err('requestOpen');
    if (basket.state === 'READY') return err('alreadyReady');
    if (!readying) {
      readying = true;
      void ask({ type: 'Ready', generation: basket.generation }).then(() => {
        readying = false;
      });
    }
    return ok(null);
  };

  const stopTimer = (): void => {
    timer?.cancel();
    timer = null;
  };

  const unsubscribe = deps.onCard(({ delivery, card }) => {
    if (closed) return;
    /** A new card, or a change of the one whose delay still runs. */
    const due = delivery === 'new' || (timer !== null && inbox?.requestId === card.requestId);
    stopTimer();
    inbox = card;
    if (due && card.status === 'QUEUED') timer = scheduler.schedule(RECEIPT_DELAY_MS, receive);
  });

  return Object.freeze({
    signal(signal: SoloSignal): Result<null, SimulatedCashierRefusal> {
      const now = look();
      if (now === null) return err('basketClosed');
      switch (signal) {
        case 'advance':
          return advance(now);
        case 'reviewTotal':
          return reviewTotal(now);
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      stopTimer();
      unsubscribe();
    },
  });
};
