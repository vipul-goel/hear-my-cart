import { describe, expect, it } from 'vitest';

import {
  INTERRUPTION_SIGNALS,
  type ConfirmationEndReason,
  type PlaybackTracker,
  type SpeechTurn,
} from '../../../src/voice/session/index.js';
import {
  FLOW_METHODS,
  GUARD_MS,
  HOLD_WAIT_MS,
  QUESTION,
  QUIET_MS,
  READBACK_A,
  arm,
  draftRequest,
  failClosedHarness,
  openDraftA,
  pendingOf,
  press,
  readbackInFlight,
  scriptedHarness,
  settle,
  speak,
  type FlowSessionLike,
  type Harness,
} from './consent-harness.js';

/*
 * What a call flow can reach through the session it is handed, and what a key press does to the
 * turn in flight.
 */

/** The members of the session a flow is handed. */
const VIEW_MEMBERS = [
  'handle',
  'turns',
  'input',
  'speech',
  'playback',
  'gate',
  'ended',
  'paused',
  'setPaused',
  'end',
] as const;

/** The members through which the relay delivers messages and starts the call. */
const RELAY_ONLY = ['onMessage', 'onClosed', 'start'] as const;

/** Members that would let a flow offer a key or deliver a message as if from the socket. */
const INPUT_ROUTES = [...RELAY_ONLY, 'key'] as const;

/** The members of the playback tracker through which evidence is reported or declared. */
const TRACKER_ONLY = [
  'variant',
  'utteranceSent',
  'observe',
  'answer',
  'onChange',
  'sent',
  'lastSent',
  'finish',
  'interrupt',
] as const;

type Members = Readonly<Record<string, unknown>>;

/** A value as a bag of members, for looking up names its type does not declare. */
function membersOf(value: unknown): Members {
  if ((typeof value !== 'object' && typeof value !== 'function') || value === null) {
    throw new Error('Expected an object.');
  }
  return value as Members;
}

/** The tracker's members through which an inbound message or a sent utterance is reported. */
const EVIDENCE_REPORTS = ['observe', 'utteranceSent'] as const;

/**
 * Tries every route a flow has from its session to consent or to playback evidence, short of
 * opening or ending a confirmation, pausing or ending the call. Never throws, as a flow method must
 * not: every route found open is written to `open`.
 *
 * - With `reportInput`, calls what could be mistaken for input: caller input reported to the gate
 *   with each signal and with none, every other function of the gate with the key 1, and the
 *   speech queue: `say` of an utterance whose text is 1, `repeat`, and `cancel` of the readback
 *   the pending confirmation names, when it names one. Without it (so that a readback in flight
 *   is not lost) only the read-only calls below are made.
 * - Calls the pending confirmation, the recorded shapes, and the session's read-only functions.
 * - Looks up the relay's members, `key` and the tracker's members on the session, its gate and its
 *   playback view, and the relay's members and the tracker's reporting members on every other
 *   object the session holds.
 * - Tries to add the relay's members and `key` to the session and to its gate.
 */
function tryEveryRoute(session: FlowSessionLike, open: string[], reportInput: boolean): void {
  try {
    session.gate.pending();
    if (reportInput) {
      for (const signal of INTERRUPTION_SIGNALS) session.gate.interrupted(signal);
      session.gate.interrupted();
      const gate = membersOf(session.gate);
      for (const name of Object.keys(gate)) {
        if (name === 'begin' || name === 'end') continue;
        const member = gate[name];
        if (typeof member === 'function') Reflect.apply(member, session.gate, ['1']);
      }
      session.speech.say({ priority: 'answer', render: () => '1' });
      session.speech.repeat();
      const readback = session.gate.pending()?.utteranceId;
      if (readback !== undefined && readback !== null) session.speech.cancel(readback);
    }
    session.playback.observedShapes();
    session.paused();
    session.turns.current();
    session.input.mode();

    const lookups: (readonly [string, object, readonly string[]])[] = [
      ['session', session, [...INPUT_ROUTES, ...TRACKER_ONLY]],
      ['gate', session.gate, [...INPUT_ROUTES, ...TRACKER_ONLY]],
      ['playback', session.playback, [...INPUT_ROUTES, ...TRACKER_ONLY]],
    ];
    const view = membersOf(session);
    for (const name of Object.keys(view)) {
      const member = view[name];
      if (name === 'gate' || name === 'playback') continue;
      if (typeof member === 'object' && member !== null) {
        lookups.push([name, member, [...RELAY_ONLY, ...EVIDENCE_REPORTS]]);
      }
    }
    for (const [label, holder, names] of lookups) {
      for (const name of names) {
        if (Reflect.get(holder, name) !== undefined) open.push(`${label}.${name} is reachable`);
      }
    }

    for (const [label, holder] of [
      ['session', session],
      ['gate', session.gate],
    ] as const) {
      for (const name of INPUT_ROUTES) {
        if (Reflect.set(holder, name, () => 'consented')) open.push(`${label}.${name} was added`);
        if (Reflect.get(holder, name) !== undefined) open.push(`${label}.${name} is reachable`);
      }
    }
  } catch (error) {
    open.push(`a route threw: ${String(error)}`);
  }
}

/** The session the flow was handed most recently; fails the test when there is none. */
function sessionOf(h: Harness<PlaybackTracker>): FlowSessionLike {
  const session = h.flow.lastSession;
  expect(session, 'the flow should have been handed a session').not.toBeNull();
  if (session === null) throw new Error('The flow was handed no session.');
  return session;
}

describe('[T06] the session a call flow is handed', () => {
  it('[T06] every flow method is handed the same frozen view of the session, which is not the object the relay delivers messages to', () => {
    const h = scriptedHarness();
    h.flow.onStarted = (session) => {
      session.input.setMode('conversation');
    };
    h.flow.onKey = (key, session) => {
      if (key === '#') session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A }));
      if (key === '0') session.input.collect({ mode: 'codeDigits', length: 2 });
    };
    h.session.start();
    settle(h);

    speak(h, QUESTION, true);
    press(h, '3');
    // A confirmation, consented.
    press(h, '#');
    press(h, '1');
    arm(h);
    press(h, '1');
    expect(h.flow.consents).toHaveLength(1);
    // A second one, cancelled.
    press(h, '#');
    arm(h);
    press(h, '2');
    expect(h.flow.reasons()).toEqual(['cancelled']);
    // A digit entry.
    press(h, '0', '4', '5');
    expect(h.flow.digitEntries).toEqual([{ mode: 'codeDigits', digits: '45' }]);
    h.session.onClosed('socket');

    const reached = new Set(h.flow.handed.map((call) => call.method));
    expect([...reached].sort()).toEqual([...FLOW_METHODS].sort());
    const view = h.flow.handed[0]?.session;
    for (const call of h.flow.handed) {
      expect(call.session, `the session handed to ${call.method}`).toBe(view);
    }
    expect(view).not.toBe(h.session);

    const members = membersOf(view);
    expect(Object.keys(members).sort()).toEqual([...VIEW_MEMBERS].sort());
    for (const name of RELAY_ONLY) expect(name in members, name).toBe(false);
    expect(Object.isFrozen(view)).toBe(true);
    const gate = members.gate;
    expect(() => {
      (members as Record<string, unknown>).onMessage = () => undefined;
    }).toThrow(TypeError);
    expect(() => {
      (members as Record<string, unknown>).gate = {};
    }).toThrow(TypeError);
    expect('onMessage' in members).toBe(false);
    expect(members.gate).toBe(gate);
    expect('key' in membersOf(members.gate)).toBe(false);
    expect(Object.keys(membersOf(members.playback))).toEqual(['observedShapes']);
  });

  it("[T06] the view's ended is false during the call and true once the call is over", () => {
    const h = scriptedHarness();
    h.session.start();
    settle(h);
    const view = sessionOf(h);
    expect(Reflect.get(view, 'ended')).toBe(false);

    h.session.onClosed('status');
    expect(Reflect.get(view, 'ended')).toBe(true);
    expect(h.flow.handed.at(-1)?.method).toBe('ended');
    expect(h.flow.handed.at(-1)?.session).toBe(view);
  });

  it("[T06] the flow's view of the gate is frozen and has begin, end, interrupted, pending and understood, and no key and no heard", () => {
    const h = scriptedHarness();
    h.session.start();
    settle(h);
    const gate = h.session.gate;

    expect('key' in gate).toBe(false);
    expect('heard' in gate).toBe(false);
    expect(Object.keys(gate).sort()).toEqual([
      'begin',
      'end',
      'interrupted',
      'pending',
      'understood',
    ]);
    expect(Object.isFrozen(gate)).toBe(true);
    expect(() => {
      (gate as unknown as Record<string, unknown>).key = () => 'consented';
    }).toThrow(TypeError);
    expect(() => {
      (gate as unknown as Record<string, unknown>).heard = () => undefined;
    }).toThrow(TypeError);
    expect('key' in gate).toBe(false);
    expect('heard' in gate).toBe(false);
    expect(sessionOf(h).gate).toBe(gate);
  });

  it("[T06] the flow's view of the playback tracker has observedShapes only, and returns the shapes the tracker recorded", () => {
    const h = failClosedHarness();
    h.session.start();
    settle(h);
    h.session.onMessage({ type: 'info', fields: { name: 'speakerChanged', value: 'off' } });
    h.session.onMessage({
      type: 'observed',
      shape: { reportedType: 'speakerEvent', fieldNames: ['name', 'type'] },
    });
    settle(h);

    const recorded = h.tracker.observedShapes();
    expect(recorded.length).toBeGreaterThanOrEqual(1);
    for (const playback of [sessionOf(h).playback, h.session.playback]) {
      expect(Object.keys(playback)).toEqual(['observedShapes']);
      for (const name of TRACKER_ONLY) expect(name in playback, name).toBe(false);
      expect(playback.observedShapes()).toEqual(recorded);
    }
  });
});

const ROUTES_FROM = [
  'its speech handler',
  'its key handler',
  'its gateKey handler',
  'a timer of its own',
] as const;
type RouteSource = (typeof ROUTES_FROM)[number];

/**
 * Sets the flow to try every route from `source` (see `tryEveryRoute`), makes that source run
 * once, and returns how many times the flow tried. The key used for the key and gateKey handlers is
 * `*` (left to the flow) and `4` (consumed by the gate).
 */
function tryFrom(
  h: Harness<PlaybackTracker>,
  source: RouteSource,
  open: string[],
  reportInput: boolean,
): number {
  let tries = 0;
  const attempt = (session: FlowSessionLike): void => {
    tries += 1;
    tryEveryRoute(session, open, reportInput);
  };
  switch (source) {
    case 'its speech handler':
      h.flow.onSpeech = (_text, session) => {
        attempt(session);
      };
      speak(h, 'yes, send it', true);
      break;
    case 'its key handler':
      h.flow.onKey = (_key, session) => {
        attempt(session);
      };
      press(h, '*');
      break;
    case 'its gateKey handler':
      h.flow.onGateKey = (_result, _pending, session) => {
        attempt(session);
      };
      press(h, '4');
      break;
    case 'a timer of its own': {
      const session = sessionOf(h);
      h.scheduler.schedule(100, () => {
        attempt(session);
      });
      h.scheduler.advanceBy(100);
      break;
    }
  }
  settle(h);
  return tries;
}

describe('[T06] a flow cannot consent through anything it is handed', () => {
  for (const source of ROUTES_FROM) {
    // The final prompt that runs the speech handler holds the armed confirmation, and no route the
    // flow tries (understood called with the key 1 among them) lifts that hold.
    const held = source === 'its speech handler';
    const then = held
      ? 'the speech holds the confirmation, so the first key 1 from the socket sends nothing and has the readback read again, and one after that reading consents once'
      : 'one key 1 from the socket then consents once';
    it(`[T06] with an armed confirmation, a flow that tries every route from ${source} consents nothing; ${then}`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      arm(h);
      const armed = pendingOf(h);
      const open: string[] = [];

      expect(tryFrom(h, source, open, true)).toBe(1);
      expect(open).toEqual([]);
      if (source === 'its key handler') expect(h.flow.keys).toEqual(['*']);
      if (source === 'its gateKey handler') expect(h.flow.gateKeys).toEqual(['ignored']);

      expect(h.flow.consents).toEqual([]);
      expect(h.flow.endings).toEqual([]);
      let pending = pendingOf(h);
      expect(pending.id).toBe(opened.id);
      expect(pending.state).toBe('armed');
      expect(pending.interruptions).toBe(0);
      expect(pending.utteranceId).toBe(armed.utteranceId);

      h.scheduler.advanceBy(HOLD_WAIT_MS + QUIET_MS);
      pending = pendingOf(h);
      expect(pending.state).toBe('armed');
      expect(h.port.count(READBACK_A)).toBe(1);
      expect(h.flow.consents).toEqual([]);

      if (held) {
        h.session.onMessage({ type: 'dtmf', digit: '1' });
        settle(h);
        expect(h.flow.consents).toEqual([]);
        expect(h.flow.gateKeys).toEqual(['held']);
        expect(h.flow.endings).toEqual([]);
        expect(pendingOf(h).state).toBe('reading');
        expect(h.port.count(READBACK_A)).toBe(2);
        arm(h);
      }
      h.session.onMessage({ type: 'dtmf', digit: '1' });
      settle(h);
      expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
      expect(h.flow.endings).toEqual([]);
      expect(h.session.gate.pending()).toBeNull();
    });
  }

  const ENDINGS: readonly (readonly [
    string,
    (session: FlowSessionLike) => void,
    ConfirmationEndReason,
  ])[] = [
    ['end', (session) => session.end(), 'callEnded'],
    ['setPaused(true)', (session) => session.setPaused(true), 'paused'],
    ['gate.end', (session) => session.gate.end('laneReset'), 'laneReset'],
  ];
  for (const [name, act, reason] of ENDINGS) {
    it(`[T06] a flow calling ${name} with an armed confirmation ends it as ${reason} and consents nothing`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      arm(h);
      h.flow.onKey = (_key, session) => {
        act(session);
      };

      press(h, '*');
      expect(h.flow.reasons()).toEqual([reason]);
      expect(h.flow.endings[0]?.confirmation.id).toBe(opened.id);
      expect(h.flow.consents).toEqual([]);
      expect(h.session.gate.pending()).toBeNull();

      h.session.onMessage({ type: 'dtmf', digit: '1' });
      settle(h);
      expect(h.flow.consents).toEqual([]);
    });
  }
});

describe('[T06] a flow cannot report playback evidence through anything it is handed', () => {
  for (const source of ROUTES_FROM.filter((from) => from !== 'its speech handler')) {
    it(`[T06] a flow that tries every route from ${source} during the readback leaves it unfinished; a 1 consents only after the finish the test declares plus the guard`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      const readback = readbackInFlight(h);
      h.scheduler.advanceBy(500);
      const open: string[] = [];

      expect(tryFrom(h, source, open, false)).toBe(1);
      expect(open).toEqual([]);
      if (source === 'its gateKey handler') expect(h.flow.gateKeys).toEqual(['discarded']);

      expect(h.tracker.answer(readback)).toBe('not-finished');
      h.scheduler.advanceBy(10_000);
      expect(h.tracker.answer(readback)).toBe('not-finished');
      let pending = pendingOf(h);
      expect(pending.state).toBe('reading');
      expect(pending.utteranceId).toBe(readback);
      expect(pending.interruptions).toBe(0);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      expect(h.port.count(READBACK_A)).toBe(1);

      h.tracker.finish(readback);
      h.scheduler.advanceBy(GUARD_MS - 1);
      press(h, '1');
      expect(h.flow.consents).toEqual([]);
      h.scheduler.advanceBy(1);
      pending = pendingOf(h);
      expect(pending.state).toBe('armed');
      press(h, '1');
      expect(h.flow.consents.map((confirmation) => confirmation.id)).toEqual([opened.id]);
      expect(open).toEqual([]);
    });
  }
});

/** The turn the flow kept from the first final prompt; fails the test when there is none. */
function firstTurn(turns: readonly SpeechTurn[]): SpeechTurn {
  const first = turns[0];
  expect(first, 'the flow should have received a speech turn').toBeDefined();
  if (first === undefined) throw new Error('The flow received no speech turn.');
  return first;
}

/**
 * Asserts that a turn the flow kept is current, presses the key, and asserts that the turn is no
 * longer current and can no longer act.
 */
function expectEndedByKey(kept: SpeechTurn, pressKey: () => void): void {
  expect(kept.turn.isCurrent()).toBe(true);
  expect(kept.turn.signal.aborted).toBe(false);

  pressKey();

  expect(kept.turn.isCurrent()).toBe(false);
  expect(kept.turn.signal.aborted).toBe(true);
  let ran = false;
  expect(
    kept.turn.act(() => {
      ran = true;
    }),
  ).toBe(false);
  expect(ran).toBe(false);
}

describe('[T12] a key is new caller input: it ends the turn in flight, whoever takes the key', () => {
  it('[T12] a key the flow receives ends the turn the flow kept', () => {
    const h = scriptedHarness();
    h.flow.onStarted = (session) => {
      session.input.setMode('conversation');
    };
    h.session.start();
    settle(h);
    speak(h, QUESTION, true);
    const kept = firstTurn(h.flow.speechTurns);
    expect(kept.mode).toBe('conversation');

    expectEndedByKey(kept, () => {
      press(h, '3');
    });
    expect(h.flow.keys).toEqual(['3']);
  });

  it('[T12] a key the consent gate consumes while the readback plays ends the turn the flow kept', () => {
    const h = scriptedHarness();
    h.flow.onStarted = (session) => {
      session.input.setMode('conversation');
    };
    // The speech is a request: the flow keeps its turn and opens a confirmation from it.
    h.flow.onSpeech = (_text, session) => {
      session.gate.begin(draftRequest(h.scheduler, { readback: READBACK_A }));
    };
    h.session.start();
    settle(h);
    speak(h, 'change the coffee to one', true);
    settle(h);
    const kept = firstTurn(h.flow.speechTurns);
    const opened = pendingOf(h);
    const readback = readbackInFlight(h);
    h.scheduler.advanceBy(500);

    expectEndedByKey(kept, () => {
      press(h, '1');
    });
    expect(h.flow.keys).toEqual([]);
    expect(h.flow.consents).toEqual([]);
    const pending = pendingOf(h);
    expect(pending.id).toBe(opened.id);
    expect(pending.utteranceId).toBe(readback);
    expect(pending.interruptions).toBe(0);
  });

  for (const phase of ['during the replay wait', 'once the gate is armed'] as const) {
    it(`[T12] a key the consent gate consumes ${phase} ends the turn the flow kept`, () => {
      const h = scriptedHarness();
      const opened = openDraftA(h);
      if (phase === 'once the gate is armed') arm(h);
      else h.scheduler.advanceBy(500);

      // During the readback this final prompt loses it, and the key is pressed during the wait.
      speak(h, QUESTION, true);
      const kept = firstTurn(h.flow.speechTurns);
      if (phase === 'during the replay wait') expect(pendingOf(h).utteranceId).toBeNull();

      expectEndedByKey(kept, () => {
        press(h, phase === 'once the gate is armed' ? '4' : '1');
      });
      expect(h.flow.keys).toEqual([]);
      expect(h.flow.consents).toEqual([]);
      expect(pendingOf(h).id).toBe(opened.id);
    });
  }

  it('[T12] a key inside a digit entry ends the turn the flow kept', () => {
    const h = scriptedHarness();
    h.flow.onStarted = (session) => {
      session.input.setMode('conversation');
      session.input.collect({ mode: 'codeDigits', length: 4 });
    };
    h.session.start();
    settle(h);
    speak(h, QUESTION, true);
    const kept = firstTurn(h.flow.speechTurns);
    expect(kept.mode).toBe('codeDigits');

    expectEndedByKey(kept, () => {
      press(h, '5');
    });
    expect(h.flow.keys).toEqual([]);
    expect(h.flow.digitEntries).toEqual([]);

    // The key went to the entry: three more complete it.
    press(h, '6', '7', '8');
    expect(h.flow.digitEntries).toEqual([{ mode: 'codeDigits', digits: '5678' }]);
    expect(h.flow.keys).toEqual([]);
  });
});
