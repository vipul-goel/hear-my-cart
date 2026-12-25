import type { RequestCard, RequestStatus } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { RegisterState } from './reducer.js';
import {
  CONNECTING,
  COFFEE,
  LOST,
  RICE,
  SESSION_ENDED,
  ackOf,
  after,
  basketOf,
  cardEvent,
  cardOf,
  deltaOn,
  lineOf,
  liveOnBasket,
  pairingStateOf,
  received,
  sessionWarningOf,
  snapshotOf,
  T0,
} from './test-support.js';

/*
 * A request that closed while the register was disconnected (docs/FEATURES.md section 7.1: after a
 * reconnect the register receives the current state and every open card again). The page knows that
 * every open card has been sent again at the first Ack of the connection.
 */

const coffee2 = lineOf(COFFEE, 'line-coffee', 2, 2);
const rice1 = lineOf(RICE, 'line-rice', 1, 1);
const SAMPLE = basketOf({ revision: 3, lines: [coffee2, rice1] });

const card = (requestId: string, status: RequestStatus = 'DELIVERED', version = 2): RequestCard =>
  cardOf(requestId, version, { status });

/** Live on the sample basket, holding these cards. */
const holding = (...cards: RequestCard[]): RegisterState =>
  after(liveOnBasket(SAMPLE), ...cards.map((each) => received(cardEvent(each))));

/** The connection is lost and returns: the snapshot, then the cards the server still has open. */
const reconnect = (state: RegisterState, ...stillOpen: RequestCard[]): RegisterState =>
  after(
    state,
    LOST,
    CONNECTING,
    received(snapshotOf(SAMPLE)),
    ...stillOpen.map((each) => received(cardEvent(each))),
  );

/** The first Ack of a connection: the answer to the heartbeat the page sends at once. */
const firstAck = received(ackOf('heartbeat-1'));

const closedIds = (state: RegisterState) =>
  state.view.closedWhileDisconnected.map((each) => each.requestId);

describe('[F09] requests that closed while the register was disconnected', () => {
  it('[F09] an open request the server does not send again is listed at the first Ack, as its card last was, and not before', () => {
    const before = holding(card('req-a', 'DISCUSS'), card('req-b'));
    const synced = reconnect(before, card('req-b'));
    expect(closedIds(synced)).toEqual([]);

    // Nothing the server sends before the Ack shows that every open card has been sent.
    const stillSilent = after(
      synced,
      received(pairingStateOf(0, 'confirmed')),
      received(sessionWarningOf(T0 + 60_000)),
      received(deltaOn(SAMPLE, [lineOf(COFFEE, 'line-coffee', 3, 3)])),
      received(cardEvent(card('req-new', 'QUEUED', 1))),
    );
    expect(closedIds(stillSilent)).toEqual([]);

    const acked = after(stillSilent, firstAck);
    expect(acked.view.closedWhileDisconnected).toEqual([card('req-a', 'DISCUSS')]);
    // No way it closed is made up: the card is as it last was, and no card stands for it.
    expect(acked.view.cards.map((each) => each.requestId)).toEqual(['req-b', 'req-new']);
  });

  it('[F09] every open status counts, and a request already closed before the loss does not', () => {
    for (const status of [
      'QUEUED',
      'DELIVERED',
      'DISCUSS',
      'APPROVED_PENDING',
      'UNCERTAIN',
    ] as const) {
      const state = after(reconnect(holding(card('req-a', status))), firstAck);
      expect(closedIds(state), status).toEqual(['req-a']);
    }
    for (const status of [
      'VERIFIED',
      'REVIEWED_NO_CHANGE',
      'DECLINED',
      'WITHDRAWN',
      'STALE',
      'EXPIRED',
      'FAILED',
    ] as const) {
      const state = after(reconnect(holding(card('req-a', status))), firstAck);
      expect(closedIds(state), status).toEqual([]);
    }
  });

  it('[F09] nothing is listed for a card that comes back, open or in a later state', () => {
    const before = holding(card('req-a', 'DELIVERED'), card('req-b', 'QUEUED', 1));
    // Back as it was, and back with a newer version.
    const open = after(reconnect(before, card('req-a'), card('req-b', 'DISCUSS', 3)), firstAck);
    expect(closedIds(open)).toEqual([]);

    // Sent in a state the request reached meanwhile: the card says how it stands.
    for (const status of ['APPROVED_PENDING', 'UNCERTAIN', 'DECLINED'] as const) {
      const later = after(reconnect(holding(card('req-a')), card('req-a', status, 3)), firstAck);
      expect(closedIds(later), status).toEqual([]);
      expect(later.view.cards.map((each) => each.status)).toEqual([status]);
    }
  });

  it('[F09] two requests that closed are both listed', () => {
    const state = after(reconnect(holding(card('req-a'), card('req-b', 'QUEUED', 1))), firstAck);
    expect(closedIds(state)).toEqual(['req-a', 'req-b']);
  });

  it('[F09] a connection lost again before its first Ack still lists the request at the next one, once', () => {
    const cutShort = reconnect(holding(card('req-a'), card('req-b')), card('req-b'));
    const again = reconnect(cutShort, card('req-b'));
    expect(closedIds(again)).toEqual([]);
    const acked = after(again, firstAck);
    expect(closedIds(acked)).toEqual(['req-a']);
    expect(closedIds(after(acked, received(ackOf('heartbeat-2'))))).toEqual(['req-a']);
  });

  it('[F09] nothing is listed when the session has ended', () => {
    const before = holding(card('req-a'));
    for (const ended of [
      after(before, LOST, CONNECTING, SESSION_ENDED),
      after(before, SESSION_ENDED),
      after(reconnect(before), SESSION_ENDED),
      after(reconnect(before), firstAck, SESSION_ENDED),
    ]) {
      expect(ended.view.phase).toBe('ended');
      expect(closedIds(ended)).toEqual([]);
      // Not brought up later either.
      expect(closedIds(after(ended, firstAck))).toEqual([]);
    }
  });

  it('[F09] nothing of an earlier lane is listed when the session is now another one', () => {
    const other = basketOf({ id: 'basket-other', lane: 'Lane 2K' });
    const state = after(
      holding(card('req-a')),
      LOST,
      CONNECTING,
      received(snapshotOf(other)),
      firstAck,
    );
    expect(state.view.lane).toBe('Lane 2K');
    expect(closedIds(state)).toEqual([]);
  });

  it('[F09] a request that closed with a Reset while disconnected is listed', () => {
    const reset = basketOf({ id: 'basket-b', generation: 1 });
    const state = after(
      holding(card('req-a')),
      LOST,
      CONNECTING,
      received(snapshotOf(reset)),
      firstAck,
    );
    expect(closedIds(state)).toEqual(['req-a']);
  });

  it('[F09] the notice stays through scanning, further Acks, a feed change and another reconnect', () => {
    const listed = after(reconnect(holding(card('req-a'))), firstAck);
    const later = after(
      listed,
      received(deltaOn(SAMPLE, [lineOf(COFFEE, 'line-coffee', 3, 3)])),
      received(ackOf('heartbeat-2')),
      received(snapshotOf(basketOf({ revision: 4, lines: [coffee2], sourceHealth: 'stale' }))),
    );
    expect(closedIds(later)).toEqual(['req-a']);
    expect(closedIds(after(later, LOST))).toEqual(['req-a']);
    expect(closedIds(after(reconnect(later), firstAck))).toEqual(['req-a']);
  });

  it('[F09] a new basket, the end of the session and the card sent after all take the notice away', () => {
    const listed = after(reconnect(holding(card('req-a'), card('req-b'))), firstAck);
    expect(closedIds(listed)).toEqual(['req-a', 'req-b']);

    const reset = after(listed, received(snapshotOf(basketOf({ id: 'basket-b', generation: 1 }))));
    expect(closedIds(reset)).toEqual([]);
    expect(closedIds(after(listed, SESSION_ENDED))).toEqual([]);

    const sentAfter = after(
      listed,
      received(cardEvent(card('req-a', 'VERIFIED', 3), 'CardUpdate')),
    );
    expect(closedIds(sentAfter)).toEqual(['req-b']);
  });
});
