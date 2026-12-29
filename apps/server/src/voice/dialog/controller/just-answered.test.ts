import { RequestIdSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  JUST_ANSWERED_MS,
  cameOfSending,
  createJustAnswered,
  type AfterAnswer,
  type JustAnswered,
  type Settled,
} from './just-answered.js';

/*
 * A bare yes or no said right after the answer that settled a confirmation (docs/FEATURES.md, section
 * 6.5): what the call makes of it, for everything that can have come of that answer, and when it is
 * no longer about it. What the caller hears on a call is tested in `spoken-answer.test.ts`.
 */

const REQUEST = RequestIdSchema.parse('request-1');
const OTHER_REQUEST = RequestIdSchema.parse('request-2');

const SENT: Settled = { kind: 'sent', requestId: REQUEST };
const NOT_SENT: Settled = { kind: 'notSent' };
const UNKNOWN: Settled = { kind: 'unknown' };
const WITHDRAWAL: Settled = { kind: 'withdrawal', requestId: REQUEST };
const NOT_WITHDRAWN: Settled = { kind: 'notWithdrawn', requestId: REQUEST };
const CANCELLED: Settled = { kind: 'cancelled' };
const STATUS: AfterAnswer = { kind: 'status', requestId: REQUEST };

/** Right after an answer of which this came, and the time since. */
function after(came: Settled, sinceMs = 1_000): JustAnswered {
  const clock = createFakeScheduler(1_000_000);
  const justAnswered = createJustAnswered(clock);
  const toWithdraw = came.kind === 'withdrawal' || came.kind === 'notWithdrawn';
  justAnswered.settled(toWithdraw ? 'withdrawal' : 'draft', came);
  clock.advanceBy(sinceMs);
  return justAnswered;
}

describe('[T06] a bare yes or no right after the answer that settled a confirmation', () => {
  const CASES: readonly {
    readonly came: Settled;
    readonly yes: AfterAnswer | null;
    readonly no: AfterAnswer | null;
  }[] = [
    { came: SENT, yes: { kind: 'silent' }, no: { kind: 'alreadySent', requestId: REQUEST } },
    { came: NOT_SENT, yes: { kind: 'notSent' }, no: { kind: 'notSent' } },
    { came: UNKNOWN, yes: { kind: 'silent' }, no: null },
    { came: WITHDRAWAL, yes: { kind: 'silent' }, no: STATUS },
    { came: NOT_WITHDRAWN, yes: STATUS, no: STATUS },
    { came: CANCELLED, yes: null, no: { kind: 'cancelled' } },
  ];

  it.each(CASES)('[T06] $came.kind: what a yes and a no get', ({ came, yes, no }) => {
    expect(after(came).read('Yes.'), 'a yes').toEqual(yes);
    expect(after(came).read('No.'), 'a no').toEqual(no);
  });

  it('[T06] every form of the closed list is told, in either case', () => {
    for (const words of ['Yeah.', 'Yes, please.', 'yes yes', 'Send it.']) {
      expect(after(SENT).read(words), words).toEqual({ kind: 'silent' });
    }
    // For a withdrawal, the phrase that asks for it is a yes, and the one that asks to send is not.
    expect(after(WITHDRAWAL).read('Withdraw it.')).toEqual({ kind: 'silent' });
    expect(after(WITHDRAWAL).read('Send it.')).toBeNull();
    for (const words of ['No, thank you.', 'Nope', 'no no']) {
      expect(after(CANCELLED).read(words), words).toEqual({ kind: 'cancelled' });
    }
  });

  it('[T06] the same words again are told again, as long as nothing else comes between', () => {
    const justAnswered = after(SENT);
    for (let time = 0; time < 3; time += 1) {
      expect(justAnswered.read('Yes.')).toEqual({ kind: 'silent' });
      expect(justAnswered.read('No.')).toEqual({ kind: 'alreadySent', requestId: REQUEST });
    }
  });

  it('[T06] the latest answer is the one it is about', () => {
    const justAnswered = after(SENT);
    justAnswered.settled('withdrawal', { kind: 'withdrawal', requestId: OTHER_REQUEST });
    expect(justAnswered.read('No.')).toEqual({ kind: 'status', requestId: OTHER_REQUEST });
  });
});

describe('[T06] a consent to withdraw that turns out to have withdrawn nothing', () => {
  it('[T06] until that is known a yes gets nothing, and from then on it hears how the request stands', () => {
    const justAnswered = after(WITHDRAWAL);
    expect(justAnswered.read('Yes.')).toEqual({ kind: 'silent' });
    justAnswered.notWithdrawn(REQUEST);
    for (let time = 0; time < 2; time += 1) {
      expect(justAnswered.read('Yes.')).toEqual(STATUS);
      expect(justAnswered.read('Withdraw it.')).toEqual(STATUS);
      expect(justAnswered.read('No.')).toEqual(STATUS);
    }
  });

  it('[T06] the time counts from the consent, not from when that is known', () => {
    const clock = createFakeScheduler(1_000_000);
    const justAnswered = createJustAnswered(clock);
    justAnswered.settled('withdrawal', WITHDRAWAL);
    clock.advanceBy(JUST_ANSWERED_MS - 1_000);
    justAnswered.notWithdrawn(REQUEST);
    clock.advanceBy(1_000);
    expect(justAnswered.read('Yes.')).toEqual(STATUS);
    clock.advanceBy(1);
    expect(justAnswered.read('Yes.')).toBeNull();
  });

  it('[T06] it changes nothing once the caller has done something else, or has answered something else', () => {
    const gone = after(WITHDRAWAL);
    gone.forget();
    gone.notWithdrawn(REQUEST);
    expect(gone.read('Yes.')).toBeNull();

    const none = createJustAnswered(createFakeScheduler(1_000_000));
    none.notWithdrawn(REQUEST);
    expect(none.read('Yes.')).toBeNull();

    const other = after(WITHDRAWAL);
    other.notWithdrawn(OTHER_REQUEST);
    expect(other.read('Yes.')).toEqual({ kind: 'silent' });

    for (const came of [SENT, NOT_SENT, UNKNOWN, CANCELLED]) {
      const later = after(came);
      const before = after(came);
      later.notWithdrawn(REQUEST);
      expect(later.read('No.'), came.kind).toEqual(before.read('No.'));
    }
  });
});

describe('[T06] when a yes or no is no longer about the answer before it', () => {
  it('[T06] with no answer before it, it is as any other words', () => {
    const justAnswered = createJustAnswered(createFakeScheduler(1_000_000));
    expect(justAnswered.read('Yes.')).toBeNull();
    expect(justAnswered.read('No.')).toBeNull();
  });

  it('[T06] once the time is over', () => {
    expect(after(SENT, JUST_ANSWERED_MS).read('Yes.'), 'at the end of it').toEqual({
      kind: 'silent',
    });
    expect(after(SENT, JUST_ANSWERED_MS + 1).read('Yes.'), 'after it').toBeNull();
  });

  it('[T06] a second yes does not make the time longer', () => {
    const clock = createFakeScheduler(1_000_000);
    const justAnswered = createJustAnswered(clock);
    justAnswered.settled('draft', SENT);
    clock.advanceBy(JUST_ANSWERED_MS);
    expect(justAnswered.read('Yes.')).toEqual({ kind: 'silent' });
    clock.advanceBy(1);
    expect(justAnswered.read('Yes.')).toBeNull();
  });

  it.each(['How much is the tea?', 'Yes, and add some tea.', 'Yes no', 'Withdraw it', ''])(
    '[T06] once the caller has said something else: "%s"',
    (words) => {
      const justAnswered = after(SENT);
      expect(justAnswered.read(words)).toBeNull();
      expect(justAnswered.read('Yes.')).toBeNull();
      expect(justAnswered.read('No.')).toBeNull();
    },
  );

  it('[T06] a yes after a no is something else too: no no after it is about the first', () => {
    const justAnswered = after(CANCELLED);
    expect(justAnswered.read('Yes.')).toBeNull();
    expect(justAnswered.read('No.')).toBeNull();
  });

  it('[T06] once the caller has done anything else', () => {
    const justAnswered = after(SENT);
    justAnswered.forget();
    expect(justAnswered.read('Yes.')).toBeNull();
  });
});

describe('[T06] what came of a consent to send, by the latest request before it and after it', () => {
  const FIRST = { requestId: REQUEST };
  const SECOND = { requestId: OTHER_REQUEST };

  it('[T06] a request that was not there before was sent', () => {
    expect(cameOfSending(null, FIRST)).toEqual({ kind: 'sent', requestId: REQUEST });
    expect(cameOfSending(FIRST, SECOND)).toEqual({ kind: 'sent', requestId: OTHER_REQUEST });
  });

  it('[T06] none, or the one there was before: nothing was sent', () => {
    expect(cameOfSending(null, null)).toEqual({ kind: 'notSent' });
    expect(cameOfSending(FIRST, { ...FIRST })).toEqual({ kind: 'notSent' });
    expect(cameOfSending(FIRST, null)).toEqual({ kind: 'notSent' });
  });

  it('[T06] when either could not be read, it is not known, and never said to be sent or not', () => {
    expect(cameOfSending('unreadable', FIRST)).toEqual({ kind: 'unknown' });
    expect(cameOfSending('unreadable', null)).toEqual({ kind: 'unknown' });
    expect(cameOfSending(null, 'unreadable')).toEqual({ kind: 'unknown' });
    expect(cameOfSending(FIRST, 'unreadable')).toEqual({ kind: 'unknown' });
  });
});
