/**
 * The lane reducer. The rules it keeps are listed in `api.ts`; these notes say how it keeps them.
 *
 * - The basket module makes every basket and every basket event: `createBasket` for a new
 *   generation, `markReady` for Ready and `closeBasket` for End and Reset. The lane decides only
 *   whether a change may happen and what the shopper hears about it.
 * - The lane looks at the basket state before it asks the basket module for a change, so the
 *   basket module never refuses one. If it did, the state was not one the lane produced; that is a
 *   programming mistake and is thrown.
 * - The checks run in the order `api.ts` gives: the generation, a CLOSED basket, the open request,
 *   then the state rule.
 * - Every state, step, effect and event returned is frozen.
 */
import type { Basket, BlockedCloseAction, RequestId } from '@hear-my-cart/contracts';
import {
  closeBasket,
  createBasket,
  markReady,
  type BasketChange,
  type BasketEventDraft,
  type BasketRefusal,
  type CloseReason,
} from '../basket/index.js';
import type {
  AnnounceEffect,
  Announcement,
  AnnouncementTarget,
  DomainContext,
  Effect,
  EventDraft,
  PublishEffect,
  Step,
} from '../effects.js';
import type { Result } from '../kernel/index.js';
import {
  FIRST_GENERATION,
  type LaneAction,
  type LaneRefusal,
  type LaneStart,
  type LaneStarted,
  type LaneState,
} from './api.js';

type LaneStep = Step<LaneState, LaneRefusal>;
type ActionOf<T extends LaneAction['type']> = Extract<LaneAction, { readonly type: T }>;

/*
 * Records
 */

/** Freezes `value` in place and returns it with its own type. */
function frozen<T extends object>(value: T): T {
  Object.freeze(value);
  return value;
}

function laneState(basket: Basket, blockAnnouncedFor: RequestId | null): LaneState {
  return frozen<LaneState>({ basket, blockAnnouncedFor });
}

/*
 * Steps and effects
 */

function applied(state: LaneState, effects: readonly Effect[]): LaneStep {
  return frozen<LaneStep>({ outcome: 'applied', state, effects: frozen([...effects]) });
}

function ignored(state: LaneState): LaneStep {
  return frozen<LaneStep>({ outcome: 'ignored', state });
}

function rejected(
  state: LaneState,
  reason: LaneRefusal,
  effects: readonly Effect[] = [],
): LaneStep {
  return frozen<LaneStep>({ outcome: 'rejected', state, reason, effects: frozen([...effects]) });
}

function publish(event: EventDraft): PublishEffect {
  return frozen<PublishEffect>({ type: 'publish', event });
}

function publishAll(events: readonly BasketEventDraft[]): PublishEffect[] {
  return events.map((event) => publish(event));
}

/** Queues an announcement for the call linked to the basket's generation. */
function announce(basket: Basket, announcement: Announcement): AnnounceEffect {
  return frozen<AnnounceEffect>({
    type: 'announce',
    to: frozen<AnnouncementTarget>({
      kind: 'basket',
      basketId: basket.id,
      generation: basket.generation,
    }),
    announcement: frozen(announcement),
  });
}

/** Ready or End was refused because of this open request. Not a basket change: no revision. */
function closeBlockedEvent(
  basket: Basket,
  requestId: RequestId,
  action: BlockedCloseAction,
): EventDraft {
  return frozen<EventDraft>({
    basketId: basket.id,
    generation: basket.generation,
    requestId,
    kind: 'closeBlocked',
    payload: frozen({ action }),
  });
}

/** The change the basket module made. The lane checked the state first, so it never refuses. */
function changed(result: Result<BasketChange, BasketRefusal>): BasketChange {
  if (result.ok) return result.value;
  throw new Error(`The basket refused a change the lane had already checked: ${result.error}.`);
}

/*
 * Actions
 */

/**
 * Ready or End refused because a request is open. `closeBlocked` is published every time; the
 * shopper hears it only the first time for this request.
 */
function blocked(state: LaneState, action: BlockedCloseAction, requestId: RequestId): LaneStep {
  const { basket } = state;
  const published = publish(closeBlockedEvent(basket, requestId, action));
  if (state.blockAnnouncedFor === requestId) return rejected(state, 'requestOpen', [published]);
  return rejected(laneState(basket, requestId), 'requestOpen', [
    published,
    announce(basket, { kind: 'closeBlocked', requestId, action }),
  ]);
}

function ready(state: LaneState, action: ActionOf<'ready'>): LaneStep {
  const { basket } = state;
  if (basket.state === 'CLOSED') return rejected(state, 'basketClosed');
  if (action.openRequest !== null) return blocked(state, 'ready', action.openRequest);
  if (basket.state === 'READY') return ignored(state);
  const change = changed(markReady(basket));
  return applied(laneState(change.basket, null), [
    ...publishAll(change.events),
    announce(basket, { kind: 'basketReady' }),
  ]);
}

/** Closes the basket by End and tells the shopper how it ended. */
function close(
  state: LaneState,
  reason: Exclude<CloseReason, 'laneReset'>,
  announcement: Announcement,
): LaneStep {
  const change = changed(closeBasket(state.basket, reason));
  return applied(laneState(change.basket, null), [
    ...publishAll(change.events),
    announce(state.basket, announcement),
  ]);
}

function end(state: LaneState, action: ActionOf<'end'>): LaneStep {
  const { basket } = state;
  if (basket.state === 'CLOSED') return rejected(state, 'basketClosed');
  if (basket.state === 'READY') {
    if (action.openRequest !== null) return blocked(state, 'end', action.openRequest);
    return close(state, 'checkoutCompleted', { kind: 'checkoutCompleted' });
  }
  // End from SCANNING cancels the lane, even with a request open; never a completed checkout.
  return close(state, 'laneCancelled', { kind: 'laneEnded', reason: 'laneCancelled' });
}

function reset(state: LaneState, ctx: DomainContext): LaneStep {
  const old = state.basket;
  const id = ctx.ids.basketId();
  if (id === old.id) {
    throw new Error('The identifier source gave the new generation the basket ID it replaces.');
  }
  const effects: Effect[] = [];
  if (old.state !== 'CLOSED') {
    const closed = changed(closeBasket(old, 'laneReset'));
    effects.push(
      ...publishAll(closed.events),
      announce(old, { kind: 'laneEnded', reason: 'laneReset' }),
    );
  }
  // A basket already CLOSED told its call how it ended when it closed: nothing more is said.
  const next = createBasket({
    id,
    generation: old.generation + 1,
    mode: old.mode,
    lane: old.lane,
  });
  effects.push(...publishAll(next.events));
  return applied(laneState(next.basket, null), effects);
}

/*
 * Entry points
 */

export function start(init: LaneStart, ctx: DomainContext): LaneStarted {
  const change = createBasket({
    id: ctx.ids.basketId(),
    generation: FIRST_GENERATION,
    mode: init.mode,
    lane: init.lane,
  });
  return frozen<LaneStarted>({
    state: laneState(change.basket, null),
    effects: frozen(publishAll(change.events)),
  });
}

export function reduce(state: LaneState, action: LaneAction, ctx: DomainContext): LaneStep {
  if (action.generation !== state.basket.generation) return rejected(state, 'staleGeneration');
  switch (action.type) {
    case 'ready':
      return ready(state, action);
    case 'end':
      return end(state, action);
    case 'reset':
      return reset(state, ctx);
    default:
      throw new Error('A lane action is Ready, End or Reset.');
  }
}

export function sampleOffered(basket: Basket): boolean {
  return basket.state === 'SCANNING' && basket.revision === 0;
}
