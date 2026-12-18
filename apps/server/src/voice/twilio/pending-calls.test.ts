import { CallSidSchema, type CallSid } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler, type FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  CALL_HANDLE_LENGTH,
  ENDED_CALL_MEMORY_MS,
  MAX_ENDED_CALLS,
  MAX_LIVE_CALLS,
  RELAY_TOKEN_LENGTH,
  RELAY_TOKEN_TTL_MS,
  createPendingCallStore,
} from './pending-calls.js';
import type { AcceptedCall, CallerNumber, EndedCall, PendingCallStore } from './types.js';

/** A well-formed call identifier, built at run time from a number. */
function sid(index: number): CallSid {
  return CallSidSchema.parse('CA' + index.toString(16).padStart(32, '0'));
}

interface Fixture {
  readonly store: PendingCallStore;
  readonly scheduler: FakeScheduler;
  readonly ended: EndedCall[];
  readonly errors: unknown[];
}

function fixture(seed = 7): Fixture {
  const scheduler = createFakeScheduler(1_000_000);
  const errors: unknown[] = [];
  const store = createPendingCallStore({
    clock: scheduler,
    scheduler,
    random: createSeededRandom(seed),
    reportError: (error) => errors.push(error),
  });
  const ended: EndedCall[] = [];
  store.onEnded((call) => ended.push(call));
  return { store, scheduler, ended, errors };
}

function admitted(store: PendingCallStore, callSid: CallSid): { handle: string; token: string } {
  const result = store.admit(callSid);
  if (!result.ok) throw new Error(`admit was refused: ${result.reason}`);
  return { handle: result.handle, token: result.relayToken };
}

describe('[F08] pending calls: admitting and claiming', () => {
  it('[F08] admits a call with a URL-safe token and a handle of letters only', () => {
    const { store } = fixture();
    const { handle, token } = admitted(store, sid(1));

    expect(token).toMatch(new RegExp(`^[A-Za-z0-9_-]{${RELAY_TOKEN_LENGTH}}$`));
    expect(handle).toMatch(new RegExp(`^[a-z]{${CALL_HANDLE_LENGTH}}$`));
    expect(store.counts()).toEqual({ pending: 1, connected: 0, ended: 0 });
  });

  it('[F08] gives every call its own token and its own handle', () => {
    const { store } = fixture();
    const tokens = new Set<string>();
    const handles = new Set<string>();
    for (let index = 0; index < 50; index += 1) {
      const { handle, token } = admitted(store, sid(index));
      tokens.add(token);
      handles.add(handle);
    }
    expect(tokens.size).toBe(50);
    expect(handles.size).toBe(50);
  });

  it('[F08] a claim with the token connects the call and returns its handle', () => {
    const { store } = fixture();
    const { handle, token } = admitted(store, sid(1));

    const claim = store.claim(sid(1), token);
    expect(claim).toEqual({ ok: true, call: { handle, callSid: sid(1) } });
    expect(store.counts()).toEqual({ pending: 0, connected: 1, ended: 0 });
  });

  it('[F08] a relay token works once: a second claim is refused', () => {
    const { store } = fixture();
    const { token } = admitted(store, sid(1));

    expect(store.claim(sid(1), token).ok).toBe(true);
    expect(store.claim(sid(1), token)).toEqual({ ok: false, reason: 'token-used' });
    expect(store.counts().connected).toBe(1);
  });

  it('[F08] a wrong, shortened, lengthened or missing token is refused and changes nothing', () => {
    const { store, ended } = fixture();
    const { token } = admitted(store, sid(1));
    const flipped = (token.startsWith('A') ? 'B' : 'A') + token.slice(1);

    for (const wrong of [flipped, token.slice(1), `${token}A`, '', null]) {
      expect(store.claim(sid(1), wrong)).toEqual({ ok: false, reason: 'token-mismatch' });
    }
    expect(store.counts()).toEqual({ pending: 1, connected: 0, ended: 0 });
    expect(ended).toEqual([]);
    expect(store.claim(sid(1), token).ok).toBe(true);
  });

  it('[F08] a token of one call does not claim another call', () => {
    const { store } = fixture();
    const first = admitted(store, sid(1));
    const second = admitted(store, sid(2));

    expect(store.claim(sid(2), first.token)).toEqual({ ok: false, reason: 'token-mismatch' });
    expect(store.claim(sid(1), second.token)).toEqual({ ok: false, reason: 'token-mismatch' });
  });

  it('[F08] a call that was never admitted cannot be claimed', () => {
    const { store } = fixture();
    const { token } = admitted(store, sid(1));
    expect(store.claim(sid(2), token)).toEqual({ ok: false, reason: 'unknown-call' });
  });

  it('[T14] a new store knows no call and refuses a token issued by another store', () => {
    const before = fixture();
    const { token } = admitted(before.store, sid(1));

    const after = fixture();
    expect(after.store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
    expect(after.store.claim(sid(1), token)).toEqual({ ok: false, reason: 'unknown-call' });
  });
});

describe('[F08] pending calls: admitting again', () => {
  it('[F08] admitting a waiting call again replaces its token and keeps its handle', () => {
    const { store } = fixture();
    const first = admitted(store, sid(1));
    const second = admitted(store, sid(1));

    expect(second.handle).toBe(first.handle);
    expect(second.token).not.toBe(first.token);
    expect(store.counts().pending).toBe(1);
    expect(store.claim(sid(1), first.token)).toEqual({ ok: false, reason: 'token-mismatch' });
    expect(store.claim(sid(1), second.token).ok).toBe(true);
  });

  it('[F08] a replaced token no longer ends the call when its time runs out', () => {
    const { store, scheduler, ended } = fixture();
    admitted(store, sid(1));
    scheduler.advanceBy(RELAY_TOKEN_TTL_MS / 2);
    const second = admitted(store, sid(1));

    scheduler.advanceBy(RELAY_TOKEN_TTL_MS / 2);
    expect(ended).toEqual([]);
    expect(store.claim(sid(1), second.token).ok).toBe(true);
  });

  it('[F08] a connected call and an ended call are not admitted again', () => {
    const { store } = fixture();
    const { token } = admitted(store, sid(1));
    store.claim(sid(1), token);
    expect(store.admit(sid(1))).toEqual({ ok: false, reason: 'connected' });

    store.end(sid(1), 'socket');
    expect(store.admit(sid(1))).toEqual({ ok: false, reason: 'ended' });
  });

  it('[F08] refuses a new call when the store is full and admits again when one ends', () => {
    const { store } = fixture();
    for (let index = 0; index < MAX_LIVE_CALLS; index += 1) admitted(store, sid(index));

    expect(store.admit(sid(MAX_LIVE_CALLS))).toEqual({ ok: false, reason: 'full' });
    // A call that is already waiting can still be admitted again.
    expect(store.admit(sid(0)).ok).toBe(true);

    store.end(sid(0), 'status');
    expect(store.admit(sid(MAX_LIVE_CALLS)).ok).toBe(true);
  });
});

describe('[F08] pending calls: token expiry', () => {
  it('[F08] a token can be claimed until just before its time runs out', () => {
    const { store, scheduler } = fixture();
    const { token } = admitted(store, sid(1));

    scheduler.advanceBy(RELAY_TOKEN_TTL_MS - 1);
    expect(store.claim(sid(1), token).ok).toBe(true);
  });

  it('[F08] an unclaimed call ends as expired when its token runs out', () => {
    const { store, scheduler, ended } = fixture();
    const { handle, token } = admitted(store, sid(1));

    scheduler.advanceBy(RELAY_TOKEN_TTL_MS);
    expect(ended).toEqual([{ handle, callSid: sid(1), source: 'expired', wasConnected: false }]);
    expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 1 });
    expect(store.claim(sid(1), token)).toEqual({ ok: false, reason: 'ended' });
  });

  it('[F08] a claim at the expiry time is refused even before the timer has run', () => {
    const scheduler = createFakeScheduler(0);
    let now = 5_000;
    const store = createPendingCallStore({
      clock: { now: () => now },
      scheduler,
      random: createSeededRandom(3),
      reportError: () => undefined,
    });
    const ended: EndedCall[] = [];
    store.onEnded((call) => ended.push(call));
    const { token } = admitted(store, sid(1));

    now += RELAY_TOKEN_TTL_MS;
    expect(store.claim(sid(1), token)).toEqual({ ok: false, reason: 'expired' });
    expect(ended.map((call) => call.source)).toEqual(['expired']);
    expect(store.claim(sid(1), token)).toEqual({ ok: false, reason: 'ended' });
  });

  it('[F08] a connected call does not expire', () => {
    const { store, scheduler, ended } = fixture();
    const { token } = admitted(store, sid(1));
    store.claim(sid(1), token);

    scheduler.advanceBy(RELAY_TOKEN_TTL_MS * 10);
    expect(ended).toEqual([]);
    expect(store.counts().connected).toBe(1);
  });
});

describe('[T14] pending calls: the end of a call is handled once', () => {
  it('[T14] the first end signal ends the call and every later one is a no-op, in any order', () => {
    const orders = [
      ['socket', 'status', 'status'],
      ['status', 'socket', 'status'],
      ['status', 'status', 'socket'],
    ] as const;
    for (const order of orders) {
      const { store, ended } = fixture();
      const { handle, token } = admitted(store, sid(1));
      store.claim(sid(1), token);

      expect(order.map((source) => store.end(sid(1), source))).toEqual([
        'ended',
        'already-ended',
        'already-ended',
      ]);
      expect(ended).toEqual([{ handle, callSid: sid(1), source: order[0], wasConnected: true }]);
      expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 1 });
    }
  });

  it('[T14] a call that ends before its socket connects can no longer be claimed', () => {
    const { store, scheduler, ended } = fixture();
    const { token } = admitted(store, sid(1));

    expect(store.end(sid(1), 'status')).toBe('ended');
    expect(ended.map((call) => call.wasConnected)).toEqual([false]);
    expect(store.claim(sid(1), token)).toEqual({ ok: false, reason: 'ended' });

    // The cancelled expiry timer does not end it a second time.
    scheduler.advanceBy(RELAY_TOKEN_TTL_MS);
    expect(ended).toHaveLength(1);
  });

  it('[T14] an end signal for a call that was never admitted changes nothing', () => {
    const { store, ended } = fixture();
    expect(store.end(sid(9), 'status')).toBe('unknown-call');
    expect(ended).toEqual([]);
    expect(store.counts()).toEqual({ pending: 0, connected: 0, ended: 0 });
  });

  it('[F08] an ended call is forgotten after the memory time', () => {
    const { store, scheduler } = fixture();
    admitted(store, sid(1));
    store.end(sid(1), 'socket');

    scheduler.advanceBy(ENDED_CALL_MEMORY_MS - 1);
    expect(store.end(sid(1), 'status')).toBe('already-ended');
    scheduler.advanceBy(1);
    expect(store.counts().ended).toBe(0);
    expect(store.end(sid(1), 'status')).toBe('unknown-call');
  });

  it('[F08] remembers at most the newest ended calls', () => {
    const { store } = fixture();
    for (let index = 0; index <= MAX_ENDED_CALLS; index += 1) {
      admitted(store, sid(index));
      store.end(sid(index), 'socket');
    }
    expect(store.counts().ended).toBe(MAX_ENDED_CALLS);
    expect(store.end(sid(0), 'status')).toBe('unknown-call');
    expect(store.end(sid(1), 'status')).toBe('already-ended');
  });
});

describe('[F08] pending calls: listeners', () => {
  it('[F08] a listener that throws is reported and the other listeners still run', () => {
    const { store, ended, errors } = fixture();
    const failure = new Error('listener failed');
    store.onEnded(() => {
      throw failure;
    });
    const seen: string[] = [];
    store.onEnded((call) => seen.push(call.source));

    admitted(store, sid(1));
    expect(store.end(sid(1), 'socket')).toBe('ended');
    expect(errors).toEqual([failure]);
    expect(seen).toEqual(['socket']);
    expect(ended).toHaveLength(1);
  });

  it('[F08] a removed listener is not called', () => {
    const { store } = fixture();
    const seen: string[] = [];
    const remove = store.onEnded((call) => seen.push(call.source));
    remove();

    admitted(store, sid(1));
    store.end(sid(1), 'socket');
    expect(seen).toEqual([]);
  });

  it('[F08] a listener sees the store already updated', () => {
    const { store } = fixture();
    const seen: string[] = [];
    store.onEnded((call) => seen.push(store.end(call.callSid, 'status')));

    admitted(store, sid(1));
    store.end(sid(1), 'socket');
    expect(seen).toEqual(['already-ended']);
  });
});

describe('[F01] pending calls: the caller’s number', () => {
  /** Reserved test numbers: the only phone numbers in this file. */
  const NUMBER = '+15005550006' as CallerNumber;
  const OTHER_NUMBER = '+14155550101' as CallerNumber;

  function admittedWith(
    store: PendingCallStore,
    callSid: CallSid,
    callerNumber: CallerNumber | null,
  ): { handle: string; token: string } {
    const result = store.admit(callSid, callerNumber);
    if (!result.ok) throw new Error(`admit was refused: ${result.reason}`);
    return { handle: result.handle, token: result.relayToken };
  }

  function claimed(store: PendingCallStore, callSid: CallSid, token: string): AcceptedCall {
    const claim = store.claim(callSid, token);
    if (!claim.ok) throw new Error(`claim was refused: ${claim.reason}`);
    return claim.call;
  }

  /** The values the store gave back, as text, to look for a number in. */
  const textOf = (values: readonly unknown[]): string => JSON.stringify(values);

  it('[F01] a call admitted with a number hands it over in the claimed call, which is frozen', () => {
    const { store } = fixture();
    const { handle, token } = admittedWith(store, sid(1), NUMBER);

    const call = claimed(store, sid(1), token);
    expect(call).toStrictEqual({ handle, callSid: sid(1), callerNumber: NUMBER });
    expect(Object.isFrozen(call)).toBe(true);
  });

  it('[F01] a call admitted with no number, or with none given, has no number field at all', () => {
    const { store } = fixture();
    const calls = [
      { callSid: sid(1), ...admitted(store, sid(1)) },
      { callSid: sid(2), ...admittedWith(store, sid(2), null) },
    ];
    for (const { callSid, handle, token } of calls) {
      const call = claimed(store, callSid, token);
      expect(call).toStrictEqual({ handle, callSid });
      expect(Object.hasOwn(call, 'callerNumber')).toBe(false);
    }
  });

  it('[F01] admitting a waiting call again keeps the number of the latest admit, none included', () => {
    const { store } = fixture();
    const cases: [CallerNumber | null, CallerNumber | null][] = [
      [NUMBER, OTHER_NUMBER],
      [NUMBER, null],
      [null, NUMBER],
      [NUMBER, NUMBER],
    ];
    cases.forEach(([first, latest], index) => {
      const callSid = sid(index + 1);
      const before = admittedWith(store, callSid, first);
      const again = admittedWith(store, callSid, latest);
      expect(again.handle).toBe(before.handle);
      expect(claimed(store, callSid, again.token).callerNumber ?? null).toBe(latest);
    });
  });

  it('[F01] a claim with a wrong or missing token keeps the number for the socket with the right one', () => {
    const { store } = fixture();
    const { token } = admittedWith(store, sid(1), NUMBER);

    const refused = [store.claim(sid(1), `${token}A`), store.claim(sid(1), null)];
    expect(refused).toEqual([
      { ok: false, reason: 'token-mismatch' },
      { ok: false, reason: 'token-mismatch' },
    ]);
    expect(claimed(store, sid(1), token).callerNumber).toBe(NUMBER);
  });

  it('[F01] after the claim the store gives the number to no one: no later claim, admit, end, ended call or count carries it', () => {
    const { store, ended } = fixture();
    const { handle, token } = admittedWith(store, sid(1), NUMBER);
    expect(claimed(store, sid(1), token).callerNumber).toBe(NUMBER);

    const after: unknown[] = [
      store.claim(sid(1), token),
      store.admit(sid(1), OTHER_NUMBER),
      store.counts(),
      store.end(sid(1), 'socket'),
      store.claim(sid(1), token),
      store.admit(sid(1), NUMBER),
      store.end(sid(1), 'status'),
      store.counts(),
    ];
    expect(ended).toEqual([{ handle, callSid: sid(1), source: 'socket', wasConnected: true }]);
    for (const number of [NUMBER, OTHER_NUMBER]) {
      expect(textOf([...after, ...ended])).not.toContain(number.slice(1));
    }
  });

  it('[F01] a call that ends or expires before its claim drops its number: the ended call carries none', () => {
    const { store, scheduler, ended } = fixture();
    const first = admittedWith(store, sid(1), NUMBER);
    const second = admittedWith(store, sid(2), OTHER_NUMBER);

    expect(store.end(sid(1), 'status')).toBe('ended');
    scheduler.advanceBy(RELAY_TOKEN_TTL_MS);
    expect(ended).toEqual([
      { handle: first.handle, callSid: sid(1), source: 'status', wasConnected: false },
      { handle: second.handle, callSid: sid(2), source: 'expired', wasConnected: false },
    ]);
    for (const call of ended) {
      expect(Object.keys(call).sort()).toEqual(['callSid', 'handle', 'source', 'wasConnected']);
    }
    const refused = [store.claim(sid(1), first.token), store.claim(sid(2), second.token)];
    expect(refused).toEqual([
      { ok: false, reason: 'ended' },
      { ok: false, reason: 'ended' },
    ]);
    for (const number of [NUMBER, OTHER_NUMBER]) {
      expect(textOf([...ended, ...refused])).not.toContain(number.slice(1));
    }
  });

  it('[F01] an ended call carries no number whatever ended it, after the claim too', () => {
    const { store, ended } = fixture();
    const sources = ['socket', 'status'] as const;
    sources.forEach((source, index) => {
      const { token } = admittedWith(store, sid(index + 1), NUMBER);
      claimed(store, sid(index + 1), token);
      expect(store.end(sid(index + 1), source)).toBe('ended');
    });
    expect(ended.map((call) => call.source)).toEqual(['socket', 'status']);
    for (const call of ended) {
      expect(Object.keys(call).sort()).toEqual(['callSid', 'handle', 'source', 'wasConnected']);
    }
    expect(textOf(ended)).not.toContain(NUMBER.slice(1));
  });

  it('[F01] an admit refused because the store is full keeps no number', () => {
    const { store } = fixture();
    for (let index = 0; index < MAX_LIVE_CALLS; index += 1) admitted(store, sid(index + 10));

    expect(store.admit(sid(1), NUMBER)).toEqual({ ok: false, reason: 'full' });
    store.end(sid(10), 'status');
    // Admitted afresh once there is room, the call has only the number this admit gives: none.
    const { token } = admittedWith(store, sid(1), null);
    expect(Object.hasOwn(claimed(store, sid(1), token), 'callerNumber')).toBe(false);
  });
});
