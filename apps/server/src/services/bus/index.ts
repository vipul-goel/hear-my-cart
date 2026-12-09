/**
 * The event bus: numbers the events of every basket generation and delivers what the services
 * perform to the lanes, baskets and calls that subscribed. The rules it keeps are listed on
 * `EventBus` in ../ports.ts; these notes say how it keeps them.
 *
 * - Each generation's log is the events module's log, opened by its `basketStarted` draft at
 *   sequence 0. A draft the log refuses, a second `basketStarted` for a generation and an event of
 *   a generation that has not started are programming mistakes and throw before anything is
 *   delivered.
 * - An event goes first to the subscribers of its generation, then to the subscribers of the lane
 *   its `basketStarted` named. The basket store subscribes to each generation it starts before it
 *   publishes the generation's `basketStarted`, so it hears every event of the generation first,
 *   whoever published it, and a lane subscriber that reads the store while an event is delivered
 *   reads a sequence at least as late as that event.
 * - Every delivery runs over a copy of the subscriber list taken when it starts, so a listener
 *   that subscribes or unsubscribes during a delivery changes only later deliveries. A listener
 *   that throws is reported to the logger with the error alone, never the message it was given,
 *   and the delivery goes on.
 * - A basket announcement goes to the calls whose recorded link names that basket generation at
 *   the moment `announce` is called. Pairing keeps at most one such call.
 * - A link whose generation the bus knows on another lane is a programming mistake and throws.
 * - `closeLane` delivers `laneClosed`, then forgets the lane's subscribers, the logs and
 *   subscribers of every generation the lane started, and every link to the lane. A second call
 *   finds nothing left and delivers nothing.
 * - All state lives in the object `createEventBus` returns. Event IDs come from an identifier
 *   source over the injected random source, which draws only when an event is numbered.
 */
import type {
  CallHandle,
  EpochMs,
  Event,
  Generation,
  LaneLabel,
  RequestCard,
} from '@hear-my-cart/contracts';
import type {
  Announcement,
  AnnouncementTarget,
  BasketScope,
  CallLink,
  EventDraft,
  PairingScreen,
} from '@hear-my-cart/domain/effects';
import { appendEvents, createEventLog, type EventLogState } from '@hear-my-cart/domain/events';
import { createIdSource } from '@hear-my-cart/domain/kernel';

import type {
  CallMessage,
  CreateEventBus,
  EventBus,
  EventBusDeps,
  LaneMessage,
  Unsubscribe,
} from '../ports.js';

/** One subscription. Its identity, not its listener, is what an unsubscribe removes. */
interface Subscription<M> {
  readonly listener: (message: M) => void;
}

/** The log of one basket generation and the lane its `basketStarted` named (null in solo). */
interface GenerationLog {
  readonly lane: LaneLabel | null;
  readonly log: EventLogState;
}

const LANE_CLOSED: LaneMessage = Object.freeze({ kind: 'laneClosed' });

/** The key of a basket generation. `|` appears in no basket ID and no number. */
function scopeKey(scope: BasketScope): string {
  return `${scope.basketId}|${String(scope.generation)}`;
}

function frozenCard(card: RequestCard): RequestCard {
  const actions = [...card.actions];
  Object.freeze(actions);
  return Object.freeze({ ...card, actions });
}

function frozenLink(link: CallLink): CallLink {
  return Object.freeze({ lane: link.lane, basketId: link.basketId, generation: link.generation });
}

export const createEventBus: CreateEventBus = (deps: EventBusDeps): EventBus => {
  const { clock, logger, random } = deps;
  const ids = createIdSource(random);

  const logs = new Map<string, GenerationLog>();
  /** The generations each lane started, by scope key. */
  const laneGenerations = new Map<LaneLabel, Set<string>>();
  const laneSubscriptions = new Map<LaneLabel, Subscription<LaneMessage>[]>();
  const basketSubscriptions = new Map<string, Subscription<Event>[]>();
  const callSubscriptions = new Map<CallHandle, Subscription<CallMessage>[]>();
  const links = new Map<CallHandle, CallLink>();

  function subscribe<K, M>(
    table: Map<K, Subscription<M>[]>,
    key: K,
    listener: (message: M) => void,
  ): Unsubscribe {
    const subscription: Subscription<M> = { listener };
    const list = table.get(key);
    if (list === undefined) table.set(key, [subscription]);
    else list.push(subscription);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      // The list may have been forgotten, or replaced by a later one under the same key.
      const current = table.get(key);
      if (current === undefined) return;
      const index = current.indexOf(subscription);
      if (index === -1) return;
      current.splice(index, 1);
      if (current.length === 0) table.delete(key);
    };
  }

  function deliver<M>(subscriptions: readonly Subscription<M>[] | undefined, message: M): void {
    if (subscriptions === undefined || subscriptions.length === 0) return;
    for (const { listener } of [...subscriptions]) {
      try {
        listener(message);
      } catch (error: unknown) {
        logger.error({ err: error }, 'A bus listener failed; the other listeners still ran.');
      }
    }
  }

  function toLane(lane: LaneLabel, message: LaneMessage): void {
    deliver(laneSubscriptions.get(lane), message);
  }

  function toCall(callHandle: CallHandle, message: CallMessage): void {
    deliver(callSubscriptions.get(callHandle), message);
  }

  const bus: EventBus = {
    publish(draft: EventDraft): Event {
      const key = scopeKey(draft);
      const known = logs.get(key);
      let entry: GenerationLog;
      if (draft.kind === 'basketStarted') {
        if (known !== undefined) {
          throw new Error('A basket generation is started once: its log is already open.');
        }
        entry = { lane: draft.payload.lane, log: createEventLog(draft) };
      } else {
        if (known === undefined) {
          throw new Error('An event needs the basketStarted of its generation first.');
        }
        entry = known;
      }
      const appended = appendEvents(entry.log, [draft], { now: clock.now(), ids, random });
      if (!appended.ok) {
        throw new Error(`The event log refused a draft (${appended.error}).`);
      }
      const [event] = appended.value.events;
      if (event === undefined) throw new Error('The event log numbered no event.');

      logs.set(key, { lane: entry.lane, log: appended.value.log });
      if (known === undefined && entry.lane !== null) {
        const started = laneGenerations.get(entry.lane);
        if (started === undefined) laneGenerations.set(entry.lane, new Set([key]));
        else started.add(key);
      }

      deliver(basketSubscriptions.get(key), event);
      if (entry.lane !== null) toLane(entry.lane, Object.freeze({ kind: 'event', event }));
      return event;
    },

    card(lane: LaneLabel, delivery: 'new' | 'update', card: RequestCard): void {
      toLane(lane, Object.freeze({ kind: 'card', delivery, card: frozenCard(card) }));
    },

    pairingScreen(lane: LaneLabel, generation: Generation, screen: PairingScreen): void {
      toLane(
        lane,
        Object.freeze({ kind: 'pairing', generation, screen: Object.freeze({ ...screen }) }),
      );
    },

    sessionWarning(lane: LaneLabel, expiresAt: EpochMs | null): void {
      toLane(lane, Object.freeze({ kind: 'sessionWarning', expiresAt }));
    },

    announce(to: AnnouncementTarget, announcement: Announcement): void {
      const message: CallMessage = Object.freeze({
        kind: 'announcement',
        announcement: Object.freeze({ ...announcement }),
      });
      if (to.kind === 'call') {
        toCall(to.callHandle, message);
        return;
      }
      // The calls linked to the generation now; a copy, since a listener may change the links.
      const linked = [...links].filter(
        ([, link]) => link.basketId === to.basketId && link.generation === to.generation,
      );
      for (const [callHandle] of linked) toCall(callHandle, message);
    },

    link(callHandle: CallHandle, link: CallLink | null): void {
      if (link === null) {
        links.delete(callHandle);
        toCall(callHandle, Object.freeze({ kind: 'link', link: null }));
        return;
      }
      const known = logs.get(scopeKey(link));
      if (known !== undefined && known.lane !== link.lane) {
        throw new Error('A link names a basket generation of another lane.');
      }
      const recorded = frozenLink(link);
      links.set(callHandle, recorded);
      toCall(callHandle, Object.freeze({ kind: 'link', link: recorded }));
    },

    closeLane(lane: LaneLabel): void {
      toLane(lane, LANE_CLOSED);
      laneSubscriptions.delete(lane);
      const generations = laneGenerations.get(lane) ?? new Set<string>();
      for (const key of generations) {
        logs.delete(key);
        basketSubscriptions.delete(key);
      }
      laneGenerations.delete(lane);
      for (const [callHandle, link] of [...links]) {
        if (link.lane === lane || generations.has(scopeKey(link))) links.delete(callHandle);
      }
    },

    subscribeLane: (lane, listener) => subscribe(laneSubscriptions, lane, listener),
    subscribeBasket: (scope, listener) => subscribe(basketSubscriptions, scopeKey(scope), listener),
    subscribeCall: (callHandle, listener) => subscribe(callSubscriptions, callHandle, listener),
  };
  return Object.freeze(bus);
};
