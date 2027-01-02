/**
 * The solo demo: one caller alone, with a basket of their own and a simulated cashier, who scans the
 * sample items onto it one by one (docs/FEATURES.md, section 3.2 and F06; docs/TRD.md, section 13).
 *
 * How it is kept apart from every staffed basket
 * - Each demo has a register of its own: a store, a request service and a cashier adapter built for
 *   that one call, by the same code as a lane's, with one solo basket that has no lane. Nothing in
 *   this module takes the app's register services or a facade of a staffed call, so no staffed
 *   basket is within its reach, and no register socket, page or pairing code can name a demo's
 *   basket.
 * - The simulated cashier acts through the cashier adapter of that register, with a capability for
 *   that one basket (`SoloCapability`, `authority.ts`). The capability is no `CashierCapability`:
 *   the adapter that staffed lanes use does not take it.
 * - Voice code never imports this module. It starts a demo and gives the simulated cashier its
 *   signals through the session facade (`SessionFacade.startSolo` and `soloSignal`), which the
 *   composition root answers from the call's demo.
 */
import type { CommandResult, Request } from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import type { Snapshot } from '@hear-my-cart/domain/events';
import type { Result } from '@hear-my-cart/domain/kernel';

import type { SoloMode, SoloSignal, SoloSignalRefusal, Unsubscribe } from '../services/facade.js';
import type { CashierAction, LaneMessage, ServiceDeps } from '../services/ports.js';

export type { SoloDemo, SoloMode } from '../services/facade.js';

/* ------------------------------------------------------------------------------------------ *
 * The simulated cashier's authority
 * ------------------------------------------------------------------------------------------ */

export const SOLO_ACTION_TYPES = [
  'Scan',
  'CardRendered',
  'ApplyRequest',
  'CloseReview',
  'Ready',
] as const;
/**
 * All that the simulated cashier may ask of its register.
 * - `Scan`: one unit of an item of the fixed list (`scan-list.ts`), and of no other item.
 * - `CardRendered`: the card reached its own inbox.
 * - `ApplyRequest`: it approves the exact change bound to the card; for a discount review, the
 *   store's offer, when the card offers it; for an addition, the item and the quantity asked for,
 *   also when the item is not on its list. That is no `Scan`: the shopper asked for it.
 * - `CloseReview`: "Reviewed, no change.", and for a topic that it has seen it.
 * - `Ready`: the synthetic checkout is marked ready.
 * It never loads the sample in one step, declines, edits a line, ends, resets or pairs.
 */
export type SoloAction = Extract<
  CashierAction,
  { readonly type: (typeof SOLO_ACTION_TYPES)[number] }
>;

declare const soloDemo: unique symbol;
/**
 * The right to act on the one basket of one solo demo. `SoloAuthority.act` takes only the very
 * object that was issued with it: a copy, another demo's capability or anything built by hand is
 * refused. It names no lane, so it is no `CashierCapability`.
 */
export interface SoloCapability {
  readonly kind: 'solo';
  /** The one basket it is for. */
  readonly scope: BasketScope;
  /** Only `grantSoloAuthority` makes one. */
  readonly [soloDemo]: true;
}

/** A demo's capability, and the one way to use it. */
export interface SoloAuthority {
  readonly capability: SoloCapability;
  /**
   * Performs one action on the demo's basket, through the cashier adapter of the demo's own
   * register, with every check a cashier's action gets there. Refused as `notAllowed`, with
   * nothing handed to the adapter: a capability that is not this demo's, an action that is not a
   * `SoloAction`, a scan of an item that is not on the list, and a register whose basket now is not
   * the solo basket the capability names.
   */
  act(capability: SoloCapability, action: SoloAction): Promise<CommandResult>;
}

/* ------------------------------------------------------------------------------------------ *
 * The simulated cashier
 * ------------------------------------------------------------------------------------------ */

/** A message of the demo's register that shows a request card, new or changed. */
export type SoloCard = Extract<LaneMessage, { readonly kind: 'card' }>;

export interface SimulatedCashierDeps {
  readonly authority: SoloAuthority;
  /**
   * Its inbox: every card the demo's register would show, in order. A card comes inside a step of
   * the register, so the simulated cashier answers it later, on the scheduler.
   */
  readonly onCard: (listener: (card: SoloCard) => void) => Unsubscribe;
  /** The demo's basket as its register shows it now; null once the demo is over. */
  readonly basket: () => Snapshot | null;
  /** The request of the demo that is open now, or null. */
  readonly openRequest: () => Request | null;
  readonly scheduler: ServiceDeps['scheduler'];
  readonly logger: ServiceDeps['logger'];
}

/** Why the simulated cashier did nothing for a signal. */
export type SimulatedCashierRefusal = Exclude<SoloSignalRefusal, 'notSolo'>;

/**
 * The simulated cashier of one demo.
 * - It acknowledges each new card in its own inbox, half a second after the card came. That is all it
 *   does without a signal.
 * - `advance` (key 9, or the call by itself some seconds after the receipt): it decides the request
 *   that waits for it, and acknowledges the card first when it has not yet. It approves a valid
 *   quantity, removal or addition, and a discount review for which the card offers the store's
 *   discount; it closes any other review with no change, and marks a topic as seen in the same way;
 *   it never declines. `nothingWaiting` when no request waits.
 * - `scanNext` (the call by itself, when the caller can hear about the next item): it scans the next
 *   item of its list (`scan-list.ts`), one unit. `allScanned` when none is left or the checkout is
 *   marked ready, and `requestOpen` while a request is open, so that no scan changes a line that the
 *   caller has asked about. What the caller changes on the bill meanwhile changes nothing of the list,
 *   but for an item that the simulated cashier has added by a request: for each unit of it, the next
 *   scan of that item still to come is left out, and the signal is for the item after it. An item that the register did not take is tried again at the next signal, three times in all
 *   (`SCAN_TRIES`); then it is left out, and the next signal scans the one after it. The bill is what
 *   the register shows, with or without that item.
 * - `reviewTotal` (key 8, a caller who says that they are finished, or the call by itself for a caller
 *   who said so before the last scan): it marks the checkout ready; `requestOpen` while a request is
 *   open, `stillScanning` until the last item of its list is on the bill or left out, and
 *   `alreadyReady` when it has marked it ready and nothing has changed since.
 * - Each is `basketClosed` once the checkout is closed. What it did reaches the call as the
 *   register's own events and announcements.
 */
export interface SimulatedCashier {
  signal(signal: SoloSignal): Result<null, SimulatedCashierRefusal>;
  /** The call is over: it acts on nothing more. A second call does nothing. */
  close(): void;
}

export type CreateSimulatedCashier = (deps: SimulatedCashierDeps) => SimulatedCashier;

/* ------------------------------------------------------------------------------------------ *
 * Solo demos, for the composition root
 * ------------------------------------------------------------------------------------------ */

export interface SoloModeDeps extends ServiceDeps {
  /** Builds the simulated cashier of a demo, once its basket exists. */
  readonly createCashier: CreateSimulatedCashier;
}

/**
 * Builds the solo demos of the app (`SoloMode`). Each demo has a register of its own (`register.ts`),
 * the query, draft and request facades of the services over it, with the app's own rules of consent,
 * and a simulated cashier.
 */
export type CreateSoloMode = (deps: SoloModeDeps) => SoloMode;
