import { DraftIdSchema, LINE_TOPICS, LineIdSchema, REQUEST_TOPICS } from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import { testCatalog } from '../bus/test-support.js';
import { COFFEE, LANE_A, RICE, TEA, createBench } from '../cashier/test-support.js';
import {
  NO_LINE_TARGET_VERSION,
  type BasketView,
  type CallBasketSource,
  type DraftFacade,
  type DraftFacadeDeps,
  type DraftRefusal,
  type ItemKey,
  type TopicToRaise,
} from '../facade.js';
import { createQueryFacade } from '../query/index.js';
import { createDraftFacade } from './index.js';

/*
 * The draft facade for the two kinds of draft that change no line: an addition of an item of the
 * store, and a topic for the cashier. It stands over the real register core, as in draft.test.ts.
 */

const APPLIED = { outcome: 'applied' };
/** An item of the store that the sample bill does not hold. */
const FILTER_COFFEE: ItemKey = { sku: 'COF-F', variant: STANDARD_VARIANT };
/** An item that the sample bill holds. */
const TEA_BAGS: ItemKey = { sku: TEA, variant: STANDARD_VARIANT };
const UNKNOWN_ITEM: ItemKey = { sku: 'NOPE', variant: STANDARD_VARIANT };

/** The sample basket on lane A, and the facade of a call that is linked to it. */
async function rig(options: { readonly linked?: boolean } = {}) {
  const bench = createBench();
  bench.open(LANE_A);
  await bench.loadSample(LANE_A);
  const at = bench.scope(LANE_A);
  const source: CallBasketSource = {
    scope: () => (options.linked === false ? null : at),
    onScope: () => () => undefined,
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
  const setQuantity = async (sku: string, absoluteQuantity: number): Promise<void> => {
    const { lineId, version } = bench.line(LANE_A, sku);
    expect(
      await bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId,
        expectedLineVersion: version,
        absoluteQuantity,
      }),
    ).toEqual(APPLIED);
  };
  const scan = async (sku: string): Promise<void> => {
    expect(await bench.actNow(LANE_A, { type: 'Scan', sku })).toEqual(APPLIED);
  };
  return { bench, at, source, query, deps, facade: createDraftFacade(deps), setQuantity, scan };
}

function added(facade: DraftFacade, item: ItemKey, quantity: number) {
  const made = facade.createAddition(item, quantity);
  if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
  return made.value;
}

function raised(facade: DraftFacade, topic: TopicToRaise) {
  const made = facade.createTopic(topic);
  if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
  return made.value;
}

const refused = (error: DraftRefusal) => ({ ok: false, error });
const BAG: TopicToRaise = { topic: 'bag', lineId: null };

describe('[F05] a draft that adds an item of the store', () => {
  it('[F05] carries the item and its price as the view gives them, and is bound to no line', async () => {
    const r = await rig();
    const facts = added(r.facade, FILTER_COFFEE, 3);

    expect(facts.draft).toMatchObject({
      kind: 'addItem',
      ...FILTER_COFFEE,
      quantity: 3,
      expiresAt: r.bench.scheduler.now() + DRAFT_EXPIRY_MS,
    });
    expect(facts.draft).not.toHaveProperty('lineId');
    const view = r.query.view();
    if (!view.available) throw new Error('expected an available view');
    expect(facts.storeItem).toBe(view.store?.find(({ item }) => item.sku === FILTER_COFFEE.sku));
    expect(facts.storeItem).toMatchObject({
      item: { spokenName: 'filter coffee', size: '200 g' },
      unitPricePaise: 26_000,
      offerPaise: null,
    });
    expect(facts).not.toHaveProperty('line');
    expect(facts.targetVersion).toBe(NO_LINE_TARGET_VERSION);
    expect(Object.isFrozen(facts)).toBe(true);
    expect(r.facade.current()).toBe(facts);
    expect(r.facade.targetVersion(facts.draft.draftId)).toBe(NO_LINE_TARGET_VERSION);
  });

  it('[F05] takes 1 to 99, and any other quantity is quantityOutOfRange', async () => {
    const r = await rig();
    for (const quantity of [1, 99]) {
      expect(added(r.facade, FILTER_COFFEE, quantity).draft.quantity).toBe(quantity);
    }
    const held = r.facade.current();
    for (const quantity of [0, 100, -1, 1.5, Number.NaN]) {
      expect(r.facade.createAddition(FILTER_COFFEE, quantity)).toEqual(
        refused('quantityOutOfRange'),
      );
    }
    expect(r.facade.current()).toBe(held);
  });

  it('[F05] an item on the bill is itemOnBill, one the store does not have is unknownItem, and an earlier draft stays', async () => {
    const r = await rig();
    const earlier = added(r.facade, FILTER_COFFEE, 2);
    expect(r.facade.createAddition(TEA_BAGS, 1)).toEqual(refused('itemOnBill'));
    expect(r.facade.createAddition(UNKNOWN_ITEM, 1)).toEqual(refused('unknownItem'));
    expect(r.facade.current()).toBe(earlier);
    const sent = r.bench.requests.submit(r.at, earlier.draft.draftId);
    expect(sent.ok && sent.value.kind).toBe('addItem');
    expect(r.bench.cardsOf(LANE_A)).toHaveLength(1);
  });

  it('[F05] an item that was taken off the bill can be added again, under the number after its removed line', async () => {
    const r = await rig();
    await r.setQuantity(TEA, 0);
    const facts = added(r.facade, TEA_BAGS, 1);
    expect(facts.storeItem.item.sku).toBe(TEA);
    // One line of tea was on the bill before: one more than that.
    expect(facts.targetVersion).toBe(NO_LINE_TARGET_VERSION + 1);
    expect(r.facade.targetVersion(facts.draft.draftId)).toBe(facts.targetVersion);
  });

  it('[F05] has no target once the item has come on the bill, and never again the one that was read back, also once it is taken off', async () => {
    const r = await rig();
    const facts = added(r.facade, FILTER_COFFEE, 1);
    expect(facts.targetVersion).toBe(NO_LINE_TARGET_VERSION);
    await r.scan(FILTER_COFFEE.sku);
    expect(r.facade.targetVersion(facts.draft.draftId)).toBeNull();
    expect(r.facade.current()).toBe(facts);
    await r.setQuantity(FILTER_COFFEE.sku, 0);
    // The item came and went: the number now is not the one the draft's facts state.
    const now = r.facade.targetVersion(facts.draft.draftId);
    expect(now).toBe(NO_LINE_TARGET_VERSION + 1);
    expect(now).not.toBe(facts.targetVersion);
    expect(r.facade.current()).toBe(facts);
  });

  it('[F05] an item that came and went twice since the draft has a third number, and a new draft is bound to it', async () => {
    const r = await rig();
    const facts = added(r.facade, FILTER_COFFEE, 1);
    for (const lines of [1, 2]) {
      await r.scan(FILTER_COFFEE.sku);
      expect(r.facade.targetVersion(facts.draft.draftId)).toBeNull();
      await r.setQuantity(FILTER_COFFEE.sku, 0);
      expect(r.facade.targetVersion(facts.draft.draftId)).toBe(NO_LINE_TARGET_VERSION + lines);
    }
    const again = added(r.facade, FILTER_COFFEE, 1);
    expect(again.targetVersion).toBe(NO_LINE_TARGET_VERSION + 2);
    expect(r.facade.targetVersion(again.draft.draftId)).toBe(again.targetVersion);
  });

  it('[F05] a change of any line of the bill leaves its target as it was', async () => {
    const r = await rig();
    const facts = added(r.facade, FILTER_COFFEE, 1);
    await r.setQuantity(COFFEE, 5);
    await r.setQuantity(TEA, 0);
    expect(r.facade.targetVersion(facts.draft.draftId)).toBe(NO_LINE_TARGET_VERSION);
  });

  it('[F05] is unavailable while the view does not know what the store has, before the request book is asked', async () => {
    const r = await rig();
    const view = r.query.view();
    if (!view.available) throw new Error('expected an available view');
    const facade = createDraftFacade({
      ...r.deps,
      query: { view: () => Object.freeze({ ...view, store: null }) },
      requests: {
        ...r.bench.requests,
        draftItem: () => {
          throw new Error('expected the request book not to be asked');
        },
      },
    });
    expect(facade.createAddition(FILTER_COFFEE, 1)).toEqual(refused('unavailable'));
    // A topic states nothing of the store.
    expect(facade.createTopic(BAG).ok).toBe(true);
  });

  it('[F05] is unavailable while the view and the register disagree about the item, and the earlier draft stays', async () => {
    const r = await rig();
    let frozen: BasketView | null = null;
    const facade = createDraftFacade({
      ...r.deps,
      query: { view: () => frozen ?? r.query.view() },
    });
    const earlier = raised(facade, BAG);
    frozen = r.query.view();

    // The register has the item now; the view does not show it.
    await r.scan(FILTER_COFFEE.sku);
    expect(facade.createAddition(FILTER_COFFEE, 1)).toEqual(refused('unavailable'));
    // The register took the tea off; the view still shows it.
    await r.setQuantity(TEA, 0);
    expect(facade.createAddition(TEA_BAGS, 1)).toEqual(refused('unavailable'));
    expect(facade.current()).toBe(earlier);
    await r.bench.settle();
    expect(r.bench.requests.submit(r.at, earlier.draft.draftId).ok).toBe(true);
  });
});

describe('[F05] a draft that raises a topic', () => {
  it('[F05] every topic can be raised alone, bound to no line and naming none', async () => {
    const r = await rig();
    for (const topic of REQUEST_TOPICS) {
      const facts = raised(r.facade, { topic, lineId: null });
      expect(facts.draft).toMatchObject({ kind: 'topic', topic });
      expect(facts.draft).not.toHaveProperty('lineId');
      expect(facts).not.toHaveProperty('line');
      expect(facts.targetVersion).toBe(NO_LINE_TARGET_VERSION);
      expect(r.facade.current()).toBe(facts);
      expect(r.facade.targetVersion(facts.draft.draftId)).toBe(NO_LINE_TARGET_VERSION);
    }
  });

  it('[F05] the two topics that can be about a line carry it as the view shows it, at its version', async () => {
    const r = await rig();
    const tea = r.bench.line(LANE_A, TEA);
    const view = r.query.view();
    if (!view.available) throw new Error('expected an available view');
    for (const topic of LINE_TOPICS) {
      const facts = raised(r.facade, { topic, lineId: tea.lineId });
      expect(facts.draft).toMatchObject({
        kind: 'topic',
        topic,
        lineId: tea.lineId,
        lineVersion: tea.version,
      });
      expect(facts).toHaveProperty(
        'line',
        view.lines.find(({ lineId }) => lineId === tea.lineId),
      );
      expect(facts.targetVersion).toBe(tea.version);
      expect(r.facade.targetVersion(facts.draft.draftId)).toBe(tea.version);
    }
  });

  it('[F05] the target of a topic about a line follows the line, and is gone with it; that of a topic alone stays', async () => {
    const r = await rig();
    const coffee = r.bench.line(LANE_A, COFFEE);
    const about = raised(r.facade, { topic: 'itemQuestion', lineId: coffee.lineId });
    await r.setQuantity(COFFEE, 3);
    const now = r.bench.line(LANE_A, COFFEE).version;
    expect(now).not.toBe(coffee.version);
    expect(r.facade.targetVersion(about.draft.draftId)).toBe(now);
    await r.setQuantity(COFFEE, 0);
    expect(r.facade.targetVersion(about.draft.draftId)).toBeNull();

    const alone = raised(r.facade, { topic: 'itemQuestion', lineId: null });
    await r.setQuantity(RICE, 0);
    expect(r.facade.targetVersion(alone.draft.draftId)).toBe(NO_LINE_TARGET_VERSION);
  });

  it('[F05] a line that was removed, or that the bill never had, is notOnBill, and an earlier draft stays', async () => {
    const r = await rig();
    const tea = r.bench.line(LANE_A, TEA);
    await r.setQuantity(TEA, 0);
    const earlier = raised(r.facade, BAG);
    for (const lineId of [tea.lineId, LineIdSchema.parse('no-such-line')]) {
      expect(r.facade.createTopic({ topic: 'itemQuestion', lineId })).toEqual(refused('notOnBill'));
    }
    expect(r.facade.current()).toBe(earlier);
  });
});

describe('[F05] both, as for every draft', () => {
  it('[F05] a call with no basket is notLinked, and a view that cannot give facts is refused before the request book', async () => {
    const r = await rig();
    const views: [BasketView, DraftRefusal][] = [
      [{ available: false, reason: 'notLinked' }, 'notLinked'],
      [{ available: false, reason: 'stale' }, 'unavailable'],
      [{ available: false, reason: 'gap' }, 'unavailable'],
    ];
    for (const [view, error] of views) {
      const facade = createDraftFacade({ ...r.deps, query: { view: () => view } });
      expect(facade.createAddition(FILTER_COFFEE, 1)).toEqual(refused(error));
      expect(facade.createTopic(BAG)).toEqual(refused(error));
    }
    const unlinked = await rig({ linked: false });
    expect(unlinked.facade.createAddition(FILTER_COFFEE, 1)).toEqual(refused('notLinked'));
    expect(unlinked.facade.createTopic(BAG)).toEqual(refused('notLinked'));
  });

  it('[F05] while a request is open both are requestOpen, and while one of them is open so is a change of a line', async () => {
    const r = await rig();
    r.bench.send(LANE_A, TEA, { kind: 'priceReview' });
    expect(r.facade.createAddition(FILTER_COFFEE, 1)).toEqual(refused('requestOpen'));
    expect(r.facade.createTopic(BAG)).toEqual(refused('requestOpen'));
    expect(r.facade.current()).toBeNull();

    for (const make of [
      (facade: DraftFacade) => added(facade, FILTER_COFFEE, 1),
      (facade: DraftFacade) => raised(facade, BAG),
    ]) {
      const other = await rig();
      const { draftId } = make(other.facade).draft;
      expect(other.bench.requests.submit(other.at, draftId).ok).toBe(true);
      expect(other.facade.current()).toBeNull();
      const { lineId } = other.bench.line(LANE_A, COFFEE);
      expect(other.facade.create(lineId, { kind: 'remove' })).toEqual(refused('requestOpen'));
      expect(other.facade.createAddition(FILTER_COFFEE, 1)).toEqual(refused('requestOpen'));
      expect(other.facade.createTopic(BAG)).toEqual(refused('requestOpen'));
    }
  });

  it.each([
    ['a topic alone', (facade: DraftFacade) => raised(facade, BAG)],
    ['an addition', (facade: DraftFacade) => added(facade, FILTER_COFFEE, 1)],
  ])(
    '[F05] %s has no target while the register cannot be read, and has its own again once it can',
    async (_, make) => {
      const r = await rig();
      let register: 'readable' | 'gone' | 'broken' = 'readable';
      const facade = createDraftFacade({
        ...r.deps,
        source: {
          ...r.source,
          snapshot: (scope) => {
            if (register === 'broken') throw new Error('broken');
            return register === 'gone' ? null : r.source.snapshot(scope);
          },
        },
      });
      const facts = make(facade);
      const { draftId } = facts.draft;
      expect(facade.targetVersion(draftId)).toBe(NO_LINE_TARGET_VERSION);
      for (const unreadable of ['gone', 'broken'] as const) {
        register = unreadable;
        expect(facade.targetVersion(draftId), unreadable).toBeNull();
        expect(facade.current()).toBe(facts);
        register = 'readable';
        expect(facade.targetVersion(draftId)).toBe(NO_LINE_TARGET_VERSION);
      }
    },
  );

  it('[F05] a closed basket takes neither', async () => {
    const r = await rig();
    expect(await r.bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(r.facade.createAddition(FILTER_COFFEE, 1)).toEqual(refused('basketClosed'));
    expect(r.facade.createTopic(BAG)).toEqual(refused('basketClosed'));
  });

  it('[F05] each replaces the draft before it, here and in the request book, and expires by the clock', async () => {
    const r = await rig();
    const addition = added(r.facade, FILTER_COFFEE, 1);
    const topic = raised(r.facade, BAG);
    expect(r.facade.current()).toBe(topic);
    expect(r.facade.targetVersion(addition.draft.draftId)).toBeNull();
    expect(r.bench.requests.submit(r.at, addition.draft.draftId)).toEqual({
      ok: false,
      error: 'draftNotFound',
    });
    const { lineId } = r.bench.line(LANE_A, COFFEE);
    expect(r.facade.create(lineId, { kind: 'remove' }).ok).toBe(true);
    expect(r.facade.targetVersion(topic.draft.draftId)).toBeNull();

    const last = added(r.facade, FILTER_COFFEE, 1);
    await r.bench.advance(DRAFT_EXPIRY_MS - 1);
    expect(r.facade.current()).toBe(last);
    await r.bench.advance(1);
    expect(r.facade.current()).toBeNull();
    expect(r.facade.targetVersion(last.draft.draftId)).toBeNull();
    expect(r.bench.requests.submit(r.at, last.draft.draftId).ok).toBe(false);
    expect(r.bench.cardsOf(LANE_A)).toEqual([]);
  });

  it('[F05] a discard forgets the draft at once, and the request book drops it by the next turn', async () => {
    const r = await rig();
    for (const make of [
      () => added(r.facade, FILTER_COFFEE, 1),
      () =>
        raised(r.facade, { topic: 'itemReplacement', lineId: r.bench.line(LANE_A, TEA).lineId }),
      () => raised(r.facade, BAG),
    ]) {
      const { draftId } = make().draft;
      r.facade.discard(draftId, 'cancelled');
      expect(r.facade.current()).toBeNull();
      await r.bench.settle();
      expect(r.bench.requests.submit(r.at, draftId).ok).toBe(false);
    }
  });

  it('[F05] a request book that throws, or that answers with a draft of another kind, makes none', async () => {
    const r = await rig();
    const failing = (): never => {
      throw new Error('broken');
    };
    const broken = createDraftFacade({
      ...r.deps,
      requests: { ...r.bench.requests, draftItem: failing, draftTopic: failing },
    });
    expect(broken.createAddition(FILTER_COFFEE, 1)).toEqual(refused('unavailable'));
    expect(broken.createTopic(BAG)).toEqual(refused('unavailable'));

    const swapped = createDraftFacade({
      ...r.deps,
      requests: {
        ...r.bench.requests,
        draftItem: (scope) => r.bench.requests.draftTopic(scope, { kind: 'topic', topic: 'bag' }),
        draftTopic: (scope) =>
          r.bench.requests.draftItem(scope, { kind: 'addItem', ...FILTER_COFFEE, quantity: 1 }),
      },
    });
    for (const made of [swapped.createAddition(FILTER_COFFEE, 1), swapped.createTopic(BAG)]) {
      expect(made).toEqual(refused('unavailable'));
      expect(swapped.current()).toBeNull();
    }
    await r.bench.settle();
    expect(swapped.targetVersion(DraftIdSchema.parse('any-draft'))).toBeNull();
    expect(r.bench.cardsOf(LANE_A)).toEqual([]);
  });

  it('[F05] an item that comes on the bill between the check and the request book is itemOnBill from the book itself', async () => {
    const r = await rig();
    // The view and the snapshot agree, as both stood before the scan; the request book sees it.
    const view = r.query.view();
    const snapshot = r.bench.store.snapshot(r.at);
    await r.scan(FILTER_COFFEE.sku);
    const facade = createDraftFacade({
      ...r.deps,
      source: { ...r.source, snapshot: () => snapshot },
      query: { view: () => view },
    });
    expect(facade.createAddition(FILTER_COFFEE, 1)).toEqual(refused('itemOnBill'));
    expect(facade.current()).toBeNull();
  });
});
