import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RequestIdSchema } from '@hear-my-cart/contracts';
import { applyCommand } from '@hear-my-cart/domain/commands';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { createIdSource } from '@hear-my-cart/domain/kernel';
import type { RequestBook } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import { createEventBus } from '../bus/index.js';
import { serviceDeps, testCatalog } from '../bus/test-support.js';
import {
  COFFEE,
  LANE_A,
  LANE_B,
  RICE,
  TEA,
  callHandle,
  createBench,
  type Bench,
} from '../cashier/test-support.js';
import { createStoreCore } from '../store/index.js';
import { createRequestsCore, type QueueRunner, type RequestsStore } from './index.js';

const APPLIED = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
const CALL = callHandle('call-a');

async function openWithSample(bench: Bench): Promise<void> {
  bench.open(LANE_A);
  await bench.loadSample(LANE_A);
}

/** How many announcements of one kind the call has heard. */
function heardCount(bench: Bench, kind: string): number {
  return bench.heard(CALL).filter((announcement) => announcement.kind === kind).length;
}

describe('[T07] request cards', () => {
  it('[T07] a card keeps the request ID as its stable ID, from the new card through every update', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await bench.decide(LANE_A, 'CardRendered', request)).toEqual(APPLIED);
    expect(await bench.decide(LANE_A, 'Discuss', request)).toEqual(APPLIED);
    expect(await bench.decide(LANE_A, 'Decline', request)).toEqual(APPLIED);

    const cards = bench.cardsOf(LANE_A);
    expect(cards.map(({ delivery }) => delivery)).toEqual(['new', 'update', 'update', 'update']);
    expect(cards.every(({ card }) => card.requestId === request.requestId)).toBe(true);
    expect(cards.map(({ card }) => card.requestVersion)).toEqual([1, 2, 3, 4]);
    expect(cards.map(({ card }) => card.status)).toEqual([
      'QUEUED',
      'DELIVERED',
      'DISCUSS',
      'DECLINED',
    ]);
    expect(bench.requests.openCards(LANE_A)).toEqual([]);
  });

  it('[T07] openCards gives the open card of every generation the lane holds, oldest first', async () => {
    const bench = createBench();
    await openWithSample(bench);
    bench.open(LANE_B);
    const first = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    bench.faults.setCommitFault(LANE_A, { kind: 'lost' });
    expect(await bench.decide(LANE_A, 'ApplyRequest', first)).toEqual(APPLIED);
    expect(await bench.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
    bench.faults.clear(LANE_A);
    await bench.loadSample(LANE_A);
    const second = bench.send(LANE_A, RICE, { kind: 'discountReview' });

    const cards = bench.requests.openCards(LANE_A);
    expect(cards.map((card) => [card.generation, card.requestId, card.status])).toEqual([
      [1, first.requestId, 'APPROVED_PENDING'],
      [2, second.requestId, 'QUEUED'],
    ]);
    expect(Object.isFrozen(cards)).toBe(true);
    expect(bench.requests.openCards(LANE_B)).toEqual([]);

    bench.store.closeLane(LANE_A);
    expect(bench.requests.openCards(LANE_A)).toEqual([]);
  });
});

describe('[T07] render receipts', () => {
  it('[T07] a receipt turns QUEUED into DELIVERED once; a second, or one after the request closed, changes nothing', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const receipt = () =>
      bench.act(LANE_A, {
        type: 'CardRendered',
        generation: request.generation,
        requestId: request.requestId,
        requestVersion: request.version,
      });

    expect(await receipt()).toEqual(APPLIED);
    expect(bench.request(LANE_A, request.requestId).status).toBe('DELIVERED');
    expect(await receipt()).toEqual(rejected('alreadyApplied'));
    expect(await bench.decide(LANE_A, 'Decline', request)).toEqual(APPLIED);
    const events = bench.eventsOf(LANE_A).length;
    expect(await receipt()).toEqual(rejected('alreadyApplied'));

    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'DECLINED',
    ]);
    expect(bench.eventsOf(LANE_A)).toHaveLength(events);
    expect(bench.faults.receiptReads(LANE_A)).toBe(3);
  });

  it('[T07] a receipt names a request of a generation the lane holds, at the version its card showed', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const receipt = (
      fields: { generation?: number; requestId?: string; requestVersion?: number } = {},
    ) =>
      bench.act(LANE_A, {
        type: 'CardRendered',
        generation: fields.generation ?? request.generation,
        requestId: RequestIdSchema.parse(fields.requestId ?? request.requestId),
        requestVersion: fields.requestVersion ?? request.version,
      });

    expect(await receipt({ requestId: 'req-unknown' })).toEqual(rejected('notFound'));
    expect(await receipt({ generation: 2 })).toEqual(rejected('staleGeneration'));
    expect(await receipt({ requestVersion: 7 })).toEqual(rejected('staleVersion'));
    expect(bench.request(LANE_A, request.requestId).status).toBe('QUEUED');
    expect(await receipt()).toEqual(APPLIED);
  });

  it('[T07] a delayed receipt is answered when it is processed', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    bench.faults.setReceiptFault(LANE_A, { kind: 'delay', delayMs: 3_000 });
    let answer: unknown = null;
    void bench.decide(LANE_A, 'CardRendered', request).then((result) => {
      answer = result;
    });

    await bench.advance(2_999);
    expect(answer).toBeNull();
    expect(bench.request(LANE_A, request.requestId).status).toBe('QUEUED');
    await bench.advance(1);
    expect(answer).toEqual(APPLIED);
    expect(bench.request(LANE_A, request.requestId).status).toBe('DELIVERED');
    expect(bench.faults.receiptReads(LANE_A)).toBe(1);
  });

  it('[T07] a dropped receipt is answered unknown and changes nothing, so the receipt notice still comes', async () => {
    const bench = createBench();
    await openWithSample(bench);
    bench.linkCall(LANE_A, CALL);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    bench.faults.setReceiptFault(LANE_A, { kind: 'drop' });

    expect(await bench.decide(LANE_A, 'CardRendered', request)).toEqual({ outcome: 'unknown' });
    expect(bench.request(LANE_A, request.requestId).status).toBe('QUEUED');
    await bench.advance(5_000);
    expect(heardCount(bench, 'receiptOutstanding')).toBe(1);
    expect(bench.faults.receiptReads(LANE_A)).toBe(1);
  });
});

describe('[T07] request deadlines', () => {
  it('[T07] a draft can be submitted until 45 s have passed, and its deadline then removes it once', async () => {
    const early = createBench();
    await openWithSample(early);
    const at = early.scope(LANE_A);
    const pending = early.scheduler.pendingCount();
    const drafted = early.requests.draft(at, early.line(LANE_A, COFFEE).lineId, {
      kind: 'setQuantity',
      quantity: 1,
    });
    if (!drafted.ok) throw new Error('expected a draft');
    expect(drafted.value.expiresAt).toBe(early.scheduler.now() + 45_000);
    expect(early.scheduler.pendingCount()).toBe(pending + 1);
    await early.advance(44_999);
    expect(early.requests.submit(at, drafted.value.draftId).ok).toBe(true);

    const late = createBench();
    await openWithSample(late);
    const scope = late.scope(LANE_A);
    const draft = late.requests.draft(scope, late.line(LANE_A, COFFEE).lineId, { kind: 'remove' });
    if (!draft.ok) throw new Error('expected a draft');
    await late.advance(44_999);
    expect(late.scheduler.pendingCount()).toBe(1);
    await late.advance(1);
    expect(late.scheduler.pendingCount()).toBe(0);
    // The deadline itself removed it: the book no longer holds the draft at all.
    expect(late.requests.submit(scope, draft.value.draftId)).toEqual({
      ok: false,
      error: 'draftNotFound',
    });
    expect(late.requests.openRequest(scope)).toBeNull();
  });

  it('[T07] the receipt notice comes at 5 s and the request expires at 120 s from QUEUED, each once', async () => {
    const bench = createBench();
    await openWithSample(bench);
    bench.linkCall(LANE_A, CALL);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });

    await bench.advance(4_999);
    expect(heardCount(bench, 'receiptOutstanding')).toBe(0);
    await bench.advance(1);
    expect(heardCount(bench, 'receiptOutstanding')).toBe(1);

    // Delivered, then Check with shopper: neither restarts the expiry.
    await bench.advance(1_000);
    expect(await bench.decide(LANE_A, 'CardRendered', request)).toEqual(APPLIED);
    await bench.advance(54_000);
    expect(await bench.decide(LANE_A, 'Discuss', request)).toEqual(APPLIED);
    await bench.advance(59_999);
    expect(bench.request(LANE_A, request.requestId).status).toBe('DISCUSS');
    await bench.advance(1);
    expect(bench.request(LANE_A, request.requestId)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'timeout',
    });

    await bench.advance(600_000);
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual([
      'QUEUED',
      'DELIVERED',
      'DISCUSS',
      'EXPIRED',
    ]);
    expect(heardCount(bench, 'receiptOutstanding')).toBe(1);
    expect(bench.scheduler.pendingCount()).toBe(0);
  });

  it('[T07] after approval the notice comes at 2 s and UNCERTAIN at 10 s, each once, and the 120 s expiry no longer runs', async () => {
    const bench = createBench();
    await openWithSample(bench);
    bench.linkCall(LANE_A, CALL);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    await bench.advance(3_000);
    bench.faults.setCommitFault(LANE_A, { kind: 'lost' });
    expect(await bench.decide(LANE_A, 'ApplyRequest', request)).toEqual(APPLIED);

    await bench.advance(1_999);
    expect(heardCount(bench, 'approvedWaiting')).toBe(0);
    await bench.advance(1);
    expect(heardCount(bench, 'approvedWaiting')).toBe(1);
    await bench.advance(7_999);
    expect(bench.request(LANE_A, request.requestId).status).toBe('APPROVED_PENDING');
    await bench.advance(1);
    expect(bench.request(LANE_A, request.requestId).status).toBe('UNCERTAIN');

    await bench.advance(600_000);
    expect(bench.statusesOf(LANE_A, request.requestId)).toEqual([
      'QUEUED',
      'APPROVED_PENDING',
      'UNCERTAIN',
    ]);
    expect(heardCount(bench, 'approvedWaiting')).toBe(1);
    expect(heardCount(bench, 'receiptOutstanding')).toBe(0);
    expect(bench.scheduler.pendingCount()).toBe(0);
  });
});

describe('[F05] drafts and requests through the request service', () => {
  it('[F05] a draft and a submit read the target line and the basket state of the current generation', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const at = bench.scope(LANE_A);
    const coffee = bench.line(LANE_A, COFFEE);

    expect(
      bench.requests.draft({ ...at, generation: 2 }, coffee.lineId, { kind: 'remove' }),
    ).toEqual({ ok: false, error: 'unknownBasket' });
    const other = bench.open(LANE_B);
    expect(bench.requests.draft(other, coffee.lineId, { kind: 'remove' })).toEqual({
      ok: false,
      error: 'lineNotFound',
    });
    expect(
      bench.requests.draft(at, coffee.lineId, { kind: 'setQuantity', quantity: coffee.quantity }),
    ).toEqual({ ok: false, error: 'noChange' });

    // The line changes between the draft and the submit: the submit reads it again.
    const drafted = bench.requests.draft(at, coffee.lineId, { kind: 'setQuantity', quantity: 1 });
    if (!drafted.ok) throw new Error('expected a draft');
    expect(
      await bench.actNow(LANE_A, {
        type: 'SetQuantity',
        lineId: coffee.lineId,
        expectedLineVersion: coffee.version,
        absoluteQuantity: 3,
      }),
    ).toEqual(APPLIED);
    expect(bench.requests.submit(at, drafted.value.draftId)).toEqual({
      ok: false,
      error: 'targetChanged',
    });
    expect(bench.requests.discardDraft(at, drafted.value.draftId, 'targetChanged')).toEqual({
      ok: true,
      value: null,
    });
    expect(bench.requests.submit(at, drafted.value.draftId)).toEqual({
      ok: false,
      error: 'draftNotFound',
    });
    expect(bench.requests.openRequest(at)).toBeNull();
  });

  it('[F05] a request is refused while another is open and on a closed basket', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const at = bench.scope(LANE_A);
    const rice = bench.line(LANE_A, RICE).lineId;
    const first = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(bench.requests.openRequest(at)?.requestId).toBe(first.requestId);
    expect(bench.requests.draft(at, rice, { kind: 'discountReview' })).toEqual({
      ok: false,
      error: 'requestOpen',
    });

    expect(await bench.decide(LANE_A, 'Decline', first)).toEqual(APPLIED);
    expect(bench.requests.openRequest(at)).toBeNull();
    expect(bench.requests.request(at, first.requestId)?.status).toBe('DECLINED');
    expect(await bench.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(APPLIED);
    expect(bench.requests.draft(at, rice, { kind: 'remove' })).toEqual({
      ok: false,
      error: 'basketClosed',
    });
  });

  it('[F05] a draft is discarded once, and only on the current generation', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const at = bench.scope(LANE_A);
    const drafted = bench.requests.draft(at, bench.line(LANE_A, COFFEE).lineId, {
      kind: 'remove',
    });
    if (!drafted.ok) throw new Error('expected a draft');
    expect(
      bench.requests.discardDraft({ ...at, generation: 2 }, drafted.value.draftId, 'cancelled'),
    ).toEqual({ ok: false, error: 'unknownBasket' });
    expect(bench.requests.discardDraft(at, drafted.value.draftId, 'cancelled')).toEqual({
      ok: true,
      value: null,
    });
    expect(bench.requests.discardDraft(at, drafted.value.draftId, 'cancelled')).toEqual({
      ok: false,
      error: 'draftNotFound',
    });
    expect(bench.scheduler.pendingCount()).toBe(0);
  });

  it('[F05] a withdrawal runs in the serial queue and answers the request it closed', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const at = bench.scope(LANE_A);
    const request = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });

    const answer = bench.requests.withdraw(at, request.requestId, request.version);
    expect(bench.request(LANE_A, request.requestId).status).toBe('QUEUED');
    const result = await answer;
    if (!result.ok) throw new Error('expected the withdrawal');
    expect(result.value).toMatchObject({ requestId: request.requestId, status: 'WITHDRAWN' });
    expect(await bench.requests.withdraw(at, request.requestId, request.version)).toEqual({
      ok: false,
      error: 'staleVersion',
    });
    expect(
      await bench.requests.withdraw({ ...at, generation: 2 }, request.requestId, request.version),
    ).toEqual({ ok: false, error: 'unknownBasket' });
  });

  it('[F05] a hang-up expires an unapproved request and keeps an approved one open for reconciliation', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const at = bench.scope(LANE_A);
    const first = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    bench.requests.callEnded(at);
    expect(bench.request(LANE_A, first.requestId)).toMatchObject({
      status: 'EXPIRED',
      expiredReason: 'callEnded',
    });

    const second = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    bench.faults.setCommitFault(LANE_A, { kind: 'lost' });
    expect(await bench.decide(LANE_A, 'ApplyRequest', second)).toEqual(APPLIED);
    bench.requests.callEnded(at);
    expect(bench.request(LANE_A, second.requestId).status).toBe('APPROVED_PENDING');
    // A hang-up for a generation the store does not hold changes nothing.
    bench.requests.callEnded({ ...at, generation: 9 });
    expect(bench.requests.openRequest(at)?.requestId).toBe(second.requestId);
  });

  it('[F05] a draft, a discard, a submit or a hang-up sent while the core performs a step throws and changes nothing', async () => {
    const bench = createBench();
    await openWithSample(bench);
    bench.linkCall(LANE_A, CALL);
    const at = bench.scope(LANE_A);
    const rice = bench.line(LANE_A, RICE);
    const drafted = bench.requests.draft(at, bench.line(LANE_A, COFFEE).lineId, {
      kind: 'setQuantity',
      quantity: 1,
    });
    if (!drafted.ok) throw new Error('expected a draft');
    const { draftId } = drafted.value;
    const outcomes: string[] = [];
    const attempt = (change: () => unknown): void => {
      try {
        change();
        outcomes.push('changed');
      } catch (error: unknown) {
        outcomes.push(error instanceof Error ? error.message : 'not an Error');
      }
    };
    const unsubscribe = bench.bus.subscribeLane(LANE_A, (message) => {
      if (message.kind !== 'event' || message.event.kind !== 'lineChanged') return;
      attempt(() => bench.requests.draft(at, rice.lineId, { kind: 'remove' }));
      attempt(() => bench.requests.discardDraft(at, draftId, 'cancelled'));
      attempt(() => bench.requests.submit(at, draftId));
      attempt(() => {
        bench.requests.callEnded(at);
      });
    });
    const from = bench.eventsOf(LANE_A).length;
    const heard = bench.heard(CALL).length;

    expect(await bench.actNow(LANE_A, { type: 'Scan', sku: TEA })).toEqual(APPLIED);
    unsubscribe();

    expect(outcomes).toHaveLength(4);
    for (const [index, change] of ['a draft', 'a discard', 'a submit', 'a hang-up'].entries()) {
      expect(outcomes[index]).toBe(
        `The request service refuses ${change} while the register core performs a step: ` +
          'a bus listener must act after the step returns.',
      );
    }
    // Nothing changed: the scan's event is the only one, no request was made, the call heard
    // nothing, and the draft is still the one that was there.
    expect(
      bench
        .eventsOf(LANE_A)
        .slice(from)
        .map(({ kind }) => kind),
    ).toEqual(['lineChanged']);
    expect(bench.requests.openRequest(at)).toBeNull();
    expect(bench.heard(CALL)).toHaveLength(heard);
    const submitted = bench.requests.submit(at, draftId);
    expect(submitted.ok && submitted.value).toMatchObject({
      status: 'QUEUED',
      lineId: bench.line(LANE_A, COFFEE).lineId,
    });
  });
});

describe('[F07] only the cashier adapter runs a register command', () => {
  const folder = fileURLToPath(new URL('.', import.meta.url));
  const productionFiles = (dir: string): string[] =>
    readdirSync(dir)
      .filter((name) => name.endsWith('.ts'))
      .filter((name) => !name.endsWith('.test.ts') && name !== 'test-support.ts')
      .map((name) => join(dir, name));
  const requestFiles = productionFiles(folder);
  const storeFiles = productionFiles(join(folder, '..', 'store'));
  /**
   * The domain modules the request service and the store may import. Not the root entry, which
   * re-exports every module, nor the executor, the commands module or pairing.
   */
  const ALLOWED_DOMAIN =
    /^@hear-my-cart\/domain\/(kernel|money|effects|catalog|basket|requests|reconcile|events|lane)$/;
  /** The basket module's operations that make or change a basket. */
  const BASKET_WRITES = [
    'createBasket',
    'loadSample',
    'scanItem',
    'setLineQuantity',
    'applyLineOffer',
    'markReady',
    'closeBasket',
  ] as const;
  const uses = (source: string, name: string): boolean => new RegExp(`\\b${name}\\b`).test(source);

  it('[F07] the request service and the store import neither the executor, the commands module nor the adapter', () => {
    const files = [...requestFiles, ...storeFiles];
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      const specifiers = [...source.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1] ?? '');
      expect(specifiers.length).toBeGreaterThan(0);
      for (const specifier of specifiers) {
        if (specifier.startsWith('@hear-my-cart/domain')) {
          expect(specifier).toMatch(ALLOWED_DOMAIN);
        }
        expect(specifier).not.toMatch(/cashier|executor|commands/);
      }
      expect(source).not.toMatch(/\bimport\s*\(/);
      expect(source).not.toMatch(/\brequire\s*\(/);
    }
    // The request service stores request books only: never a basket, never a lane step.
    for (const file of requestFiles) {
      const source = readFileSync(file, 'utf8');
      expect(source).not.toMatch(/\b(commitBasket|commitLane|applyCommand|execute)\s*\(/);
      for (const name of BASKET_WRITES) expect(uses(source, name)).toBe(false);
    }
    // The store changes a basket only to close the old one of a Reset.
    const closes: string[] = [];
    for (const file of storeFiles) {
      const source = readFileSync(file, 'utf8');
      for (const name of BASKET_WRITES) {
        if (name !== 'closeBasket') expect(uses(source, name)).toBe(false);
      }
      for (const call of source.matchAll(/\bcloseBasket\s*\(([^)]*)\)/g))
        closes.push(call[1] ?? '');
    }
    expect(closes).toEqual([expect.stringMatching(/,\s*'laneReset'$/)]);
  });

  it('[F07] the request service sees lanes and generations read only', () => {
    // Never called: the compiler checks these lines, and each assignment must fail to compile.
    const writes = (store: RequestsStore, scope: BasketScope, book: RequestBook): void => {
      const generation = store.generation(scope);
      const lane = store.laneOf(LANE_A);
      if (generation === null || lane === null) return;
      // @ts-expect-error: the request service cannot store a basket.
      generation.basket = store.observed(generation);
      // @ts-expect-error: a request book is stored only through commitBook.
      generation.book = book;
      // @ts-expect-error: the lane of a generation is read only.
      generation.lane.open = false;
      // @ts-expect-error: the source health of a lane is the store's.
      lane.source = generation.lane.source;
      // @ts-expect-error: a lane opens and closes only through the store.
      lane.open = false;
      // @ts-expect-error: the announced blocked request is the lane reducer's.
      lane.blockAnnouncedFor = null;
      // @ts-expect-error: generations are added only by the store.
      lane.generations[lane.generations.length] = generation;
    };
    expect(writes).toBeTypeOf('function');
  });

  it('[F07] an approval the request service reduces hands its command back unperformed', async () => {
    const { deps } = serviceDeps();
    const bus = createEventBus(deps);
    const ids = createIdSource(deps.random);
    const store = createStoreCore({ ...deps, bus, ids });
    const catalog = testCatalog();
    const runs: BasketScope[] = [];
    const queue: QueueRunner = {
      run: (scope, task) => {
        runs.push(scope);
        return Promise.resolve(task());
      },
    };
    const requests = createRequestsCore({
      store,
      catalog,
      queue,
      commandRecord: () => null,
      logger: deps.logger,
    });
    store.connect({
      deadline: (timer) => {
        requests.deadline(timer);
      },
      sourceLive: (lane) => {
        requests.reconcileLane(lane);
      },
    });
    const scope = store.port.openLane(LANE_A);
    const lane = store.laneOf(LANE_A);
    if (lane === null) throw new Error('expected the lane');
    const loaded = applyCommand(
      store.current(lane).basket,
      { type: 'LoadSample', commandId: ids.commandId(), ...scope, requestId: null },
      catalog,
      store.ctx(),
    );
    if (!loaded.ok) throw new Error('expected the sample');
    store.commitBasket(store.current(lane), loaded.value.basket, loaded.value.effects);
    const coffee = store.current(lane).basket.lines.find((line) => line.sku === COFFEE);
    if (coffee === undefined) throw new Error('expected a coffee line');

    const drafted = requests.port.draft(scope, coffee.lineId, { kind: 'setQuantity', quantity: 1 });
    if (!drafted.ok) throw new Error('expected a draft');
    const submitted = requests.port.submit(scope, drafted.value.draftId);
    if (!submitted.ok) throw new Error('expected a request');
    const revision = store.current(lane).basket.revision;

    const { step, commands } = requests.step(store.current(lane), {
      type: 'approve',
      requestId: submitted.value.requestId,
      expectedVersion: submitted.value.version,
      line: coffee,
    });
    expect(step.outcome).toBe('applied');
    expect(commands).toEqual([
      expect.objectContaining({
        type: 'SetQuantity',
        requestId: submitted.value.requestId,
        absoluteQuantity: 1,
      }),
    ]);
    await Promise.resolve();
    expect(runs).toEqual([]);
    expect(store.current(lane).basket.revision).toBe(revision);
    expect(store.port.current(LANE_A)?.basket.lines).toContainEqual(coffee);
    expect(requests.port.openRequest(scope)?.status).toBe('APPROVED_PENDING');
  });

  it('[F07] nothing the request service does reaches the register', async () => {
    const bench = createBench();
    await openWithSample(bench);
    const at = bench.scope(LANE_A);
    const writes = bench.faults.commitReads(LANE_A);
    const revision = bench.basket(LANE_A).revision;

    const first = bench.send(LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    await bench.requests.withdraw(at, first.requestId, first.version);
    const second = bench.send(LANE_A, COFFEE, { kind: 'remove' });
    bench.requests.callEnded(at);
    const drafted = bench.requests.draft(at, bench.line(LANE_A, RICE).lineId, { kind: 'remove' });
    if (!drafted.ok) throw new Error('expected a draft');
    bench.requests.discardDraft(at, drafted.value.draftId, 'paused');
    await bench.advance(600_000);

    expect(bench.request(LANE_A, first.requestId).status).toBe('WITHDRAWN');
    expect(bench.request(LANE_A, second.requestId).status).toBe('EXPIRED');
    expect(bench.faults.commitReads(LANE_A)).toBe(writes);
    expect(bench.basket(LANE_A).revision).toBe(revision);
  });
});
