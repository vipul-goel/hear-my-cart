import { describe, expect, it } from 'vitest';

import {
  CALL_STATUS_FIELD,
  ENDED_SESSION_STATUSES,
  FINAL_CALL_STATUSES,
  SESSION_STATUS_FIELD,
  isCallOver,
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
