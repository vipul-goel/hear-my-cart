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
 * - End publishes the `basketStateChanged` event that closes the basket, and so does Reset of a
 *   basket End has not closed; Reset then publishes the new generation's `basketStarted`. The
 *   server routes each End and Reset in the order `effects.ts` gives: after this step's effects,
 *   for End from SCANNING or Reset, to the request book as `terminate` (lane cancelled or reset);
 *   then to pairing as `basketClosed` naming the generation End closed, or `laneReset` naming the
 *   generation Reset started, which end any link to the old generation. The server reduces and
 *   performs this step and the steps that follow it as one serial step: no other action for this
 *   lane, its request books or pairing runs between them. End from READY gives the request book no
 *   `terminate`, since it is applied only with no request open. This module never changes a request
 *   or a link itself.
 * - `loadSampleOffered` is true only for a SCANNING basket at revision 0.
 * - Checks run in this order: the generation (`staleGeneration`), then a CLOSED basket
 *   (`basketClosed`, for Ready and End), then the open request, then the state rule. So Ready on a
 *   READY basket is refused with `requestOpen` while a request is open, and ignored otherwise; End
 *   looks at the open request only on a READY basket; Reset is refused only for another
 *   generation, and is allowed with a request open.
 * - A refusal for another generation or for a CLOSED basket, and an ignored Ready, return the
 *   input state with no effects.
 * - A Ready or End blocked by an open request returns a rejected step with the same basket. Its
 *   effects publish `closeBlocked` (the request ID and the action) every time, then announce
 *   `closeBlocked` to the generation's call only when `blockAnnouncedFor` is not already that
 *   request. The returned state records the request in `blockAnnouncedFor`; when it already did,
 *   the step returns the input state. So a further blocked Ready or End for the same request is
 *   published but not announced, and a different open request is announced once in its turn.
 * - Only a blocked Ready or End sets `blockAnnouncedFor`, and every applied step clears it. Ready,
 *   and End from READY, are applied only with no request open; End from SCANNING leaves a CLOSED
 *   basket, which refuses every later Ready and End before the open request is looked at; Reset
 *   starts a new generation. So clearing it never repeats an announcement.
 * - Effects, in order. Ready: `basketStateChanged` (`ready`), then `basketReady`. End from READY:
 *   `basketStateChanged` (`checkoutCompleted`), then `checkoutCompleted`. End from SCANNING:
 *   `basketStateChanged` (`laneCancelled`), then `laneEnded` (`laneCancelled`). Reset of a
 *   SCANNING or READY basket: the old generation's `basketStateChanged` (`laneReset`), then
 *   `laneEnded` (`laneReset`) to the old generation's call, then the new generation's
 *   `basketStarted`. Every announcement goes to `{ kind: 'basket', basketId, generation }` of the
 *   generation the action named. These are the lane's only words about an End or a Reset. In the
 *   same serial step, the request book's `terminate` (`laneCancelled` or `laneReset`) makes an open
 *   request the cashier has not approved EXPIRED with that reason and queues its `requestStatus`
 *   for the basket, which reaches the call that the `laneEnded` was queued for, after it; then
 *   pairing's `basketClosed` or `laneReset` ends the call's link without a word. Nothing said later
 *   about a request still APPROVED_PENDING or UNCERTAIN reaches a call. So the words for a
 *   `laneEnded` queued for the call linked when this step's effects are performed must also tell
 *   the shopper that such a request is unresolved: the one `checkCodeIssue(book).settlingRequest`
 *   names for that generation's request book, read in the same serial step (see `laneEnded` in
 *   `effects.ts`).
 * - Reset of a basket that is already CLOSED publishes only the new generation's `basketStarted`:
 *   no close event, and nothing is announced to the old generation. Its call already heard how
 *   that basket ended when it closed (`checkoutCompleted`, or `laneEnded` with `laneCancelled`),
 *   pairing's `basketClosed` then removed its link, and one end gives one announcement.
 * - The new generation is the old one plus one, on the same mode and lane, with a basket ID from
 *   `ctx.ids.basketId()`, at revision 0, SCANNING, with no lines, a zero total and
 *   `blockAnnouncedFor` null; nothing in it refers to the old generation. An identifier source
 *   that gives the current basket's ID again is a programming mistake and throws, and so does a
 *   `LaneStart` whose lane does not match its mode.
 * - The lane only publishes events and announces: it never starts a timer, shows a card, runs a
 *   command or links a call, and it reads neither `ctx.now` nor `ctx.random`. Every state, step,
 *   effect and event it returns is frozen.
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
