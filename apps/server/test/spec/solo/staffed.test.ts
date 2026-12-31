/*
 * The simulated cashier exists only in a solo demo: none can be made for a staffed basket, and one
 * that runs beside a staffed lane cannot act there, nor do more on its own basket than it may
 * (docs/FEATURES.md, F01 and F06; T02 in docs/TEST_PLAN.md).
 */
import type { CommandResult, Line, Request, Sku } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { CashierAction, CashierCapability } from '../../../src/services/ports.js';
import { loadCatalog } from '../../../src/services/register-services.js';
import { grantSoloAuthority } from '../../../src/solo/authority.js';
import type { SoloAction } from '../../../src/solo/index.js';
import { openSoloRegister } from '../../../src/solo/register.js';
import {
  APPLIED,
  BREAD,
  CALL_A,
  CALL_B,
  CALL_C,
  COFFEE,
  DONE,
  NOT_ALLOWED,
  ONE_COFFEE,
  ONE_COFFEE_PAISE,
  RICE,
  SAMPLE_PAISE,
  TEA,
  createSoloWorld,
  createStaffedRegister,
  onCard,
  refusedAs,
} from './demo.js';

type OfferId = Extract<CashierAction, { type: 'AcceptPair' }>['offerId'];

describe('[T02] a simulated cashier for a staffed basket', () => {
  it('[T02] cannot be made: for no lane, before and after the sample is on it, or with a request waiting', async () => {
    const world = createSoloWorld();
    const { services, openLane } = createStaffedRegister(world);
    const lanes = [openLane(1000), openLane(1001)];
    const expectNone = (): void => {
      for (const { lane, seen } of lanes) {
        const before = seen();
        expect(() => grantSoloAuthority(services, lane)).toThrow(
          'Only the basket of a solo demo can have a simulated cashier.',
        );
        expect(seen()).toEqual(before);
      }
    };
    expectNone();
    for (const lane of lanes) await lane.loadSample();
    expect(lanes.map((lane) => lane.total())).toEqual([SAMPLE_PAISE, SAMPLE_PAISE]);
    expectNone();
    for (const lane of lanes) lane.send(COFFEE, ONE_COFFEE);
    expectNone();

    // The register of a solo demo gets one, for its own basket.
    const solo = openSoloRegister({ ...world.deps, catalog: loadCatalog(), call: CALL_A });
    expect(solo.authority.capability).toEqual({ kind: 'solo', scope: solo.scope });
  });
});

/** A scan of an item that is on the simulated cashier's list. */
const scanTea = (generation: number) => ({ type: 'Scan', generation, sku: TEA }) as const;

/** A running demo beside a staffed lane with a request on its coffee that waits for its cashier. */
async function besideStaffedLane() {
  const world = createSoloWorld();
  const { services, openLane } = createStaffedRegister(world);
  const lane = openLane(1000);
  await lane.loadSample();
  const waiting = lane.send(COFFEE, ONE_COFFEE);
  const demo = await world.open();
  return { world, services, openLane, lane, waiting, demo };
}

describe('[T02] a simulated cashier beside a staffed lane', () => {
  it('[T02] 9 and 8 in the demo leave the lane’s basket, request, cards and events exactly as they were', async () => {
    const { world, lane, waiting, demo } = await besideStaffedLane();
    const before = lane.seen();

    // With nothing waiting in the demo, 9 does not find the request that waits on the lane.
    expect(demo.nine()).toEqual(refusedAs('nothingWaiting'));
    await world.settle();
    expect(lane.seen()).toEqual(before);

    demo.send(COFFEE, ONE_COFFEE);
    await world.receive();
    expect(demo.nine()).toEqual(DONE);
    await world.settle();
    expect(demo.total()).toBe(ONE_COFFEE_PAISE);
    expect(lane.seen()).toEqual(before);

    expect(demo.eight()).toEqual(DONE);
    await world.settle();
    expect(demo.bill().state).toBe('READY');
    expect(lane.seen()).toEqual(before);
    expect(lane.total()).toBe(SAMPLE_PAISE);

    // The lane's own cashier decides the request, and that is seen.
    expect(await lane.act(onCard('ApplyRequest', waiting))).toEqual(APPLIED);
    await world.settle();
    expect(lane.seen()).not.toEqual(before);
    expect(lane.total()).toBe(ONE_COFFEE_PAISE);
  });

  it('[T02] the demo’s capability is refused by the staffed register, by another demo, and as a copy', async () => {
    const { world, services, openLane, lane, waiting, demo } = await besideStaffedLane();
    // A lane with no request open, so that its checkout can be marked ready.
    const free = openLane(1001);
    await free.loadSample();
    const other = await world.open(CALL_B);
    for (const each of [demo, other]) each.send(COFFEE, ONE_COFFEE);
    await world.receive();
    const { authority } = demo.backstage;
    const { capability } = authority;
    const asLane = capability as unknown as CashierCapability;
    const seen = () => [lane.seen(), free.seen(), demo.seen(), other.seen()];
    const before = seen();
    const own = onCard('ApplyRequest', demo.open());
    const theirs = onCard('ApplyRequest', other.open());

    const attempts: readonly (readonly [string, () => Promise<CommandResult>])[] = [
      [
        'the lane’s request, at the staffed register',
        () => services.cashier.act(asLane, onCard('ApplyRequest', waiting)),
      ],
      [
        'the checkout of the lane with no request, at the staffed register',
        () => services.cashier.act(asLane, { type: 'Ready', generation: free.generation }),
      ],
      [
        'the lane’s request, through the demo’s own authority',
        () => authority.act(capability, onCard('ApplyRequest', waiting)),
      ],
      [
        'another demo’s request, through that demo’s authority',
        () => other.backstage.authority.act(capability, theirs),
      ],
      ['another demo’s request, through its own', () => authority.act(capability, theirs)],
      ['a copy of it', () => authority.act({ ...capability }, own)],
      ['a deep copy of it', () => authority.act(structuredClone(capability), own)],
      [
        'a scan on the lane with no request, at the staffed register',
        () => services.cashier.act(asLane, scanTea(free.generation)),
      ],
      [
        'a scan on another demo, through that demo’s authority',
        () => other.backstage.authority.act(capability, scanTea(theirs.generation)),
      ],
      ['a scan with a copy of it', () => authority.act({ ...capability }, scanTea(own.generation))],
    ];
    for (const [name, attempt] of attempts) {
      expect((await attempt()).outcome, name).toBe('rejected');
      await world.settle();
      expect(seen(), name).toEqual(before);
    }

    // Nothing else was wrong with the attempts: the rightful holder of each is taken.
    expect(await authority.act(capability, own)).toEqual(APPLIED);
    expect(
      await other.backstage.authority.act(other.backstage.authority.capability, theirs),
    ).toEqual(APPLIED);
    expect(await lane.act(onCard('ApplyRequest', waiting))).toEqual(APPLIED);
    expect(await free.act({ type: 'Ready', generation: free.generation })).toEqual(APPLIED);
    await world.settle();
    expect(services.store.current(free.lane)?.basket.state).toBe('READY');
    expect([lane.total(), demo.total(), other.total()]).toEqual([
      ONE_COFFEE_PAISE,
      ONE_COFFEE_PAISE,
      ONE_COFFEE_PAISE,
    ]);
    for (const { backstage } of [demo, other]) {
      const scan = scanTea(own.generation);
      expect(await backstage.authority.act(backstage.authority.capability, scan)).toEqual(APPLIED);
    }
    await world.settle();
    expect([lane.total(), demo.total(), other.total()]).toEqual([
      ONE_COFFEE_PAISE,
      ONE_COFFEE_PAISE + 16_000,
      ONE_COFFEE_PAISE + 16_000,
    ]);
  });
});

/** The basket an action is for, as the action needs it. */
interface Target {
  readonly generation: number;
  readonly line: (sku: Sku) => Line;
  readonly request: Request;
  readonly offerId: OfferId;
}

/**
 * What a cashier may do and the simulated one may not, on a basket with the sample and a request. It
 * scans the items of its own list and no other: filter coffee is not one of them.
 */
const NOT_FOR_IT: readonly (readonly [string, (target: Target) => CashierAction])[] =
  [
    ['Decline', ({ request }) => onCard('Decline', request)],
    ['Discuss', ({ request }) => onCard('Discuss', request)],
    ['End', ({ generation }) => ({ type: 'End', generation, state: 'SCANNING' })],
    ['Reset', ({ generation }) => ({ type: 'Reset', generation })],
    [
      'SetQuantity',
      ({ generation, line }) => ({
        type: 'SetQuantity',
        generation,
        lineId: line(TEA).lineId,
        expectedLineVersion: line(TEA).version,
        absoluteQuantity: 2,
      }),
    ],
    [
      'Scan of an item that is not on its list',
      ({ generation }) => ({ type: 'Scan', generation, sku: 'COF-F' }),
    ],
    [
      'ApplyRiceOffer',
      ({ generation, line }) => ({
        type: 'ApplyRiceOffer',
        generation,
        lineId: line(RICE).lineId,
        expectedLineVersion: line(RICE).version,
      }),
    ],
    ['IssueCode', ({ generation }) => ({ type: 'IssueCode', generation })],
    ['AcceptPair', ({ generation, offerId }) => ({ type: 'AcceptPair', generation, offerId })],
  ];

describe('[T02] what the simulated cashier may not do on its own basket', () => {
  it.each(NOT_FOR_IT)(
    '[T02] %s is refused and changes nothing in the demo, though a staffed lane takes it from its cashier',
    async (type, make) => {
      const { world, services, lane, waiting, demo } = await besideStaffedLane();
      // The pending caller of the lane, for the one action that needs one.
      let offerId = 'offer-1' as OfferId;
      if (type === 'AcceptPair') {
        expect(await lane.act({ type: 'IssueCode', generation: lane.generation })).toEqual(APPLIED);
        const code = services.pairing.laneView(lane.lane)?.state.code ?? '';
        expect(services.pairing.enterCode(CALL_C, code, null).ok).toBe(true);
        expect(services.pairing.shopperConfirm(CALL_C).ok).toBe(true);
        offerId = services.pairing.laneView(lane.lane)?.offer?.offerId ?? offerId;
      }
      demo.send(COFFEE, ONE_COFFEE);
      await world.receive();

      const { authority } = demo.backstage;
      const request = demo.open();
      const before = demo.seen();
      const action = make({
        generation: request.generation,
        line: (sku) => {
          const found = demo.backstage.basket()?.basket.lines.find((entry) => entry.sku === sku);
          if (found === undefined) throw new Error(`expected ${sku} on the demo's bill`);
          return found;
        },
        request,
        offerId,
      });
      expect(await authority.act(authority.capability, action as unknown as SoloAction)).toEqual(
        NOT_ALLOWED,
      );
      await world.settle();
      expect(demo.seen()).toEqual(before);
      // An action it may take, asked in the same way, is seen.
      expect(await authority.act(authority.capability, onCard('ApplyRequest', request))).toEqual(
        APPLIED,
      );
      await world.settle();
      expect(demo.seen()).not.toEqual(before);

      const atLane = lane.seen();
      const { generation, line } = lane;
      expect(await lane.act(make({ generation, line, request: waiting, offerId }))).toEqual(
        APPLIED,
      );
      await world.settle();
      expect(lane.seen()).not.toEqual(atLane);
    },
  );

  it('[T02] LoadSample is refused too, on a solo basket that is still empty: its cashier scans the items one by one', async () => {
    const world = createSoloWorld();
    const solo = openSoloRegister({ ...world.deps, catalog: loadCatalog(), call: CALL_A });
    const { authority, scope } = solo;
    const before = structuredClone(solo.snapshot());
    const action = { type: 'LoadSample', generation: scope.generation };
    expect(await authority.act(authority.capability, action as unknown as SoloAction)).toEqual(
      NOT_ALLOWED,
    );
    await world.settle();
    expect(solo.snapshot()).toEqual(before);
    for (const sku of [COFFEE, RICE, COFFEE, BREAD, TEA]) {
      const scan = { type: 'Scan', generation: scope.generation, sku } as const;
      expect(await authority.act(authority.capability, scan)).toEqual(APPLIED);
    }
    expect(solo.snapshot()?.basket.totalPaise).toBe(SAMPLE_PAISE);
  });
});
