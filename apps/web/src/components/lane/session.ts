import type { ServerErrorReason } from '@hear-my-cart/contracts';

import type { CommandDraft, LaneError, RegisterView, SessionPhase } from '../../state/view.js';
import { liveBasket } from '../basket/access.js';

export type LoadSampleDraft = Extract<CommandDraft, { type: 'LoadSample' }>;
export type ExtendSessionDraft = Extract<CommandDraft, { type: 'ExtendSession' }>;

/** Where the browser's lane session stands, in words. */
export const PHASE_WORDS: Readonly<Record<SessionPhase, string>> = {
  noLane: 'No lane is open.',
  opening: 'Opening a lane.',
  connecting: 'Connecting to the lane.',
  live: 'Connected. The screen shows the current basket.',
  reconnecting: 'Connection lost. Reconnecting; what is shown may be out of date.',
  ended: 'The session ended. Open a new lane to continue.',
};

/** Why the last lane request failed, in words. */
export const LANE_ERROR_WORDS: Readonly<Record<LaneError, string>> = {
  rateLimited:
    'The lane did not open: too many lanes were opened from this address. Try again later.',
  refused: 'The lane did not open: the server refused the request.',
  unavailable: 'The lane did not open: the server could not be reached. Try again.',
};

/** The server's last error on this connection, in words. */
export const SERVER_ERROR_WORDS: Readonly<Record<ServerErrorReason, string>> = {
  invalidMessage: 'Server error: the server could not read a message from this register.',
  sessionExpired: 'Server error: the session expired.',
  rateLimited: 'Server error: too many actions came in a short time. Wait a moment and try again.',
  internal: 'Server error: something went wrong on the server.',
};

/** Whether the browser can open a new lane now: no lane is open, or the session ended. */
export function canOpenLane(phase: SessionPhase): boolean {
  return phase === 'noLane' || phase === 'ended';
}

/**
 * Whether the buttons that open a lane are shown. They stay, off, while a lane request is on its
 * way.
 */
export function showsLaneStart(phase: SessionPhase): boolean {
  return canOpenLane(phase) || phase === 'opening';
}

/** Whether the browser holds a lane session, connected or not. */
function holdsSession(phase: SessionPhase): boolean {
  return phase === 'connecting' || phase === 'live' || phase === 'reconnecting';
}

/**
 * Whether Load sample is shown: the session's basket is SCANNING at revision 0 of its generation,
 * the only basket that can take the sample lines (docs/TRD.md 6.2 and 6.8). It is off unless the
 * lane is live.
 */
export function showsLoadSample(view: RegisterView): boolean {
  const { basket } = view;
  return (
    holdsSession(view.phase) &&
    basket !== null &&
    basket.state === 'SCANNING' &&
    basket.revision === 0
  );
}

/** What Load sample sends, on the basket's current generation. Null while it is off. */
export function loadSampleCommand(view: RegisterView): LoadSampleDraft | null {
  const basket = liveBasket(view);
  if (basket === null || basket.state !== 'SCANNING' || basket.revision !== 0) return null;
  return { type: 'LoadSample', generation: basket.generation };
}

/** The idle-session warning. */
export interface IdleWarning {
  /**
   * When the session expires, on this browser's clock: the server's time less the server's clock
   * offset. Null when that time is outside the range of dates, which the warning then gives as
   * "soon".
   */
  readonly expiresAt: Date | null;
}

/** The idle-session warning while one stands and the browser holds a session; otherwise null. */
export function idleWarning(view: RegisterView): IdleWarning | null {
  if (view.sessionExpiresAt === null || !holdsSession(view.phase)) return null;
  const expiresAt = new Date(view.sessionExpiresAt - view.serverClockOffsetMs);
  return { expiresAt: Number.isNaN(expiresAt.getTime()) ? null : expiresAt };
}

/** What Stay signed in sends. Null while it is off: no warning stands, or the lane is not live. */
export function extendSessionCommand(view: RegisterView): ExtendSessionDraft | null {
  return view.phase === 'live' && view.sessionExpiresAt !== null ? { type: 'ExtendSession' } : null;
}

/**
 * A time of day as the register shows it, for example "10:32:05 am", in this browser's time zone
 * unless another is given.
 */
export function formatClockTime(time: Date, timeZone?: string): string {
  return new Intl.DateTimeFormat('en-IN', {
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true,
    timeZone,
  }).format(time);
}
