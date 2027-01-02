import {
  isAddition,
  type AddItemRequest,
  type Basket,
  type CommandResult,
  type Request,
  type RequestCard,
  type RequestId,
  type RequestStatus,
  type Sku,
} from '@hear-my-cart/contracts';
import { err, ok, type Result, type TimerHandle } from '@hear-my-cart/domain/kernel';

import type { SoloSignal } from '../../services/facade.js';
import { SOLO_SCANS } from '../scan-list.js';
import type { CreateSimulatedCashier, SimulatedCashierRefusal, SoloAction } from '../types.js';

/*
 * The simulated cashier of one solo demo (docs/FEATURES.md, F06 "Solo mode"; docs/TRD.md,
 * section 13). What it answers is listed on `SimulatedCashier` in ../types.ts; these notes say how.
 *
 * - All that it does is one of the five actions of its authority, which go the way of a staffed
 *   cashier's. The register checks each one again as it takes it, and may refuse it. For a request
 *   that is no error, and the register's own announcements tell the caller how the request stands.
 * - It scans the items of its list (`../scan-list.ts`) in their order, one for each `scanNext`, and
 *   never by itself. It keeps its place in the list, and how often the item there has failed: it goes
 *   by what it scanned and not by what is on the bill, so an item that the caller has had removed is
 *   not scanned again for that, and one still to come is scanned all the same. It scans nothing while
 *   a request is open, and nothing once the checkout is marked ready.
 * - An item that it has added by a request is the one exception, since in the demo that packet has
 *   come over the counter with it. For each unit that the request put on the bill, the next scan of
 *   that item still to come in the list is left out, and the same signal goes on to the item after
 *   it. So a tea that the caller asks for before the tea is scanned is on the bill once and not twice.
 *   It counts the units once the card of the request shows it as verified, and never for an approval
 *   alone. A unit for which the list has no scan left changes nothing.
 * - A scan that the register did not take leaves the place where it was, so the next `scanNext` tries
 *   the same item again. After `SCAN_TRIES` tries of one place that item is left out, and the list
 *   goes on with the next one: so the list always comes to its end, and a caller who is finished gets
 *   the review total of what is on the bill. A failure is logged once for its place, in fixed words,
 *   however often the item is tried.
 *   When the register cannot say whether it took a scan, the bill says so: a revision after the one
 *   before the scan means that the item is on it, since nothing else writes there without a request.
 * - Its inbox is the card the register showed last. The card says what can be decided: the change,
 *   where the card offers it, otherwise the close of a review with no change, which is also how it
 *   marks a topic as seen. A request whose card it does not hold is not waiting for it.
 * - By itself it only acknowledges a new card, `RECEIPT_DELAY_MS` after the delivery. Any card that
 *   comes before that ends the wait. A full wait begins for a card that shows a QUEUED request, when
 *   the card is new or is a change of the one whose wait it has just ended; for no other card.
 * - The register takes one acknowledgement of a request, and always before the decision: one that has
 *   not been made when 9 is pressed is made then, and a request whose acknowledgement the register
 *   did not take is not decided.
 * - An answer tells what the register shows at the signal. A signal that repeats one whose action is
 *   still under way is answered ok and asks for nothing more. The checkout is not ready for its review
 *   total before the last item is on the bill or left out, so not while its scan is under way either.
 * - An action that fails is logged once, by its name alone, and the next signal is judged afresh. A
 *   register that cannot be read is logged too, and answered as a closed checkout.
 */

/**
 * How long after its delivery a new card is acknowledged, in milliseconds. The call says "Sending
 * your request." only while the request is QUEUED, so a receipt that came at once would take that
 * line away: the caller is to hear that the request is on its way before hearing that it was
 * received. Fixed, not configuration.
 */
export const RECEIPT_DELAY_MS = 500;

/**
 * How many times in all an item is tried that the register does not take, before it is left out. A
 * failure that passes costs no item, and one that stays holds up neither the items after it nor the
 * review total. Fixed, not configuration.
 */
export const SCAN_TRIES = 3;

type CardAction = Exclude<SoloAction['type'], 'Ready' | 'Scan'>;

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
  /** The place in its list of the next item: those before it were scanned or left out. */
  let place = 0;
  /** How many tries of the item at that place have failed. */
  let failedTries = 0;
  /** True while a scan is under way. */
  let scanning = false;
  /** The addition approved last, until its card shows that the item is on the bill. */
  let adding: AddItemRequest | null = null;
  /** How many of the next scans of each item are left out, for units that a request has added. */
  const added = new Map<Sku, number>();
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
    if (decision === null) return;
    // Noted first: the card that shows the item on the bill can come before the answer does.
    if (decision.type === 'ApplyRequest' && isAddition(open)) adding = open;
    await ask(decision);
  }

  /**
   * Counts the units of the addition that this card shows as verified by its command. One that a scan
   * still under way settled came with that scan, which has its own place in the list.
   */
  const noteAdded = ({ requestId, origin }: RequestCard): void => {
    if (adding?.requestId !== requestId || origin !== 'COMMAND') return;
    const { sku, quantity } = adding;
    added.set(sku, (added.get(sku) ?? 0) + quantity);
    adding = null;
  };

  /**
   * The next item to scan, once those at the place in the list that a request has added were left out;
   * undefined at the end of the list. While a scan is under way the item is the one of that scan.
   */
  const nextToScan = (): Sku | undefined => {
    for (;;) {
      const sku = SOLO_SCANS[place];
      const units = sku === undefined ? 0 : (added.get(sku) ?? 0);
      if (sku === undefined || units === 0 || scanning) return sku;
      added.set(sku, units - 1);
      place += 1;
      failedTries = 0;
    }
  };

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

  /** Whether the register took the scan it answered so; no answer is null (see the header). */
  const taken = (result: CommandResult | null, before: Basket): boolean => {
    if (result?.outcome === 'applied') return true;
    if (result?.outcome === 'rejected') return false;
    try {
      const now = deps.basket()?.basket ?? null;
      return now !== null && now.revision > before.revision;
    } catch {
      return false;
    }
  };

  /** Never rejects: a scan that the register did not take is counted, and logged once for its place. */
  async function scan(sku: Sku, basket: Basket): Promise<void> {
    let result: CommandResult | null = null;
    try {
      const { generation } = basket;
      result = await authority.act(authority.capability, { type: 'Scan', generation, sku });
    } catch {
      // Judged below, as any scan that the register gave no clear answer to.
    }
    if (closed) return;
    if (!taken(result, basket)) {
      failedTries += 1;
      if (failedTries === 1) report('Scan');
      if (failedTries < SCAN_TRIES) return;
    }
    place += 1;
    failedTries = 0;
  }

  const scanNext = ({ basket, open }: Register): Result<null, SimulatedCashierRefusal> => {
    const sku = nextToScan();
    if (sku === undefined || basket.state === 'READY') return err('allScanned');
    if (open !== null) return err('requestOpen');
    if (!scanning) {
      scanning = true;
      void scan(sku, basket).then(() => {
        scanning = false;
      });
    }
    return ok(null);
  };

  const reviewTotal = ({ basket, open }: Register): Result<null, SimulatedCashierRefusal> => {
    if (open !== null) return err('requestOpen');
    if (nextToScan() !== undefined) return err('stillScanning');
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
    noteAdded(card);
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
        case 'scanNext':
          return scanNext(now);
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
