import type { LaneLabel, LanePairingStatus } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { Secret } from '../../config/index.js';
import { createLineCapture, createLogger } from '../../logging/index.js';
import { createRegisterServices, type CashierSession } from '../../services/index.js';
import { createSessionCookies } from './cookie.js';
import { SESSION_COOKIE_NAME, createSessionStore } from './index.js';
import {
  MINUTE,
  START_MS,
  TEST_SECRET,
  callHandle,
  closesIn,
  configFrom,
  countingRandom,
  createBench,
  endCall,
  laneLabel,
  linkCall,
  openLane,
  partsOf,
  productionSource,
  scopeOf,
  act,
  warningsIn,
  type Bench,
} from './test-support.js';

const LANE_A = laneLabel('Lane 1234');
const LANE_B = laneLabel('Lane 5678');
const CALL_A = callHandle('call-a');

/** Lets every promise callback and put-off delivery run, without moving time. */
async function settle(bench: Bench): Promise<void> {
  await bench.scheduler.advanceByAsync(0);
}

/** The session is live: its cookie reaches it and its lane is open. */
function expectLive(bench: Bench, cookie: string, session: CashierSession): void {
  expect(bench.sessions.authenticate(cookie)).toBe(session);
  expect(bench.services.store.hasLane(session.capability.lane)).toBe(true);
}

describe('[T15] the session cookie', () => {
  it('[T15] open gives a session for its lane only and an HttpOnly, SameSite=Strict cookie for the browser session', () => {
    const bench = createBench();
    const { opened } = openLane(bench, LANE_A);
    expect(opened.session.capability).toEqual({ kind: 'lane', lane: LANE_A });
    expect(Object.isFrozen(opened)).toBe(true);
    expect(Object.isFrozen(opened.session)).toBe(true);
    expect(Object.isFrozen(opened.session.capability)).toBe(true);
    expect(opened.setCookie).toMatch(
      /^hmc_session=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict$/,
    );
    expect(SESSION_COOKIE_NAME).toBe('hmc_session');
  });

  it('[T15] in production the cookie is also Secure, and still has no Domain, Max-Age or Expires', () => {
    const bench = createBench({ env: productionSource() });
    const { opened } = openLane(bench, LANE_A);
    expect(opened.setCookie).toMatch(
      /^hmc_session=[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Strict; Secure$/,
    );
  });

  it('[T15] the session ID is 32 bytes from the random source, drawn at open and never while building', () => {
    const random = countingRandom(11);
    const bench = createBench({ random });
    const before = random.draws();
    const { opened } = openLane(bench, LANE_A);
    const { id } = partsOf(opened.setCookie);
    expect(Buffer.from(id, 'base64url')).toHaveLength(32);
    // The lane's own draws (event IDs) come first; the session draws eight 32-bit values.
    expect(random.draws() - before).toBeGreaterThanOrEqual(8);
    const other = openLane(bench, LANE_B);
    expect(partsOf(other.opened.setCookie).id).not.toBe(id);
  });

  it('[T15] authenticate returns the very object open returned, among other cookies too', () => {
    const bench = createBench();
    const { opened, cookie } = openLane(bench, LANE_A);
    expect(bench.sessions.authenticate(cookie)).toBe(opened.session);
    expect(bench.sessions.authenticate(`theme=dark; ${cookie}; lang=en`)).toBe(opened.session);
    expect(bench.sessions.authenticate(`theme=dark;${cookie} ;lang=en`)).toBe(opened.session);
  });

  it('[T15] authenticate gives null, without throwing, for any cookie that names no live session', () => {
    const bench = createBench();
    const { opened, cookie } = openLane(bench, LANE_A);
    const value = cookie.slice(cookie.indexOf('=') + 1);
    const { id, mac } = partsOf(opened.setCookie);
    const flipped = `${mac.slice(0, -2)}${mac.at(-2) === 'A' ? 'B' : 'A'}${mac.slice(-1)}`;
    const sameKey = createSessionCookies({ secret: new Secret(TEST_SECRET), secure: false });
    const otherKey = createSessionCookies({ secret: new Secret('o'.repeat(48)), secure: false });
    const unknownId = sameKey.drawId(countingRandom(99));

    const refused: (string | undefined)[] = [
      undefined,
      '',
      ';;;',
      'theme=dark',
      'hmc_session',
      'hmc_session=',
      `HMC_SESSION=${value}`,
      `hmc_session_x=${value}`,
      `hmc_session=${id}`,
      `hmc_session=${id}.`,
      `hmc_session=.${mac}`,
      `hmc_session=${value}x`,
      `hmc_session=${value.slice(1)}`,
      `hmc_session=${id}.${mac}.${mac}`,
      `hmc_session="${value}"`,
      `hmc_session=${value.replace('.', '%2E')}`,
      `hmc_session=${encodeURIComponent(value).replace(/[A-Za-z]/, (letter) => `%${letter.charCodeAt(0).toString(16)}`)}`,
      'hmc_session=%E0%A4%A',
      'hmc_session=%',
      `hmc_session=${id}.${flipped}`,
      `hmc_session=${id}.${mac.toLowerCase() === mac ? mac.toUpperCase() : mac.toLowerCase()}`,
      `hmc_session=${otherKey.valueFor(id)}`,
      `hmc_session=${sameKey.valueFor(unknownId)}`,
      `hmc_session=${mac}.${id}`,
      `${cookie}; ${cookie}`,
      `${cookie}; hmc_session=${sameKey.valueFor(unknownId)}`,
      `x=${'y'.repeat(16_000)}; hmc_session=${'z'.repeat(16_000)}`,
    ];
    for (const header of refused) {
      expect(() => bench.sessions.authenticate(header)).not.toThrow();
      expect(bench.sessions.authenticate(header)).toBeNull();
    }
    for (const notText of [42, null, {}, ['hmc_session'], Symbol('cookie')]) {
      const header = notText as unknown as string;
      expect(() => bench.sessions.authenticate(header)).not.toThrow();
      expect(bench.sessions.authenticate(header)).toBeNull();
    }
    // The same ID under the right MAC still works: only the cases above were refused.
    expect(bench.sessions.authenticate(`hmc_session=${sameKey.valueFor(id)}`)).toBe(opened.session);
  });

  it('[T15] a session that has ended is refused by its cookie', () => {
    const bench = createBench();
    const { cookie } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(30 * MINUTE);
    expect(bench.sessions.authenticate(cookie)).toBeNull();
  });

  it('[T14] a second store with the same session secret authenticates no cookie of the first', () => {
    // Each instance has its own random source, as each process has its own.
    const first = createBench({ random: countingRandom(21) });
    const second = createBench({ random: countingRandom(22) });
    expect(first.config.sessionSecret.reveal()).toBe(second.config.sessionSecret.reveal());
    const a = openLane(first, LANE_A);
    const b = openLane(second, LANE_A);
    expect(second.sessions.authenticate(a.cookie)).toBeNull();
    expect(first.sessions.authenticate(b.cookie)).toBeNull();
    expect(first.sessions.authenticate(a.cookie)).toBe(a.opened.session);
    expect(second.sessions.authenticate(b.cookie)).toBe(b.opened.session);
    expect(second.sessions.touch(a.opened.session)).toBe(false);
    expect(second.sessions.warning(a.opened.session)).toBeNull();
  });
});

describe('[T01] idle sessions', () => {
  it('[T01] with the default timings the warning comes at 28 minutes and the session ends at 30, closing its lane (EC-PAIR-28, EC-PAIR-31)', () => {
    const bench = createBench();
    const { opened, cookie, messages } = openLane(bench, LANE_A);
    const { session } = opened;

    bench.scheduler.advanceBy(28 * MINUTE - 1);
    expect(warningsIn(messages)).toEqual([]);
    expect(bench.sessions.warning(session)).toBeNull();

    bench.scheduler.advanceBy(1);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE]);
    expect(bench.sessions.warning(session)).toBe(START_MS + 30 * MINUTE);

    bench.scheduler.advanceBy(2 * MINUTE - 1);
    expectLive(bench, cookie, session);
    expect(closesIn(messages)).toBe(0);
    expect(bench.closedByStore).toEqual([]);

    bench.scheduler.advanceBy(1);
    expect(bench.closedByStore).toEqual([LANE_A]);
    expect(messages.at(-1)).toEqual({ kind: 'laneClosed' });
    expect(closesIn(messages)).toBe(1);
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
    expect(bench.services.store.current(LANE_A)).toBeNull();
    expect(bench.services.pairing.laneView(LANE_A)).toBeNull();
    expect(bench.sessions.touch(session)).toBe(false);
    expect(bench.sessions.warning(session)).toBeNull();
    expect(bench.sessions.authenticate(cookie)).toBeNull();

    bench.scheduler.advanceBy(120 * MINUTE);
    expect(bench.closedByStore).toEqual([LANE_A]);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE]);
  });

  it('[T01] configured timings set the warning and the expiry', () => {
    const bench = createBench({ env: { SESSION_IDLE_MS: '600000', SESSION_WARN_MS: '60000' } });
    const { opened, messages } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(9 * MINUTE - 1);
    expect(warningsIn(messages)).toEqual([]);
    bench.scheduler.advanceBy(1);
    expect(warningsIn(messages)).toEqual([START_MS + 10 * MINUTE]);
    bench.scheduler.advanceBy(MINUTE - 1);
    expect(bench.sessions.touch(opened.session)).toBe(true);
    bench.scheduler.advanceBy(10 * MINUTE - 1);
    expect(bench.services.store.hasLane(LANE_A)).toBe(true);
    bench.scheduler.advanceBy(1);
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
  });

  it('[T01] touch restarts the idle period and withdraws a standing warning exactly once', () => {
    const bench = createBench();
    const { opened, cookie, messages } = openLane(bench, LANE_A);
    const { session } = opened;
    bench.scheduler.advanceBy(29 * MINUTE);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE]);

    const touchedAt = bench.scheduler.now();
    expect(bench.sessions.touch(session)).toBe(true);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE, null]);
    expect(bench.sessions.warning(session)).toBeNull();
    expect(bench.sessions.touch(session)).toBe(true);
    expect(bench.sessions.touch(session)).toBe(true);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE, null]);

    bench.scheduler.advanceTo(touchedAt + 28 * MINUTE - 1);
    expect(warningsIn(messages)).toHaveLength(2);
    expectLive(bench, cookie, session);
    bench.scheduler.advanceBy(1);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE, null, touchedAt + 30 * MINUTE]);
    expect(bench.sessions.warning(session)).toBe(touchedAt + 30 * MINUTE);
    bench.scheduler.advanceBy(2 * MINUTE - 1);
    expectLive(bench, cookie, session);
    bench.scheduler.advanceBy(1);
    expect(bench.sessions.authenticate(cookie)).toBeNull();
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
  });

  it('[T01] touch before any warning withdraws nothing and moves both deadlines', () => {
    const bench = createBench();
    const { opened, messages } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(10 * MINUTE);
    expect(bench.sessions.touch(opened.session)).toBe(true);
    expect(warningsIn(messages)).toEqual([]);
    bench.scheduler.advanceBy(28 * MINUTE - 1);
    expect(warningsIn(messages)).toEqual([]);
    bench.scheduler.advanceBy(1);
    expect(warningsIn(messages)).toEqual([START_MS + 40 * MINUTE]);
  });

  it('[T01] touch and warning on a session that has ended return false and null and change nothing', () => {
    const bench = createBench();
    const { opened, messages } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(30 * MINUTE);
    const delivered = messages.length;
    const timers = bench.scheduler.pendingCount();
    expect(bench.sessions.touch(opened.session)).toBe(false);
    expect(bench.sessions.warning(opened.session)).toBeNull();
    expect(messages).toHaveLength(delivered);
    expect(bench.scheduler.pendingCount()).toBe(timers);
    bench.scheduler.advanceBy(60 * MINUTE);
    expect(messages).toHaveLength(delivered);
    expect(bench.closedByStore).toEqual([LANE_A]);
  });

  it('[T01] touch and warning know only the objects the store opened', () => {
    const bench = createBench();
    const { messages } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(28 * MINUTE);
    const forged: CashierSession = { capability: { kind: 'lane', lane: LANE_A } };
    expect(bench.sessions.touch(forged)).toBe(false);
    expect(bench.sessions.warning(forged)).toBeNull();
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE]);
    bench.scheduler.advanceBy(2 * MINUTE);
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
  });

  it('[T01] each session keeps its own timer', () => {
    const bench = createBench();
    const a = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(5 * MINUTE);
    const b = openLane(bench, LANE_B);
    bench.scheduler.advanceBy(25 * MINUTE);
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
    expect(bench.sessions.authenticate(a.cookie)).toBeNull();
    expect(warningsIn(a.messages)).toEqual([START_MS + 30 * MINUTE]);
    expectLive(bench, b.cookie, b.opened.session);
    expect(warningsIn(b.messages)).toEqual([]);
    bench.scheduler.advanceBy(3 * MINUTE);
    expect(warningsIn(b.messages)).toEqual([START_MS + 35 * MINUTE]);
    expect(closesIn(b.messages)).toBe(0);
    bench.scheduler.advanceBy(2 * MINUTE);
    expect(bench.services.store.hasLane(LANE_B)).toBe(false);
    expect(bench.closedByStore).toEqual([LANE_A, LANE_B]);
  });
});

describe('[T01] one session per lane', () => {
  it('[T01] a lane with a live session cannot open another', () => {
    const bench = createBench();
    const { opened, cookie } = openLane(bench, LANE_A);
    expect(() => bench.sessions.open(LANE_A)).toThrow('A lane has one session at a time');
    expectLive(bench, cookie, opened.session);
  });

  it('[T01] a lane closed by anything else ends its session without the store closing it again', () => {
    const bench = createBench();
    const { opened, cookie, messages } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(28 * MINUTE);
    bench.services.closeLane(LANE_A);
    expect(closesIn(messages)).toBe(1);
    expect(bench.sessions.authenticate(cookie)).toBeNull();
    expect(bench.sessions.touch(opened.session)).toBe(false);
    expect(bench.sessions.warning(opened.session)).toBeNull();
    bench.scheduler.advanceBy(60 * MINUTE);
    expect(bench.closedByStore).toEqual([]);
    expect(closesIn(messages)).toBe(1);
  });

  it('[T01] a session that has ended never acts for a later session of the same label', async () => {
    const bench = createBench();
    const first = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(30 * MINUTE);
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);

    const second = openLane(bench, LANE_A);
    expect(second.opened.session).not.toBe(first.opened.session);
    expect(second.opened.session.capability).toEqual(first.opened.session.capability);
    expect(bench.sessions.authenticate(first.cookie)).toBeNull();
    expect(bench.sessions.authenticate(second.cookie)).toBe(second.opened.session);

    bench.scheduler.advanceBy(28 * MINUTE);
    const warnedAt = START_MS + 60 * MINUTE;
    expect(warningsIn(second.messages)).toEqual([warnedAt]);
    expect(bench.sessions.warning(second.opened.session)).toBe(warnedAt);
    // The ended object neither sees the new warning nor withdraws it or restarts the timer.
    expect(bench.sessions.warning(first.opened.session)).toBeNull();
    expect(bench.sessions.touch(first.opened.session)).toBe(false);
    await settle(bench);
    expect(warningsIn(second.messages)).toEqual([warnedAt]);
    expect(bench.sessions.warning(second.opened.session)).toBe(warnedAt);
    bench.scheduler.advanceBy(2 * MINUTE);
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
    expect(bench.closedByStore).toEqual([LANE_A, LANE_A]);
  });
});

describe('[T01] sessions with a linked call', () => {
  it('[T01] the idle timer does not run while a call is linked, and runs in full again after the call ends (EC-PAIR-29)', async () => {
    const bench = createBench();
    const { opened, cookie, messages } = openLane(bench, LANE_A);
    const { session } = opened;
    bench.scheduler.advanceBy(28 * MINUTE);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE]);

    const before = messages.length;
    await linkCall(bench, LANE_A, CALL_A);
    await settle(bench);
    expect(bench.services.pairing.laneView(LANE_A)?.state.status).toBe('linked');
    // The standing warning is withdrawn once, after the step that linked the call delivered.
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE, null]);
    const linkedEvent = messages.findIndex(
      (message, index) =>
        index >= before &&
        message.kind === 'event' &&
        message.event.kind === 'pairingChanged' &&
        message.event.payload.status === 'linked',
    );
    const linkedScreen = messages.findIndex(
      (message, index) =>
        index > linkedEvent &&
        message.kind === 'pairing' &&
        message.screen.kind === 'state' &&
        message.screen.status === 'linked',
    );
    const withdrawal = messages.findIndex(
      (message, index) =>
        index >= before && message.kind === 'sessionWarning' && message.expiresAt === null,
    );
    expect(linkedEvent).toBeGreaterThanOrEqual(before);
    expect(linkedScreen).toBeGreaterThan(linkedEvent);
    expect(withdrawal).toBeGreaterThan(linkedScreen);
    expect(bench.sessions.warning(session)).toBeNull();

    bench.scheduler.advanceBy(180 * MINUTE);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE, null]);
    expect(closesIn(messages)).toBe(0);
    expectLive(bench, cookie, session);
    expect(bench.services.pairing.linkOf(CALL_A)?.lane).toBe(LANE_A);
    expect(bench.closedByStore).toEqual([]);

    const timers = bench.scheduler.pendingCount();
    expect(bench.sessions.touch(session)).toBe(true);
    expect(bench.scheduler.pendingCount()).toBe(timers);
    expect(warningsIn(messages)).toHaveLength(2);

    const endedAt = bench.scheduler.now();
    endCall(bench, CALL_A);
    expect(bench.services.pairing.laneView(LANE_A)?.state.status).toBe('idle');
    bench.scheduler.advanceBy(28 * MINUTE - 1);
    expect(warningsIn(messages)).toHaveLength(2);
    bench.scheduler.advanceBy(1);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE, null, endedAt + 30 * MINUTE]);
    bench.scheduler.advanceBy(2 * MINUTE - 1);
    expectLive(bench, cookie, session);
    bench.scheduler.advanceBy(1);
    expect(bench.sessions.authenticate(cookie)).toBeNull();
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
    expect(messages.at(-1)).toEqual({ kind: 'laneClosed' });
  });

  it('[T01] a link that forms with no warning standing withdraws nothing', async () => {
    const bench = createBench();
    const { messages } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(5 * MINUTE);
    await linkCall(bench, LANE_A, CALL_A);
    await settle(bench);
    bench.scheduler.advanceBy(60 * MINUTE);
    expect(warningsIn(messages)).toEqual([]);
    expect(bench.services.store.hasLane(LANE_A)).toBe(true);
  });

  it('[T01] Reset of a linked lane ends the link, so the full idle period starts again then', async () => {
    const bench = createBench();
    const { opened, cookie, messages } = openLane(bench, LANE_A);
    await linkCall(bench, LANE_A, CALL_A);
    bench.scheduler.advanceBy(45 * MINUTE);
    const resetAt = bench.scheduler.now();
    const reset = await act(bench, LANE_A, {
      type: 'Reset',
      generation: scopeOf(bench, LANE_A).generation,
    });
    expect(reset.outcome).toBe('applied');
    expect(bench.services.pairing.linkOf(CALL_A)).toBeNull();
    bench.scheduler.advanceBy(28 * MINUTE - 1);
    expect(warningsIn(messages)).toEqual([]);
    bench.scheduler.advanceBy(1);
    expect(warningsIn(messages)).toEqual([resetAt + 30 * MINUTE]);
    bench.scheduler.advanceBy(2 * MINUTE - 1);
    expectLive(bench, cookie, opened.session);
    bench.scheduler.advanceBy(1);
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
  });

  it('[T01] End of a linked lane ends the link, so the full idle period starts again then', async () => {
    const bench = createBench();
    const { messages } = openLane(bench, LANE_A);
    await linkCall(bench, LANE_A, CALL_A);
    bench.scheduler.advanceBy(45 * MINUTE);
    const endedAt = bench.scheduler.now();
    const ended = await act(bench, LANE_A, {
      type: 'End',
      generation: scopeOf(bench, LANE_A).generation,
      state: 'SCANNING',
    });
    expect(ended.outcome).toBe('applied');
    bench.scheduler.advanceBy(28 * MINUTE - 1);
    expect(warningsIn(messages)).toEqual([]);
    bench.scheduler.advanceBy(1);
    expect(warningsIn(messages)).toEqual([endedAt + 30 * MINUTE]);
  });

  it('[T01] a linked lane closed by its own close ends the session', async () => {
    const bench = createBench();
    const { opened, cookie, messages } = openLane(bench, LANE_A);
    await linkCall(bench, LANE_A, CALL_A);
    bench.services.closeLane(LANE_A);
    expect(closesIn(messages)).toBe(1);
    expect(bench.sessions.authenticate(cookie)).toBeNull();
    expect(bench.sessions.touch(opened.session)).toBe(false);
    expect(bench.closedByStore).toEqual([]);
  });
});

describe('[T01] a withdrawal put off by a link', () => {
  /** Publishes the lane's pairing status on its current generation, as a pairing step would. */
  function publishPairing(bench: Bench, lane: LaneLabel, status: LanePairingStatus): void {
    bench.services.bus.publish({
      kind: 'pairingChanged',
      ...scopeOf(bench, lane),
      payload: { status, voidReason: status === 'void' ? 'laneReset' : null },
    });
  }

  it('[T01] is dropped when a new warning stands before it could be delivered', async () => {
    const bench = createBench();
    const { opened, messages } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(28 * MINUTE);
    const first = START_MS + 30 * MINUTE;
    expect(warningsIn(messages)).toEqual([first]);

    // In one synchronous run: a link forms and ends, then the next warning falls due.
    publishPairing(bench, LANE_A, 'linked');
    publishPairing(bench, LANE_A, 'idle');
    bench.scheduler.advanceBy(28 * MINUTE);
    const second = START_MS + 58 * MINUTE;
    await settle(bench);
    expect(warningsIn(messages)).toEqual([first, second]);
    expect(bench.sessions.warning(opened.session)).toBe(second);
  });

  it('[T01] never reaches a later session of the same label', async () => {
    const bench = createBench();
    const first = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(28 * MINUTE);
    publishPairing(bench, LANE_A, 'linked');
    bench.services.closeLane(LANE_A);
    const second = openLane(bench, LANE_A);
    await settle(bench);
    expect(bench.sessions.authenticate(first.cookie)).toBeNull();
    expect(warningsIn(second.messages)).toEqual([]);
    expect(bench.sessions.warning(second.opened.session)).toBeNull();
  });

  it('[T01] is delivered once even when the link ends before it is', async () => {
    const bench = createBench();
    const { opened, messages } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(28 * MINUTE);
    publishPairing(bench, LANE_A, 'linked');
    publishPairing(bench, LANE_A, 'void');
    expect(bench.sessions.touch(opened.session)).toBe(true);
    await settle(bench);
    expect(warningsIn(messages)).toEqual([START_MS + 30 * MINUTE, null]);
    expect(bench.sessions.warning(opened.session)).toBeNull();
  });
});

describe('[T15] what the store logs', () => {
  it('[T15] no log line carries a cookie value, a session ID, a MAC or the secret', async () => {
    const bench = createBench();
    const a = openLane(bench, LANE_A);
    const b = openLane(bench, LANE_B);
    bench.sessions.authenticate(a.cookie);
    bench.sessions.authenticate('hmc_session=forged');
    bench.scheduler.advanceBy(28 * MINUTE);
    bench.sessions.touch(a.opened.session);
    await linkCall(bench, LANE_A, CALL_A);
    bench.scheduler.advanceBy(30 * MINUTE);
    endCall(bench, CALL_A);
    bench.scheduler.advanceBy(30 * MINUTE);
    expect(bench.services.store.hasLane(LANE_A)).toBe(false);
    expect(bench.services.store.hasLane(LANE_B)).toBe(false);

    const text = bench.capture.lines.join('');
    for (const { opened, cookie } of [a, b]) {
      const { id, mac } = partsOf(opened.setCookie);
      for (const secret of [cookie, id, mac, TEST_SECRET]) expect(text).not.toContain(secret);
    }
  });

  it('[T15] a lane that cannot be closed at expiry is logged with a fixed message, and the session still ends', () => {
    const bench = createBench({
      closeLane: () => {
        throw new Error('the lane could not be closed');
      },
    });
    const { opened, cookie } = openLane(bench, LANE_A);
    bench.scheduler.advanceBy(30 * MINUTE);
    expect(bench.closedByStore).toEqual([LANE_A]);
    expect(bench.sessions.authenticate(cookie)).toBeNull();
    expect(bench.sessions.touch(opened.session)).toBe(false);
    const errors = bench.capture.records().filter((record) => record['level'] === 50);
    expect(errors.map((record) => record['msg'])).toEqual([
      'A lane could not be closed when its session expired.',
    ]);
    const { id, mac } = partsOf(opened.setCookie);
    const text = bench.capture.lines.join('');
    for (const secret of [cookie, id, mac, TEST_SECRET]) expect(text).not.toContain(secret);
  });
});

describe('[F10] building the store', () => {
  it('[F10] building the store draws no random value, starts no timer and writes no log line', () => {
    const config = configFrom({});
    const scheduler = createFakeScheduler(START_MS);
    const capture = createLineCapture();
    const logger = createLogger({ level: 'trace', destination: capture.destination });
    const random = countingRandom(3);
    const shared = { config, logger, clock: scheduler, scheduler, random };
    const services = createRegisterServices({ ...shared, faults: null });
    const before = { draws: random.draws(), timers: scheduler.pendingCount() };
    const sessions = createSessionStore({
      ...shared,
      bus: services.bus,
      closeLane: services.closeLane,
    });
    expect({ draws: random.draws(), timers: scheduler.pendingCount() }).toEqual(before);
    expect(before).toEqual({ draws: 0, timers: 0 });
    expect(capture.lines).toEqual([]);
    expect(Object.isFrozen(sessions)).toBe(true);
  });

  it('[F10] two stores share nothing', () => {
    const bench = createBench();
    const other = createSessionStore({
      config: bench.config,
      logger: createLogger({ destination: createLineCapture().destination }),
      clock: bench.scheduler,
      scheduler: bench.scheduler,
      random: countingRandom(5),
      bus: bench.services.bus,
      closeLane: bench.services.closeLane,
    });
    const { opened, cookie } = openLane(bench, LANE_A);
    expect(other.authenticate(cookie)).toBeNull();
    expect(other.touch(opened.session)).toBe(false);
    expect(other.warning(opened.session)).toBeNull();
  });

  it('[F10] the store refuses timings whose warning does not come before the end of the idle period', () => {
    const bench = createBench();
    const timing = bench.config.timing;
    for (const sessionWarnMs of [timing.sessionIdleMs, timing.sessionIdleMs + 1, 0, 1.5]) {
      expect(() =>
        createSessionStore({
          config: { ...bench.config, timing: { ...timing, sessionWarnMs } },
          logger: createLogger({ destination: createLineCapture().destination }),
          clock: bench.scheduler,
          scheduler: bench.scheduler,
          random: bench.random,
          bus: bench.services.bus,
          closeLane: bench.services.closeLane,
        }),
      ).toThrow(RangeError);
    }
  });
});
