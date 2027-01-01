import { LINE_TOPICS, REQUEST_TOPICS, type RequestId } from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { afterEach, describe, expect, it } from 'vitest';

import {
  act,
  advance,
  cardsIn,
  closeApps,
  createdOf,
  decide,
  laneWithSample,
  lineOf,
  postRequest,
  requestNow,
  scopeOf,
  startApp,
  statusesOf,
  type WatchedLane,
  type World,
} from './test-support.js';

/*
 * The request route of the test seam for the two kinds of request that change no line: an addition
 * of an item of the store, and a topic for the cashier. What the route does for every kind, and for
 * a label or a caller it does not take, is in requests.test.ts.
 */

afterEach(closeApps);

const BAD_REQUEST = '{"error":"Bad Request"}';
/** An item of the catalog that the sample bill does not hold. */
const ITEM = 'COF-F';
const addition = (sku: string, quantity: unknown = 1) => ({
  sku,
  proposal: { kind: 'addItem', quantity },
});
const alone = (topic: string) => ({ proposal: { kind: 'topic', topic } });

async function start(): Promise<{ readonly world: World; readonly lane: WatchedLane }> {
  const world = await startApp();
  return { world, lane: await laneWithSample(world, 'Lane A') };
}

/** Posts a body that is taken, and gives the request it made with the one new card of it. */
async function create({ world, lane }: Awaited<ReturnType<typeof start>>, body: object) {
  const from = lane.messages.length;
  const created = createdOf(await postRequest(world, lane.label, body));
  expect(created).toEqual({
    requestId: created.requestId,
    generation: scopeOf(world, lane.label).generation,
    requestVersion: 1,
    status: 'QUEUED',
  });
  const cards = cardsIn(lane.messages.slice(from));
  expect(cards).toHaveLength(1);
  expect(cards[0]?.delivery).toBe('new');
  return { request: requestNow(world, lane.label, created.requestId), card: cards[0]?.card };
}

const decline = (world: World, lane: WatchedLane, requestId: RequestId, requestVersion: number) =>
  act(world, lane.label, {
    type: 'Decline',
    generation: scopeOf(world, lane.label).generation,
    requestId,
    requestVersion,
  });

describe('[T07] creating an addition through the seam', () => {
  it.each([1, 99])(
    '[T07] of %i, named by its SKU, is QUEUED with its card, and its approval puts that many on the bill',
    async (quantity) => {
      const at = await start();
      const { world, lane } = at;
      const { request, card } = await create(at, addition(ITEM, quantity));
      expect(request).toMatchObject({
        kind: 'addItem',
        sku: ITEM,
        variant: STANDARD_VARIANT,
        quantity,
        status: 'QUEUED',
      });
      expect(card).toMatchObject({
        kind: 'addItem',
        itemName: 'Filter coffee',
        requestedQuantity: quantity,
      });
      expect(await decide(world, lane.label, 'CardRendered', request.requestId)).toEqual({
        outcome: 'applied',
      });
      expect(await decide(world, lane.label, 'ApplyRequest', request.requestId)).toEqual({
        outcome: 'applied',
      });
      await advance(world, 0);
      expect(lineOf(world, lane.label, ITEM).quantity).toBe(quantity);
      expect(statusesOf(lane.messages, request.requestId)).toEqual([
        'QUEUED',
        'DELIVERED',
        'APPROVED_PENDING',
        'VERIFIED',
      ]);
    },
  );
});

describe('[T07] creating a topic through the seam', () => {
  it('[T07] each of the nine alone, with nothing beside it, is QUEUED with a card that names no line', async () => {
    const at = await start();
    const { world, lane } = at;
    for (const topic of REQUEST_TOPICS) {
      const { request, card } = await create(at, alone(topic));
      expect(request).toMatchObject({ kind: 'topic', topic, status: 'QUEUED' });
      expect(request).not.toHaveProperty('lineId');
      expect(card).toMatchObject({ kind: 'topic', topic });
      expect(card).not.toHaveProperty('itemName');
      expect(await decline(world, lane, request.requestId, 1)).toEqual({ outcome: 'applied' });
    }
  });

  it.each(LINE_TOPICS.flatMap((topic) => [['SKU', topic] as const, ['line ID', topic] as const]))(
    '[T07] named by the %s of a line, %s is QUEUED, and its card names the item',
    async (by, topic) => {
      const at = await start();
      const { lineId } = lineOf(at.world, at.lane.label, 'TEA');
      const proposal = { kind: 'topic', topic };
      const { request, card } = await create(
        at,
        by === 'SKU' ? { sku: 'TEA', proposal } : { lineId, proposal },
      );
      expect(request).toMatchObject({ kind: 'topic', topic, lineId, status: 'QUEUED' });
      expect(card).toMatchObject({ kind: 'topic', topic, lineId, itemName: 'Tea' });
    },
  );
});

describe('[T07] additions and topics the seam refuses', () => {
  it('[T07] an item on the bill, an unknown item, and a line that is not there are refused 409 with the reason, and create nothing', async () => {
    const { world, lane } = await start();
    const bread = lineOf(world, lane.label, 'BRD');
    expect(
      await act(world, lane.label, {
        type: 'SetQuantity',
        generation: scopeOf(world, lane.label).generation,
        lineId: bread.lineId,
        expectedLineVersion: bread.version,
        absoluteQuantity: 0,
      }),
    ).toEqual({ outcome: 'applied' });
    const from = lane.messages.length;
    const timers = world.scheduler.pendingCount();
    const question = { kind: 'topic', topic: 'itemQuestion' };
    const refusals: readonly (readonly [object, string])[] = [
      [addition('TEA'), 'itemOnBill'],
      [addition('NOPE'), 'unknownItem'],
      [{ sku: ITEM, proposal: question }, 'lineNotFound'],
      [{ sku: 'BRD', proposal: question }, 'lineNotFound'],
      [{ lineId: 'line-nowhere', proposal: question }, 'lineNotFound'],
      [{ lineId: bread.lineId, proposal: question }, 'lineNotActive'],
    ];
    for (const [body, refusal] of refusals) {
      const response = await postRequest(world, lane.label, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(409);
      expect(response.body).toBe(JSON.stringify({ error: refusal }));
    }
    expect(world.services.requests.openRequest(scopeOf(world, lane.label))).toBeNull();
    expect(lane.messages.slice(from)).toEqual([]);
    expect(world.scheduler.pendingCount()).toBe(timers);
  });

  it('[T07] a body the route does not take is refused 400, echoes nothing and creates nothing', async () => {
    const { world, lane } = await start();
    const { lineId } = lineOf(world, lane.label, 'TEA');
    const from = lane.messages.length;
    const timers = world.scheduler.pendingCount();
    const withLine = REQUEST_TOPICS.filter(
      (topic) => !(LINE_TOPICS as readonly string[]).includes(topic),
    ).flatMap((topic) => [
      { sku: 'TEA', proposal: { kind: 'topic', topic } },
      { lineId, proposal: { kind: 'topic', topic } },
    ]);
    // Seven topics are never about a line.
    expect(withLine).toHaveLength(14);
    const invalid: readonly object[] = [
      ...withLine,
      ...[0, 100, -1, 1.5, '1', null].map((quantity) => addition(ITEM, quantity)),
      { sku: ITEM, proposal: { kind: 'addItem' } },
      { proposal: { kind: 'addItem', quantity: 1 } },
      { lineId, proposal: { kind: 'addItem', quantity: 1 } },
      { ...addition(ITEM), lineId },
      { ...addition(ITEM), variant: STANDARD_VARIANT },
      { ...addition(ITEM), note: 'quietmarker' },
      { sku: ITEM, proposal: { kind: 'addItem', quantity: 1, unitPricePaise: 1 } },
      alone('quietmarker'),
      { proposal: { kind: 'topic' } },
      { proposal: { kind: 'topic', topic: 'bag', words: 'quietmarker' } },
      { ...alone('bag'), note: 'quietmarker' },
      { sku: 'TEA', lineId, proposal: { kind: 'topic', topic: 'itemQuestion' } },
    ];
    for (const body of invalid) {
      const response = await postRequest(world, lane.label, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
      expect(response.body).toBe(BAD_REQUEST);
    }
    expect(world.services.requests.openRequest(scopeOf(world, lane.label))).toBeNull();
    expect(lane.messages.slice(from)).toEqual([]);
    expect(world.scheduler.pendingCount()).toBe(timers);
    expect(world.capture.lines.join('')).not.toContain('quietmarker');
  });

  it('[T07] while an addition or a topic is open, a second request of any kind is refused requestOpen', async () => {
    for (const first of [addition(ITEM), alone('wait')]) {
      const at = await start();
      const { world, lane } = at;
      const { request } = await create(at, first);
      for (const body of [
        addition(ITEM),
        alone('bag'),
        { sku: 'TEA', proposal: { kind: 'remove' } },
      ]) {
        const response = await postRequest(world, lane.label, body);
        expect(response.statusCode).toBe(409);
        expect(response.body).toBe('{"error":"requestOpen"}');
      }
      expect(requestNow(world, lane.label, request.requestId)).toEqual(request);
    }
  });
});
