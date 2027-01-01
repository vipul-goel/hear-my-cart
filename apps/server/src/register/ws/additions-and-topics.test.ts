import { afterEach, describe, expect, it } from 'vitest';

import {
  basketOf,
  connect,
  connectLane,
  finish,
  lineOf,
  openLane,
  seamRequest,
  startWorld,
  until,
  type SocketClient,
} from './test-support.js';

/*
 * The cards of an addition and of a topic on the register socket of the whole app. `finish` checks
 * after each test that every frame passed the protocol's schema and that no log line holds an ID, a
 * lane or a run of digits.
 */

afterEach(finish);

const APPLIED = { outcome: 'applied' };
const NOT_ALLOWED = { outcome: 'rejected', reason: 'notAllowed' };

/** A lane with the sample loaded, and its socket. */
async function laneWithSample() {
  const world = await startWorld();
  const lane = await openLane(world);
  const client = await connectLane(world, lane);
  expect(await client.run({ type: 'LoadSample', generation: 1 })).toEqual(APPLIED);
  return { world, lane, client };
}

const firstCard = (client: SocketClient) =>
  until(() => {
    const [frame] = client.ofType('Card');
    if (frame === undefined) throw new Error('no card yet');
    return frame.card;
  });

/** The card's last update, once it shows this status. */
const updated = (client: SocketClient, status: string) =>
  until(() => {
    const card = client.ofType('CardUpdate').at(-1)?.card;
    if (card?.status !== status) throw new Error(`no ${status} card yet`);
    return card;
  });

describe('[T07] the card of an addition on the register socket', () => {
  it('[T07] the socket gets it as it is, the cashier approves it, and a delta brings the new line', async () => {
    const { world, lane, client } = await laneWithSample();
    const created = await seamRequest(world, lane.lane, {
      sku: 'COF-F',
      proposal: { kind: 'addItem', quantity: 3 },
    });
    const card = await firstCard(client);
    expect(card).toEqual({
      kind: 'addItem',
      requestId: created.requestId,
      generation: 1,
      requestVersion: 1,
      itemName: 'Filter coffee',
      size: '200 g',
      unitPricePaise: 26_000,
      requestedQuantity: 3,
      status: 'QUEUED',
      origin: null,
      expiredReason: null,
      failedReason: null,
      actions: ['ApplyRequest', 'Discuss', 'Decline'],
    });

    // A socket that opens now gets the same card.
    const second = await connect(world, { cookie: lane.cookie });
    expect(await firstCard(second)).toEqual(card);

    const shown = { generation: 1, requestId: card.requestId, requestVersion: 1 };
    expect(await client.run({ type: 'CloseReview', ...shown })).toEqual(NOT_ALLOWED);
    expect(await client.run({ type: 'ApplyRequest', ...shown })).toEqual(APPLIED);
    expect(await updated(client, 'VERIFIED')).toMatchObject({
      requestId: card.requestId,
      requestedQuantity: 3,
      origin: 'COMMAND',
      actions: [],
    });
    expect(lineOf(world, lane.lane, 'COF-F')).toMatchObject({ quantity: 3, version: 1 });
    await client.sync();
    expect(client.ofType('Delta').at(-1)).toMatchObject({
      revision: basketOf(world, lane.lane).revision,
      lines: [{ sku: 'COF-F', quantity: 3 }],
    });
  });
});

describe('[F06] the cards of a topic on the register socket', () => {
  it('[F06] the socket gets the card of a topic about a line and of one alone, the cashier marks each as done, and the bill stays', async () => {
    const { world, lane, client } = await laneWithSample();
    const before = basketOf(world, lane.lane);
    const { lineId } = lineOf(world, lane.lane, 'TEA');
    const common = {
      kind: 'topic',
      generation: 1,
      requestVersion: 1,
      status: 'QUEUED',
      origin: null,
      expiredReason: null,
      failedReason: null,
      actions: ['CloseReview', 'Discuss', 'Decline'],
    };
    const topics = [
      {
        body: { sku: 'TEA', proposal: { kind: 'topic', topic: 'itemQuestion' } },
        shows: { topic: 'itemQuestion', itemName: 'Tea', size: '250 g', lineId },
      },
      { body: { proposal: { kind: 'topic', topic: 'payment' } }, shows: { topic: 'payment' } },
    ];
    for (const { body, shows } of topics) {
      const { requestId } = await seamRequest(world, lane.lane, body);
      const card = await until(() => {
        const found = client.ofType('Card').find((frame) => frame.card.requestId === requestId);
        if (found === undefined) throw new Error('no card yet');
        return found.card;
      });
      expect(card).toEqual({ ...common, ...shows, requestId });
      const shown = { generation: 1, requestId, requestVersion: 1 };
      expect(await client.run({ type: 'ApplyRequest', ...shown })).toEqual(NOT_ALLOWED);
      expect(await client.run({ type: 'CloseReview', ...shown })).toEqual(APPLIED);
      expect(await updated(client, 'REVIEWED_NO_CHANGE')).toMatchObject({
        ...shows,
        requestId,
        actions: [],
      });
    }
    await client.sync();
    expect(basketOf(world, lane.lane)).toEqual(before);
    expect(client.ofType('Delta')).toHaveLength(1);
  });
});
