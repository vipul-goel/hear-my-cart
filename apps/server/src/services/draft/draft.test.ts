import { LineIdSchema, DraftIdSchema, type LineId } from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { DRAFT_EXPIRY_MS, type Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import { testCatalog } from '../bus/test-support.js';
import { COFFEE, LANE_A, RICE, TEA, createBench, type Bench } from '../cashier/test-support.js';
import type {
  BasketView,
  CallBasketSource,
  DraftFacade,
  DraftFacadeDeps,
  QueryFacade,
} from '../facade.js';
import { createQueryFacade } from '../query/index.js';
import { createDraftFacade } from './index.js';

/*
 * The draft facade over the real register core: the bus, the store and the request service on a
 * fake scheduler, with the call's real query facade over a basket source the test links.
 */

const APPLIED = { outcome: 'applied' };

interface Rig {
  readonly bench: Bench;
  readonly facade: DraftFacade;
  readonly query: QueryFacade;
  readonly source: CallBasketSource;
  readonly deps: DraftFacadeDeps;
  /** Links the call to a basket generation, or ends its link. */
  link(scope: BasketScope | null): void;
  /** The lane's current generation. */
  scope(): BasketScope;
  /** The line ID of an item's active line. */
  lineOf(sku: string): LineId;
}

/** A sample basket on lane A; the call is linked to it unless told otherwise. */
async function rig(options: { readonly linked?: boolean } = {}): Promise<Rig> {
  const bench = createBench();
  bench.open(LANE_A);
  await bench.loadSample(LANE_A);
  let linked: BasketScope | null = null;
  const listeners = new Set<(scope: BasketScope | null) => void>();
  const source: CallBasketSource = {
    scope: () => linked,
    onScope(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: (scope) => bench.store.snapshot(scope),
    events: (scope, listener) => bench.bus.subscribeBasket(scope, listener),
  };
  const catalog = testCatalog();
  const query = createQueryFacade({ catalog, source });
  const deps: DraftFacadeDeps = {
    catalog,
    source,
    query,
    requests: bench.requests,
    scheduler: bench.scheduler,
  };
  const facade = createDraftFacade(deps);
  const link = (scope: BasketScope | null): void => {
    linked = scope;
    for (const listener of [...listeners]) listener(scope);
  };
  if (options.linked !== false) link(bench.scope(LANE_A));
  return {
    bench,
    facade,
    query,
    source,
    deps,
    link,
    scope: () => bench.scope(LANE_A),
    lineOf: (sku) => bench.line(LANE_A, sku).lineId,
  };
}

function created(result: ReturnType<DraftFacade['create']>) {
  if (!result.ok) throw new Error(`expected a draft, not ${result.error}`);
  return result.value;
}

const setQuantity = (quantity: number): Proposal => ({ kind: 'setQuantity', quantity });
const STALE: BasketView = Object.freeze({ available: false, reason: 'stale' });
const NOT_LINKED: BasketView = Object.freeze({ available: false, reason: 'notLinked' });

describe('[F05] a draft from the register', () => {
  it('[F05] binds the draft to the line version and carries the line as the view shows it', async () => {
    const r = await rig();
    const coffee = r.bench.line(LANE_A, COFFEE);
    const facts = created(r.facade.create(coffee.lineId, setQuantity(1)));

    expect(facts.draft).toMatchObject({
      lineId: coffee.lineId,
      lineVersion: coffee.version,
      kind: 'setQuantity',
      proposedQuantity: 1,
      expiresAt: r.bench.scheduler.now() + DRAFT_EXPIRY_MS,
    });
    const view = r.query.view();
    if (!view.available) throw new Error('expected an available view');
    expect(facts.line).toEqual(view.lines.find((line) => line.lineId === coffee.lineId));
    expect(facts.line).toMatchObject({ quantity: 2, version: coffee.version });
    expect(facts.line.item).toMatchObject({ spokenName: 'instant coffee', size: '200 g' });
    expect(r.facade.current()).toBe(facts);
    expect(r.facade.targetVersion(facts.draft.draftId)).toBe(coffee.version);
    expect(Object.isFrozen(facts)).toBe(true);
  });

  it('[F05] an absolute quantity of zero is drafted as a removal', async () => {
    const r = await rig();
    const facts = created(r.facade.create(r.lineOf(COFFEE), setQuantity(0)));
    expect(facts.draft).toMatchObject({ kind: 'remove', proposedQuantity: 0 });
  });

  it('[F05] each of the four request types can be drafted', async () => {
    const r = await rig();
    const kinds: [Proposal, string, number | null][] = [
      [setQuantity(3), 'setQuantity', 3],
      [{ kind: 'remove' }, 'remove', 0],
      [{ kind: 'priceReview' }, 'priceReview', null],
      [{ kind: 'discountReview' }, 'discountReview', null],
    ];
    for (const [proposal, kind, proposedQuantity] of kinds) {
      const facts = created(r.facade.create(r.lineOf(RICE), proposal));
      expect(facts.draft).toMatchObject({ kind, proposedQuantity });
      expect(r.facade.current()).toBe(facts);
    }
  });
});

describe('[F05] draft refusals, in order', () => {
  it('[F05] with no basket scope the answer is notLinked, before anything else is asked', async () => {
    const r = await rig({ linked: false });
    expect(r.facade.create(r.lineOf(COFFEE), setQuantity(1))).toEqual({
      ok: false,
      error: 'notLinked',
    });
    expect(r.facade.current()).toBeNull();
  });

  it('[F05] a view that cannot give facts is refused before the request book, even with a request open', async () => {
    const r = await rig();
    r.bench.send(LANE_A, TEA, { kind: 'priceReview' });
    const stale = createDraftFacade({ ...r.deps, query: { view: () => STALE } });
    expect(stale.create(r.lineOf(COFFEE), setQuantity(1))).toEqual({
      ok: false,
      error: 'unavailable',
    });
    const unlinked = createDraftFacade({ ...r.deps, query: { view: () => NOT_LINKED } });
    expect(unlinked.create(r.lineOf(COFFEE), setQuantity(1))).toEqual({
      ok: false,
      error: 'notLinked',
    });
  });

  it('[F05] while a request is open every change is refused as requestOpen, and no draft is made', async () => {
    const r = await rig();
    const open = r.bench.send(LANE_A, TEA, { kind: 'priceReview' });
    const coffee = r.lineOf(COFFEE);
    for (const proposal of [setQuantity(1), setQuantity(2), setQuantity(100), { kind: 'remove' }]) {
      expect(r.facade.create(coffee, proposal as Proposal)).toEqual({
        ok: false,
        error: 'requestOpen',
      });
    }
    expect(r.facade.current()).toBeNull();
    expect(r.bench.requests.openRequest(r.scope())?.requestId).toBe(open.requestId);
  });

  it('[F05] a closed basket is refused before the line and the quantity are checked', async () => {
    const r = await rig();
    expect(await r.bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    for (const proposal of [setQuantity(1), setQuantity(2), setQuantity(100)]) {
      expect(r.facade.create(r.lineOf(COFFEE), proposal)).toEqual({
        ok: false,
        error: 'basketClosed',
      });
    }
  });

  it('[F05] a removed line, or one the basket does not hold, is notOnBill', async () => {
    const r = await rig();
    const coffee = r.bench.line(LANE_A, COFFEE);
    expect(
      await r.bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 0,
      }),
    ).toEqual(APPLIED);
    expect(r.facade.create(coffee.lineId, { kind: 'priceReview' })).toEqual({
      ok: false,
      error: 'notOnBill',
    });
    expect(r.facade.create(LineIdSchema.parse('no-such-line'), { kind: 'remove' })).toEqual({
      ok: false,
      error: 'notOnBill',
    });
  });

  it('[F05] a quantity outside 0 to 99 is quantityOutOfRange', async () => {
    const r = await rig();
    for (const quantity of [100, -1, 1.5]) {
      expect(r.facade.create(r.lineOf(COFFEE), setQuantity(quantity))).toEqual({
        ok: false,
        error: 'quantityOutOfRange',
      });
    }
  });

  it('[F04] two to two is noChange: no draft, and an earlier draft stays as it was', async () => {
    const r = await rig();
    const earlier = created(r.facade.create(r.lineOf(RICE), { kind: 'discountReview' }));
    expect(r.facade.create(r.lineOf(COFFEE), setQuantity(2))).toEqual({
      ok: false,
      error: 'noChange',
    });
    expect(r.facade.current()).toBe(earlier);
    const sent = r.bench.requests.submit(r.scope(), earlier.draft.draftId);
    expect(sent.ok && sent.value.kind).toBe('discountReview');
    expect(r.bench.cardsOf(LANE_A)).toHaveLength(1);
  });

  it('[F05] a view that disagrees with the register about the line is refused before the request book, and the earlier draft stays', async () => {
    const r = await rig();
    let frozen: BasketView | null = null;
    const facade = createDraftFacade({
      ...r.deps,
      query: { view: () => frozen ?? r.query.view() },
    });
    const earlier = created(facade.create(r.lineOf(RICE), { kind: 'discountReview' }));
    frozen = r.query.view();

    // The register changes the coffee line; the view still shows its earlier version.
    const coffee = r.bench.line(LANE_A, COFFEE);
    expect(
      await r.bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 3,
      }),
    ).toEqual(APPLIED);
    expect(facade.create(coffee.lineId, setQuantity(1))).toEqual({
      ok: false,
      error: 'unavailable',
    });
    expect(facade.current()).toBe(earlier);

    // The register removes the tea line; the view still shows it on the bill.
    const tea = r.bench.line(LANE_A, TEA);
    expect(
      await r.bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: tea.lineId,
        expectedLineVersion: tea.version,
        absoluteQuantity: 0,
      }),
    ).toEqual(APPLIED);
    expect(facade.create(tea.lineId, { kind: 'priceReview' })).toEqual({
      ok: false,
      error: 'unavailable',
    });

    expect(facade.current()).toBe(earlier);
    await r.bench.settle();
    const sent = r.bench.requests.submit(r.scope(), earlier.draft.draftId);
    expect(sent.ok && sent.value.kind).toBe('discountReview');
    expect(r.bench.cardsOf(LANE_A)).toHaveLength(1);
  });

  it('[F05] should the register change between that check and the book, the new draft is discarded and none is current', async () => {
    const r = await rig();
    // A view and a snapshot that agree, as both stood before the register changed; the request
    // book sees the change.
    const view = r.query.view();
    const snapshot = r.bench.store.snapshot(r.scope());
    const drafts: string[] = [];
    const facade = createDraftFacade({
      ...r.deps,
      source: { ...r.source, snapshot: () => snapshot },
      query: { view: () => view },
      requests: {
        ...r.bench.requests,
        draft: (scope, lineId, proposal) => {
          const made = r.bench.requests.draft(scope, lineId, proposal);
          if (made.ok) drafts.push(made.value.draftId);
          return made;
        },
        discardDraft: (scope, draftId, reason) =>
          r.bench.requests.discardDraft(scope, draftId, reason),
      },
    });
    const earlier = created(facade.create(r.lineOf(RICE), { kind: 'discountReview' }));
    const coffee = r.bench.line(LANE_A, COFFEE);
    expect(
      await r.bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 3,
      }),
    ).toEqual(APPLIED);

    expect(facade.create(coffee.lineId, setQuantity(1))).toEqual({
      ok: false,
      error: 'unavailable',
    });
    expect(facade.current()).toBeNull();
    expect(drafts).toHaveLength(2);
    await r.bench.settle();
    // The book had replaced the earlier draft with the new one, which is gone by the next turn.
    for (const draftId of drafts) {
      expect(r.bench.requests.submit(r.scope(), DraftIdSchema.parse(draftId))).toEqual({
        ok: false,
        error: 'draftNotFound',
      });
    }
    expect(earlier.draft.draftId).toBe(drafts[0]);
    expect(r.bench.cardsOf(LANE_A)).toEqual([]);
  });

  it('[F05] a refusal the call has no words for fails closed as unavailable', async () => {
    const r = await rig();
    const strange = { kind: 'somethingElse' } as unknown as Proposal;
    expect(r.facade.create(r.lineOf(COFFEE), strange)).toEqual({
      ok: false,
      error: 'unavailable',
    });
    expect(r.facade.current()).toBeNull();
  });
});

describe('[F05] which draft is current', () => {
  it('[F05] a new draft replaces the earlier one, here and in the request book', async () => {
    const r = await rig();
    const first = created(r.facade.create(r.lineOf(COFFEE), setQuantity(1)));
    const second = created(r.facade.create(r.lineOf(RICE), { kind: 'remove' }));

    expect(r.facade.current()).toBe(second);
    expect(r.facade.targetVersion(first.draft.draftId)).toBeNull();
    // Discarding the replaced draft does nothing to the new one.
    r.facade.discard(first.draft.draftId, 'cancelled');
    await r.bench.settle();
    expect(r.facade.current()).toBe(second);
    expect(r.bench.requests.submit(r.scope(), first.draft.draftId)).toEqual({
      ok: false,
      error: 'draftNotFound',
    });
    const sent = r.bench.requests.submit(r.scope(), second.draft.draftId);
    expect(sent.ok && sent.value.kind).toBe('remove');
  });

  it('[F05] a draft expires by the clock at its expiresAt', async () => {
    const r = await rig();
    const facts = created(r.facade.create(r.lineOf(COFFEE), setQuantity(1)));
    const { draftId, lineVersion, expiresAt } = facts.draft;

    await r.bench.advance(DRAFT_EXPIRY_MS - 1);
    expect(r.facade.current()).toBe(facts);
    expect(r.facade.targetVersion(draftId)).toBe(lineVersion);

    await r.bench.advance(1);
    expect(r.bench.scheduler.now()).toBe(expiresAt);
    expect(r.facade.current()).toBeNull();
    expect(r.facade.targetVersion(draftId)).toBeNull();
    expect(r.bench.requests.submit(r.scope(), draftId).ok).toBe(false);
    expect(r.bench.cardsOf(LANE_A)).toEqual([]);
  });

  it('[F05] a sent draft is no longer current', async () => {
    const r = await rig();
    const facts = created(r.facade.create(r.lineOf(COFFEE), setQuantity(1)));
    const sent = r.bench.requests.submit(r.scope(), facts.draft.draftId);
    if (!sent.ok) throw new Error('expected the request');

    expect(r.facade.current()).toBeNull();
    expect(r.facade.targetVersion(facts.draft.draftId)).toBeNull();
    // A discard of a sent draft changes nothing.
    r.facade.discard(facts.draft.draftId, 'cancelled');
    await r.bench.settle();
    expect(r.bench.request(LANE_A, sent.value.requestId).status).toBe('QUEUED');
  });

  it('[F05] discard forgets the draft at once and the book drops it by the next turn', async () => {
    const r = await rig();
    const facts = created(r.facade.create(r.lineOf(COFFEE), setQuantity(1)));
    r.facade.discard(facts.draft.draftId, 'cancelled');
    expect(r.facade.current()).toBeNull();
    expect(r.facade.targetVersion(facts.draft.draftId)).toBeNull();
    await r.bench.settle();
    expect(r.bench.requests.submit(r.scope(), facts.draft.draftId)).toEqual({
      ok: false,
      error: 'draftNotFound',
    });
  });

  it('[F05] discard from inside a delivery is taken without a throw, and the book drops the draft by the next turn', async () => {
    const r = await rig();
    const facts = created(r.facade.create(r.lineOf(COFFEE), setQuantity(1)));
    const seen: (string | null)[] = [];
    const stop = r.bench.bus.subscribeLane(LANE_A, (message) => {
      if (message.kind !== 'event' || message.event.kind !== 'lineChanged') return;
      r.facade.discard(facts.draft.draftId, 'targetChanged');
      seen.push(r.facade.current()?.draft.draftId ?? null);
    });
    // An unrelated scan is delivered while the register core performs its step.
    expect(await r.bench.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
    stop();

    expect(seen).toEqual([null]);
    expect(r.bench.problems()).toEqual([]);
    await r.bench.settle();
    expect(r.bench.requests.submit(r.scope(), facts.draft.draftId)).toEqual({
      ok: false,
      error: 'draftNotFound',
    });
  });

  it('[F05] a discard for a draft that is not current is ignored', async () => {
    const r = await rig();
    const facts = created(r.facade.create(r.lineOf(COFFEE), setQuantity(1)));
    r.facade.discard(DraftIdSchema.parse('another-draft'), 'cancelled');
    await r.bench.settle();
    expect(r.facade.current()).toBe(facts);
    expect(r.bench.requests.submit(r.scope(), facts.draft.draftId).ok).toBe(true);
  });

  it('[F05] the target version follows the line on the register, and a removed line gives none', async () => {
    const r = await rig();
    const coffee = r.bench.line(LANE_A, COFFEE);
    const facts = created(r.facade.create(coffee.lineId, setQuantity(1)));
    expect(
      await r.bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 3,
      }),
    ).toEqual(APPLIED);
    const changed = r.bench.line(LANE_A, COFFEE);
    expect(changed.version).not.toBe(coffee.version);
    expect(r.facade.targetVersion(facts.draft.draftId)).toBe(changed.version);

    expect(
      await r.bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: changed.version,
        absoluteQuantity: 0,
      }),
    ).toEqual(APPLIED);
    expect(r.facade.targetVersion(facts.draft.draftId)).toBeNull();
  });

  it('[F05] a draft stops being current when the link ends or the lane is reset', async () => {
    const r = await rig();
    const first = created(r.facade.create(r.lineOf(COFFEE), setQuantity(1)));
    r.link(null);
    expect(r.facade.current()).toBeNull();
    expect(r.facade.targetVersion(first.draft.draftId)).toBeNull();

    r.link(r.scope());
    const second = created(r.facade.create(r.lineOf(COFFEE), setQuantity(1)));
    expect(await r.bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
    r.link(r.scope());
    expect(r.facade.current()).toBeNull();
    expect(r.facade.targetVersion(second.draft.draftId)).toBeNull();
  });
});

describe('[F05] the facade never throws', () => {
  it('[F05] a scope, a snapshot or a view that throws is refused before the request book is asked, and gives nulls', async () => {
    const r = await rig();
    const failing = (): never => {
      throw new Error('broken');
    };
    let asked = 0;
    const askedAndBroken = (): never => {
      asked += 1;
      throw new Error('broken');
    };
    const book: DraftFacadeDeps['requests'] = {
      draft: askedAndBroken,
      draftItem: askedAndBroken,
      draftTopic: askedAndBroken,
      discardDraft: askedAndBroken,
    };
    const broken = createDraftFacade({
      ...r.deps,
      source: {
        scope: () => r.scope(),
        onScope: failing,
        snapshot: failing,
        events: failing,
      },
      requests: book,
    });
    expect(broken.create(r.lineOf(COFFEE), setQuantity(1))).toEqual({
      ok: false,
      error: 'unavailable',
    });
    const blind = createDraftFacade({ ...r.deps, query: { view: failing }, requests: book });
    expect(blind.create(r.lineOf(COFFEE), setQuantity(1))).toEqual({
      ok: false,
      error: 'unavailable',
    });
    const lost = createDraftFacade({
      ...r.deps,
      source: { ...r.source, scope: failing },
      requests: book,
    });
    expect(lost.create(r.lineOf(COFFEE), setQuantity(1))).toEqual({
      ok: false,
      error: 'notLinked',
    });
    expect(broken.current()).toBeNull();
    expect(broken.targetVersion(DraftIdSchema.parse('any-draft'))).toBeNull();
    expect(() => {
      broken.discard(DraftIdSchema.parse('any-draft'), 'cancelled');
    }).not.toThrow();
    await r.bench.settle();
    expect(asked).toBe(0);
  });

  it('[F05] a request book that throws when asked for a draft gives unavailable, and an earlier draft stays current and still sends', async () => {
    const r = await rig();
    let throwing = true;
    const facade = createDraftFacade({
      ...r.deps,
      requests: {
        ...r.bench.requests,
        draft: (scope, lineId, proposal) => {
          if (throwing) throw new Error('broken');
          return r.bench.requests.draft(scope, lineId, proposal);
        },
        discardDraft: (scope, draftId, reason) =>
          r.bench.requests.discardDraft(scope, draftId, reason),
      },
    });
    // The source, its snapshot and the view work and agree: only the book fails.
    expect(facade.create(r.lineOf(COFFEE), setQuantity(1))).toEqual({
      ok: false,
      error: 'unavailable',
    });
    expect(facade.current()).toBeNull();

    throwing = false;
    const earlier = created(facade.create(r.lineOf(RICE), { kind: 'discountReview' }));
    throwing = true;
    expect(facade.create(r.lineOf(COFFEE), setQuantity(1))).toEqual({
      ok: false,
      error: 'unavailable',
    });
    expect(facade.current()).toBe(earlier);
    expect(facade.targetVersion(earlier.draft.draftId)).toBe(earlier.draft.lineVersion);
    await r.bench.settle();
    const sent = r.bench.requests.submit(r.scope(), earlier.draft.draftId);
    expect(sent.ok && sent.value.kind).toBe('discountReview');
    expect(r.bench.cardsOf(LANE_A)).toHaveLength(1);
  });

  it('[F05] a discard the request book throws on, on the scheduler turn after, is contained and the draft is gone for the facade', async () => {
    const r = await rig();
    let discards = 0;
    const facade = createDraftFacade({
      ...r.deps,
      requests: {
        ...r.bench.requests,
        discardDraft: () => {
          discards += 1;
          throw new Error('broken');
        },
      },
    });
    const facts = created(facade.create(r.lineOf(COFFEE), setQuantity(1)));
    expect(() => {
      facade.discard(facts.draft.draftId, 'cancelled');
    }).not.toThrow();
    expect(facade.current()).toBeNull();
    expect(discards).toBe(0);

    // The throw happens inside the scheduler's timer, which would pass it on to this advance.
    await r.bench.settle();
    expect(discards).toBe(1);
    expect(facade.current()).toBeNull();
    expect(facade.targetVersion(facts.draft.draftId)).toBeNull();
    const next = created(facade.create(r.lineOf(RICE), { kind: 'remove' }));
    expect(facade.current()).toBe(next);
  });
});
