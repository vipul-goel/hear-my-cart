import type { CallStatus } from 'twilio/lib/rest/api/v2010/account/call.js';

/*
 * When a signed status webhook means that a call is over. The status route receives both the
 * `<Connect action>` callback, which reports the relay session's status, and the number's status
 * callback, which reports the call's status.
 */

/** The form field of the `<Connect action>` callback that reports the relay session's status. */
export const SESSION_STATUS_FIELD = 'SessionStatus';

/** The form field of the number's status callback that reports the call's status. */
export const CALL_STATUS_FIELD = 'CallStatus';

/** Relay session statuses that mean the session is over. */
export const ENDED_SESSION_STATUSES: readonly string[] = Object.freeze([
  'ended',
  'failed',
  'completed',
]);

/**
 * Every call status of the platform SDK's own call status type, and whether it means the call is
 * over. The type check fails here when the SDK adds a status, until the new one is classified.
 */
const CALL_STATUS_IS_OVER = {
  queued: false,
  ringing: false,
  'in-progress': false,
  completed: true,
  busy: true,
  failed: true,
  'no-answer': true,
  canceled: true,
} as const satisfies Readonly<Record<CallStatus, boolean>>;

/** The call statuses that mean the call is over. */
export const FINAL_CALL_STATUSES: readonly string[] = Object.freeze(
  Object.entries(CALL_STATUS_IS_OVER)
    .filter(([, over]) => over)
    .map(([status]) => status),
);

const ENDED_SESSIONS: ReadonlySet<string> = new Set(ENDED_SESSION_STATUSES);
const FINAL_CALLS: ReadonlySet<string> = new Set(FINAL_CALL_STATUSES);

/**
 * True when the signed form fields of a status webhook say the call is over: the relay session
 * ended, failed or completed, or the call reached a final status. A field that is absent, or holds
 * any other value, says nothing.
 */
export function isCallOver(fields: Readonly<Record<string, string>>): boolean {
  const session = Object.hasOwn(fields, SESSION_STATUS_FIELD)
    ? fields[SESSION_STATUS_FIELD]
    : undefined;
  const call = Object.hasOwn(fields, CALL_STATUS_FIELD) ? fields[CALL_STATUS_FIELD] : undefined;
  return (
    (session !== undefined && ENDED_SESSIONS.has(session)) ||
    (call !== undefined && FINAL_CALLS.has(call))
  );
}
