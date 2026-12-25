import {
  ActionIdSchema,
  CashierCommandSchema,
  REGISTER_CLOSE_CODES,
  RequestIdSchema,
  type ActionId,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  COFFEE,
  LANE,
  RICE,
  TEA,
  ackOf,
  basketOf,
  cardEvent,
  cardOf,
  deltaOn,
  errorOf,
  lineOf,
  pairingStateOf,
  sessionWarningOf,
  snapshotOf,
} from '../state/test-support.js';
import { INITIAL_VIEW, type CommandDraft, type LaneError } from '../state/view.js';
import { createRegisterClient, type RegisterClient } from './client.js';
import {
  fakeBrowser,
  laneResponse,
  settle,
  unreadableResponse,
  type FakeBrowser,
  type FakeSocket,
  type LaneCall,
} from './test-support.js';

const SESSION_ENDED = REGISTER_CLOSE_CODES.sessionEnded;
/** The close code a browser reports when a connection fails or drops. */
const ABNORMAL = 1006;

const coffee2 = lineOf(COFFEE, 'line-coffee', 2, 2);
const coffee1 = lineOf(COFFEE, 'line-coffee', 1, 3);
const rice1 = lineOf(RICE, 'line-rice', 1, 1);
const tea1 = lineOf(TEA, 'line-tea', 1, 1);
const SAMPLE = basketOf({ revision: 3, lines: [coffee2, rice1] });
const SCAN: CommandDraft = { type: 'Scan', generation: 0, sku: 'TEA' };

interface Running {
  readonly browser: FakeBrowser;
  readonly client: RegisterClient;
}

interface Live extends Running {
  readonly socket: FakeSocket;
}

function started(browser = fakeBrowser()): Running {
  const client = createRegisterClient(browser.deps);
  client.start();
  return { browser, client };
}

/** A started client whose first socket received `snapshot`. */
function live(snapshot = snapshotOf(SAMPLE), browser = fakeBrowser()): Live {
  const { client } = started(browser);
  const socket = browser.socket(0);
  socket.accept();
  socket.deliver(snapshot);
  return { browser, client, socket };
}

/** A started client whose first socket found no session. */
function withoutSession(browser = fakeBrowser()): Running {
  const running = started(browser);
  browser.socket(0).finishClose(SESSION_ENDED);
  return running;
}

/** A client that opened a lane, and the socket it opened for it. */
async function openedLane(start: 'empty' | 'sample'): Promise<Live> {
  const { browser, client } = withoutSession();
  client.actions.openLane(start);
  browser.laneCall(0).answer(laneResponse(201, { lane: 'Lane 7Q' }));
  await settle();
  const socket = browser.socket(1);
  socket.accept();
  return { browser, client, socket };
}

/** The delay of the one timer waiting; fails unless exactly one is. */
function onlyDelay(browser: FakeBrowser): number {
  const delays = browser.clock.pendingDelays();
  expect(delays).toHaveLength(1);
  return delays[0] ?? Number.NaN;
}

function sendOrFail(client: RegisterClient, draft: CommandDraft): ActionId {
  const actionId = client.actions.send(draft);
  if (actionId === null) throw new Error(`${draft.type} was not sent`);
  return actionId;
}

describe('[F09] resuming a session on start', () => {
  it('[F09] shows connecting until the first socket answers, so no Start control shows yet', () => {
    const browser = fakeBrowser();
    const client = createRegisterClient(browser.deps);
    expect(client.getView()).toEqual({ ...INITIAL_VIEW, phase: 'connecting' });
    expect(browser.sockets).toHaveLength(0);
    client.start();
    expect(client.getView().phase).toBe('connecting');
    expect(browser.sockets.map((socket) => socket.url)).toEqual([
      'wss://register.example.com/register/events',
    ]);
    expect(browser.laneCalls).toHaveLength(0);
  });

  it('[F09] connects with ws: on an http page', () => {
    const { browser } = started(fakeBrowser({ origin: 'http://localhost:5173' }));
    expect(browser.socket(0).url).toBe('ws://localhost:5173/register/events');
  });

  it('[F09] a first snapshot on that socket resumes the session live', () => {
    const { client } = live();
    expect(client.getView()).toMatchObject({ phase: 'live', lane: LANE, basket: SAMPLE });
  });

  it('[F09] a sessionEnded close before any snapshot means no session: noLane and nothing more', () => {
    const { browser, client } = withoutSession();
    expect(client.getView()).toEqual(INITIAL_VIEW);
    expect(browser.clock.pending).toBe(0);
    browser.clock.advance(10 * 60_000);
    expect(browser.sockets).toHaveLength(1);
    expect(browser.laneCalls).toHaveLength(0);
  });

  it('[F09] never asks for a lane by itself, however often the socket fails', () => {
    const { browser, client } = started();
    for (let attempt = 0; attempt < 12; attempt += 1) {
      browser.socket(attempt).finishClose(ABNORMAL);
      browser.clock.advance(onlyDelay(browser));
    }
    expect(browser.sockets).toHaveLength(13);
    expect(browser.laneCalls).toHaveLength(0);
    expect(client.getView().phase).toBe('connecting');
  });
});

describe('[T07] reconnecting with backoff', () => {
  it('[T07] retries after at least 1 s, then twice as long each time, capped at 30 s', () => {
    const { browser } = started();
    const delays: number[] = [];
    for (let attempt = 0; attempt < 8; attempt += 1) {
      browser.socket(attempt).finishClose(ABNORMAL);
      const delay = onlyDelay(browser);
      delays.push(delay);
      browser.clock.advance(delay - 1);
      expect(browser.sockets).toHaveLength(attempt + 1);
      browser.clock.advance(1);
      expect(browser.sockets).toHaveLength(attempt + 2);
    }
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
  });

  it('[T07] a snapshot resets the backoff', () => {
    const { browser } = started();
    browser.socket(0).finishClose(ABNORMAL);
    browser.clock.advance(1_000);
    browser.socket(1).finishClose(ABNORMAL);
    browser.clock.advance(2_000);
    const third = browser.socket(2);
    third.accept();
    third.deliver(snapshotOf(SAMPLE));
    third.finishClose(ABNORMAL);
    expect(onlyDelay(browser)).toBe(1_000);
  });

  it('[T07] shows reconnecting while it holds a basket, and sends nothing meanwhile', () => {
    const { browser, client, socket } = live();
    socket.finishClose(ABNORMAL);
    expect(client.getView().phase).toBe('reconnecting');
    expect(client.getView().basket).toEqual(SAMPLE);
    expect(client.actions.send(SCAN)).toBeNull();
    browser.clock.advance(1_000);
    browser.socket(1).accept();
    expect(client.getView().phase).toBe('reconnecting');
    expect(client.actions.send(SCAN)).toBeNull();
    expect(browser.socket(1).sent).toEqual([]);
  });

  it('[T07] never reconnects after a sessionEnded close, and keeps nothing of the old lane (EC-PAIR-30)', () => {
    const { browser, client, socket } = live();
    socket.deliver(cardEvent(cardOf('req-a', 1)));
    socket.deliver(pairingStateOf(0, 'issued'));
    socket.deliver(errorOf('sessionExpired'));
    socket.finishClose(SESSION_ENDED);
    expect(client.getView()).toEqual({ ...INITIAL_VIEW, phase: 'ended' });
    expect(browser.clock.pending).toBe(0);
    browser.clock.advance(60 * 60_000);
    expect(browser.sockets).toHaveLength(1);
    expect(client.actions.send(SCAN)).toBeNull();
  });

  it('[T07] a reconnect that finds the session gone ends it and stops', () => {
    const { browser, client, socket } = live();
    socket.finishClose(ABNORMAL);
    browser.clock.advance(1_000);
    browser.socket(1).finishClose(SESSION_ENDED);
    expect(client.getView()).toEqual({ ...INITIAL_VIEW, phase: 'ended' });
    expect(browser.clock.pending).toBe(0);
  });

  it('[T07] after a reconnect the snapshot replaces local state, cards included (EC-DELIV-05)', () => {
    const { browser, client, socket } = live();
    const card = cardOf('req-a', 2, { status: 'DELIVERED' });
    socket.deliver(cardEvent(card));
    socket.deliver(cardEvent(cardOf('req-old', 4, { status: 'EXPIRED' })));
    socket.deliver(pairingStateOf(0, 'issued'));
    socket.deliver(sessionWarningOf(browser.clock.now + 120_000));
    socket.finishClose(ABNORMAL);
    expect(client.getView().cards).toHaveLength(2);

    browser.clock.advance(1_000);
    const next = browser.socket(1);
    next.accept();
    const replacement = basketOf({ revision: 5, lines: [coffee1, rice1] });
    next.deliver(snapshotOf(replacement, { serverTime: browser.clock.now + 250 }));
    const view = client.getView();
    expect(view.phase).toBe('live');
    expect(view.basket).toEqual(replacement);
    expect(view.cards).toEqual([]);
    expect(view.pairing).toBeNull();
    expect(view.sessionExpiresAt).toBeNull();
    expect(view.serverClockOffsetMs).toBe(250);

    // The server sends each open card again with the same ID: one card is shown.
    next.deliver(cardEvent(card));
    expect(client.getView().cards).toEqual([card]);
  });

  it('[T07] the close of a socket the client already left changes nothing', () => {
    const { browser, client, socket } = live();
    socket.deliver(deltaOn(SAMPLE, [tea1], { fromRevision: 5, revision: 6 }));
    expect(socket.closedByClient).toBe(true);
    const delays = browser.clock.pendingDelays();
    const view = client.getView();
    socket.finishClose(1_000);
    expect(browser.clock.pendingDelays()).toEqual(delays);
    expect(client.getView()).toBe(view);
  });
});

describe('[T13] gaps, repeats and older updates', () => {
  it('[T13] a delta that skips a revision makes the client leave its socket and reconnect for a snapshot', () => {
    const { browser, client, socket } = live();
    socket.deliver(deltaOn(SAMPLE, [tea1], { fromRevision: 4, revision: 5 }));
    expect(socket.closedByClient).toBe(true);
    expect(socket.clientCloseCode).toBe(1_000);
    expect(client.getView().phase).toBe('reconnecting');
    expect(client.getView().basket).toEqual(SAMPLE);
    expect(client.actions.send(SCAN)).toBeNull();

    expect(onlyDelay(browser)).toBe(1_000);
    browser.clock.advance(1_000);
    const next = browser.socket(1);
    next.accept();
    const current = basketOf({ revision: 5, lines: [coffee2, rice1, tea1] });
    next.deliver(snapshotOf(current));
    expect(client.getView()).toMatchObject({ phase: 'live', basket: current });
  });

  it('[T13] a repeated or older delta changes nothing and keeps the socket', () => {
    const { browser, client, socket } = live();
    const change = deltaOn(SAMPLE, [coffee1]);
    socket.deliver(change);
    const view = client.getView();
    expect(view.basket?.revision).toBe(4);
    socket.deliver(change);
    socket.deliver(deltaOn(SAMPLE, [coffee2], { fromRevision: 1, revision: 2 }));
    expect(client.getView()).toBe(view);
    expect(socket.closedByClient).toBe(false);
    expect(browser.sockets).toHaveLength(1);
  });

  it('[T13] a replayed older card never replaces a newer one', () => {
    const { client, socket } = live();
    const newer = cardOf('req-a', 3, { status: 'DISCUSS' });
    socket.deliver(cardEvent(newer, 'CardUpdate'));
    socket.deliver(cardEvent(cardOf('req-a', 1)));
    expect(client.getView().cards).toEqual([newer]);
  });
});

describe('[T13] heartbeats', () => {
  it('[T13] sends the first heartbeat as soon as the snapshot arrives, then one every heartbeatMs', () => {
    const { browser, socket } = live(snapshotOf(SAMPLE, { heartbeatMs: 5_000 }));
    expect(socket.commandsOf('Heartbeat')).toHaveLength(1);
    browser.clock.advance(4_999);
    expect(socket.commandsOf('Heartbeat')).toHaveLength(1);
    browser.clock.advance(1);
    expect(socket.commandsOf('Heartbeat')).toHaveLength(2);
    browser.clock.advance(5_000);
    const beats = socket.commandsOf('Heartbeat');
    expect(beats).toHaveLength(3);
    for (const beat of beats) {
      expect(CashierCommandSchema.safeParse(beat).success).toBe(true);
      expect(Object.keys(beat).sort()).toEqual(['actionId', 'type']);
    }
    expect(new Set(beats.map((beat) => beat.actionId)).size).toBe(3);
  });

  it('[T13] sends no heartbeat before a snapshot, and none once the socket closes', () => {
    const { browser } = started();
    const first = browser.socket(0);
    first.accept();
    browser.clock.advance(60_000);
    expect(first.sent).toEqual([]);
    first.deliver(snapshotOf(SAMPLE, { heartbeatMs: 1_000 }));
    expect(first.commandsOf('Heartbeat')).toHaveLength(1);
    first.finishClose(ABNORMAL);
    browser.clock.advance(60_000);
    expect(first.commandsOf('Heartbeat')).toHaveLength(1);
    for (const later of browser.sockets.slice(1)) expect(later.sent).toEqual([]);
  });

  it('[T13] a Reset snapshot sends a heartbeat at once and then keeps its own interval', () => {
    const { browser, socket } = live(snapshotOf(SAMPLE, { heartbeatMs: 5_000 }));
    browser.clock.advance(2_000);
    socket.deliver(snapshotOf(basketOf({ id: 'basket-b', generation: 1 }), { heartbeatMs: 1_000 }));
    expect(socket.commandsOf('Heartbeat')).toHaveLength(2);
    browser.clock.advance(999);
    expect(socket.commandsOf('Heartbeat')).toHaveLength(2);
    browser.clock.advance(1);
    expect(socket.commandsOf('Heartbeat')).toHaveLength(3);
    browser.clock.advance(3_000);
    expect(socket.commandsOf('Heartbeat')).toHaveLength(6);
  });

  it('[T13] heartbeats are never listed among the commands sent', () => {
    const { browser, client } = live(snapshotOf(SAMPLE, { heartbeatMs: 1_000 }));
    browser.clock.advance(10_000);
    expect(client.getView().recent).toEqual([]);
  });
});

describe('[F09] sending commands', () => {
  it('[F09] sends nothing and returns null unless live', () => {
    const browser = fakeBrowser();
    const client = createRegisterClient(browser.deps);
    expect(client.actions.send(SCAN)).toBeNull();
    client.start();
    expect(client.actions.send(SCAN)).toBeNull();
    browser.socket(0).accept();
    expect(client.actions.send(SCAN)).toBeNull();
    browser.socket(0).finishClose(SESSION_ENDED);
    expect(client.actions.send(SCAN)).toBeNull();
    expect(browser.socket(0).sent).toEqual([]);
    expect(browser.randomDraws()).toBe(0);
  });

  it('[F09] gives each send a new valid action ID, and sends exactly the command with it', () => {
    const { client, socket } = live();
    const before = socket.sent.length;
    const ready: CommandDraft = { type: 'Ready', generation: 0 };
    const ids = [sendOrFail(client, SCAN), sendOrFail(client, SCAN), sendOrFail(client, ready)];
    expect(new Set(ids).size).toBe(3);
    for (const id of ids) expect(ActionIdSchema.safeParse(id).success).toBe(true);
    expect(socket.commands().slice(before)).toEqual([
      { ...SCAN, actionId: ids[0] },
      { ...SCAN, actionId: ids[1] },
      { ...ready, actionId: ids[2] },
    ]);
  });

  it('[F09] never reuses an action ID, even when the random source repeats itself', () => {
    const repeating = fakeBrowser({ randomBytes: (length) => new Uint8Array(length) });
    const { client, socket } = live(snapshotOf(SAMPLE), repeating);
    for (let click = 0; click < 30; click += 1) sendOrFail(client, SCAN);
    const ids = socket.commands().map((command) => command.actionId);
    expect(ids).toHaveLength(31);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('[F09] sends a command only if it passes the command schema', () => {
    const { client, socket } = live();
    const sentBefore = [...socket.sent];
    const invalid: unknown[] = [
      {
        type: 'SetQuantity',
        generation: 0,
        lineId: 'line-coffee',
        expectedLineVersion: 2,
        absoluteQuantity: 150,
      },
      { type: 'Scan', generation: 0, sku: 'TEA', unitPricePaise: 1 },
      { type: 'Scan', generation: -1, sku: 'TEA' },
      { type: 'Refund', generation: 0 },
    ];
    for (const draft of invalid) expect(client.actions.send(draft as CommandDraft)).toBeNull();
    expect(socket.sent).toEqual(sentBefore);
    expect(client.getView().recent).toEqual([]);
  });

  it('[F09] lists each send except CardRendered and Heartbeat, and fills in its Ack', () => {
    const { client, socket } = live();
    const scan = sendOrFail(client, SCAN);
    sendOrFail(client, {
      type: 'CardRendered',
      generation: 0,
      requestId: RequestIdSchema.parse('req-a'),
      requestVersion: 1,
    });
    expect(client.getView().recent).toEqual([{ actionId: scan, command: SCAN, result: null }]);
    socket.deliver(ackOf(scan, { outcome: 'rejected', reason: 'unknownItem' }));
    expect(client.getView().recent).toEqual([
      { actionId: scan, command: SCAN, result: { outcome: 'rejected', reason: 'unknownItem' } },
    ]);
  });

  it('[F09] sends nothing again after a reconnect', () => {
    const { browser, client, socket } = live();
    sendOrFail(client, SCAN);
    sendOrFail(client, { type: 'Ready', generation: 0 });
    socket.finishClose(ABNORMAL);
    browser.clock.advance(1_000);
    const next = browser.socket(1);
    next.accept();
    next.deliver(snapshotOf(SAMPLE));
    expect(next.commands().map((command) => command.type)).toEqual(['Heartbeat']);
  });
});

describe('[F09] opening a lane', () => {
  it('[F09] posts to the lane route, shows the lane while its socket connects, then goes live', async () => {
    const { browser, client } = withoutSession();
    client.actions.openLane('empty');
    expect(client.getView().phase).toBe('opening');
    const call = browser.laneCall(0);
    expect(call.url).toBe('https://register.example.com/api/demo/lanes');
    expect(call.init).toMatchObject({ method: 'POST', credentials: 'same-origin', body: '{}' });

    call.answer(laneResponse(201, { lane: 'Lane 7Q' }));
    await settle();
    expect(client.getView()).toEqual({ ...INITIAL_VIEW, phase: 'connecting', lane: LANE });
    const socket = browser.socket(1);
    expect(socket.url).toBe('wss://register.example.com/register/events');
    socket.accept();
    socket.deliver(snapshotOf(basketOf()));
    expect(client.getView().phase).toBe('live');
    expect(socket.commandsOf('LoadSample')).toEqual([]);
  });

  it('[F09] asks for a lane only with no lane or after the session ended', () => {
    const browser = fakeBrowser();
    const client = createRegisterClient(browser.deps);
    client.actions.openLane('empty');
    client.start();
    client.actions.openLane('empty');
    browser.socket(0).accept();
    browser.socket(0).deliver(snapshotOf(SAMPLE));
    client.actions.openLane('empty');
    browser.socket(0).finishClose(ABNORMAL);
    client.actions.openLane('empty');
    expect(browser.laneCalls).toHaveLength(0);

    const opening = withoutSession();
    opening.client.actions.openLane('empty');
    opening.client.actions.openLane('sample');
    expect(opening.browser.laneCalls).toHaveLength(1);
  });

  it('[F09] reports why a lane request failed and returns to the phase it came from', async () => {
    const cases: [string, (call: LaneCall) => void, LaneError][] = [
      ['429', (call) => call.answer(laneResponse(429, {})), 'rateLimited'],
      ['403', (call) => call.answer(laneResponse(403, {})), 'refused'],
      ['500', (call) => call.answer(laneResponse(500, {})), 'unavailable'],
      ['network failure', (call) => call.reject(new TypeError('Failed to fetch')), 'unavailable'],
      ['201 without JSON', (call) => call.answer(unreadableResponse(201)), 'unavailable'],
    ];
    for (const [name, answer, laneError] of cases) {
      const fresh = withoutSession();
      fresh.client.actions.openLane('empty');
      answer(fresh.browser.laneCall(0));
      await settle();
      expect(fresh.client.getView(), name).toEqual({ ...INITIAL_VIEW, laneError });
      expect(fresh.browser.sockets, name).toHaveLength(1);

      const ended = live();
      ended.socket.finishClose(SESSION_ENDED);
      ended.client.actions.openLane('empty');
      answer(ended.browser.laneCall(0));
      await settle();
      expect(ended.client.getView(), name).toEqual({ ...INITIAL_VIEW, phase: 'ended', laneError });
    }
  });

  it('[F09] a failed lane request can be made again', async () => {
    const { browser, client } = withoutSession();
    client.actions.openLane('empty');
    browser.laneCall(0).answer(laneResponse(429, {}));
    await settle();
    client.actions.openLane('empty');
    expect(client.getView()).toMatchObject({ phase: 'opening', laneError: null });
    browser.laneCall(1).answer(laneResponse(201, { lane: 'Lane 7Q' }));
    await settle();
    expect(client.getView()).toMatchObject({ phase: 'connecting', lane: LANE, laneError: null });
  });

  it('[F09] a new lane started with the sample gets LoadSample once, on its first snapshot at revision 0', async () => {
    const { browser, client, socket } = await openedLane('sample');
    socket.deliver(snapshotOf(basketOf({ revision: 0 })));
    const loads = socket.commandsOf('LoadSample');
    expect(loads).toHaveLength(1);
    expect(loads[0]).toMatchObject({ type: 'LoadSample', generation: 0 });
    expect(CashierCommandSchema.safeParse(loads[0]).success).toBe(true);
    expect(client.getView().recent.map((entry) => entry.command)).toEqual([
      { type: 'LoadSample', generation: 0 },
    ]);

    // Not again after a reconnect, nor for the next generation.
    socket.finishClose(ABNORMAL);
    browser.clock.advance(1_000);
    const next = browser.socket(2);
    next.accept();
    next.deliver(snapshotOf(basketOf({ revision: 0 })));
    next.deliver(snapshotOf(basketOf({ id: 'basket-b', generation: 1, revision: 0 })));
    expect(next.commandsOf('LoadSample')).toEqual([]);
  });

  it('[F09] sends no LoadSample when the first snapshot of the new lane is past revision 0', async () => {
    const { browser, socket } = await openedLane('sample');
    socket.deliver(snapshotOf(basketOf({ revision: 2, lines: [tea1] })));
    socket.finishClose(ABNORMAL);
    browser.clock.advance(1_000);
    const next = browser.socket(2);
    next.accept();
    next.deliver(snapshotOf(basketOf({ revision: 0 })));
    expect([...socket.commandsOf('LoadSample'), ...next.commandsOf('LoadSample')]).toEqual([]);
  });

  it('[F09] a sessionEnded close before the new lane sent its snapshot ends that session', async () => {
    const { browser, client, socket } = await openedLane('sample');
    socket.finishClose(SESSION_ENDED);
    expect(client.getView()).toEqual({ ...INITIAL_VIEW, phase: 'ended' });
    expect(browser.clock.pending).toBe(0);
  });
});

describe('[F09] client lifecycle', () => {
  it("[F09] survives StrictMode's mount, unmount and mount with one socket and no stray timer", () => {
    const browser = fakeBrowser();
    const client = createRegisterClient(browser.deps);
    client.start();
    client.stop();
    client.start();
    expect(browser.sockets).toHaveLength(2);
    expect(browser.socket(0).closedByClient).toBe(true);
    expect(browser.socket(1).closedByClient).toBe(false);
    expect(browser.clock.pending).toBe(0);

    // The browser reports the close the client asked for: nothing follows from it.
    browser.socket(0).finishClose(1_000);
    expect(browser.clock.pending).toBe(0);
    expect(client.getView().phase).toBe('connecting');

    const socket = browser.socket(1);
    socket.accept();
    socket.deliver(snapshotOf(SAMPLE));
    expect(client.getView().phase).toBe('live');
    expect(socket.commands().map((command) => command.type)).toEqual(['Heartbeat']);
    expect(browser.socket(0).sent).toEqual([]);
    expect(browser.clock.pending).toBe(1);
  });

  it('[F09] a stopped client schedules nothing and sends nothing', () => {
    const { browser, client, socket } = live();
    expect(browser.clock.pending).toBe(1);
    client.stop();
    expect(socket.closedByClient).toBe(true);
    expect(browser.clock.pending).toBe(0);
    socket.finishClose(1_000);
    browser.clock.advance(60 * 60_000);
    expect(browser.sockets).toHaveLength(1);
    expect(socket.commandsOf('Heartbeat')).toHaveLength(1);
    expect(client.actions.send(SCAN)).toBeNull();

    const retrying = started();
    retrying.browser.socket(0).finishClose(ABNORMAL);
    expect(retrying.browser.clock.pending).toBe(1);
    retrying.client.stop();
    expect(retrying.browser.clock.pending).toBe(0);
  });

  it('[F09] ignores a lane answer that arrives after the client stopped', async () => {
    const { browser, client } = withoutSession();
    client.actions.openLane('sample');
    client.stop();
    browser.laneCall(0).answer(laneResponse(201, { lane: 'Lane 7Q' }));
    await settle();
    expect(browser.sockets).toHaveLength(1);
    client.start();
    expect(browser.sockets).toHaveLength(2);
    expect(client.getView().phase).toBe('connecting');
  });

  it('[F09] two clients share no state', () => {
    const browser = fakeBrowser();
    const first = createRegisterClient(browser.deps);
    const second = createRegisterClient(browser.deps);
    first.start();
    second.start();
    browser.socket(0).accept();
    browser.socket(0).deliver(snapshotOf(SAMPLE));
    expect(first.getView().phase).toBe('live');
    expect(second.getView().phase).toBe('connecting');
    sendOrFail(first, SCAN);
    expect(second.actions.send(SCAN)).toBeNull();
    expect(browser.socket(1).sent).toEqual([]);
    browser.socket(1).finishClose(SESSION_ENDED);
    expect(second.getView().phase).toBe('noLane');
    expect(first.getView().phase).toBe('live');
  });

  it('[F09] tells subscribers about each change of the view, and stops when they unsubscribe', () => {
    const browser = fakeBrowser();
    const client = createRegisterClient(browser.deps);
    let calls = 0;
    const unsubscribe = client.subscribe(() => {
      calls += 1;
    });
    client.start();
    expect(calls).toBe(0);
    const socket = browser.socket(0);
    socket.accept();
    socket.deliver(snapshotOf(SAMPLE));
    expect(calls).toBe(1);
    const view = client.getView();
    socket.deliver(deltaOn(SAMPLE, [coffee2], { fromRevision: 1, revision: 2 }));
    expect(client.getView()).toBe(view);
    expect(calls).toBe(1);
    unsubscribe();
    socket.deliver(cardEvent(cardOf('req-a', 1)));
    expect(calls).toBe(1);
    expect(client.getView().cards).toHaveLength(1);
  });
});

describe('[F09] a lost and returned connection, and the feed health', () => {
  it('[F09] a request that closed meanwhile is told at the Ack of the first heartbeat, not at the snapshot', () => {
    const { browser, client, socket } = live();
    const gone = cardOf('req-gone', 2, { status: 'DELIVERED' });
    const kept = cardOf('req-kept', 2, { status: 'DELIVERED' });
    socket.deliver(cardEvent(gone));
    socket.deliver(cardEvent(kept));
    socket.finishClose(ABNORMAL);
    browser.clock.advance(1_000);
    const next = browser.socket(1);
    next.accept();
    next.deliver(snapshotOf(SAMPLE));
    next.deliver(cardEvent(kept));
    expect(client.getView().closedWhileDisconnected).toEqual([]);

    const [beat] = next.commandsOf('Heartbeat');
    expect(beat, 'the page sent a heartbeat at once').toBeDefined();
    next.deliver(ackOf(String(beat!.actionId)));
    expect(client.getView().closedWhileDisconnected).toEqual([gone]);
  });

  it('[F09] a snapshot that only tells the feed health sends no heartbeat and leaves the interval as it was', () => {
    const { browser, client, socket } = live(snapshotOf(SAMPLE, { heartbeatMs: 5_000 }));
    browser.clock.advance(2_000);
    const delays = browser.clock.pendingDelays();
    expect(delays).toEqual([3_000]);

    for (const sourceHealth of ['stale', 'live'] as const) {
      socket.deliver(
        snapshotOf(basketOf({ revision: 3, lines: [coffee2, rice1], sourceHealth }), {
          heartbeatMs: 1_000,
        }),
      );
      expect(client.getView().basket?.sourceHealth, 'the health was taken').toBe(sourceHealth);
      expect(socket.commandsOf('Heartbeat')).toHaveLength(1);
      expect(browser.clock.pendingDelays()).toEqual(delays);
    }
    browser.clock.advance(3_000);
    expect(socket.commandsOf('Heartbeat')).toHaveLength(2);
    browser.clock.advance(5_000);
    expect(socket.commandsOf('Heartbeat')).toHaveLength(3);
    expect(socket.closedByClient).toBe(false);

    // The next reconnect is made as soon as after any first loss.
    socket.finishClose(ABNORMAL);
    expect(onlyDelay(browser)).toBe(1_000);
  });
});

describe('[F09] inbound messages', () => {
  it('[F09] a message that does not parse changes nothing', () => {
    const { client, socket } = live();
    const view = client.getView();
    for (const data of [
      new ArrayBuffer(4),
      new TextEncoder().encode(JSON.stringify(cardEvent(cardOf('req-a', 1)))),
      'not json',
      '{"type":"Snapshot"}',
      JSON.stringify({ ...cardEvent(cardOf('req-a', 1)), extra: 1 }),
    ]) {
      socket.deliverRaw(data);
    }
    expect(client.getView()).toBe(view);
    expect(socket.closedByClient).toBe(false);
  });
});
