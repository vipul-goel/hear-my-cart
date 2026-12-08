/**
 * Lane: the life of a basket on one lane or one solo call. SCANNING, READY and CLOSED; Ready, End
 * and Reset; when Load sample is offered.
 *
 * Rules the implementation keeps:
 * - The first generation of a lane is `FIRST_GENERATION`, a new basket from the basket module.
 *   Reset closes the current basket (reason `laneReset`) unless it is already CLOSED, and starts
 *   the next generation on the same lane with a new basket ID from `ctx.ids`, at revision 0.
 *   Nothing from the old generation carries over; every old reference then fails because it names
 *   the old basket or generation.
 * - Every action names the generation it was meant for; another generation is `staleGeneration`.
 * - Ready: SCANNING to READY when no request is open, announced as `basketReady`. With a request
 *   open it is refused with `requestOpen`, publishes `closeBlocked` (action `ready`), and
 *   announces `closeBlocked` to the shopper only the first time for that request. Ready on a
 *   READY basket is ignored.
 * - End from READY: refused the same way (action `end`) while a request is open; otherwise CLOSED
 *   with reason `checkoutCompleted`, announced as `checkoutCompleted`. End from SCANNING is a
 *   cancellation, allowed with a request open: CLOSED with reason `laneCancelled`, announced as
 *   `laneEnded`. End on a CLOSED basket is `basketClosed`. Nothing says paid or payment verified.
 * - A request sent while READY leaves the basket READY. Edits after Ready are the commands
 *   module's: they return the basket to SCANNING and withdraw the review total.
 * - Cancellation, Reset and End publish the `basketStateChanged` event that tells the request book
 *   to terminate (lane cancelled or reset) and pairing to revoke the link; the server routes it.
 *   This module never changes a request itself.
 * - `loadSampleOffered` is true only for a SCANNING basket at revision 0.
 */
import type { Basket, BasketMode, Generation, LaneLabel, RequestId } from '@hear-my-cart/contracts';
import type { DomainContext, Effect, Step } from '../effects.js';

/** The generation a lane starts with. */
export const FIRST_GENERATION = 1;

export interface LaneState {
  /** The current generation's basket. */
  readonly basket: Basket;
  /** The open request whose blocked Ready or End has already been announced to the shopper. */
  readonly blockAnnouncedFor: RequestId | null;
}

export interface LaneStart {
  readonly mode: BasketMode;
  /** Null exactly in solo mode. */
  readonly lane: LaneLabel | null;
}

export interface LaneStarted {
  readonly state: LaneState;
  readonly effects: readonly Effect[];
}

export type LaneAction =
  | {
      readonly type: 'ready';
      readonly generation: Generation;
      /** The open request of this generation, if any. */
      readonly openRequest: RequestId | null;
    }
  | {
      readonly type: 'end';
      readonly generation: Generation;
      readonly openRequest: RequestId | null;
    }
  | { readonly type: 'reset'; readonly generation: Generation };

export type LaneActionType = LaneAction['type'];

export const LANE_REFUSALS = ['staleGeneration', 'requestOpen', 'basketClosed'] as const;
export type LaneRefusal = (typeof LANE_REFUSALS)[number];

/** Starts a lane (or a solo basket) at its first generation, with its `basketStarted` event. */
export type StartLane = (start: LaneStart, ctx: DomainContext) => LaneStarted;

export type ReduceLane = (
  state: LaneState,
  action: LaneAction,
  ctx: DomainContext,
) => Step<LaneState, LaneRefusal>;

/** True when Load sample may be offered: a SCANNING basket at revision 0 of its generation. */
export type LoadSampleOffered = (basket: Basket) => boolean;
