import { CallSidSchema, type CallHandle, type CallSid } from '@hear-my-cart/contracts';
import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import { RELAY_TOKEN_TTL_MS, createPendingCallStore } from '../../twilio/pending-calls.js';
import type { CallEndSource, PendingCallStore } from '../../twilio/types.js';
import { createCallLifecycle, type CallEndSteps } from './index.js';

/*
 * The end of a call that has facades, through the voice side's own store of calls: whatever ends
 * the call, and however many times, its teardown runs once, in the domain's order.
 */

const START_MS = Date.UTC(2026, 0, 5, 9, 30);

type Step = 'mute' | 'endRequests' | 'endPairing' | 'close';

interface Faults {
  busy?: boolean;
  /** How many times the request step throws before it succeeds. */
  requestRefusals?: number;
  /** A step that always throws. */
  failing?: Step;
}

function bench(faults: Faults = {}) {
  const scheduler = createFakeScheduler(START_MS);
  const capture = createLineCapture();
  const logger = createLogger({ level: 'trace', destination: capture.destination });
  const reported: unknown[] = [];
  const store = createPendingCallStore({
    clock: scheduler,
    scheduler,
    random: createSeededRandom(5),
    reportError: (error) => reported.push(error),
  });
  const taken: string[] = [];
  let refusals = faults.requestRefusals ?? 0;
  let busy = faults.busy ?? false;
  /** Work done once, from inside one step, as a re-entrant end would be. */
  let inside: { step: Step; run: (call: CallHandle) => void } | null = null;
  const step =
    (name: Step) =>
    (call: CallHandle): void => {
      if (name === 'endRequests' && refusals > 0) {
        refusals -= 1;
        taken.push(`${name}:${call}:refused`);
        throw new Error('a register step is under way');
      }
      taken.push(`${name}:${call}`);
      if (inside?.step === name) {
        const { run } = inside;
        inside = null;
        run(call);
      }
      if (faults.failing === name) throw new Error(`the ${name} step failed`);
    };
  const steps: CallEndSteps = {
    busy: () => busy,
    mute: step('mute'),
    endRequests: step('endRequests'),
    endPairing: step('endPairing'),
    close: step('close'),
  };
  const lifecycle = createCallLifecycle({ steps, scheduler, logger });
  expect(lifecycle.attach(store)).toBe(true);

  let letter = 0;
  /** A call that the store admits and a socket claims, as the relay does. */
  function connected(): { handle: CallHandle; callSid: CallSid } {
    letter += 1;
    const callSid = CallSidSchema.parse('CA' + 'abcdef'.charAt(letter - 1).repeat(32));
    const admitted = store.admit(callSid);
    if (!admitted.ok) throw new Error('expected the call to be admitted');
    const claimed = store.claim(callSid, admitted.relayToken);
    if (!claimed.ok) throw new Error('expected the call to be claimed');
    return { handle: claimed.call.handle, callSid };
  }

  return {
    scheduler,
    capture,
    store,
    lifecycle,
    reported,
    taken,
    connected,
    setBusy: (value: boolean) => {
      busy = value;
    },
    inside: (name: Step, run: (call: CallHandle) => void) => {
      inside = { step: name, run };
    },
    teardowns: () =>
      capture
        .records()
        .filter((record) => record['event'] === 'callTornDown')
        .map((record) => ({
          call: record['call'],
          source: record['source'],
          outcome: record['outcome'],
        })),
    errors: () =>
      capture
        .records()
        .filter((record) => Number(record['level']) >= 50)
        .map((record) => ({ msg: record['msg'], step: record['step'] })),
  };
}

const IN_ORDER = (call: CallHandle): string[] => [
  `mute:${call}`,
  `endRequests:${call}`,
  `endPairing:${call}`,
  `close:${call}`,
];

describe('[T14] one teardown per call, whatever ends it', () => {
  it.each<[string, CallEndSource[]]>([
    ['the socket closes, then the status callback arrives (EC-CALL-10)', ['socket', 'status']],
    ['the status callback arrives, then the socket closes', ['status', 'socket']],
    [
      'the Connect action’s callback and the number’s status callback both arrive, then the socket closes (EC-CALL-09)',
      ['status', 'status', 'socket'],
    ],
    [
      'the socket drops while the phone call is up, and the platform ends the call (EC-CALL-18)',
      ['socket', 'status', 'status'],
    ],
    ['the app closes the socket as it shuts down, twice', ['socket', 'socket']],
  ])('[T14] %s: one teardown, in order', (_name, sources) => {
    const b = bench();
    const call = b.connected();
    const other = b.connected();
    b.lifecycle.track(call.handle);
    b.lifecycle.track(other.handle);

    const results = sources.map((source) => b.store.end(call.callSid, source));

    expect(results).toEqual(['ended', ...sources.slice(1).map(() => 'already-ended')]);
    expect(b.taken).toEqual(IN_ORDER(call.handle));
    expect(b.teardowns()).toEqual([{ call: call.handle, source: sources[0], outcome: 'ended' }]);
    expect(b.lifecycle.tracked()).toEqual([other.handle]);
    expect(b.errors()).toEqual([]);
    expect(b.reported).toEqual([]);
  });

  it('[T14] a call that expires before its socket connects reaches no teardown, and an end the lifecycle is given with the source expired tears a tracked call down once, in order', async () => {
    const b = bench();
    const pending = 'CA' + 'e'.repeat(32);
    const admitted = b.store.admit(CallSidSchema.parse(pending));
    expect(admitted.ok).toBe(true);
    await b.scheduler.advanceByAsync(RELAY_TOKEN_TTL_MS);
    expect(b.store.end(CallSidSchema.parse(pending), 'status')).toBe('already-ended');
    expect(b.taken).toEqual([]);

    const call = b.connected();
    b.lifecycle.track(call.handle);
    b.lifecycle.end(call.handle, 'expired');
    b.lifecycle.end(call.handle, 'expired');
    expect(b.taken).toEqual(IN_ORDER(call.handle));
    expect(b.teardowns()).toEqual([{ call: call.handle, source: 'expired', outcome: 'ended' }]);
  });

  it('[T14] the end of a call the lifecycle was not told about changes nothing, and a second end of that same call, from the store or given to the lifecycle, changes nothing more', () => {
    const b = bench();
    const untracked = b.connected();
    expect(b.store.end(untracked.callSid, 'socket')).toBe('ended');
    b.lifecycle.end('nosuchcall' as CallHandle, 'status');
    expect(b.taken).toEqual([]);
    expect(b.teardowns()).toEqual([]);

    // The same call ends a second time: the store reports it to no listener, and an end given to
    // the lifecycle itself finds no call to tear down.
    expect(b.store.end(untracked.callSid, 'status')).toBe('already-ended');
    b.lifecycle.end(untracked.handle, 'socket');
    expect(b.taken).toEqual([]);
    expect(b.teardowns()).toEqual([]);
    expect(b.lifecycle.tracked()).toEqual([]);
    expect(b.errors()).toEqual([]);
    expect(b.reported).toEqual([]);
  });

  it('[T14] an end that arrives from inside the call’s own teardown changes nothing more', () => {
    const b = bench();
    const call = b.connected();
    b.lifecycle.track(call.handle);
    b.store.onEnded(() => {
      b.lifecycle.end(call.handle, 'status');
    });
    b.store.end(call.callSid, 'socket');
    b.lifecycle.end(call.handle, 'socket');
    expect(b.taken).toEqual(IN_ORDER(call.handle));
  });

  it.each<Step>(['mute', 'endRequests', 'endPairing', 'close'])(
    '[T14] an end that the call’s own %s step sets off changes nothing more',
    (name) => {
      const b = bench();
      const call = b.connected();
      b.lifecycle.track(call.handle);
      b.inside(name, (handle) => {
        b.lifecycle.end(handle, 'status');
      });

      b.lifecycle.end(call.handle, 'socket');

      expect(b.taken).toEqual(IN_ORDER(call.handle));
      expect(b.teardowns()).toEqual([{ call: call.handle, source: 'socket', outcome: 'ended' }]);
    },
  );

  it('[T14] an end that arrives again while the teardown is put off changes nothing more: the first end’s teardown runs once', async () => {
    const b = bench({ busy: true });
    const call = b.connected();
    b.lifecycle.track(call.handle);

    b.lifecycle.end(call.handle, 'status');
    b.setBusy(false);
    b.lifecycle.end(call.handle, 'socket');
    b.lifecycle.end(call.handle, 'expired');
    expect(b.taken).toEqual([`mute:${call.handle}`]);

    await b.scheduler.advanceByAsync(0);
    expect(b.taken).toEqual(IN_ORDER(call.handle));
    expect(b.teardowns()).toEqual([{ call: call.handle, source: 'status', outcome: 'endedLater' }]);
    await b.scheduler.advanceByAsync(1000);
    expect(b.taken).toEqual(IN_ORDER(call.handle));
  });

  it('[T14] a call torn down is forgotten, so a later call may use its handle', () => {
    const b = bench();
    const call = b.connected();
    b.lifecycle.track(call.handle);
    expect(() => {
      b.lifecycle.track(call.handle);
    }).toThrow();
    b.store.end(call.callSid, 'socket');
    expect(b.lifecycle.tracked()).toEqual([]);
    expect(() => {
      b.lifecycle.track(call.handle);
    }).not.toThrow();
  });
});

describe('[T14] a teardown never runs inside a delivery or a step', () => {
  it('[T14] an end that arrives while a delivery or a facade step is under way mutes the call at once and puts the rest off, together and in order', async () => {
    const b = bench({ busy: true });
    const call = b.connected();
    b.lifecycle.track(call.handle);

    b.store.end(call.callSid, 'status');
    expect(b.taken).toEqual([`mute:${call.handle}`]);
    b.setBusy(false);
    b.store.end(call.callSid, 'socket');
    expect(b.taken).toEqual([`mute:${call.handle}`]);

    await b.scheduler.advanceByAsync(0);
    expect(b.taken).toEqual(IN_ORDER(call.handle));
    expect(b.teardowns()).toEqual([{ call: call.handle, source: 'status', outcome: 'endedLater' }]);
  });

  it('[T14] an end whose request step is refused, as inside a register step, runs once outside it, with pairing still after the requests', async () => {
    const b = bench({ requestRefusals: 1 });
    const call = b.connected();
    b.lifecycle.track(call.handle);

    b.store.end(call.callSid, 'socket');
    expect(b.taken).toEqual([`mute:${call.handle}`, `endRequests:${call.handle}:refused`]);

    await b.scheduler.advanceByAsync(0);
    expect(b.taken).toEqual([
      `mute:${call.handle}`,
      `endRequests:${call.handle}:refused`,
      `endRequests:${call.handle}`,
      `endPairing:${call.handle}`,
      `close:${call.handle}`,
    ]);
    expect(b.teardowns()).toEqual([{ call: call.handle, source: 'socket', outcome: 'endedLater' }]);
    expect(b.errors()).toEqual([]);
  });

  it('[T14] a request step refused again keeps the link rather than end it out of order: the call is closed and the failure logged', async () => {
    const b = bench({ requestRefusals: 2 });
    const call = b.connected();
    b.lifecycle.track(call.handle);

    b.store.end(call.callSid, 'socket');
    await b.scheduler.advanceByAsync(0);

    expect(b.taken).toEqual([
      `mute:${call.handle}`,
      `endRequests:${call.handle}:refused`,
      `endRequests:${call.handle}:refused`,
      `close:${call.handle}`,
    ]);
    expect(b.teardowns()).toEqual([{ call: call.handle, source: 'socket', outcome: 'linkKept' }]);
    expect(b.errors()).toEqual([{ msg: 'a step of a call teardown failed', step: 'endRequests' }]);
  });

  it('[T14] a later step that throws is logged, and the steps after it still run', () => {
    const b = bench({ failing: 'endPairing' });
    const call = b.connected();
    b.lifecycle.track(call.handle);
    b.store.end(call.callSid, 'socket');
    expect(b.taken).toEqual(IN_ORDER(call.handle));
    expect(b.errors()).toEqual([{ msg: 'a step of a call teardown failed', step: 'endPairing' }]);
    expect(b.teardowns()).toEqual([{ call: call.handle, source: 'socket', outcome: 'ended' }]);
    expect(b.reported).toEqual([]);
  });
});

describe('[T14] listening to the store of calls', () => {
  it('[T14] the lifecycle listens once, and a store that refuses the listener is logged, never thrown', () => {
    const b = bench();
    expect(b.lifecycle.attach(b.store)).toBe(true);

    const capture = createLineCapture();
    const scheduler = createFakeScheduler(START_MS);
    const lifecycle = createCallLifecycle({
      steps: {
        busy: () => false,
        mute: () => undefined,
        endRequests: () => undefined,
        endPairing: () => undefined,
        close: () => undefined,
      },
      scheduler,
      logger: createLogger({ level: 'trace', destination: capture.destination }),
    });
    const refusing: PendingCallStore = {
      ...b.store,
      onEnded() {
        throw new Error('no listener is taken');
      },
    };
    expect(lifecycle.attach(refusing)).toBe(false);
    expect(lifecycle.attach(b.store)).toBe(false);
    expect(capture.records().map((record) => record['msg'])).toEqual([
      'the end of calls cannot be heard',
    ]);
  });
});
