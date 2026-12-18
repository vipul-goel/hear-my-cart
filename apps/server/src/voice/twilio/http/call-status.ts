import type { CallStatus } from 'twilio/lib/rest/api/v2010/account/call.js';

/*
 * When a signed status webhook means that a call is over, and when it reports that the relay
 * session failed while the call is still up. The status route receives both the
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

/** The relay session status of a session that ended in an error, such as a dropped socket. */
export const FAILED_SESSION_STATUS = 'failed';

/** The call status of a call that is still up. */
export const IN_PROGRESS_CALL_STATUS = 'in-progress' satisfies CallStatus;

/** The value of an own field, or undefined. Never reads an inherited one. */
function fieldOf(fields: Readonly<Record<string, string>>, name: string): string | undefined {
  return Object.hasOwn(fields, name) ? fields[name] : undefined;
}

/**
 * True when the signed form fields of a status webhook say the call is over: the relay session
 * ended, failed or completed, or the call reached a final status. A field that is absent, or holds
 * any other value, says nothing.
 */
export function isCallOver(fields: Readonly<Record<string, string>>): boolean {
  const session = fieldOf(fields, SESSION_STATUS_FIELD);
  const call = fieldOf(fields, CALL_STATUS_FIELD);
  return (
    (session !== undefined && ENDED_SESSIONS.has(session)) ||
    (call !== undefined && FINAL_CALLS.has(call))
  );
}

/**
 * True when the signed form fields of a status webhook report that the relay session failed while
 * the call is still in progress: `SessionStatus` is exactly `failed` and `CallStatus` exactly
 * `in-progress`. The caller may still be listening, as after a restart of the server or a dropped
 * relay socket. Any other value, or an absent field, gives false. It reads the callback's own
 * fields only, so it holds for a call the server does not know.
 */
export function isSessionFailedDuringCall(fields: Readonly<Record<string, string>>): boolean {
  return (
    fieldOf(fields, SESSION_STATUS_FIELD) === FAILED_SESSION_STATUS &&
    fieldOf(fields, CALL_STATUS_FIELD) === IN_PROGRESS_CALL_STATUS
  );
}
