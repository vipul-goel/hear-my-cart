import { describe, expect, it } from 'vitest';

import {
  CALL_STATUS_FIELD,
  ENDED_SESSION_STATUSES,
  FAILED_SESSION_STATUS,
  FINAL_CALL_STATUSES,
  IN_PROGRESS_CALL_STATUS,
  SESSION_STATUS_FIELD,
  isCallOver,
  isSessionFailedDuringCall,
} from './call-status.js';

describe('[T14] which status webhooks mean the call is over', () => {
  it('[T14] the relay session is over when it ended, failed or completed', () => {
    expect(ENDED_SESSION_STATUSES).toEqual(['ended', 'failed', 'completed']);
    for (const status of ENDED_SESSION_STATUSES) {
      expect(isCallOver({ [SESSION_STATUS_FIELD]: status })).toBe(true);
    }
  });

  it('[T14] the call is over at each final status of the call status type', () => {
    expect([...FINAL_CALL_STATUSES].sort()).toEqual(
      ['busy', 'canceled', 'completed', 'failed', 'no-answer'].sort(),
    );
    for (const status of FINAL_CALL_STATUSES) {
      expect(isCallOver({ [CALL_STATUS_FIELD]: status })).toBe(true);
    }
  });

  it('[T14] any other value, a field under another name, or no field says nothing', () => {
    const silent: Record<string, string>[] = [
      {},
      { [CALL_STATUS_FIELD]: 'queued' },
      { [CALL_STATUS_FIELD]: 'ringing' },
      { [CALL_STATUS_FIELD]: 'in-progress' },
      { [CALL_STATUS_FIELD]: 'Completed' },
      { [CALL_STATUS_FIELD]: ' completed' },
      { [CALL_STATUS_FIELD]: 'constructor' },
      { [SESSION_STATUS_FIELD]: 'in-progress' },
      { [SESSION_STATUS_FIELD]: 'busy' },
      { [SESSION_STATUS_FIELD]: '' },
      { callstatus: 'completed', sessionstatus: 'ended' },
    ];
    for (const fields of silent) expect(isCallOver(fields), JSON.stringify(fields)).toBe(false);
  });

  it('[T14] either field alone is enough when the other says nothing', () => {
    expect(
      isCallOver({ [SESSION_STATUS_FIELD]: 'ended', [CALL_STATUS_FIELD]: 'in-progress' }),
    ).toBe(true);
    expect(isCallOver({ [SESSION_STATUS_FIELD]: 'in-progress', [CALL_STATUS_FIELD]: 'busy' })).toBe(
      true,
    );
  });
});

describe('[F08] which status webhooks report a relay session that failed while the call is up', () => {
  /** The two fields as a callback carries them. */
  const fieldsOf = (session: string | null, call: string | null): Record<string, string> => ({
    ...(session === null ? {} : { [SESSION_STATUS_FIELD]: session }),
    ...(call === null ? {} : { [CALL_STATUS_FIELD]: call }),
  });

  it('[F08] true for SessionStatus failed with CallStatus in-progress, whatever else the callback holds', () => {
    expect(FAILED_SESSION_STATUS).toBe('failed');
    expect(IN_PROGRESS_CALL_STATUS).toBe('in-progress');
    expect(isSessionFailedDuringCall(fieldsOf('failed', 'in-progress'))).toBe(true);
    expect(
      isSessionFailedDuringCall({
        ...fieldsOf('failed', 'in-progress'),
        AccountSid: 'AC' + 'f'.repeat(32),
        CallSid: 'CA' + 'a'.repeat(32),
        Direction: 'inbound',
        From: '+15005550006',
        ErrorCode: '12345',
        ErrorMessage: 'The relay socket closed.',
      }),
    ).toBe(true);
  });

  it('[F08] false for any other session status, any other call status, or an absent field', () => {
    const otherSessions = [
      'ended',
      'completed',
      'in-progress',
      'Failed',
      'FAILED',
      ' failed',
      'failed ',
      'failure',
      '',
    ];
    const otherCalls = [
      'queued',
      'ringing',
      'completed',
      'busy',
      'failed',
      'no-answer',
      'canceled',
      'In-Progress',
      'in progress',
      'inprogress',
      ' in-progress',
      'in-progress ',
      '',
    ];
    const cases: Record<string, string>[] = [
      ...otherSessions.map((session) => fieldsOf(session, 'in-progress')),
      ...otherCalls.map((call) => fieldsOf('failed', call)),
      fieldsOf('failed', null),
      fieldsOf(null, 'in-progress'),
      fieldsOf(null, null),
      { sessionstatus: 'failed', callstatus: 'in-progress' },
      { sessionStatus: 'failed', callStatus: 'in-progress' },
    ];
    for (const fields of cases) {
      expect(isSessionFailedDuringCall(fields), JSON.stringify(fields)).toBe(false);
    }
  });

  it('[F08] fields inherited rather than held are not read', () => {
    const inherited = Object.create(fieldsOf('failed', 'in-progress')) as Record<string, string>;
    expect(isSessionFailedDuringCall(inherited)).toBe(false);
    const half = Object.assign(
      Object.create(fieldsOf(null, 'in-progress')) as Record<string, string>,
      fieldsOf('failed', null),
    );
    expect(isSessionFailedDuringCall(half)).toBe(false);
  });

  it('[F08] such a callback still means the call is over', () => {
    expect(isCallOver(fieldsOf('failed', 'in-progress'))).toBe(true);
  });
});
