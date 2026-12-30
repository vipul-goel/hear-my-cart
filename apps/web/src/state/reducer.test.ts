import { ActionIdSchema, RequestIdSchema, type ServerEvent } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  INITIAL_REGISTER_STATE,
  reduceRegister,
  type RegisterInput,
  type RegisterState,
} from './reducer.js';
import {
  CATALOG,
  COFFEE,
  LANE,
  RICE,
  T0,
  TEA,
  ackOf,
  basketOf,
  cardEvent,
  cardOf,
  deltaOn,
  errorOf,
  lineOf,
  pairingOfferOf,
  pairingStateOf,
  sessionWarningOf,
  snapshotOf,
} from './test-support.js';
import { INITIAL_VIEW, MAX_RECENT_COMMANDS, type CommandDraft } from './view.js';

const CONNECTING: RegisterInput = { type: 'connecting' };
const LOST: RegisterInput = { type: 'closed', sessionEnded: false };
const SESSION_ENDED: RegisterInput = { type: 'closed', sessionEnded: true };

const receive = (event: ServerEvent, receivedAt = T0): RegisterInput => ({
  type: 'event',
  event,
  receivedAt,
});

const sent = (actionId: string, command: CommandDraft): RegisterInput => ({
  type: 'sent',
  actionId: ActionIdSchema.parse(actionId),
  command,
});

const run = (state: RegisterState, ...inputs: RegisterInput[]): RegisterState =>
  inputs.reduce(reduceRegister, state);

const coffee2 = lineOf(COFFEE, 'line-coffee', 2, 2);
const coffee1 = lineOf(COFFEE, 'line-coffee', 1, 3);
const rice1 = lineOf(RICE, 'line-rice', 1, 1);
const tea1 = lineOf(TEA, 'line-tea', 1, 1);
const SAMPLE = basketOf({ revision: 3, lines: [coffee2, rice1] });
const SCAN: CommandDraft = { type: 'Scan', generation: 0, sku: 'TEA' };

/** Live on `basket`: a connect, then its first snapshot. */
const liveOn = (basket = SAMPLE, receivedAt = T0): RegisterState =>
  run(INITIAL_REGISTER_STATE, CONNECTING, receive(snapshotOf(basket), receivedAt));

describe('[T07] snapshots replace local state', () => {
  it('[T07] the first snapshot after a connect makes the view live and sets the clock offset', () => {
    const { view, connection } = liveOn(SAMPLE, T0 - 1_500);
    expect(connection).toBe('synced');
    expect(view).toEqual({
      ...INITIAL_VIEW,
      phase: 'live',
      lane: LANE,
      basket: SAMPLE,
      catalog: CATALOG,
      serverClockOffsetMs: 1_500,
    });
  });

  it('[T07] the first snapshot after a reconnect replaces everything held, cards included', () => {
    const held = run(
      liveOn(),
      receive(cardEvent(cardOf('req-coffee', 1))),
      receive(pairingStateOf(0, 'confirmed')),
      receive(pairingOfferOf(0)),
      receive(sessionWarningOf(T0 + 120_000)),
      sent('act-1', SCAN),
    );
    expect(held.view.cards).toHaveLength(1);
    expect(held.view.pairingOffer).not.toBeNull();

    const lost = run(held, LOST, CONNECTING);
    expect(lost.view.phase).toBe('reconnecting');
    expect(lost.view.cards).toHaveLength(1);

    const replacement = basketOf({ revision: 5, lines: [coffee1, rice1] });
    const { view } = run(lost, receive(snapshotOf(replacement, { serverTime: T0 + 900 }), T0));
    expect(view.phase).toBe('live');
    expect(view.basket).toEqual(replacement);
    expect(view.cards).toEqual([]);
    expect(view.pairing).toBeNull();
    expect(view.pairingOffer).toBeNull();
    expect(view.sessionExpiresAt).toBeNull();
    expect(view.serverClockOffsetMs).toBe(900);
    // Commands this browser sent are not lane state; they stay listed.
    expect(view.recent.map((entry) => entry.actionId)).toEqual(['act-1']);
  });

  it('[T07] after Reset the earlier generation keeps its cards, and the pairing is cleared', () => {
    const earlier = cardOf('req-coffee', 4, { status: 'APPROVED_PENDING' });
    const held = run(
      liveOn(),
      receive(cardEvent(earlier)),
      receive(pairingStateOf(0, 'confirmed')),
      receive(pairingOfferOf(0)),
      receive(sessionWarningOf(T0 + 120_000)),
    );
    const next = basketOf({ id: 'basket-b', generation: 1 });
    const { view, connection } = run(held, receive(snapshotOf(next, { serverTime: T0 + 40 })));
    expect(connection).toBe('synced');
    expect(view.phase).toBe('live');
    expect(view.basket).toEqual(next);
    expect(view.cards).toEqual([earlier]);
    expect(view.pairing).toBeNull();
    expect(view.pairingOffer).toBeNull();
    expect(view.sessionExpiresAt).toBe(T0 + 120_000);
    expect(view.serverClockOffsetMs).toBe(40);
  });

  it('[T13] a later snapshot of the generation held, or an earlier one, changes nothing', () => {
    const state = liveOn(basketOf({ id: 'basket-b', generation: 2, revision: 4 }));
    for (const basket of [
      basketOf({ id: 'basket-b', generation: 2, revision: 4 }),
      basketOf({ id: 'basket-b', generation: 2, revision: 9 }),
      basketOf({ id: 'basket-a', generation: 1, revision: 7 }),
    ]) {
      expect(reduceRegister(state, receive(snapshotOf(basket)))).toBe(state);
    }
  });
});

describe('[T13] revisions and duplicates', () => {
  it('[T13] a delta that starts at the revision held applies its lines, total and state', () => {
    const change = deltaOn(SAMPLE, [coffee1, tea1], { state: 'SCANNING' });
    const { view } = run(liveOn(), receive(change));
    expect(view.basket).toEqual(
      basketOf({ revision: 4, lines: [coffee1, rice1, tea1], state: 'SCANNING' }),
    );
    expect(view.basket?.totalPaise).toBe(24000 + 40000 + 15000);
  });

  it('[T13] a repeated delta changes nothing', () => {
    const change = deltaOn(SAMPLE, [coffee1]);
    const once = run(liveOn(), receive(change));
    expect(reduceRegister(once, receive(change))).toBe(once);
  });

  it('[T13] a reordered older delta never replaces a newer state', () => {
    const toFour = deltaOn(SAMPLE, [coffee1]);
    const four = basketOf({ revision: 4, lines: [coffee1, rice1] });
    const toFive = deltaOn(four, [tea1]);
    const state = run(liveOn(), receive(toFour), receive(toFive));
    expect(state.view.basket?.revision).toBe(5);
    expect(reduceRegister(state, receive(toFour))).toBe(state);
    const older = deltaOn(SAMPLE, [coffee2], { fromRevision: 2, revision: 3 });
    expect(reduceRegister(state, receive(older))).toBe(state);
  });

  it('[T13] a delta of an earlier generation changes nothing', () => {
    const state = liveOn(basketOf({ id: 'basket-b', generation: 1, revision: 2 }));
    const earlier = deltaOn(basketOf({ generation: 0, revision: 2 }), [tea1]);
    expect(reduceRegister(state, receive(earlier))).toBe(state);
    const earlierOtherBasket = deltaOn(basketOf({ id: 'basket-z', generation: 0, revision: 8 }), [
      tea1,
    ]);
    expect(reduceRegister(state, receive(earlierOtherBasket))).toBe(state);
  });

  it('[T13] a delta that skips a revision stops being live and asks for a resync', () => {
    const skipped = deltaOn(SAMPLE, [tea1], { fromRevision: 4, revision: 5 });
    const state = run(liveOn(), receive(skipped));
    expect(state.resync).toBe(true);
    expect(state.connection).toBe('none');
    expect(state.view.phase).toBe('reconnecting');
    // What was shown stays until the snapshot replaces it; the skipped delta is not applied.
    expect(state.view.basket).toEqual(SAMPLE);
    // Nothing more applies on that connection.
    expect(reduceRegister(state, receive(cardEvent(cardOf('req-coffee', 1))))).toBe(state);
    expect(run(state, CONNECTING).resync).toBe(false);
  });

  it('[T13] a delta that spans the revision held asks for a resync', () => {
    const spanning = deltaOn(SAMPLE, [tea1], { fromRevision: 2, revision: 4 });
    expect(run(liveOn(), receive(spanning)).resync).toBe(true);
  });

  it('[T13] a delta of a later generation or of another basket asks for a resync', () => {
    const later = deltaOn(basketOf({ id: 'basket-b', generation: 1, revision: 3 }), [tea1]);
    expect(run(liveOn(), receive(later)).resync).toBe(true);
    const otherBasket = deltaOn(basketOf({ id: 'basket-z', revision: 3 }), [tea1]);
    expect(run(liveOn(), receive(otherBasket)).resync).toBe(true);
  });

  it('[T13] a delta whose lines do not add up to its total asks for a resync', () => {
    const inconsistent = deltaOn(SAMPLE, [coffee1], { totalPaise: 1 });
    const state = run(liveOn(), receive(inconsistent));
    expect(state.resync).toBe(true);
    expect(state.view.basket).toEqual(SAMPLE);
  });
});

describe('[T07] request cards', () => {
  it('[T07] keeps one card per request ID, in the order each was first received', () => {
    const { view } = run(
      liveOn(),
      receive(cardEvent(cardOf('req-a', 1))),
      receive(cardEvent(cardOf('req-b', 1))),
      receive(cardEvent(cardOf('req-a', 2, { status: 'DELIVERED' }), 'CardUpdate')),
    );
    expect(view.cards).toEqual([cardOf('req-a', 2, { status: 'DELIVERED' }), cardOf('req-b', 1)]);
  });

  it('[T07] a replayed older card version never replaces a newer one', () => {
    const state = run(
      liveOn(),
      receive(cardEvent(cardOf('req-a', 3, { status: 'EXPIRED' }), 'CardUpdate')),
    );
    expect(
      reduceRegister(state, receive(cardEvent(cardOf('req-a', 2, { status: 'DISCUSS' })))),
    ).toBe(state);
    expect(reduceRegister(state, receive(cardEvent(cardOf('req-a', 1), 'CardUpdate')))).toBe(state);
  });

  it('[T07] the same card sent again after a reconnect is shown once', () => {
    const card = cardOf('req-a', 2, { status: 'DELIVERED' });
    const { view } = run(liveOn(), receive(cardEvent(card)), receive(cardEvent(card)));
    expect(view.cards).toEqual([card]);
  });

  it('[T07] a card the browser does not hold is shown, as after a reload', () => {
    const card = cardOf('req-a', 5, { status: 'DISCUSS' });
    const { view } = run(liveOn(), receive(cardEvent(card, 'CardUpdate')));
    expect(view.cards).toEqual([card]);
  });
});

describe('[F09] pairing, acknowledgements, warnings and errors', () => {
  it('[F09] a pairing state or offer applies only to the generation of the basket held', () => {
    const state = liveOn(basketOf({ generation: 1 }));
    expect(reduceRegister(state, receive(pairingStateOf(0, 'issued')))).toBe(state);
    expect(reduceRegister(state, receive(pairingStateOf(2, 'issued')))).toBe(state);
    expect(reduceRegister(state, receive(pairingOfferOf(0)))).toBe(state);
    const { view } = run(state, receive(pairingStateOf(1, 'issued')));
    expect(view.pairing).toEqual({
      generation: 1,
      status: 'issued',
      code: '482915',
      codeExpiresAt: T0 + 90_000,
      voidReason: null,
    });
  });

  it('[F09] an offer stands until a pairing state of its generation is no longer confirmed', () => {
    const offered = run(
      liveOn(),
      receive(pairingStateOf(0, 'confirmed')),
      receive(pairingOfferOf(0, 'offer-7')),
    );
    expect(offered.view.pairingOffer).toEqual({
      generation: 0,
      offerId: 'offer-7',
      expiresAt: T0 + 30_000,
    });
    const confirmedAgain = run(offered, receive(pairingStateOf(0, 'confirmed')));
    expect(confirmedAgain.view.pairingOffer).toEqual(offered.view.pairingOffer);
    expect(run(offered, receive(pairingStateOf(0, 'linked'))).view.pairingOffer).toBeNull();
    expect(run(offered, receive(pairingStateOf(0, 'void'))).view.pairingOffer).toBeNull();
  });

  it('[F09] an Ack sets the result of the matching command once', () => {
    const state = run(liveOn(), sent('act-1', SCAN), sent('act-2', SCAN));
    expect(state.view.recent.map((entry) => entry.result)).toEqual([null, null]);
    const acked = run(state, receive(ackOf('act-2')));
    expect(acked.view.recent.map((entry) => entry.result)).toEqual([null, { outcome: 'applied' }]);
    const repeat = receive(ackOf('act-2', { outcome: 'rejected', reason: 'staleVersion' }));
    expect(reduceRegister(acked, repeat)).toBe(acked);
    expect(reduceRegister(acked, receive(ackOf('act-unknown')))).toBe(acked);
  });

  it('[F09] everything sent on connecting counts as received from the first Ack, accepted or refused', () => {
    const refused = ackOf('act-unknown', { outcome: 'rejected', reason: 'staleVersion' });
    for (const ack of [ackOf('act-unknown'), refused]) {
      let state = liveOn();
      expect(state.view.connectStateReceived, 'Snapshot').toBe(false);
      for (const event of [
        pairingStateOf(0, 'confirmed'),
        pairingOfferOf(0),
        cardEvent(cardOf('req-a', 1)),
      ]) {
        state = run(state, receive(event));
        expect(state.view.connectStateReceived, event.type).toBe(false);
      }
      const acked = run(state, receive(ack));
      expect(acked.view).toEqual({ ...state.view, connectStateReceived: true });
      expect(reduceRegister(acked, receive(ack))).toBe(acked);
      // The same when no caller, card or command waits for anything.
      expect(run(liveOn(), receive(ack)).view.connectStateReceived).toBe(true);
    }
  });

  it('[F09] after a reconnect nothing counts as received until its own first Ack', () => {
    const before = run(liveOn(), receive(ackOf('act-1')));
    expect(before.view.connectStateReceived).toBe(true);
    const back = run(before, LOST, CONNECTING, receive(snapshotOf(SAMPLE)));
    expect(back.view.connectStateReceived).toBe(false);
    expect(run(back, receive(ackOf('act-2'))).view.connectStateReceived).toBe(true);
  });

  it('[F09] the Snapshot of a Reset or of a change of the source leaves what counts as received', () => {
    const waiting = liveOn();
    const complete = run(waiting, receive(ackOf('act-1')));
    for (const basket of [
      basketOf({ id: 'basket-b', generation: 1 }),
      basketOf({ revision: 3, lines: [coffee2, rice1], sourceHealth: 'stale' }),
    ]) {
      const snapshot = receive(snapshotOf(basket));
      expect(run(complete, snapshot).view.basket).toEqual(basket);
      expect(run(complete, snapshot).view.connectStateReceived).toBe(true);
      expect(run(waiting, snapshot).view.connectStateReceived).toBe(false);
    }
  });

  it('[F09] recent lists the latest commands oldest first, never CardRendered or Heartbeat', () => {
    let state = liveOn();
    for (let index = 1; index <= MAX_RECENT_COMMANDS + 5; index += 1) {
      state = run(state, sent(`act-${String(index)}`, SCAN));
    }
    expect(state.view.recent).toHaveLength(MAX_RECENT_COMMANDS);
    expect(state.view.recent[0]?.actionId).toBe('act-6');
    expect(state.view.recent.at(-1)).toEqual({
      actionId: `act-${String(MAX_RECENT_COMMANDS + 5)}`,
      command: SCAN,
      result: null,
    });
    expect(reduceRegister(state, sent('act-beat', { type: 'Heartbeat' }))).toBe(state);
    const rendered: CommandDraft = {
      type: 'CardRendered',
      generation: 0,
      requestId: RequestIdSchema.parse('req-a'),
      requestVersion: 1,
    };
    expect(reduceRegister(state, sent('act-rendered', rendered))).toBe(state);
  });

  it('[F09] nothing is listed in recent unless the view is live', () => {
    const connecting = run(INITIAL_REGISTER_STATE, CONNECTING);
    expect(reduceRegister(connecting, sent('act-1', SCAN))).toBe(connecting);
  });

  it('[F09] a session warning sets the expiry time and a null one withdraws it (EC-PAIR-28)', () => {
    const warned = run(liveOn(), receive(sessionWarningOf(T0 + 120_000)));
    expect(warned.view.sessionExpiresAt).toBe(T0 + 120_000);
    expect(reduceRegister(warned, receive(sessionWarningOf(T0 + 120_000)))).toBe(warned);
    expect(run(warned, receive(sessionWarningOf(null))).view.sessionExpiresAt).toBeNull();
  });

  it('[F09] an Error sets the server error, and a new connection clears it', () => {
    const failed = run(liveOn(), receive(errorOf('invalidMessage')));
    expect(failed.view.serverError).toBe('invalidMessage');
    expect(reduceRegister(failed, receive(errorOf('invalidMessage')))).toBe(failed);
    expect(run(failed, LOST).view.serverError).toBe('invalidMessage');
    expect(run(failed, LOST, CONNECTING).view.serverError).toBeNull();
  });

  it('[F09] before the first snapshot of a connection only an Error applies', () => {
    const connecting = run(liveOn(), LOST, CONNECTING);
    for (const event of [
      deltaOn(SAMPLE, [coffee1]),
      cardEvent(cardOf('req-a', 1)),
      pairingStateOf(0, 'issued'),
      pairingOfferOf(0),
      ackOf('act-1'),
      sessionWarningOf(T0 + 60_000),
    ]) {
      expect(reduceRegister(connecting, receive(event)), event.type).toBe(connecting);
    }
    expect(run(connecting, receive(errorOf('sessionExpired'))).view.serverError).toBe(
      'sessionExpired',
    );
  });

  it('[F09] with no socket, server events change nothing', () => {
    expect(reduceRegister(INITIAL_REGISTER_STATE, receive(snapshotOf(SAMPLE)))).toBe(
      INITIAL_REGISTER_STATE,
    );
    const lost = run(liveOn(), LOST);
    expect(reduceRegister(lost, receive(cardEvent(cardOf('req-a', 1))))).toBe(lost);
  });
});

describe('[T07] closes and sessions', () => {
  it('[T07] a sessionEnded close after the session was live ends it and keeps nothing (EC-PAIR-30)', () => {
    const held = run(
      liveOn(),
      receive(cardEvent(cardOf('req-a', 1))),
      receive(pairingStateOf(0, 'issued')),
      sent('act-1', SCAN),
      receive(errorOf('sessionExpired')),
    );
    const ended = run(held, SESSION_ENDED);
    expect(ended.view).toEqual({ ...INITIAL_VIEW, phase: 'ended' });
    expect(ended.connection).toBe('none');
  });

  it('[T07] a sessionEnded close on a reconnect after the session was live ends it', () => {
    const ended = run(liveOn(), LOST, CONNECTING, SESSION_ENDED);
    expect(ended.view).toEqual({ ...INITIAL_VIEW, phase: 'ended' });
  });

  it('[T07] any other close shows reconnecting while a basket is held, connecting if never live', () => {
    const card = cardOf('req-a', 1);
    const lost = run(liveOn(), receive(cardEvent(card)), LOST);
    expect(lost.connection).toBe('none');
    expect(lost.view.phase).toBe('reconnecting');
    expect(lost.view.basket).toEqual(SAMPLE);
    expect(lost.view.cards).toEqual([card]);
    expect(run(lost, CONNECTING).view.phase).toBe('reconnecting');

    const neverLive = run(INITIAL_REGISTER_STATE, CONNECTING, LOST);
    expect(neverLive.view.phase).toBe('connecting');
    expect(reduceRegister(neverLive, LOST)).toBe(neverLive);
  });
});

describe('[F09] resuming a session', () => {
  it('[F09] starts as connecting, so no new lane is offered before the first socket answers', () => {
    expect(INITIAL_REGISTER_STATE.view).toEqual({ ...INITIAL_VIEW, phase: 'connecting' });
    expect(INITIAL_REGISTER_STATE.connection).toBe('none');
  });

  it('[F09] a sessionEnded close before any snapshot means no session: noLane, no lane error', () => {
    const state = run(INITIAL_REGISTER_STATE, CONNECTING, SESSION_ENDED);
    expect(state.view).toEqual(INITIAL_VIEW);
  });

  it('[F09] a sessionEnded close after a lane opened but before its snapshot ends that session', () => {
    const noLane = run(INITIAL_REGISTER_STATE, CONNECTING, SESSION_ENDED);
    const state = run(
      noLane,
      { type: 'laneRequested' },
      { type: 'laneOpened', lane: LANE },
      CONNECTING,
      SESSION_ENDED,
    );
    expect(state.view).toEqual({ ...INITIAL_VIEW, phase: 'ended' });
  });
});

describe('[F09] lane requests', () => {
  const noLane = run(INITIAL_REGISTER_STATE, CONNECTING, SESSION_ENDED);
  const ended = run(liveOn(), SESSION_ENDED);

  it('[F09] a lane request starts from noLane or ended, and a failure returns there with its reason', () => {
    for (const from of [noLane, ended]) {
      const opening = run(from, { type: 'laneRequested' });
      expect(opening.view.phase).toBe('opening');
      const failed = run(opening, { type: 'laneFailed', error: 'rateLimited' });
      expect(failed.view.phase).toBe(from.view.phase);
      expect(failed.view.laneError).toBe('rateLimited');
      // A new request clears the last failure while it is on its way.
      expect(run(failed, { type: 'laneRequested' }).view.laneError).toBeNull();
    }
  });

  it('[F09] an opened lane is shown while its socket connects', () => {
    const state = run(
      noLane,
      { type: 'laneRequested' },
      { type: 'laneFailed', error: 'unavailable' },
      { type: 'laneRequested' },
      { type: 'laneOpened', lane: LANE },
    );
    expect(state.view).toEqual({ ...INITIAL_VIEW, phase: 'connecting', lane: LANE });
  });

  it('[F09] a lane request changes nothing in any other phase', () => {
    for (const state of [INITIAL_REGISTER_STATE, liveOn(), run(liveOn(), LOST)]) {
      expect(reduceRegister(state, { type: 'laneRequested' })).toBe(state);
    }
    const opening = run(noLane, { type: 'laneRequested' });
    expect(reduceRegister(opening, { type: 'laneRequested' })).toBe(opening);
  });

  it('[F09] a lane answer changes nothing unless a lane request is on its way', () => {
    for (const state of [noLane, ended, liveOn()]) {
      expect(reduceRegister(state, { type: 'laneOpened', lane: LANE })).toBe(state);
      expect(reduceRegister(state, { type: 'laneFailed', error: 'refused' })).toBe(state);
    }
  });
});
