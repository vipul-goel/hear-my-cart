/**
 * The cashier session store: one private session per lane, reached only through an opaque, signed,
 * HttpOnly cookie (docs/TRD.md sections 7.1 and 14; docs/FEATURES.md section 8, sessions and lanes).
 * The rules it keeps are listed on `SessionStore` in ../../services/ports.ts; these notes say how
 * it keeps them.
 *
 * - A session is its object: `open` returns it, `authenticate` returns that same object for its
 *   cookie, and `touch` and `warning` act on that object's own record only. Sessions are held by a
 *   random ID, never by lane label, so a label grants nothing. A session that has ended is dead for
 *   good, even when a later lane draws the same label.
 * - The cookie carries the ID and its MAC under a key derived from the session secret for this one
 *   use (./cookie.ts). The MAC is checked in constant time before the ID is looked up, and an ID is
 *   known only to the store that drew it, so another instance with the same secret knows none.
 * - The idle timer runs on the injected scheduler and starts at `open`. `touch` restarts it and
 *   withdraws a standing warning once. `sessionWarnMs` before the end of the idle period the lane's
 *   register is sent the warning, with the time the session then expires; at the end the session
 *   ends: it is forgotten and leaves the bus first, then its lane is closed through `closeLane`,
 *   which delivers `laneClosed` to the lane last (EC-PAIR-28 and EC-PAIR-31 in
 *   docs/EDGE_CASES.md).
 * - Links: the store listens to the lane on the bus. The lane is linked while the latest
 *   `pairingChanged` delivered for it says `linked`. While linked no idle timer runs, a standing
 *   warning is withdrawn and `touch` starts nothing; when a later `pairingChanged` says anything
 *   else, the full idle period starts again from that moment (EC-PAIR-29).
 * - The bus listener changes only the store's own state and timers. A delivery can arrive in the
 *   middle of a core step, so the one bus call it causes, withdrawing a warning when a link forms,
 *   is made one microtask later, after the delivery has returned; it calls no service. A
 *   `laneClosed` delivered for the lane ends its session without closing the lane again.
 * - Nothing is drawn, scheduled or logged while the store is built. No log line carries a cookie, a
 *   session ID, a MAC or the secret.
 */
import type { EpochMs, LaneLabel } from '@hear-my-cart/contracts';
import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type {
  CashierSession,
  CreateSessionStore,
  LaneMessage,
  OpenedSession,
  SessionStore,
  Unsubscribe,
} from '../../services/ports.js';
import { createSessionCookies } from './cookie.js';

export { SESSION_COOKIE_NAME } from './cookie.js';
export { isAllowedOrigin } from './origin.js';

/**
 * How many session IDs `open` draws before it gives up. A repeat of a live session's 256-bit ID
 * means the random source is broken; the store never lets two sessions share an ID.
 */
const MAX_ID_DRAWS = 4;

/** What the store holds for one session. */
interface SessionRecord {
  readonly id: string;
  readonly lane: LaneLabel;
  readonly session: CashierSession;
  /** False once the session has ended, for good. */
  live: boolean;
  /** True while the latest `pairingChanged` delivered for the lane says `linked`. */
  linked: boolean;
  /** When the idle period last started. */
  idleSince: EpochMs;
  /** When the session expires unless extended, while a warning stands; otherwise null. */
  warning: EpochMs | null;
  /** A warning's withdrawal put off until the delivery that caused it has returned. */
  withdrawalPending: boolean;
  /** Counts restarts and stops of the idle timer, so a timer of an earlier period does nothing. */
  period: number;
  timers: readonly TimerHandle[];
  unsubscribe: Unsubscribe | null;
}

/**
 * Builds the session store. It draws nothing from the random source, starts no timer and writes no
 * log line while it is built; all of its state lives in the returned object.
 *
 * @throws RangeError when the warning does not fall inside the idle period.
 */
export const createSessionStore: CreateSessionStore = (deps) => {
  const { config, logger, clock, scheduler, random, bus, closeLane } = deps;
  const { sessionIdleMs: idleMs, sessionWarnMs: warnMs } = config.timing;
  if (!Number.isSafeInteger(idleMs) || !Number.isSafeInteger(warnMs) || warnMs < 1) {
    throw new RangeError(
      'The session idle and warning times must be whole milliseconds above zero.',
    );
  }
  if (warnMs >= idleMs) {
    throw new RangeError('The session warning must come before the end of the idle period.');
  }
  const cookies = createSessionCookies({
    secret: config.sessionSecret,
    secure: config.mode === 'production',
  });

  /** Live sessions by ID: the only way a cookie reaches a session. */
  const byId = new Map<string, SessionRecord>();
  /** The live session of each lane, to keep one session per lane. */
  const byLane = new Map<LaneLabel, SessionRecord>();
  /** Every session the store opened, by its object, live or ended. */
  const records = new WeakMap<CashierSession, SessionRecord>();

  function stopIdle(record: SessionRecord): void {
    record.period += 1;
    for (const timer of record.timers) timer.cancel();
    record.timers = [];
  }

  /** Starts a full idle period now: no warning stands, then the warning and the expiry timers. */
  function startIdle(record: SessionRecord): void {
    stopIdle(record);
    const period = record.period;
    record.idleSince = clock.now();
    record.warning = null;
    record.timers = [
      scheduler.schedule(idleMs - warnMs, () => {
        if (record.period === period) warn(record);
      }),
      scheduler.schedule(idleMs, () => {
        if (record.period === period) expire(record);
      }),
    ];
  }

  function warn(record: SessionRecord): void {
    if (!record.live || record.linked) return;
    const expiresAt = record.idleSince + idleMs;
    // This warning stands now; a withdrawal still put off would come after it.
    record.withdrawalPending = false;
    record.warning = expiresAt;
    bus.sessionWarning(record.lane, expiresAt);
  }

  /** Forgets a session for good: no cookie reaches it and its object acts no more. */
  function end(record: SessionRecord): void {
    record.live = false;
    record.warning = null;
    record.withdrawalPending = false;
    stopIdle(record);
    if (byId.get(record.id) === record) byId.delete(record.id);
    if (byLane.get(record.lane) === record) byLane.delete(record.lane);
    const unsubscribe = record.unsubscribe;
    record.unsubscribe = null;
    unsubscribe?.();
  }

  function expire(record: SessionRecord): void {
    if (!record.live || record.linked) return;
    end(record);
    try {
      closeLane(record.lane);
    } catch (error: unknown) {
      logger.error({ err: error }, 'A lane could not be closed when its session expired.');
    }
  }

  /** Delivers a withdrawal put off by the bus listener, unless the session ended or warned again. */
  function deliverWithdrawal(record: SessionRecord): void {
    if (!record.live || !record.withdrawalPending) return;
    record.withdrawalPending = false;
    try {
      bus.sessionWarning(record.lane, null);
    } catch (error: unknown) {
      logger.error({ err: error }, 'A session warning could not be withdrawn.');
    }
  }

  /** The bus listener of one session: changes only the store's state and timers. */
  function onLaneMessage(record: SessionRecord, message: LaneMessage): void {
    if (!record.live) return;
    if (message.kind === 'laneClosed') {
      end(record);
      return;
    }
    if (message.kind !== 'event' || message.event.kind !== 'pairingChanged') return;
    const linked = message.event.payload.status === 'linked';
    if (linked === record.linked) return;
    record.linked = linked;
    if (!linked) {
      startIdle(record);
      return;
    }
    stopIdle(record);
    if (record.warning !== null) {
      record.warning = null;
      record.withdrawalPending = true;
      queueMicrotask(() => {
        deliverWithdrawal(record);
      });
    }
  }

  function drawFreeId(): string {
    for (let draw = 0; draw < MAX_ID_DRAWS; draw += 1) {
      const id = cookies.drawId(random);
      if (!byId.has(id)) return id;
    }
    throw new Error('The random source repeated a live session ID; no session was opened.');
  }

  const sessions: SessionStore = {
    open(lane): OpenedSession {
      if (byLane.has(lane)) {
        throw new Error('A lane has one session at a time, and this lane has a live one.');
      }
      const id = drawFreeId();
      const session: CashierSession = Object.freeze({
        capability: Object.freeze({ kind: 'lane', lane }),
      });
      const record: SessionRecord = {
        id,
        lane,
        session,
        live: true,
        linked: false,
        idleSince: clock.now(),
        warning: null,
        withdrawalPending: false,
        period: 0,
        timers: [],
        unsubscribe: null,
      };
      // Subscribed before it is held, so a failure here leaves nothing behind.
      record.unsubscribe = bus.subscribeLane(lane, (message) => {
        onLaneMessage(record, message);
      });
      byId.set(id, record);
      byLane.set(lane, record);
      records.set(session, record);
      startIdle(record);
      return Object.freeze({ session, setCookie: cookies.setCookieFor(id) });
    },

    authenticate(cookieHeader) {
      try {
        const id = cookies.idFrom(cookieHeader);
        if (id === null) return null;
        const record = byId.get(id);
        return record?.live === true ? record.session : null;
      } catch {
        return null;
      }
    },

    touch(session) {
      const record = records.get(session);
      if (record?.live !== true) return false;
      if (record.linked) return true;
      const withdrawn = record.warning !== null;
      startIdle(record);
      if (withdrawn) bus.sessionWarning(record.lane, null);
      return true;
    },

    warning(session) {
      const record = records.get(session);
      return record?.live === true ? record.warning : null;
    },
  };
  return Object.freeze(sessions);
};
