/*
 * The solo demos over the real register, facades and bus, on a fake clock and scheduler. The
 * simulated cashier is a stand-in. The factories a demo is built from are watched, so that a test
 * can look at a demo's own register and bus from outside, and have any one of them fail.
 */
import type { CommandResult, Draft } from '@hear-my-cart/contracts';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import { err, type Scheduler } from '@hear-my-cart/domain/kernel';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as BusModule from '../../services/bus/index.js';
import { callHandle, countingRandom, serviceDeps } from '../../services/bus/test-support.js';
import type * as DraftModule from '../../services/draft/index.js';
import { SOLO_SIGNALS } from '../../services/facade.js';
import type { EventBus, RequestService, Unsubscribe } from '../../services/ports.js';
import type * as QueryModule from '../../services/query/index.js';
import type * as ServicesModule from '../../services/register-services.js';
import type * as RequestModule from '../../services/request-facade/index.js';
import type * as RegisterModule from '../register.js';
import type { SoloRegister } from '../register.js';
import { createSoloMode } from './index.js';
import {
  APPLIED,
  COFFEE,
  ENOUGH_TURNS,
  NOT_LINKED,
  ONE_COFFEE_PAISE,
  ONE_DAY_MS,
  RICE,
  SAMPLE_PAISE,
  consentTo,
  consentToWithdraw,
  refused,
  standInCashiers,
  startDemo,
  turns,
  type StartedDemo,
} from './test-support.js';

type Part = 'catalog' | 'register' | 'query' | 'draft' | 'request' | 'cashier' | 'sample';

const watched = vi.hoisted(() => ({
  /** The part that fails as it is built. */
  failing: null as string | null,
  catalogs: [] as Catalog[],
  registers: [] as SoloRegister[],
  /** For each bus, how many subscriptions stand on it. */
  standing: [] as (() => number)[],
  /** What a register answers to the load of its sample; null: the real answer. */
  sample: null as (() => Promise<CommandResult>) | null,
  /** Runs as a step reaches a register's request service, by the name of the step. */
  atRequests: null as ((step: string) => void) | null,
  /** Makes the close of a query facade and of a register fail once each has closed. */
  closesFail: false,
}));
const failAt = vi.hoisted(() => (part: string): void => {
  if (watched.failing === part) throw new Error(`no ${part}`);
});

vi.mock('../../services/bus/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof BusModule>();
  return {
    ...original,
    createEventBus: (deps: Parameters<typeof original.createEventBus>[0]): EventBus => {
      const inner = original.createEventBus(deps);
      const standing = new Set<object>();
      const held = (end: Unsubscribe): Unsubscribe => {
        const subscription = {};
        standing.add(subscription);
        return () => {
          standing.delete(subscription);
          end();
        };
      };
      watched.standing.push(() => standing.size);
      return {
        ...inner,
        subscribeLane: (lane, listener) => held(inner.subscribeLane(lane, listener)),
        subscribeBasket: (scope, listener) => held(inner.subscribeBasket(scope, listener)),
        subscribeCall: (call, listener) => held(inner.subscribeCall(call, listener)),
      };
    },
  };
});
vi.mock('../../services/register-services.js', async (importOriginal) => {
  const original = await importOriginal<typeof ServicesModule>();
  return {
    ...original,
    loadCatalog: (): Catalog => {
      failAt('catalog');
      const catalog = original.loadCatalog();
      watched.catalogs.push(catalog);
      return catalog;
    },
  };
});
vi.mock('../register.js', async (importOriginal) => {
  const original = await importOriginal<typeof RegisterModule>();
  return {
    ...original,
    openSoloRegister: (deps: RegisterModule.SoloRegisterDeps): SoloRegister => {
      failAt('register');
      const real = original.openSoloRegister(deps);
      watched.registers.push(real);
      const { requests } = real;
      const watchedRequests: RequestService = {
        ...requests,
        draft: (...args) => {
          watched.atRequests?.('draft');
          return requests.draft(...args);
        },
        discardDraft: (...args) => {
          watched.atRequests?.('discard');
          return requests.discardDraft(...args);
        },
        submit: (...args) => {
          watched.atRequests?.('submit');
          return requests.submit(...args);
        },
      };
      return {
        ...real,
        requests: watchedRequests,
        loadSample: () => {
          failAt('sample');
          return watched.sample === null ? real.loadSample() : watched.sample();
        },
        close: () => {
          real.close();
          if (watched.closesFail) throw new Error('the register fails as it closes');
        },
      };
    },
  };
});
vi.mock('../../services/query/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof QueryModule>();
  return {
    ...original,
    createQueryFacade: (...args: Parameters<typeof original.createQueryFacade>) => {
      failAt('query');
      const facade = original.createQueryFacade(...args);
      return {
        ...facade,
        close: () => {
          facade.close();
          if (watched.closesFail) throw new Error('the query facade fails as it closes');
        },
      };
    },
  };
});
vi.mock('../../services/draft/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof DraftModule>();
  return {
    ...original,
    createDraftFacade: (...args: Parameters<typeof original.createDraftFacade>) => {
      failAt('draft');
      return original.createDraftFacade(...args);
    },
  };
});
vi.mock('../../services/request-facade/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof RequestModule>();
  return {
    ...original,
    createRequestFacade: (...args: Parameters<typeof original.createRequestFacade>) => {
      failAt('request');
      return original.createRequestFacade(...args);
    },
  };
});

beforeEach(() => {
  watched.failing = null;
  watched.catalogs.length = 0;
  watched.registers.length = 0;
  watched.standing.length = 0;
  watched.sample = null;
  watched.atRequests = null;
  watched.closesFail = false;
});

const CALL_A = callHandle('callera');
const CALL_B = callHandle('callerb');
const ONE_COFFEE = { kind: 'setQuantity', quantity: 1 } as const;

/** The solo demos of one app, with stand-in cashiers. `wrap` is put around the app's scheduler. */
function createWorld(wrap: (scheduler: Scheduler) => Scheduler = (scheduler) => scheduler) {
  const random = countingRandom(7);
  const bench = serviceDeps({ random });
  const cashiers = standInCashiers();
  const deps = {
    ...bench.deps,
    scheduler: wrap(bench.scheduler),
    createCashier: (given: Parameters<typeof cashiers.create>[0]) => {
      const cashier = cashiers.create(given);
      if (watched.failing === 'cashier') {
        // One that has subscribed and started a timer by the time it fails.
        given.scheduler.schedule(1_000, () => undefined);
        failAt('cashier');
      }
      return cashier;
    },
  };
  const mode = createSoloMode(deps);
  return {
    ...bench,
    random,
    cashiers,
    mode,
    start: (call = CALL_A) => startDemo(mode, cashiers, call),
    /** A demo with the sample on its bill. */
    async started(call = CALL_A): Promise<StartedDemo> {
      const started = startDemo(mode, cashiers, call);
      await started.sampleOn();
      return started;
    },
    settle: () => bench.scheduler.advanceByAsync(0),
    logged: () => bench.capture.records().map((record) => record['msg']),
  };
}
type World = ReturnType<typeof createWorld>;

/** No basket, timer or subscription of any register that was opened is left. */
function expectNothingLeft(world: World): void {
  expect(watched.registers.map((register) => register.snapshot())).toEqual(
    watched.registers.map(() => null),
  );
  expect(watched.standing.map((count) => count())).toEqual(watched.standing.map(() => 0));
  expect(world.scheduler.pendingCount()).toBe(0);
}

/** Every step of a demo that is over, or whose call has ended, is refused. */
async function expectNoStep({ demo, call }: StartedDemo, draft: Draft): Promise<void> {
  const { draftId, lineId, lineVersion } = draft;
  expect(demo.draft.create(lineId, { kind: 'remove' })).toEqual(refused('notLinked'));
  expect(demo.draft.current()).toBeNull();
  const consent = consentTo(call, { draft } as Parameters<typeof consentTo>[1]);
  expect(demo.request.submit(consent)).toEqual(refused('notLinked'));
  const requestId = draftId as unknown as Parameters<typeof consentToWithdraw>[1];
  expect(await demo.request.withdraw(consentToWithdraw(call, requestId, lineVersion))).toEqual(
    refused('notLinked'),
  );
  for (const signal of SOLO_SIGNALS) expect(demo.signal(signal)).toEqual(refused('basketClosed'));
}

describe('[F01] the start of a solo demo', () => {
  it('[F01] nothing is loaded, drawn, logged or timed before a start, and a start is all there is', () => {
    const world = createWorld();
    expect(Reflect.ownKeys(world.mode)).toEqual(['start']);
    expect(Object.isFrozen(world.mode)).toBe(true);
    expect([watched.catalogs, watched.registers, world.cashiers.made]).toEqual([[], [], []]);
    expect(world.random.draws()).toBe(0);
    expect(world.capture.lines).toEqual([]);
    expect(world.scheduler.pendingCount()).toBe(0);

    world.start();
    expect(watched.catalogs).toHaveLength(1);
    expect(watched.registers).toHaveLength(1);
    expect(world.cashiers.made).toHaveLength(1);
    expect(world.random.draws()).toBeGreaterThan(0);
  });

  it('[F01] the cashier gets the authority, the cards, the basket and the open request of the demo’s own register', async () => {
    const world = createWorld();
    const started = await world.started();
    const [register] = watched.registers;
    const { deps, cards } = started.cashier;
    expect(deps.authority).toBe(register?.authority);
    expect(deps.basket()).toEqual(register?.snapshot());
    expect(deps.basket()?.basket).toMatchObject({ mode: 'solo', lane: null });
    expect(deps.openRequest()).toBeNull();
    const request = started.send(COFFEE, ONE_COFFEE);
    expect(deps.openRequest()).toEqual(request);
    expect(cards.map(({ card }) => card.requestId)).toEqual([request.requestId]);
  });

  it('[F01] no fact is given until the sample is on the bill, which is then told once, as no change', async () => {
    const world = createWorld();
    const { demo, notices, facts, cashier } = world.start();
    const noLine = 'line' as Parameters<typeof demo.draft.create>[0];
    let onBillUnsaid = 0;
    for (let turn = 0; turn < ENOUGH_TURNS && notices.length === 0; turn += 1) {
      expect(demo.query.view()).toEqual(NOT_LINKED);
      expect(demo.draft.create(noLine, { kind: 'remove' })).toEqual(refused('notLinked'));
      expect(demo.request.open()).toBeNull();
      // No timer is started before the sample is on the bill: the scheduler holds none.
      expect(world.scheduler.pendingCount()).toBe(0);
      if (cashier.deps.basket()?.basket.totalPaise === SAMPLE_PAISE) onBillUnsaid += 1;
      await turns(1);
    }
    // There was a time when the register had the sample and had not answered yet.
    expect(onBillUnsaid).toBeGreaterThan(0);
    expect(facts()).toMatchObject({ mode: 'solo', totalPaise: SAMPLE_PAISE, changes: [] });
    expect(facts().lines).toHaveLength(4);
    expect(notices).toEqual([{ kind: 'availability', view: facts() }]);
    expect(world.scheduler.pendingCount()).toBe(0);
    await world.settle();
    expect(notices).toHaveLength(1);
    expect(world.capture.lines).toEqual([]);
  });

  it('[F01] a later change is the only one of the latest changes', async () => {
    const world = createWorld();
    const started = await world.started();
    started.send(COFFEE, ONE_COFFEE);
    expect(await started.cashier.act('ApplyRequest')).toEqual(APPLIED);
    await world.settle();
    expect(started.facts().totalPaise).toBe(ONE_COFFEE_PAISE);
    expect(started.facts().changes).toMatchObject([
      { before: { item: { sku: COFFEE }, quantity: 2 }, after: { quantity: 1 } },
    ]);
  });

  const NO_SAMPLE: readonly (readonly [string, () => Promise<CommandResult>])[] = [
    ['rejected', () => Promise.resolve({ outcome: 'rejected', reason: 'notAllowed' })],
    ['unknown', () => Promise.resolve({ outcome: 'unknown' } as CommandResult)],
    ['failed', () => Promise.reject(new Error('114000 paise at the register'))],
  ];

  it.each(NO_SAMPLE)(
    '[F01] a sample whose write is %s closes the demo by itself, with one line that has the call and fixed words',
    async (outcome, sample) => {
      const world = createWorld();
      watched.sample = sample;
      const started = world.start();
      await turns(ENOUGH_TURNS);
      expect(started.demo.query.view()).toEqual(NOT_LINKED);
      for (const signal of SOLO_SIGNALS) {
        expect(started.demo.signal(signal)).toEqual(refused('basketClosed'));
      }
      expect(started.cashier.signals).toEqual([]);
      expect(started.cashier.closes()).toBe(1);
      expect([started.notices, started.messages]).toEqual([[], []]);
      expectNothingLeft(world);

      const [line, ...more] = world.capture.records();
      expect(more).toEqual([]);
      expect(line).toMatchObject({ level: 50, call: CALL_A, outcome });
      expect(line?.['msg']).toBe('A solo demo has no sample on its bill, so it was closed.');
      expect(line).not.toHaveProperty('err');
      expect(JSON.stringify(line)).not.toContain('paise');
      started.demo.close();
      expect(world.capture.records()).toHaveLength(1);
    },
  );

  it.each(NO_SAMPLE)(
    '[F01] a call that ended before its sample’s write is %s is no error: nothing is logged, and the demo is over',
    async (_, sample) => {
      const world = createWorld();
      watched.sample = sample;
      world.start().demo.mute();
      await turns(ENOUGH_TURNS);
      expect(world.capture.lines).toEqual([]);
      expectNothingLeft(world);
    },
  );

  it('[F01] a call that ends at any moment of the sample’s write hears nothing more, logs nothing and leaves nothing', async () => {
    const closedAt = new Set<boolean>();
    for (let count = 0; count <= ENOUGH_TURNS; count += 1) {
      const world = createWorld();
      const { demo, notices } = world.start();
      await turns(count);
      closedAt.add(demo.query.view().available);
      const heard = notices.length;
      if (count % 2 === 0) demo.mute();
      demo.close();
      await world.scheduler.advanceByAsync(ONE_DAY_MS);
      expect(demo.query.view()).toEqual(NOT_LINKED);
      expect(notices).toHaveLength(heard);
      expect(world.capture.lines).toEqual([]);
      expectNothingLeft(world);
    }
    expect([...closedAt]).toEqual([false, true]);
  });

  const PARTS: readonly Part[] = [
    'catalog',
    'register',
    'query',
    'draft',
    'request',
    'cashier',
    'sample',
  ];

  it.each(PARTS)(
    '[F01] a start that fails at the %s is unavailable, logs one line and leaves nothing, and the next one works',
    async (part) => {
      const world = createWorld();
      watched.failing = part;
      expect(world.mode.start(CALL_A)).toEqual(refused('unavailable'));
      expect(world.capture.records()).toMatchObject([
        { level: 50, call: CALL_A, msg: 'A solo demo could not be built.' },
      ]);
      expect(watched.registers).toHaveLength(part === 'catalog' || part === 'register' ? 0 : 1);
      expectNothingLeft(world);
      if (part === 'sample') expect(world.cashiers.made[0]?.closes()).toBe(1);

      watched.failing = null;
      await world.started();
      expect(world.capture.records()).toHaveLength(1);
    },
  );
});

describe('[F06] the signals of a solo demo', () => {
  it('[F06] before the sample is on, nothing waits, and neither signal reaches the cashier', async () => {
    const world = createWorld();
    const started = world.start();
    for (const signal of SOLO_SIGNALS) {
      expect(started.demo.signal(signal)).toEqual(refused('nothingWaiting'));
    }
    expect(started.cashier.signals).toEqual([]);
    await started.sampleOn();
    expect(started.facts().state).toBe('SCANNING');
  });

  it('[F06] the answer is the cashier’s own, until the call ends', async () => {
    const world = createWorld();
    const { demo, cashier } = await world.started();
    for (const reason of ['requestOpen', 'alreadyReady', 'nothingWaiting'] as const) {
      const answer = err(reason);
      cashier.answer = () => answer;
      expect(demo.signal('reviewTotal')).toBe(answer);
    }
    cashier.answer = () => ({ ok: true, value: null });
    expect(demo.signal('advance')).toEqual({ ok: true, value: null });
    expect(cashier.signals).toEqual(['reviewTotal', 'reviewTotal', 'reviewTotal', 'advance']);

    demo.mute();
    for (const signal of SOLO_SIGNALS) expect(demo.signal(signal)).toEqual(refused('basketClosed'));
    demo.close();
    for (const signal of SOLO_SIGNALS) expect(demo.signal(signal)).toEqual(refused('basketClosed'));
    expect(cashier.signals).toHaveLength(4);
  });

  it('[F06] a cashier that throws is logged, and the refusal says what is true of the register then', async () => {
    const world = createWorld();
    const started = await world.started();
    const { demo, cashier } = started;
    cashier.answer = () => {
      throw new Error('the cashier fails');
    };
    for (const signal of SOLO_SIGNALS) {
      expect(demo.signal(signal)).toEqual(refused('nothingWaiting'));
    }
    started.send(COFFEE, ONE_COFFEE);
    for (const signal of SOLO_SIGNALS) expect(demo.signal(signal)).toEqual(refused('requestOpen'));
    cashier.answer = () => {
      demo.close();
      throw new Error('the cashier fails');
    };
    expect(demo.signal('advance')).toEqual(refused('basketClosed'));
    expect(world.logged()).toEqual(
      Array<string>(5).fill('The simulated cashier of a solo demo failed at a signal.'),
    );
  });
});

describe('[F06] what the call hears of its demo', () => {
  it('[F06] every announcement of its register, in order', async () => {
    const world = createWorld();
    const started = await world.started();
    const announced: unknown[] = [];
    watched.registers[0]?.onAnnouncement((announcement) => announced.push(announcement));
    started.send(COFFEE, ONE_COFFEE);
    expect(await started.cashier.act('CardRendered')).toEqual(APPLIED);
    expect(await started.cashier.act('ApplyRequest')).toEqual(APPLIED);
    await world.settle();
    expect(await started.cashier.act('Ready')).toEqual(APPLIED);
    expect(started.heard()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED', 'basketReady']);
    expect(started.messages).toEqual(
      announced.map((announcement) => ({ kind: 'announcement', announcement })),
    );
  });

  it('[F06] a listener that throws is logged and the others still run; one can end itself or another', async () => {
    const world = createWorld();
    const started = await world.started();
    const { demo } = started;
    const heard: string[] = [];
    demo.onMessage(() => {
      throw new Error('a listener fails');
    });
    const endSelf = demo.onMessage(() => {
      heard.push('self');
      endSelf();
      endOther();
    });
    const endOther = demo.onMessage(() => heard.push('other'));
    demo.onMessage(() => heard.push('last'));
    started.send(COFFEE, ONE_COFFEE);
    expect(heard).toEqual(['self', 'last']);
    expect(await started.cashier.act('CardRendered')).toEqual(APPLIED);
    expect(heard).toEqual(['self', 'last', 'last']);
    expect(started.heard()).toEqual(['QUEUED', 'DELIVERED']);
    expect(world.logged()).toEqual(
      Array<string>(2).fill('A listener of a solo demo failed; the other listeners still ran.'),
    );
    expect(demo.busy()).toBe(false);
  });

  it('[F06] a listener of the first notice that throws is logged, and the bill can still be read', async () => {
    const world = createWorld();
    const started = world.start();
    started.demo.query.onNotice(() => {
      throw new Error('a listener fails');
    });
    const later: unknown[] = [];
    started.demo.query.onNotice((notice) => later.push(notice));
    await started.sampleOn();
    expect(later).toHaveLength(1);
    expect(world.logged()).toHaveLength(1);
    expect(started.demo.busy()).toBe(false);
  });
});

describe('[F06] when a demo is busy', () => {
  it('[F06] inside every delivery to the call and every step taken for it, and at no other time', async () => {
    const world = createWorld();
    const started = world.start();
    const { demo, cashier } = started;
    const seen: string[] = [];
    const note = (where: string): void => {
      seen.push(`${where} ${demo.busy() ? 'busy' : 'idle'}`);
    };
    demo.query.onNotice(({ kind }) => {
      note(kind);
    });
    demo.onMessage(() => {
      note('message');
    });
    watched.atRequests = note;
    cashier.answer = () => {
      note('signal');
      return err('nothingWaiting');
    };
    /** Takes a step from outside any other, and gives where the demo was seen during it. */
    const during = async (step: () => unknown): Promise<string[]> => {
      expect(demo.busy()).toBe(false);
      seen.length = 0;
      await step();
      expect(demo.busy()).toBe(false);
      return [...seen];
    };

    expect(await during(() => started.sampleOn())).toEqual(['availability busy']);
    expect(await during(() => demo.signal('advance'))).toEqual(['signal busy']);
    const drafted = await during(() => started.prepare(COFFEE, ONE_COFFEE));
    expect(drafted).toEqual(['draft busy']);
    const discarded = await during(async () => {
      const draftId = demo.draft.current()?.draft.draftId;
      if (draftId === undefined) throw new Error('expected a draft');
      demo.draft.discard(draftId, 'cancelled');
      await world.settle();
    });
    expect(discarded).toEqual(['discard busy']);
    const sent = await during(() => started.send(COFFEE, ONE_COFFEE));
    expect(sent).toEqual(['draft busy', 'submit busy', 'message busy']);
    const applied = await during(async () => {
      await cashier.act('ApplyRequest');
      await world.settle();
    });
    expect(applied).toEqual(['applied busy', 'message busy']);
  });

  it('[F06] not after a step that threw', async () => {
    const world = createWorld();
    const started = await world.started();
    const { demo, call } = started;
    watched.atRequests = (step) => {
      throw new Error(`no ${step}`);
    };
    expect(demo.draft.create(started.lineOf(COFFEE), ONE_COFFEE)).toEqual(refused('unavailable'));
    expect(demo.busy()).toBe(false);
    watched.atRequests = null;
    const consent = consentTo(call, started.prepare(COFFEE, ONE_COFFEE));
    watched.atRequests = () => {
      throw new Error('no submit');
    };
    expect(demo.request.submit(consent)).toEqual(refused('notAllowed'));
    expect(demo.busy()).toBe(false);
    started.cashier.answer = () => {
      throw new Error('no signal');
    };
    demo.signal('advance');
    expect(demo.busy()).toBe(false);
  });
});

describe('[F06] the consent a request of a demo needs', () => {
  it('[F06] only a consumed confirmation of this call sends one, once', async () => {
    const world = createWorld();
    const started = await world.started();
    const { demo } = started;
    const consent = consentTo(CALL_A, started.prepare(COFFEE, ONE_COFFEE));
    const wrong = [
      { ...consent, call: CALL_B },
      { ...consent, state: 'reading' as const },
      { ...consent, subject: { kind: 'withdrawal', requestId: 'r' } } as unknown as typeof consent,
    ];
    for (const one of wrong) expect(demo.request.submit(one)).toEqual(refused('notConsented'));
    expect(demo.request.open()).toBeNull();
    const submitted = demo.request.submit(consent);
    expect(submitted.ok).toBe(true);
    expect(demo.request.submit(consent)).toEqual(refused('notConsented'));
    expect(demo.request.latest()).toEqual(demo.request.open());
    expect(demo.draft.current()).toBeNull();

    const open = demo.request.open();
    if (open === null) throw new Error('expected a request');
    expect(await started.withdraw(open)).toMatchObject({ ok: true });
    expect(demo.request.open()).toBeNull();
    expect(started.heard()).toEqual(['QUEUED', 'WITHDRAWN']);
    expect(started.facts().totalPaise).toBe(SAMPLE_PAISE);
  });

  it('[F06] a register that no longer holds the basket takes no request: notLinked', async () => {
    const world = createWorld();
    const started = await world.started();
    const drafted = started.prepare(COFFEE, ONE_COFFEE);
    watched.registers[0]?.close();
    expect(started.demo.request.submit(consentTo(CALL_A, drafted))).toEqual(refused('notLinked'));
  });
});

describe('[F01] the end of a solo demo', () => {
  it('[F01] a muted demo tells its listeners nothing and takes no step, and a withdrawal already given keeps its turn', async () => {
    const world = createWorld();
    const started = await world.started();
    const { draft } = started.prepare(RICE, { kind: 'remove' });
    const request = started.send(COFFEE, ONE_COFFEE);
    const withdrawal = started.withdraw(request);
    const heard = [started.notices.length, started.messages.length];
    started.demo.mute();
    started.demo.mute();
    expect(await withdrawal).toMatchObject({ ok: true, value: { status: 'WITHDRAWN' } });
    expect(
      watched.registers[0]?.requests.openRequest(started.cashier.deps.authority.capability.scope),
    ).toBeNull();
    expect(await started.cashier.act('Ready')).toEqual(APPLIED);
    await expectNoStep(started, draft);
    expect([started.notices.length, started.messages.length]).toEqual(heard);
    expect(started.cashier.signals).toEqual([]);
  });

  it('[F01] a mute inside a notice or a message is the last thing any listener hears', async () => {
    for (const kind of ['notice', 'message'] as const) {
      const world = createWorld();
      const started = await world.started();
      const { demo } = started;
      const later: string[] = [];
      const mute = (): void => {
        demo.mute();
      };
      if (kind === 'notice') demo.query.onNotice(mute);
      else demo.onMessage(mute);
      demo.query.onNotice(() => later.push('notice'));
      demo.onMessage(() => later.push('message'));
      started.send(COFFEE, ONE_COFFEE);
      expect(await started.cashier.act('ApplyRequest')).toEqual(APPLIED);
      await world.settle();
      // The message QUEUED mutes before any notice; a notice of the change comes after QUEUED.
      expect(later).toEqual(kind === 'message' ? [] : ['message']);
    }
  });

  const STATES: readonly (readonly [string, number, (started: StartedDemo) => unknown])[] = [
    ['with the sample', 0, () => undefined],
    ['with a draft', 2, (started) => started.prepare(COFFEE, ONE_COFFEE)],
    ['with a request', 2, (started) => started.send(COFFEE, ONE_COFFEE)],
    [
      'with a discard put off',
      2,
      (started) => {
        const { draft } = started.prepare(COFFEE, ONE_COFFEE);
        started.demo.draft.discard(draft.draftId, 'cancelled');
      },
    ],
    [
      'with a timer of its cashier',
      1,
      ({ cashier }) =>
        cashier.deps.scheduler.schedule(5_000, () => cashier.signals.push('advance')),
    ],
  ];
  const ENDS: readonly (readonly [string, (demo: StartedDemo['demo']) => void])[] = [
    [
      'closed twice',
      (demo) => {
        demo.close();
        demo.close();
      },
    ],
    [
      'muted, then closed',
      (demo) => {
        demo.mute();
        demo.close();
      },
    ],
    [
      'closed, then muted',
      (demo) => {
        demo.close();
        demo.mute();
      },
    ],
  ];

  it.each(
    STATES.flatMap(([state, timers, reach]) =>
      ENDS.map(([how, end]) => ({ state, timers, reach, how, end })),
    ),
  )(
    '[F01] $how $state, it leaves no basket, request, timer or subscription, and nothing has an effect later',
    async ({ timers, reach, end }) => {
      const world = createWorld();
      const started = await world.started();
      const { draft } = started.prepare(RICE, { kind: 'remove' });
      started.demo.draft.discard(draft.draftId, 'cancelled');
      await world.settle();
      reach(started);
      expect(world.scheduler.pendingCount()).toBe(timers);

      end(started.demo);
      const heard = [started.notices.length, started.messages.length];
      const expectOver = (): void => {
        expectNothingLeft(world);
        expect(started.demo.query.view()).toEqual(NOT_LINKED);
        expect([started.demo.request.open(), started.demo.request.latest()]).toEqual([null, null]);
        expect(started.cashier.deps.basket()).toBeNull();
        expect(started.cashier.closes()).toBe(1);
        expect(started.cashier.signals).toEqual([]);
        expect([started.notices.length, started.messages.length]).toEqual(heard);
        expect(started.demo.busy()).toBe(false);
      };
      expectOver();
      await expectNoStep(started, draft);
      // A timer asked for now never fires.
      started.cashier.deps.scheduler
        .schedule(0, () => started.cashier.signals.push('advance'))
        .cancel();
      started.cashier.deps.scheduler.schedule(0, () => started.cashier.signals.push('advance'));
      started.demo.onMessage(() => started.cashier.signals.push('advance'));
      await world.scheduler.advanceByAsync(ONE_DAY_MS);
      expectOver();
      expect(world.capture.lines).toEqual([]);
    },
  );

  it.each(['a message', 'the first notice', 'a later notice', 'a card'])(
    '[F01] closed inside %s, it ends there, with nothing left',
    async (where) => {
      const world = createWorld();
      const started = world.start();
      const { demo, cashier } = started;
      const later: string[] = [];
      let closes = 0;
      const close = (): void => {
        closes += 1;
        demo.close();
      };
      if (where === 'the first notice') demo.query.onNotice(close);
      demo.onMessage(() => {
        if (where === 'a message') close();
      });
      demo.onMessage(() => later.push('message'));
      await turns(ENOUGH_TURNS);
      if (where !== 'the first notice') {
        if (where === 'a later notice') demo.query.onNotice(close);
        if (where === 'a card') cashier.duringCard = close;
        demo.query.onNotice(() => later.push('notice'));
        started.send(COFFEE, ONE_COFFEE);
        if (where === 'a later notice') {
          expect(later.splice(0)).toEqual(['message']);
          await cashier.act('ApplyRequest');
        }
      }
      await world.scheduler.advanceByAsync(ONE_DAY_MS);
      expect(closes).toBe(1);
      expect(later).toEqual([]);
      expect(demo.query.view()).toEqual(NOT_LINKED);
      expect(demo.request.latest()).toBeNull();
      expect(cashier.closes()).toBe(1);
      expectNothingLeft(world);
      expect(world.capture.lines).toEqual([]);
    },
  );

  it('[F01] a withdrawal and an approval under way as it closes change and say nothing', async () => {
    const world = createWorld();
    const started = await world.started();
    const request = started.send(COFFEE, ONE_COFFEE);
    const approval = started.cashier.act('ApplyRequest');
    const withdrawal = started.withdraw(request);
    const heard = started.messages.length;
    started.demo.close();
    expect((await approval).outcome).toBe('rejected');
    expect(await withdrawal).toEqual(refused('unknownBasket'));
    await world.scheduler.advanceByAsync(ONE_DAY_MS);
    expect(started.messages).toHaveLength(heard);
    expectNothingLeft(world);
  });

  it('[F01] a part that fails as it is closed is logged, and the others are closed all the same', async () => {
    const world = createWorld();
    const started = await world.started();
    started.send(COFFEE, ONE_COFFEE);
    started.cashier.deps.scheduler.schedule(5_000, () => undefined);
    watched.closesFail = true;
    started.cashier.duringClose = () => {
      throw new Error('the cashier fails as it closes');
    };
    started.demo.close();
    expectNothingLeft(world);
    expect(started.demo.query.view()).toEqual(NOT_LINKED);
    // The cashier, the query facade and the register.
    expect(world.logged()).toEqual(
      Array<string>(3).fill('A part of a solo demo could not be closed; the others still were.'),
    );
  });

  it('[F01] a timer that cannot be cancelled is logged once, the timers after it are cancelled, and none of them calls anything', async () => {
    const STUCK_MS = 1_000;
    const world = createWorld((scheduler) => ({
      schedule(delayMs, callback) {
        const timer = scheduler.schedule(delayMs, callback);
        if (delayMs !== STUCK_MS) return timer;
        return {
          cancel: () => {
            throw new Error('this timer cannot be cancelled');
          },
        };
      },
    }));
    const started = await world.started();
    const { scheduler } = started.cashier.deps;
    const fired: number[] = [];
    for (const delayMs of [STUCK_MS, 2_000, 3_000]) {
      scheduler.schedule(delayMs, () => fired.push(delayMs));
    }
    expect(world.scheduler.pendingCount()).toBe(3);

    started.demo.close();
    expect(world.scheduler.pendingCount()).toBe(1);
    expect(world.scheduler.nextDeadline()).toBe(world.scheduler.now() + STUCK_MS);
    expect(world.logged()).toEqual([
      'A part of a solo demo could not be closed; the others still were.',
    ]);
    expect(started.cashier.closes()).toBe(1);
    expect(started.demo.query.view()).toEqual(NOT_LINKED);

    await world.scheduler.advanceByAsync(ONE_DAY_MS);
    expect(fired).toEqual([]);
    expectNothingLeft(world);
    expect(world.logged()).toHaveLength(1);
  });
});

describe('[T02] two solo demos at once', () => {
  it.each([
    ['two calls', CALL_B],
    ['the same call handle, started twice', CALL_A],
  ])(
    '[T02] %s: each starts at ₹1,140 and all that one does changes and reaches nothing of the other',
    async (_, other) => {
      const world = createWorld();
      const first = world.start(CALL_A);
      const second = world.start(other);
      await first.sampleOn();
      await second.sampleOn();
      second.send(RICE, { kind: 'discountReview' });
      const before = second.seen();
      const step = async (work: () => unknown): Promise<void> => {
        const seen = first.seen();
        await work();
        await world.settle();
        expect(first.seen()).not.toBe(seen);
        expect(second.seen()).toBe(before);
      };

      await step(() => first.prepare(COFFEE, ONE_COFFEE));
      await step(() => first.send(COFFEE, ONE_COFFEE));
      await step(() => first.cashier.act('CardRendered'));
      await step(() => first.cashier.act('ApplyRequest'));
      expect([first.facts().totalPaise, second.facts().totalPaise]).toEqual([
        ONE_COFFEE_PAISE,
        SAMPLE_PAISE,
      ]);
      await step(() => first.cashier.act('Ready'));
      expect(second.facts().state).toBe('SCANNING');
      first.demo.signal('advance');
      expect([first.cashier.signals, second.cashier.signals]).toEqual([['advance'], []]);
      expect([first.cashier.cards.length, second.cashier.cards.length]).toEqual([4, 1]);

      first.demo.mute();
      first.demo.close();
      expect(second.seen()).toBe(before);
      // The other goes on from where it was.
      expect(await second.cashier.act('ApplyRequest')).toEqual(APPLIED);
      await world.settle();
      expect(second.facts().totalPaise).toBe(SAMPLE_PAISE - 4_000);
      expect(world.capture.lines).toEqual([]);
    },
  );

  it('[T02] they have no register, catalog, capability, timer source or identifier in common', async () => {
    const world = createWorld();
    const first = await world.started(CALL_A);
    const second = await world.started(CALL_B);
    expect(new Set(watched.catalogs).size).toBe(2);
    expect(new Set(watched.registers).size).toBe(2);
    expect(watched.standing).toHaveLength(2);
    expect(first.cashier.deps.authority).not.toBe(second.cashier.deps.authority);
    expect(first.cashier.deps.scheduler).not.toBe(second.cashier.deps.scheduler);
    const idsOf = (started: StartedDemo): string[] => {
      const { draft } = started.prepare(COFFEE, ONE_COFFEE);
      const { requestId } = started.send(COFFEE, ONE_COFFEE);
      const { basketId } = started.cashier.deps.authority.capability.scope;
      const lines = started.facts().lines.map(({ lineId }) => lineId);
      return [basketId, draft.draftId, requestId, ...lines];
    };
    const ids = [...idsOf(first), ...idsOf(second)];
    expect(ids).toHaveLength(14);
    expect(new Set(ids).size).toBe(14);
  });

  it('[T02] one demo finds nothing under the identifiers of the other', async () => {
    const world = createWorld();
    const first = await world.started(CALL_A);
    const second = await world.started(CALL_B);
    const drafted = first.prepare(COFFEE, ONE_COFFEE);
    expect(second.demo.draft.create(first.lineOf(COFFEE), ONE_COFFEE)).toEqual(
      refused('notOnBill'),
    );
    expect(second.demo.draft.targetVersion(drafted.draft.draftId)).toBeNull();
    expect(second.demo.request.submit(consentTo(CALL_B, drafted))).toEqual(
      refused('draftNotFound'),
    );
    const request = first.send(COFFEE, ONE_COFFEE);
    expect(await second.withdraw(request)).toEqual(refused('notFound'));
    const { authority } = first.cashier.deps;
    expect(
      await second.cashier.deps.authority.act(authority.capability, {
        type: 'Ready',
        generation: authority.capability.scope.generation,
      }),
    ).toEqual({ outcome: 'rejected', reason: 'notAllowed' });
    expect(first.demo.request.open()).toEqual(request);
  });

  it('[T02] closing one leaves the timers of the other, and its deadlines still come', async () => {
    const world = createWorld();
    const first = await world.started(CALL_A);
    const second = await world.started(CALL_B);
    for (const started of [first, second]) started.send(COFFEE, ONE_COFFEE);
    const pending = world.scheduler.pendingCount();
    first.demo.close();
    expect(world.scheduler.pendingCount()).toBe(pending / 2);
    await world.scheduler.advanceByAsync(ONE_DAY_MS);
    expect(first.heard()).toEqual(['QUEUED']);
    expect(second.heard()).toEqual(['QUEUED', 'receiptOutstanding', 'EXPIRED']);
    expect(second.facts().totalPaise).toBe(SAMPLE_PAISE);
  });

  it('[T02] a demo whose sample is refused closes alone', async () => {
    const world = createWorld();
    const first = await world.started(CALL_A);
    watched.sample = () => Promise.resolve({ outcome: 'rejected', reason: 'notAllowed' });
    const second = world.start(CALL_B);
    await turns(ENOUGH_TURNS);
    expect(second.demo.query.view()).toEqual(NOT_LINKED);
    expect(first.facts().totalPaise).toBe(SAMPLE_PAISE);
    expect(first.send(COFFEE, ONE_COFFEE).status).toBe('QUEUED');
  });
});
