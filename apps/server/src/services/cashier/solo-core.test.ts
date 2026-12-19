/*
 * Register cores of both modes side by side: two built for solo demos and one for staffed lanes, as
 * an app holds them. They share the clock, the scheduler, the random source, the logger and the
 * catalog, and nothing else, and each opens its basket under the same label, so that nothing but
 * the core itself keeps them apart. Each core's log holds, in order, all that it published, showed,
 * announced and delivered.
 */
import type {
  BasketMode,
  CommandResult,
  Event,
  LaneLabel,
  Line,
  Request,
} from '@hear-my-cart/contracts';
import type { Announcement, BasketScope } from '@hear-my-cart/domain/effects';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it } from 'vitest';

import { createEventBus } from '../bus/index.js';
import { callHandle, laneLabel, serviceDeps, testCatalog } from '../bus/test-support.js';
import type { CashierAction, EventBus, LaneMessage, ServiceDeps } from '../ports.js';
import { createRegisterCore } from './index.js';
import { COFFEE, TEA, createPairingDouble } from './test-support.js';

const APPLIED: CommandResult = { outcome: 'applied' };
const rejected = (reason: string) => ({ outcome: 'rejected', reason });
/** The one label every core opens its basket under. No other text of a test holds it. */
const LABEL = laneLabel('Lane Zebra');
const CALL = callHandle('caller');
const SAMPLE_PAISE = 114_000;
const ONE_COFFEE_PAISE = 90_000;
const TEA_PAISE = 16_000;
const ONE_DAY_MS = 24 * 60 * 60 * 1_000;

type Entry =
  | { readonly source: 'published'; readonly event: Event }
  | { readonly source: 'announced'; readonly announcement: Announcement }
  | { readonly source: 'lane'; readonly message: LaneMessage }
  | { readonly source: 'basket'; readonly event: Event }
  | { readonly source: 'call'; readonly message: unknown };

/** Distributes Omit over a union, so each action keeps its own fields. */
type ActionWithout<K extends PropertyKey> = CashierAction extends infer A
  ? A extends CashierAction
    ? Omit<A, K>
    : never
  : never;

function openCore(deps: ServiceDeps, mode?: BasketMode, label: LaneLabel = LABEL) {
  const inner = createEventBus(deps);
  const log: Entry[] = [];
  const bus: EventBus = {
    ...inner,
    publish(draft) {
      const event = inner.publish(draft);
      log.push({ source: 'published', event });
      return event;
    },
    announce(to, announcement) {
      log.push({ source: 'announced', announcement });
      inner.announce(to, announcement);
    },
  };
  const pairing = createPairingDouble([]);
  const { store, requests, cashier } = createRegisterCore({
    ...deps,
    catalog: testCatalog(),
    bus,
    pairing,
    faults: null,
    ...(mode === undefined ? {} : { mode }),
  });
  bus.subscribeLane(label, (message) => {
    log.push({ source: 'lane', message });
  });
  // The same call listens on every bus.
  bus.subscribeCall(CALL, (message) => {
    log.push({ source: 'call', message });
  });
  const first = store.openLane(label);
  bus.subscribeBasket(first, (event) => {
    log.push({ source: 'basket', event });
  });
  if (mode !== 'solo') bus.link(CALL, { lane: label, ...first });

  const snapshot = () => {
    const now = store.current(label);
    if (now === null) throw new Error('expected an open basket');
    return now;
  };
  const scope = (): BasketScope => {
    const { id, generation } = snapshot().basket;
    return { basketId: id, generation };
  };
  const act = (action: CashierAction): Promise<CommandResult> =>
    cashier.act({ kind: 'lane', lane: label }, action);
  const actNow = (action: ActionWithout<'generation'>): Promise<CommandResult> =>
    act({ ...action, generation: scope().generation } as CashierAction);
  const line = (sku: string): Line => {
    const found = snapshot().basket.lines.find((entry) => entry.sku === sku && entry.quantity > 0);
    if (found === undefined) throw new Error(`expected an active ${sku} line`);
    return found;
  };
  /** The shopper drafts a request on an item's line and confirms it. */
  const send = (sku: string, proposal: Proposal): Request => {
    const drafted = requests.draft(scope(), line(sku).lineId, proposal);
    if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
    const submitted = requests.submit(scope(), drafted.value.draftId);
    if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
    return submitted.value;
  };
  /** A card action on the open request, at its version now. */
  const onCard = (type: 'CardRendered' | 'ApplyRequest'): Promise<CommandResult> => {
    const request = requests.openRequest(scope());
    if (request === null) throw new Error('expected an open request');
    const { generation, requestId, version } = request;
    return act({ type, generation, requestId, requestVersion: version });
  };

  return {
    bus,
    pairing,
    store,
    requests,
    cashier,
    log,
    first,
    snapshot,
    scope,
    act,
    actNow,
    line,
    send,
    onCard,
    total: () => snapshot().basket.totalPaise,
    /** All that can be seen of the core now, as text, and how much it has said so far. */
    seen: () =>
      JSON.stringify({
        current: store.current(label),
        first: store.snapshot(first),
        open: requests.openRequest(first),
        cards: requests.openCards(label),
        said: log.length,
      }),
    started: () =>
      log.flatMap((entry) =>
        entry.source === 'published' && entry.event.kind === 'basketStarted'
          ? [entry.event.payload]
          : [],
      ),
    healthEvents: () =>
      log.flatMap((entry) =>
        entry.source === 'published' && entry.event.kind === 'sourceHealthChanged'
          ? [entry.event.payload.sourceHealth]
          : [],
      ),
  };
}

type Core = ReturnType<typeof openCore>;

const STAFFED: readonly (readonly [string, BasketMode | undefined])[] = [
  ['with no mode', undefined],
  ['as staffed', 'staffed'],
];

describe('[F01] the mode a register core is built with', () => {
  it.each(STAFFED)(
    '[F01] a core built %s opens a staffed basket with its lane’s label, whose source turns stale when its heartbeats stop',
    async (_, mode) => {
      const { deps, scheduler } = serviceDeps();
      const core = openCore(deps, mode);
      expect(core.snapshot()).toMatchObject({
        sourceHealth: 'live',
        basket: { mode: 'staffed', lane: LABEL, sourceHealth: 'live' },
      });
      expect(core.started()).toEqual([{ mode: 'staffed', lane: LABEL }]);

      expect(await core.act({ type: 'Heartbeat' })).toEqual(APPLIED);
      await scheduler.advanceByAsync(deps.config.timing.staleAfterMs);
      expect(core.snapshot()).toMatchObject({
        sourceHealth: 'stale',
        basket: { sourceHealth: 'stale' },
      });
      expect(core.healthEvents()).toEqual(['stale']);

      expect(await core.actNow({ type: 'Reset' })).toEqual(APPLIED);
      expect(core.snapshot().basket).toMatchObject({ mode: 'staffed', lane: LABEL, generation: 2 });
    },
  );

  it('[F01] a core built for solo opens a solo basket of no lane from a live source, and every Reset keeps that', async () => {
    const { deps } = serviceDeps();
    const core = openCore(deps, 'solo');
    for (const generation of [1, 2, 3]) {
      expect(core.snapshot()).toMatchObject({
        sourceHealth: 'live',
        basket: { generation, mode: 'solo', lane: null, sourceHealth: 'live', totalPaise: 0 },
      });
      expect(await core.actNow({ type: 'LoadSample' })).toEqual(APPLIED);
      expect(core.total()).toBe(SAMPLE_PAISE);
      expect(await core.actNow({ type: 'Reset' })).toEqual(APPLIED);
    }
    expect(core.started()).toEqual(Array.from({ length: 4 }, () => ({ mode: 'solo', lane: null })));
  });

  it('[F07] a solo basket stays live however much time passes, also after a heartbeat and after a Reset', async () => {
    const { deps, scheduler } = serviceDeps();
    const core = openCore(deps, 'solo');
    const expectLive = async (): Promise<void> => {
      await scheduler.advanceByAsync(ONE_DAY_MS);
      expect(core.snapshot()).toMatchObject({
        sourceHealth: 'live',
        basket: { sourceHealth: 'live' },
      });
    };
    await expectLive();
    expect(await core.act({ type: 'Heartbeat' })).toEqual(APPLIED);
    expect(scheduler.pendingCount()).toBe(0);
    await expectLive();
    expect(await core.actNow({ type: 'Reset' })).toEqual(APPLIED);
    expect(await core.act({ type: 'Heartbeat' })).toEqual(APPLIED);
    await expectLive();
    expect(core.healthEvents()).toEqual([]);
  });
});

describe('[F01] the label a solo core keeps its basket under', () => {
  /** A whole checkout with a Reset, and all that the core showed, said and logged of it. */
  async function checkout(mode: BasketMode) {
    const { deps, scheduler, capture } = serviceDeps();
    const core = openCore(deps, mode);
    // Two failures that write log lines: a listener that throws, and a Reset pairing refuses.
    core.bus.subscribeLane(LABEL, (message) => {
      if (message.kind === 'card') throw new Error('a listener fails');
    });
    core.pairing.answer('laneReset', 'unknownLane');
    const snapshots: unknown[] = [core.snapshot()];
    const step = async (work: Promise<CommandResult>): Promise<void> => {
      expect(await work).toEqual(APPLIED);
      await scheduler.advanceByAsync(0);
      snapshots.push(core.snapshot(), core.requests.openCards(LABEL));
    };
    await step(core.actNow({ type: 'LoadSample' }));
    core.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(await core.actNow({ type: 'Ready' })).toEqual(rejected('requestOpen'));
    await step(core.onCard('CardRendered'));
    await step(core.onCard('ApplyRequest'));
    expect(core.total()).toBe(ONE_COFFEE_PAISE);
    await step(core.actNow({ type: 'Ready' }));
    await step(core.act({ type: 'Heartbeat' }));
    await step(core.actNow({ type: 'Reset' }));
    core.store.closeLane(LABEL);
    return { snapshots, log: core.log, lines: capture.lines };
  }
  const holdsLabel = (value: unknown): boolean => JSON.stringify(value).includes(LABEL);

  it('[F01] it is in no snapshot, event, card, announcement or log line of a whole solo checkout', async () => {
    const { snapshots, log, lines } = await checkout('solo');
    const kinds = new Set(
      log.map((entry) => (entry.source === 'lane' ? entry.message.kind : entry.source)),
    );
    expect([...kinds]).toEqual(
      expect.arrayContaining(['published', 'announced', 'card', 'basket', 'laneClosed']),
    );
    expect(lines.length).toBeGreaterThan(1);

    expect(snapshots.filter(holdsLabel)).toEqual([]);
    expect(log.filter(holdsLabel)).toEqual([]);
    expect(lines.filter(holdsLabel)).toEqual([]);
  });

  it('[F01] the same search finds it in the snapshots and events of a staffed checkout', async () => {
    const { snapshots, log } = await checkout('staffed');
    expect(snapshots.some(holdsLabel)).toBe(true);
    expect(log.some((entry) => entry.source === 'published' && holdsLabel(entry))).toBe(true);
  });
});

describe('[T02] two solo cores and a staffed one, all opened under the same label', () => {
  const NAMES = ['the first solo core', 'the second solo core', 'the staffed core'] as const;

  /** Three cores over one clock, scheduler, random source and logger. */
  function threeCores() {
    const bench = serviceDeps();
    const cores = [
      openCore(bench.deps, 'solo'),
      openCore(bench.deps, 'solo'),
      openCore(bench.deps),
    ] as const;
    return { ...bench, cores };
  }

  /** The core at this place, and the two others. */
  function split(cores: readonly Core[], place: number): { subject: Core; others: Core[] } {
    const subject = cores[place];
    if (subject === undefined) throw new Error('expected a core');
    return { subject, others: cores.filter((core) => core !== subject) };
  }

  it.each(NAMES.map((name, place) => [name, place] as const))(
    '[T02] scans, the sample, a request, its approval, Ready and the close of %s change nothing in the others and reach none of their listeners',
    async (_, place) => {
      const { cores, scheduler, capture } = threeCores();
      const { subject, others } = split(cores, place);
      // The others each have a sample and a request that waits, so there is something to disturb.
      for (const core of others) {
        expect(await core.actNow({ type: 'LoadSample' })).toEqual(APPLIED);
        core.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
      }
      const before = others.map((core) => core.seen());
      const step = async (work: () => unknown, expected: unknown): Promise<void> => {
        const said = subject.log.length;
        expect(await work()).toEqual(expected);
        await scheduler.advanceByAsync(0);
        expect(subject.log.length).toBeGreaterThan(said);
        expect(others.map((core) => core.seen())).toEqual(before);
      };

      await step(() => subject.actNow({ type: 'LoadSample' }), APPLIED);
      await step(() => subject.actNow({ type: 'Scan', sku: TEA }), APPLIED);
      expect(subject.total()).toBe(SAMPLE_PAISE + TEA_PAISE);
      await step(() => subject.send(COFFEE, { kind: 'setQuantity', quantity: 1 }).status, 'QUEUED');
      await step(() => subject.onCard('CardRendered'), APPLIED);
      await step(() => subject.onCard('ApplyRequest'), APPLIED);
      expect(subject.total()).toBe(ONE_COFFEE_PAISE + TEA_PAISE);
      await step(() => subject.actNow({ type: 'Ready' }), APPLIED);
      expect(subject.snapshot().basket.state).toBe('READY');
      await step(() => {
        subject.store.closeLane(LABEL);
        return subject.store.hasLane(LABEL);
      }, false);

      // The others go on: each still holds its request, and decides it.
      for (const core of others) {
        expect(core.total()).toBe(SAMPLE_PAISE);
        expect(await core.onCard('ApplyRequest')).toEqual(APPLIED);
      }
      await scheduler.advanceByAsync(0);
      expect(others.map((core) => core.total())).toEqual([ONE_COFFEE_PAISE, ONE_COFFEE_PAISE]);
      expect(capture.records()).toEqual([]);
    },
  );

  it.each(NAMES.map((name, place) => [name, place] as const))(
    '[T02] a request or a basket of another core means nothing to %s',
    async (_, place) => {
      const { cores, scheduler } = threeCores();
      const { subject, others } = split(cores, place);
      const sent = [];
      for (const core of others) {
        expect(await core.actNow({ type: 'LoadSample' })).toEqual(APPLIED);
        sent.push({ core, request: core.send(COFFEE, { kind: 'setQuantity', quantity: 1 }) });
      }
      expect(await subject.actNow({ type: 'LoadSample' })).toEqual(APPLIED);
      const before = cores.map((core) => core.seen());

      for (const { core, request } of sent) {
        // The generation and the version are right for both: only the request is another core's.
        for (const type of ['CardRendered', 'ApplyRequest', 'Decline', 'Discuss'] as const) {
          expect(
            await subject.actNow({
              type,
              requestId: request.requestId,
              requestVersion: request.version,
            }),
          ).toEqual(rejected('notFound'));
        }
        const { lineId, version } = core.line(TEA);
        expect(
          await subject.actNow({
            type: 'SetQuantity',
            lineId,
            expectedLineVersion: version,
            absoluteQuantity: 2,
          }),
        ).toEqual(rejected('notFound'));
        expect(subject.store.snapshot(core.scope())).toBeNull();
        expect(subject.requests.openRequest(core.scope())).toBeNull();
        expect(subject.requests.draft(core.scope(), lineId, { kind: 'remove' })).toEqual({
          ok: false,
          error: 'unknownBasket',
        });
        expect(
          await subject.requests.withdraw(core.scope(), request.requestId, request.version),
        ).toEqual({ ok: false, error: 'unknownBasket' });
        subject.requests.callEnded(core.scope());
      }
      await scheduler.advanceByAsync(0);
      expect(cores.map((core) => core.seen())).toEqual(before);
    },
  );

  it('[T02] the deadlines of each core are its own: one closed core falls silent, and the requests of the others still expire', async () => {
    const { cores, scheduler } = threeCores();
    for (const core of cores) {
      expect(await core.actNow({ type: 'LoadSample' })).toEqual(APPLIED);
      core.send(COFFEE, { kind: 'setQuantity', quantity: 1 });
    }
    const [closed, ...open] = cores;
    const pending = scheduler.pendingCount();
    closed.store.closeLane(LABEL);
    // Each open request holds the same deadlines, and only the closed core's are gone.
    expect(scheduler.pendingCount()).toBe((pending / cores.length) * open.length);
    const said = closed.log.length;

    await scheduler.advanceByAsync(ONE_DAY_MS);
    expect(closed.log).toHaveLength(said);
    for (const core of open) {
      expect(core.requests.openRequest(core.scope())).toBeNull();
      expect(
        core.log.flatMap((entry) =>
          entry.source === 'published' && entry.event.kind === 'requestChanged'
            ? [entry.event.payload.request.status]
            : [],
        ),
      ).toEqual(['QUEUED', 'EXPIRED']);
      expect(core.total()).toBe(SAMPLE_PAISE);
    }
  });
});
