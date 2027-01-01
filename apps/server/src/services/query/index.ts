/**
 * The query facade of one call: its own view of its basket, kept fresh from the register's
 * snapshot and events, or the reason no fact can be given now. The rules it keeps are on
 * `QueryFacade`, `BasketFacts` and `BasketNotice` in ../facade.ts; the projection rules are the
 * events module's (`@hear-my-cart/domain/events`). These notes say how it keeps them.
 *
 * Following a basket
 * - When the call gets a basket scope, at creation or later through `onScope`, the facade
 *   subscribes to that generation's events first, then starts a new projection from the source's
 *   snapshot of it. A scope that ends, or that changes to another generation, drops the projection
 *   and the latest changes with it. The same scope again changes nothing.
 * - Every event goes through the domain projection. An applied event updates the view. A duplicate
 *   or an older event changes nothing and is never reported. An event past a missed sequence, one
 *   that does not fit the view (a producer fault), or one of a later generation leaves the view
 *   not whole: no fact is given until a snapshot makes it whole again.
 *
 * When the facade asks for a snapshot
 * - When it gets a scope, for its starting view.
 * - At once, when an event reveals a gap, a producer fault or a later generation, and again at
 *   every later event while the view is not whole. The register's store hears each event before
 *   any call does, so a snapshot read while an event is delivered already includes it: with the
 *   register, the view is whole again before the delivery returns.
 * - At each `view()` while the view is not whole, so that a quiet lane does not keep a gap open
 *   until its next event.
 * Only a snapshot of the scope's own basket and generation is offered to the projection, and the
 * projection refuses one older than what it has been shown. So after an event of a later
 * generation the view stays unavailable until the call's scope changes.
 *
 * Availability, in this order
 * - `notLinked`: no scope, or the facade was closed.
 * - `gap`: the view is not whole, holds no basket yet, or holds a line the catalog cannot name
 *   (the register builds every line from the same catalog, so this is a fault, and it fails
 *   closed).
 * - `stale`: the projected basket says the source is stale. The projection makes it live only when
 *   a snapshot's source health and its basket both say live, or a `sourceHealthChanged` event says
 *   so.
 *
 * The latest changes
 * - Every applied `lineChanged` event adds one entry, with its revision, cause and lines.
 * - A line that a write created has no line before it: the cause of such an entry is `scan`, or
 *   `addItem` when an approved request added the item.
 * - A sample load after the link adds one entry per line it created, as if each had been scanned: the
 *   line before is null and the cause is `scan`.
 * - A snapshot that makes a gap whole holds no history, so the writes the view missed cannot be
 *   listed one by one. Each line the gap changed (a new line ID, or a new version) adds one entry
 *   instead: its net change, from the line as the view last held it to the line in the snapshot,
 *   at the snapshot's revision. The cause is `scan` for a new line, however it came on the bill,
 *   `riceOffer` when only the discount changed, and `setQuantity` otherwise; no spoken template uses
 *   the cause. Without
 *   these entries the answer would claim that nothing changed when the register did change.
 * - At most `MAX_LATEST_CHANGES`, oldest first; a new scope starts with none.
 *
 * Notices
 * - An `applied` notice for every applied event that can change the view: `sampleLoaded`,
 *   `lineChanged`, `basketStateChanged` and `sourceHealthChanged`. Request, pairing and
 *   blocked-close events change nothing in the view and are not reported.
 * - An `availability` notice when the view becomes available or unavailable or its reason
 *   changes, when a snapshot was accepted after a gap, and when the scope changes.
 * - The view already shows a change when its notice is delivered. Notices are delivered
 *   synchronously, in order, to the listeners subscribed when each delivery starts. A notice raised
 *   while listeners run (a listener's `view()` may make a gap whole) is delivered after the current
 *   one, so every listener hears every notice in the same order.
 *
 * Failures
 * - A listener that throws does not stop the others. The first error is thrown again once every
 *   notice has been delivered, to the source whose event or change of scope caused the notices,
 *   which reports it.
 * - A source that throws while the facade reads a snapshot leaves the view a gap. One that throws
 *   while the facade subscribes to a generation's events leaves the call following nothing
 *   (`notLinked`), because the view could not stay fresh. Either error goes back to the source.
 * - `view()` and the facade's creation never throw: a reader gets the view as it stands, even
 *   when a listener failed while hearing about the snapshot the read caused.
 * - A catalog whose offers cannot be read costs a line `hasOffer` alone, which is then false: every
 *   other fact of the line is given. The view's `store` is null then: what the store offers is not
 *   known, which is not the same as nothing. The catalog is asked again for the next view built.
 */
import type { Basket, Event, Line, LineChangeCause, Revision } from '@hear-my-cart/contracts';
import type { CatalogItem } from '@hear-my-cart/domain/catalog';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import {
  createProjection,
  projectEvent,
  resync,
  type Projection,
} from '@hear-my-cart/domain/events';
import { isPaise } from '@hear-my-cart/domain/money';

import {
  MAX_LATEST_CHANGES,
  type BasketFacts,
  type BasketNotice,
  type BasketView,
  type CreateQueryFacade,
  type FactsUnavailableReason,
  type LineChangeFacts,
  type LineFacts,
  type QueryFacade,
  type QueryFacadeDeps,
  type SpokenItem,
  type StoreItemFacts,
  type Unsubscribe,
} from '../facade.js';

/** The events whose application can change what the view shows. */
const VIEW_EVENT_KINDS: ReadonlySet<Event['kind']> = new Set<Event['kind']>([
  'sampleLoaded',
  'lineChanged',
  'basketStateChanged',
  'sourceHealthChanged',
]);

const UNAVAILABLE: Readonly<Record<FactsUnavailableReason, BasketView>> = Object.freeze({
  notLinked: Object.freeze({ available: false, reason: 'notLinked' }),
  stale: Object.freeze({ available: false, reason: 'stale' }),
  gap: Object.freeze({ available: false, reason: 'gap' }),
});

const NO_CHANGES: readonly LineChangeFacts[] = Object.freeze([]);

/** The basket generation the facade follows now, and what it knows of it. */
interface Following {
  readonly scope: BasketScope;
  projection: Projection;
  changes: readonly LineChangeFacts[];
  /** Ends the subscription to the generation's events. */
  stop: Unsubscribe;
}

interface Subscription {
  readonly listener: (notice: BasketNotice) => void;
  active: boolean;
}

function sameScope(a: BasketScope, b: BasketScope): boolean {
  return a.basketId === b.basketId && a.generation === b.generation;
}

function isOfScope(basket: Basket, scope: BasketScope): boolean {
  return basket.id === scope.basketId && basket.generation === scope.generation;
}

/**
 * True when the projection holds a basket and may apply the next event: fresh, waiting for no
 * later generation, and shown nothing past its last sequence.
 */
function isWhole(projection: Projection): boolean {
  const { basket, lastSequence, highestShownSequence } = projection;
  return (
    basket !== null &&
    lastSequence !== null &&
    projection.fresh &&
    projection.awaitedGeneration === null &&
    (highestShownSequence === null || highestShownSequence <= lastSequence)
  );
}

function availabilityOf(view: BasketView): string {
  return view.available ? 'available' : view.reason;
}

export const createQueryFacade: CreateQueryFacade = (deps: QueryFacadeDeps): QueryFacade => {
  const { catalog, source } = deps;
  const items = spokenItems();
  const catalogView: readonly SpokenItem[] = Object.freeze(
    catalog.items.map((item) => items.of(item)),
  );
  /** The facts of each line object the view has shown, so an unchanged line keeps its object. */
  const lineFactsCache = new WeakMap<Line, LineFacts | null>();

  let closed = false;
  let following: Following | null = null;
  let cachedView: BasketView | null = null;
  /** What the catalog says of the store's items; null until it could be read whole. */
  let store: readonly StoreItemFacts[] | null = null;
  /** The availability the listeners last heard about. */
  let announced = availabilityOf(UNAVAILABLE.notLinked);
  const subscriptions: Subscription[] = [];
  const queue: BasketNotice[] = [];
  let delivering = false;
  /** The first listener failure of the delivery in progress, kept until the step that caused it ends. */
  let failure: { readonly error: unknown } | null = null;

  /*
   * Facts
   */

  function lineFacts(line: Line): LineFacts | null {
    const cached = lineFactsCache.get(line);
    if (cached !== undefined) return cached;
    const item = catalog.item(line.sku, line.variant);
    const facts: LineFacts | null =
      item === null
        ? null
        : Object.freeze({
            lineId: line.lineId,
            version: line.version,
            item: items.of(item),
            quantity: line.quantity,
            unitPricePaise: line.unitPricePaise,
            discountPaise: line.discountPaise,
            linePricePaise: line.extendedNetPaise,
            hasOffer: hasOffer(line),
          });
    lineFactsCache.set(line, facts);
    return facts;
  }

  /** True when the catalog has an offer for the line's item; false when it cannot be read. */
  function hasOffer(line: Line): boolean {
    try {
      return catalog.offerFor(line.sku, line.variant) !== null;
    } catch {
      // Every other fact of the line still stands, and no offer is claimed.
      return false;
    }
  }

  /**
   * The price and the offer of every item of the catalog. Null when one of them cannot be read or is
   * no amount, so that an offer that is missing is never taken for none.
   */
  function readStore(): readonly StoreItemFacts[] | null {
    try {
      const facts: StoreItemFacts[] = [];
      for (const item of catalog.items) {
        const { unitPricePaise } = item;
        const offer = catalog.offerFor(item.sku, item.variant);
        const offerPaise = offer === null ? null : offer.discountPaise;
        if (!isPaise(unitPricePaise) || (offerPaise !== null && !isPaise(offerPaise))) return null;
        facts.push(Object.freeze({ item: items.of(item), unitPricePaise, offerPaise }));
      }
      return Object.freeze(facts);
    } catch {
      return null;
    }
  }

  function changeFacts(
    revision: Revision,
    cause: LineChangeCause,
    before: Line | null,
    after: Line,
  ): LineChangeFacts | null {
    const afterFacts = lineFacts(after);
    const beforeFacts = before === null ? null : lineFacts(before);
    if (afterFacts === null || (before !== null && beforeFacts === null)) return null;
    return Object.freeze({ revision, cause, before: beforeFacts, after: afterFacts });
  }

  /** The line of the projected basket with the event's line ID, or the event's own copy. */
  function projectedLine(basket: Basket, line: Line): Line {
    return basket.lines.find((candidate) => candidate.lineId === line.lineId) ?? line;
  }

  /** The register writes to lines that an applied event describes. */
  function writesOf(event: Event, basket: Basket): (LineChangeFacts | null)[] {
    switch (event.kind) {
      case 'lineChanged': {
        const { cause, before, after } = event.payload;
        return [changeFacts(event.revision, cause, before, projectedLine(basket, after))];
      }
      case 'sampleLoaded':
        return event.payload.lines.map((line) =>
          changeFacts(event.revision, 'scan', null, projectedLine(basket, line)),
        );
      default:
        return [];
    }
  }

  /** The net change of each line between the basket the view held and the one a snapshot gave. */
  function missedWrites(held: Basket | null, next: Basket): (LineChangeFacts | null)[] {
    if (held === null || held.id !== next.id || held.generation !== next.generation) return [];
    const previous = new Map(held.lines.map((line) => [line.lineId, line] as const));
    const writes: (LineChangeFacts | null)[] = [];
    for (const line of next.lines) {
      const was = previous.get(line.lineId);
      if (was === undefined) {
        writes.push(changeFacts(next.revision, 'scan', null, line));
      } else if (was.version !== line.version) {
        const cause: LineChangeCause =
          was.quantity === line.quantity && was.discountPaise !== line.discountPaise
            ? 'riceOffer'
            : 'setQuantity';
        writes.push(changeFacts(next.revision, cause, was, line));
      }
    }
    return writes;
  }

  function record(target: Following, writes: readonly (LineChangeFacts | null)[]): void {
    const known = writes.filter((write): write is LineChangeFacts => write !== null);
    if (known.length === 0) return;
    target.changes = Object.freeze([...target.changes, ...known].slice(-MAX_LATEST_CHANGES));
  }

  function buildView(): BasketView {
    const current = following;
    if (closed || current === null) return UNAVAILABLE.notLinked;
    const { projection, scope } = current;
    const basket = projection.basket;
    if (basket === null || !isWhole(projection) || !isOfScope(basket, scope)) {
      return UNAVAILABLE.gap;
    }
    if (basket.sourceHealth !== 'live') return UNAVAILABLE.stale;
    const lines: LineFacts[] = [];
    const removed: LineFacts[] = [];
    for (const line of basket.lines) {
      const facts = lineFacts(line);
      if (facts === null) return UNAVAILABLE.gap;
      if (line.quantity > 0) lines.push(facts);
      else removed.push(facts);
    }
    store ??= readStore();
    const facts: BasketFacts = {
      available: true,
      mode: basket.mode,
      state: basket.state,
      revision: basket.revision,
      lines: Object.freeze(lines),
      removed: Object.freeze(removed),
      totalPaise: basket.totalPaise,
      pricesComplete: catalog.completeness.prices,
      discountsComplete: catalog.completeness.discounts,
      changes: current.changes,
      catalog: catalogView,
      store,
    };
    return Object.freeze(facts);
  }

  function currentView(): BasketView {
    cachedView ??= buildView();
    return cachedView;
  }

  /** Something the view is built from changed: the next read builds it again. */
  function changed(): void {
    cachedView = null;
  }

  /*
   * Notices
   */

  /**
   * Delivers a notice, after every notice raised before it. A delivery already in progress
   * delivers it when the current one is done, so deliveries never nest.
   */
  function emit(notice: BasketNotice): void {
    if (closed) return;
    queue.push(notice);
    if (delivering) return;
    delivering = true;
    try {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        for (const subscription of [...subscriptions]) {
          if (closed) break;
          if (!subscription.active) continue;
          try {
            subscription.listener(next);
          } catch (error: unknown) {
            failure ??= { error };
          }
        }
        if (closed) break;
      }
    } finally {
      delivering = false;
      queue.length = 0;
    }
  }

  /**
   * Runs a step the source caused: an event or a change of scope. When the step was not caused by
   * a listener, it then throws the first listener failure, so that the source reports it.
   */
  function fromSource(step: () => void): void {
    if (delivering) {
      step();
      return;
    }
    let failed: { readonly error: unknown } | null;
    try {
      step();
    } finally {
      failed = failure;
      failure = null;
    }
    if (failed !== null) throw failed.error;
  }

  /** Tells the listeners about the view when its availability changed, or when `force` is set. */
  function settle(force: boolean): void {
    const view = currentView();
    const availability = availabilityOf(view);
    if (!force && availability === announced) return;
    announced = availability;
    emit({ kind: 'availability', view });
  }

  /*
   * Snapshots and events
   */

  /** Offers the projection the source's snapshot of the scope. True when it was accepted. */
  function pull(target: Following): boolean {
    const snapshot = source.snapshot(target.scope);
    if (snapshot === null || closed || following !== target) return false;
    if (!isOfScope(snapshot.basket, target.scope)) return false;
    const held = target.projection;
    const next = resync(held, snapshot);
    // A refused snapshot leaves the projection as it was: the same object.
    if (next === held) return false;
    target.projection = next;
    if (held.basket !== null && next.basket !== null) {
      record(target, missedWrites(held.basket, next.basket));
    }
    changed();
    return true;
  }

  /** Asks for a snapshot while the view is not whole; tells the listeners when one was accepted. */
  function heal(target: Following): void {
    if (isWhole(target.projection)) return;
    if (pull(target)) settle(true);
  }

  function onEvent(target: Following, event: Event): void {
    if (closed || following !== target) return;
    const step = projectEvent(target.projection, event);
    switch (step.outcome) {
      case 'duplicate':
      case 'older':
        return;
      case 'applied': {
        target.projection = step.projection;
        const basket = step.projection.basket;
        if (basket !== null) record(target, writesOf(event, basket));
        changed();
        if (VIEW_EVENT_KINDS.has(event.kind)) emit({ kind: 'applied', event });
        settle(false);
        return;
      }
      case 'gap':
      case 'newGeneration': {
        target.projection = step.projection;
        changed();
        let healed = false;
        try {
          healed = pull(target);
        } finally {
          settle(healed);
        }
        return;
      }
    }
  }

  function follow(scope: BasketScope | null): void {
    if (closed) return;
    const current = following;
    if (scope !== null && current !== null && sameScope(scope, current.scope)) {
      heal(current);
      return;
    }
    if (scope === null && current === null) return;
    following = null;
    current?.stop();
    try {
      if (scope !== null) start(scope);
    } finally {
      changed();
      settle(true);
    }
  }

  /** Starts following a generation: its events first, then its snapshot, so none falls between. */
  function start(scope: BasketScope): void {
    const next: Following = {
      scope: Object.freeze({ basketId: scope.basketId, generation: scope.generation }),
      projection: createProjection(),
      changes: NO_CHANGES,
      stop: () => undefined,
    };
    following = next;
    let stop: Unsubscribe;
    try {
      stop = source.events(next.scope, (event) => {
        fromSource(() => {
          onEvent(next, event);
        });
      });
    } catch (error: unknown) {
      // Without its events the view could not stay fresh, so the call follows nothing.
      if (following === next) following = null;
      throw error;
    }
    if (following !== next || closed) {
      stop();
      return;
    }
    next.stop = stop;
    pull(next);
  }

  const stopScope = source.onScope((scope) => {
    fromSource(() => {
      follow(scope);
    });
  });
  try {
    follow(source.scope());
  } catch {
    // The source failed. If the snapshot could not be read, the view is a gap and the next read
    // asks again; if the events could not be followed, the view says notLinked.
  }

  const facade: QueryFacade = {
    view(): BasketView {
      if (!closed && following !== null) {
        const outermost = !delivering;
        try {
          heal(following);
        } catch {
          // The snapshot could not be read: the view stays a gap.
        }
        // A listener that failed while hearing about the snapshot is not the reader's failure.
        if (outermost) failure = null;
      }
      return currentView();
    },

    onNotice(listener: (notice: BasketNotice) => void): Unsubscribe {
      if (closed) return () => undefined;
      const subscription: Subscription = { listener, active: true };
      subscriptions.push(subscription);
      return () => {
        if (!subscription.active) return;
        subscription.active = false;
        const index = subscriptions.indexOf(subscription);
        if (index !== -1) subscriptions.splice(index, 1);
      };
    },

    close(): void {
      if (closed) return;
      closed = true;
      const current = following;
      following = null;
      changed();
      stopScope();
      current?.stop();
      for (const subscription of subscriptions) subscription.active = false;
      subscriptions.length = 0;
      queue.length = 0;
    },
  };
  return Object.freeze(facade);
};

/** Catalog items as the call speaks of them, one frozen object per item. */
function spokenItems(): { of(item: CatalogItem): SpokenItem } {
  const known = new Map<CatalogItem, SpokenItem>();
  return {
    of(item: CatalogItem): SpokenItem {
      let spoken = known.get(item);
      if (spoken === undefined) {
        spoken = Object.freeze({
          sku: item.sku,
          variant: item.variant,
          name: item.name,
          spokenName: item.spokenName,
          size: item.size,
          unit: item.unit,
          unitPlural: item.unitPlural,
        });
        known.set(item, spoken);
      }
      return spoken;
    },
  };
}
