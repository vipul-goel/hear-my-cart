import { LaneLabelSchema, type RequestKind } from '@hear-my-cart/contracts';
import { afterEach, describe, expect, it } from 'vitest';

import {
  TEST_SEAM_BODY_LIMIT,
  TEST_SEAM_REQUESTS_PATH,
  TEST_SEAM_ROUTES,
  testSeamUrl,
} from './index.js';
import {
  act,
  cardsIn,
  closeApps,
  createRequest,
  createdOf,
  everyRoute,
  faultsOf,
  laneWithSample,
  lineOf,
  postRequest,
  scopeOf,
  sendRaw,
  startApp,
  statusesOf,
} from './test-support.js';

afterEach(closeApps);

const BAD_REQUEST = '{"error":"Bad Request"}';
const NOT_FOUND = '{"error":"Not Found"}';

interface Case {
  readonly name: string;
  readonly sku: string;
  readonly proposal: object;
  readonly kind: RequestKind;
  readonly proposedQuantity: number | null;
}

/** One request of each kind, each on a line of the sample basket that allows it. */
const CASES: readonly Case[] = [
  {
    name: 'a quantity change',
    sku: 'COF-I',
    proposal: { kind: 'setQuantity', quantity: 1 },
    kind: 'setQuantity',
    proposedQuantity: 1,
  },
  {
    name: 'a removal',
    sku: 'BRD',
    proposal: { kind: 'remove' },
    kind: 'remove',
    proposedQuantity: 0,
  },
  {
    name: 'a price review',
    sku: 'TEA',
    proposal: { kind: 'priceReview' },
    kind: 'priceReview',
    proposedQuantity: null,
  },
  {
    name: 'a discount review',
    sku: 'RIC',
    proposal: { kind: 'discountReview' },
    kind: 'discountReview',
    proposedQuantity: null,
  },
];

const BY_TARGET = CASES.flatMap((entry) => [
  { ...entry, by: 'SKU' as const },
  { ...entry, by: 'line ID' as const },
]);

describe('[T07] creating a confirmed request through the seam', () => {
  it.each(BY_TARGET)(
    '[T07] $name named by $by is QUEUED, is the open request of the current generation, and its new card reaches the lane',
    async ({ sku, proposal, kind, proposedQuantity, by }) => {
      const world = await startApp();
      const lane = await laneWithSample(world, 'Lane A');
      const at = scopeOf(world, lane.label);
      const line = lineOf(world, lane.label, sku);
      const from = lane.messages.length;

      const response = await postRequest(
        world,
        lane.label,
        by === 'SKU' ? { sku, proposal } : { lineId: line.lineId, proposal },
      );

      const created = createdOf(response);
      expect(created).toEqual({
        requestId: created.requestId,
        generation: at.generation,
        requestVersion: 1,
        status: 'QUEUED',
      });
      expect(world.services.requests.openRequest(at)).toMatchObject({
        requestId: created.requestId,
        version: 1,
        status: 'QUEUED',
        kind,
        lineId: line.lineId,
        proposedQuantity,
        decision: null,
      });
      const cards = cardsIn(lane.messages.slice(from));
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({
        delivery: 'new',
        card: {
          requestId: created.requestId,
          generation: at.generation,
          requestVersion: 1,
          status: 'QUEUED',
          kind,
          lineId: line.lineId,
        },
      });
      expect(world.services.requests.openCards(lane.label)).toEqual([cards[0]?.card]);
      expect(statusesOf(lane.messages, created.requestId)).toEqual(['QUEUED']);
    },
  );
});

describe('[T07] requests the seam refuses', () => {
  it('[T07] a lane that is not open gets 404 from every route, and nothing is created or set for its label', async () => {
    const world = await startApp();
    await laneWithSample(world, 'Lane A');
    const closed = await laneWithSample(world, 'Lane C');
    world.services.closeLane(closed.label);

    for (const label of ['Lane Nowhere', closed.label]) {
      for (const response of await everyRoute(world, label)) {
        expect(response.statusCode).toBe(404);
        expect(response.body).toBe(NOT_FOUND);
      }
    }

    // A lane that draws either label now starts with no fault and no request.
    for (const name of ['Lane Nowhere', 'Lane C']) {
      const later = await laneWithSample(world, name);
      expect(faultsOf(world).commitFault(later.label)).toEqual({ kind: 'none' });
      expect(faultsOf(world).receiptFault(later.label)).toEqual({ kind: 'none' });
      expect(world.services.requests.openRequest(scopeOf(world, later.label))).toBeNull();
    }
  });

  it('[T07] a label no lane can have gets 400 or 404 from every route', async () => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane A');
    const from = lane.messages.length;
    const timers = world.scheduler.pendingCount();

    for (const label of ['Lane_A', '-Lane A', ' Lane A', 'L'.repeat(33), 'Lane/A', 'Lane Aé', '']) {
      expect(LaneLabelSchema.safeParse(label).success).toBe(false);
      for (const response of await everyRoute(world, label)) {
        expect([400, 404]).toContain(response.statusCode);
        expect([BAD_REQUEST, NOT_FOUND]).toContain(response.body);
      }
    }
    // A broken percent-encoding in the label.
    for (const { method, path } of TEST_SEAM_ROUTES) {
      const response = await world.app.fastify.inject({
        method,
        url: path.replace(':lane', 'Lane%zzA'),
      });
      expect([400, 404]).toContain(response.statusCode);
      expect([BAD_REQUEST, NOT_FOUND]).toContain(response.body);
    }

    expect(world.services.requests.openRequest(scopeOf(world, lane.label))).toBeNull();
    expect(lane.messages.slice(from)).toEqual([]);
    expect(world.scheduler.pendingCount()).toBe(timers);
  });

  it('[T07] a second request while one is open is refused requestOpen, and the first stays as it was', async () => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane A');
    const at = scopeOf(world, lane.label);
    const first = await createRequest(world, lane.label, 'COF-I', {
      kind: 'setQuantity',
      quantity: 1,
    });
    const from = lane.messages.length;
    // A draft holds its expiry timer: a refusal that left one behind would leave a timer.
    const timers = world.scheduler.pendingCount();

    for (const body of [
      { sku: 'BRD', proposal: { kind: 'remove' } },
      { lineId: lineOf(world, lane.label, 'TEA').lineId, proposal: { kind: 'priceReview' } },
    ]) {
      const response = await postRequest(world, lane.label, body);
      expect(response.statusCode).toBe(409);
      expect(response.body).toBe('{"error":"requestOpen"}');
    }

    expect(world.services.requests.openRequest(at)).toMatchObject({
      requestId: first.requestId,
      version: 1,
      status: 'QUEUED',
    });
    expect(lane.messages.slice(from)).toEqual([]);
    expect(world.scheduler.pendingCount()).toBe(timers);
  });

  it('[T07] a SKU with no active line is refused lineNotFound, and any other refusal of the request service is passed on', async () => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane A');
    const at = scopeOf(world, lane.label);
    const bread = lineOf(world, lane.label, 'BRD');
    expect(
      await act(world, lane.label, {
        type: 'SetQuantity',
        generation: at.generation,
        lineId: bread.lineId,
        expectedLineVersion: bread.version,
        absoluteQuantity: 0,
      }),
    ).toEqual({ outcome: 'applied' });
    const coffee = lineOf(world, lane.label, 'COF-I');
    const from = lane.messages.length;
    const timers = world.scheduler.pendingCount();

    const refusals: readonly (readonly [object, string])[] = [
      // The bread line was removed: it has no active line.
      [{ sku: 'BRD', proposal: { kind: 'priceReview' } }, 'lineNotFound'],
      // In the catalog, never scanned.
      [{ sku: 'COF-F', proposal: { kind: 'priceReview' } }, 'lineNotFound'],
      // Not in the catalog.
      [{ sku: 'NOPE', proposal: { kind: 'priceReview' } }, 'lineNotFound'],
      [{ lineId: 'line-nowhere', proposal: { kind: 'priceReview' } }, 'lineNotFound'],
      [{ lineId: bread.lineId, proposal: { kind: 'priceReview' } }, 'lineNotActive'],
      [{ sku: 'COF-I', proposal: { kind: 'setQuantity', quantity: coffee.quantity } }, 'noChange'],
    ];
    for (const [body, refusal] of refusals) {
      const response = await postRequest(world, lane.label, body);
      expect(response.statusCode).toBe(409);
      expect(response.body).toBe(JSON.stringify({ error: refusal }));
    }
    expect(world.services.requests.openRequest(at)).toBeNull();
    expect(lane.messages.slice(from)).toEqual([]);
    expect(world.scheduler.pendingCount()).toBe(timers);

    // End closes the basket: the request service refuses a request on it.
    expect(
      await act(world, lane.label, { type: 'End', generation: at.generation, state: 'SCANNING' }),
    ).toEqual({ outcome: 'applied' });
    const closedBasket = await postRequest(world, lane.label, {
      sku: 'COF-I',
      proposal: { kind: 'remove' },
    });
    expect(closedBasket.statusCode).toBe(409);
    expect(closedBasket.body).toBe('{"error":"basketClosed"}');
    expect(world.services.requests.openRequest(at)).toBeNull();
  });

  it('[T07] a body the route does not take is refused 400 (413 over the limit), echoes nothing, and leaves no draft or request', async () => {
    const world = await startApp();
    const lane = await laneWithSample(world, 'Lane A');
    const at = scopeOf(world, lane.label);
    const coffee = lineOf(world, lane.label, 'COF-I');
    const from = lane.messages.length;
    const timers = world.scheduler.pendingCount();
    const remove = { kind: 'remove' };
    const setTo = (quantity: unknown) => ({ kind: 'setQuantity', quantity });

    const invalid: readonly object[] = [
      { sku: 'COF-I', proposal: remove, note: 'quietmarker' },
      { sku: 'COF-I', proposal: { kind: 'remove', quantity: 0 } },
      { sku: 'COF-I', lineId: coffee.lineId, proposal: remove },
      { proposal: remove },
      { sku: 'COF-I' },
      { sku: 'COF-I', proposal: setTo(100) },
      { sku: 'COF-I', proposal: setTo(-1) },
      { sku: 'COF-I', proposal: setTo(1.5) },
      { sku: 'COF-I', proposal: setTo('1') },
      { sku: 'COF-I', proposal: setTo(null) },
      { sku: 'COF-I', proposal: { kind: 'setQuantity' } },
      { sku: 'COF-I', proposal: { kind: 'approve' } },
      { sku: 'COF-I', proposal: 'remove' },
      { sku: 'COF I', proposal: remove },
      { lineId: 'line id', proposal: remove },
      [{ sku: 'COF-I', proposal: remove }],
    ];
    for (const body of invalid) {
      const response = await postRequest(world, lane.label, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.body).toBe(BAD_REQUEST);
    }

    const raw: readonly (readonly [string, string])[] = [
      ['{"sku":"COF-I","proposal":', 'application/json'],
      ['', 'application/json'],
      ['"COF-I"', 'application/json'],
      ['null', 'application/json'],
      ['sku=COF-I&proposal=remove', 'text/plain'],
    ];
    for (const [payload, contentType] of raw) {
      const response = await sendRaw(
        world,
        'POST',
        TEST_SEAM_REQUESTS_PATH,
        lane.label,
        payload,
        contentType,
      );
      expect(response.statusCode, payload).toBe(400);
      expect(response.body).toBe(BAD_REQUEST);
    }
    const bodiless = await world.app.fastify.inject({
      method: 'POST',
      url: testSeamUrl(TEST_SEAM_REQUESTS_PATH, lane.label),
    });
    expect(bodiless.statusCode).toBe(400);
    expect(bodiless.body).toBe(BAD_REQUEST);
    // A body over the seam's limit is not read at all.
    const oversized = await postRequest(world, lane.label, {
      sku: 'COF-I',
      proposal: remove,
      padding: 'x'.repeat(TEST_SEAM_BODY_LIMIT),
    });
    expect(oversized.statusCode).toBe(413);
    expect(oversized.body).not.toMatch(/COF-I|padding|xxxx/);

    expect(world.services.requests.openRequest(at)).toBeNull();
    expect(lane.messages.slice(from)).toEqual([]);
    expect(world.scheduler.pendingCount()).toBe(timers);
    // The request route leaves the fault switch alone.
    expect(faultsOf(world).commitFault(lane.label)).toEqual({ kind: 'none' });
    expect(faultsOf(world).receiptFault(lane.label)).toEqual({ kind: 'none' });
  });
});
