import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';

import { CallHandleSchema, type CallHandle, type CallSid } from '@hear-my-cart/contracts';
import type { Clock, RandomSource, Scheduler, TimerHandle } from '@hear-my-cart/domain/kernel';

import type {
  AcceptedCall,
  AdmitCallResult,
  CallCounts,
  CallEndSource,
  CallerNumber,
  ClaimCallResult,
  EndCallResult,
  EndedCall,
  PendingCallStore,
} from './types.js';

/** How long a relay token stays valid after the incoming-call webhook was answered. */
export const RELAY_TOKEN_TTL_MS = 60_000;

/**
 * How long an ended call is remembered, so that a late status callback is a no-op and a late
 * socket cannot claim it.
 */
export const ENDED_CALL_MEMORY_MS = 600_000;

/** The most calls that may be waiting for a socket or connected at once. */
export const MAX_LIVE_CALLS = 500;

/** The most ended calls remembered at once; the oldest are forgotten first. */
export const MAX_ENDED_CALLS = 2_000;

/** A relay token is this many characters of the URL-safe base64 alphabet: 258 bits. */
export const RELAY_TOKEN_LENGTH = 43;

/** A call handle is this many lower-case letters, so a log line that names a call has no digit. */
export const CALL_HANDLE_LENGTH = 20;

const LOWER_CASE = 'abcdefghijklmnopqrstuvwxyz';
/** The 64 characters of URL-safe base64, so each character carries six bits. */
const URL_SAFE_ALPHABET = `${LOWER_CASE.toUpperCase()}${LOWER_CASE}0123456789-_`;

export interface PendingCallStoreDeps {
  readonly clock: Clock;
  /** Token expiry and the forgetting of ended calls are timers on this scheduler. */
  readonly scheduler: Scheduler;
  /**
   * The source of relay tokens and call handles. It must be a cryptographic source wherever a
   * caller could reach the server; a seeded source is for tests.
   */
  readonly random: RandomSource;
  /** Receives an error thrown by an `onEnded` listener. The other listeners still run. */
  readonly reportError: (error: unknown) => void;
}

interface LiveCall {
  readonly handle: CallHandle;
  state: 'pending' | 'connected';
  /** The current relay token; empty once the call is connected. */
  token: string;
  /** The caller's number from the latest admit, until the claim hands it over; then null. */
  callerNumber: CallerNumber | null;
  /** Clock time at which the token stops working. */
  expiresAt: number;
  /** The expiry timer while the call is pending. */
  timer: TimerHandle | null;
}

function draw(random: RandomSource, alphabet: string, length: number): string {
  let text = '';
  for (let index = 0; index < length; index += 1) {
    text += alphabet.charAt(random.nextInt(alphabet.length));
  }
  return text;
}

/** Compares two tokens without stopping at the first difference. */
function sameToken(expected: string, given: string): boolean {
  const left = Buffer.from(expected, 'utf8');
  const right = Buffer.from(given, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The in-memory store of calls between the incoming-call webhook and the end of the call. One
 * store belongs to one app; nothing is shared between stores. It logs nothing. A caller's number
 * stays with a call only from its admit to its claim: the claimed call takes it, and an end
 * before the claim drops it.
 */
export function createPendingCallStore(deps: PendingCallStoreDeps): PendingCallStore {
  const { clock, scheduler, random, reportError } = deps;
  const live = new Map<CallSid, LiveCall>();
  /** Ended calls, oldest first, each with the timer that forgets it. */
  const ended = new Map<CallSid, TimerHandle>();
  const handles = new Set<CallHandle>();
  const listeners = new Set<(call: EndedCall) => void>();

  const newHandle = (): CallHandle => {
    for (;;) {
      const handle = CallHandleSchema.parse(draw(random, LOWER_CASE, CALL_HANDLE_LENGTH));
      if (!handles.has(handle)) return handle;
    }
  };

  const finish = (callSid: CallSid, call: LiveCall, source: CallEndSource): void => {
    live.delete(callSid);
    handles.delete(call.handle);
    call.timer?.cancel();
    call.timer = null;
    call.token = '';
    call.callerNumber = null;

    ended.set(
      callSid,
      scheduler.schedule(ENDED_CALL_MEMORY_MS, () => {
        ended.delete(callSid);
      }),
    );
    for (const [oldest, timer] of ended) {
      if (ended.size <= MAX_ENDED_CALLS) break;
      timer.cancel();
      ended.delete(oldest);
    }

    const report: EndedCall = Object.freeze({
      handle: call.handle,
      callSid,
      source,
      wasConnected: call.state === 'connected',
    });
    for (const listener of [...listeners]) {
      try {
        listener(report);
      } catch (error) {
        reportError(error);
      }
    }
  };

  /** Issues a fresh token for a pending call and restarts its expiry. */
  const issueToken = (callSid: CallSid, call: LiveCall): string => {
    call.timer?.cancel();
    const token = draw(random, URL_SAFE_ALPHABET, RELAY_TOKEN_LENGTH);
    call.token = token;
    call.expiresAt = clock.now() + RELAY_TOKEN_TTL_MS;
    call.timer = scheduler.schedule(RELAY_TOKEN_TTL_MS, () => {
      // Only the timer of the current token ends the call: a replaced token's timer was cancelled.
      if (live.get(callSid) === call && call.state === 'pending' && call.token === token) {
        finish(callSid, call, 'expired');
      }
    });
    return token;
  };

  return {
    admit(callSid, callerNumber = null): AdmitCallResult {
      if (ended.has(callSid)) return { ok: false, reason: 'ended' };
      const existing = live.get(callSid);
      if (existing !== undefined) {
        if (existing.state === 'connected') return { ok: false, reason: 'connected' };
        existing.callerNumber = callerNumber;
        return { ok: true, handle: existing.handle, relayToken: issueToken(callSid, existing) };
      }
      if (live.size >= MAX_LIVE_CALLS) return { ok: false, reason: 'full' };

      const call: LiveCall = {
        handle: newHandle(),
        state: 'pending',
        token: '',
        callerNumber,
        expiresAt: 0,
        timer: null,
      };
      handles.add(call.handle);
      live.set(callSid, call);
      return { ok: true, handle: call.handle, relayToken: issueToken(callSid, call) };
    },

    claim(callSid, relayToken): ClaimCallResult {
      if (ended.has(callSid)) return { ok: false, reason: 'ended' };
      const call = live.get(callSid);
      if (call === undefined) return { ok: false, reason: 'unknown-call' };
      if (call.state === 'connected') return { ok: false, reason: 'token-used' };
      if (clock.now() >= call.expiresAt) {
        finish(callSid, call, 'expired');
        return { ok: false, reason: 'expired' };
      }
      if (relayToken === null || !sameToken(call.token, relayToken)) {
        return { ok: false, reason: 'token-mismatch' };
      }

      call.state = 'connected';
      call.token = '';
      call.timer?.cancel();
      call.timer = null;
      // The number is handed over once, in the claimed call, and the store keeps it no longer. A
      // call admitted with none has no number field at all.
      const { callerNumber } = call;
      call.callerNumber = null;
      const accepted: AcceptedCall =
        callerNumber === null
          ? { handle: call.handle, callSid }
          : { handle: call.handle, callSid, callerNumber };
      return { ok: true, call: Object.freeze(accepted) };
    },

    end(callSid, source): EndCallResult {
      if (ended.has(callSid)) return 'already-ended';
      const call = live.get(callSid);
      if (call === undefined) return 'unknown-call';
      finish(callSid, call, source);
      return 'ended';
    },

    onEnded(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    counts(): CallCounts {
      let pending = 0;
      for (const call of live.values()) if (call.state === 'pending') pending += 1;
      return { pending, connected: live.size - pending, ended: ended.size };
    },
  };
}
