import { describe, expect, it } from 'vitest';

import { HOLD_REASONS, holdOf, type CallNow, type HoldReason } from './holds.js';

/*
 * What keeps the call from reading the bill out (docs/FEATURES.md, F03): one test for each reason,
 * each alone, and the order in which they count. That the conversation reports each of them is
 * tested in whole calls.
 */

const NOW = 1_000_000;

/** A call in which nothing holds the reading. */
const FREE: CallNow = {
  now: NOW,
  ended: false,
  billKnown: true,
  confirmation: false,
  menu: false,
  workingOut: false,
  ahead: false,
  questionUntil: null,
  quietFrom: null,
  silentFrom: null,
};

/** What each reason alone looks like, and the hold it gives. */
const ALONE: Readonly<
  Record<HoldReason, { readonly call: Partial<CallNow>; readonly until: number | null }>
> = {
  ended: { call: { ended: true }, until: null },
  billUnknown: { call: { billKnown: false }, until: null },
  confirmation: { call: { confirmation: true }, until: null },
  menu: { call: { menu: true }, until: null },
  workingOut: { call: { workingOut: true }, until: null },
  ahead: { call: { ahead: true }, until: null },
  question: { call: { questionUntil: NOW + 8_000 }, until: NOW + 8_000 },
  caller: { call: { quietFrom: NOW + 1_500 }, until: NOW + 1_500 },
  speaking: { call: { silentFrom: NOW + 700 }, until: NOW + 700 },
};

const alone = (reason: HoldReason) => holdOf({ ...FREE, ...ALONE[reason].call });

describe('[F03] what holds the reading', () => {
  it('[F03] nothing, in a call where nobody speaks and nothing waits', () => {
    expect(holdOf(FREE)).toBeNull();
  });

  it('[F03] the end of the call', () => {
    expect(alone('ended')).toEqual({ reason: 'ended', until: null });
  });

  it('[F03] a bill that is not known, as while the updates of the register are lost', () => {
    expect(alone('billUnknown')).toEqual({ reason: 'billUnknown', until: null });
  });

  it('[T06] a confirmation that waits for its yes, for as long as it does', () => {
    expect(alone('confirmation')).toEqual({ reason: 'confirmation', until: null });
  });

  it('[F03] the keypad menu, its quantity entry included', () => {
    expect(alone('menu')).toEqual({ reason: 'menu', until: null });
  });

  it('[F03] words of the caller that are being worked out', () => {
    expect(alone('workingOut')).toEqual({ reason: 'workingOut', until: null });
  });

  it('[F03] anything else that waits to be said', () => {
    expect(alone('ahead')).toEqual({ reason: 'ahead', until: null });
  });

  it('[F03] a question to the caller, until its wait has run out', () => {
    expect(alone('question')).toEqual({ reason: 'question', until: NOW + 8_000 });
    expect(holdOf({ ...FREE, questionUntil: NOW })).toBeNull();
  });

  it('[F03] the caller, until the quiet window has passed', () => {
    expect(alone('caller')).toEqual({ reason: 'caller', until: NOW + 1_500 });
    expect(holdOf({ ...FREE, quietFrom: NOW })).toBeNull();
  });

  it('[F03] a line that is still being said, until it is over', () => {
    expect(alone('speaking')).toEqual({ reason: 'speaking', until: NOW + 700 });
    expect(holdOf({ ...FREE, silentFrom: NOW })).toBeNull();
  });

  it('[F03] of two that hold, the one that counts is the first of the list', () => {
    for (const [at, first] of HOLD_REASONS.entries()) {
      for (const second of HOLD_REASONS.slice(at + 1)) {
        const call = { ...FREE, ...ALONE[second].call, ...ALONE[first].call };
        expect(holdOf(call), `${first} with ${second}`).toEqual({
          reason: first,
          until: ALONE[first].until,
        });
      }
    }
  });
});
