/*
 * The limits on the register socket (docs/TRD.md sections 7.2 and 14). They stop a client that
 * floods the server. Each is far above what a cashier with a scanner and a few tabs reaches, and
 * none of them ends a session or loses the result of an action that ran.
 */
import type { Clock } from '@hear-my-cart/domain/kernel';

/**
 * How many sockets one session has at a time: one for each tab, with room for those of a browser
 * that lost its network and came back, which stay until the server learns that they are gone. When
 * one more opens, the one heard from longest ago is cut off, not the new one: a tab in use sends a
 * heartbeat every few seconds, so a lost socket goes first and a cashier can always come back.
 * With more tabs than this open for good, they keep cutting each other off and reconnecting, with
 * one line in the log each time.
 */
export const MAX_SOCKETS_PER_SESSION = 20;

/** The span the two limits below count in, in milliseconds. */
export const SOCKET_WINDOW_MS = 10_000;

/**
 * How many commands one socket may have run in any span of SOCKET_WINDOW_MS: sixty a second,
 * where a scanner sends a few. A command over the limit is not run, and is answered `rateLimited`.
 */
export const MAX_COMMANDS_PER_WINDOW = 600;

/**
 * How many messages of any kind one socket may send in any span of SOCKET_WINDOW_MS. A repeated
 * action ID and a message that is no command run nothing, so the limit on commands does not hold
 * them, but each still costs an answer. A socket that sends more, or that goes on after its
 * commands are refused, is cut off, and the message over the limit is not read.
 */
export const MAX_MESSAGES_PER_WINDOW = 2 * MAX_COMMANDS_PER_WINDOW;

/**
 * How many bytes may wait for one socket to take them, over a hundred times a full snapshot. A
 * socket with more than that waiting is cut off when there is something new to send it.
 */
export const MAX_UNSENT_BYTES = 1024 * 1024;

/** The fixed line written when a limit is met. A socket writes the line for commands once. */
export const SOCKET_LIMIT_LINES = Object.freeze({
  sockets: 'register socket cut off: its session has too many',
  commands: 'register socket over its command limit',
  messages: 'register socket cut off: it sends too many messages',
  unsent: 'register socket cut off: it does not take what it is sent',
});

export interface WindowLimiter {
  /** Counts one and returns true, or returns false and counts nothing when over the limit. */
  take(): boolean;
}

/**
 * Allows `limit` in any span of `windowMs`. It keeps the times of the last `limit` it allowed, and
 * no timer. If the clock is set back, the times that are then ahead do not count.
 */
export function createWindowLimiter(
  clock: Clock,
  limit: number,
  windowMs: number = SOCKET_WINDOW_MS,
): WindowLimiter {
  /** A ring: once it is full, the place written next holds the oldest time. */
  const times: number[] = [];
  let next = 0;
  return Object.freeze({
    take(): boolean {
      const now = clock.now();
      const oldest = times[next];
      if (oldest !== undefined && now >= oldest && now - oldest < windowMs) return false;
      times[next] = now;
      next = (next + 1) % limit;
      return true;
    },
  });
}
