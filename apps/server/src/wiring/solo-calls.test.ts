/*
 * The switch of a call from its staffed facades to those of its solo demo, with stand-ins on both
 * sides: the staffed facades and the demo record every call of their methods and give an answer of
 * their own, and each has channels on which a test sends notices and messages. So each test sees
 * which side a call is on, and that the other side is neither asked nor heard.
 */
import type { CallHandle, DraftId, LineId, RequestId } from '@hear-my-cart/contracts';
import { err, ok, type Result } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import { serviceDeps } from '../services/bus/test-support.js';
import type {
  BasketNotice,
  BasketView,
  CallMessage,
  CallStanding,
  SoloDemo,
  SoloMode,
  VoiceFacades,
} from '../services/facade.js';
import { createSoloCalls } from './solo-calls.js';
import { CALL_A, CALL_B, LANE_A } from './test-support.js';

/** One method that was called on a side, with its arguments. */
type Asked = readonly [side: string, method: string, ...args: unknown[]];
type Group = 'query' | 'draft' | 'request' | 'session';

const LINE = 'line-1' as LineId;
const ITEM = Object.freeze({ sku: 'COF-F', variant: 'standard' });
const DRAFT = 'draft-1' as DraftId;
const CONSENT = Object.freeze({
  id: 'confirmation-1',
  call: CALL_A,
  subject: { kind: 'withdrawal', requestId: 'request-1' as RequestId },
  targetVersion: 1,
  state: 'consumed',
});

/** Every method of the facades but the two that subscribe and the two that start and signal. */
const METHODS: readonly (readonly [
  Group,
  string,
  { readonly args: readonly unknown[]; readonly answers: boolean },
])[] = [
  ['query', 'view', { args: [], answers: true }],
  ['query', 'close', { args: [], answers: false }],
  ['draft', 'create', { args: [LINE, { kind: 'remove' }], answers: true }],
  ['draft', 'createAddition', { args: [ITEM, 2], answers: true }],
  ['draft', 'createTopic', { args: [{ topic: 'bag', lineId: null }], answers: true }],
  ['draft', 'current', { args: [], answers: true }],
  ['draft', 'targetVersion', { args: [DRAFT], answers: true }],
  ['draft', 'discard', { args: [DRAFT, 'cancelled'], answers: false }],
  ['request', 'open', { args: [], answers: true }],
  ['request', 'latest', { args: [], answers: true }],
  ['request', 'submit', { args: [CONSENT], answers: true }],
  ['request', 'withdraw', { args: [CONSENT], answers: true }],
  ['session', 'standing', { args: [], answers: true }],
  ['session', 'enterCode', { args: ['123456'], answers: true }],
  ['session', 'confirmLane', { args: [], answers: true }],
  ['session', 'rejectLane', { args: [], answers: true }],
];
const PAIRING_STEPS = ['enterCode', 'confirmLane', 'rejectLane'];

const UNPAIRED: CallStanding = { state: 'unpaired', failedAttempts: 0 };
const READBACK = { store: 'Corner Store', lane: LANE_A };

/** A source a side's listeners subscribe to. A test can have a subscription, or its end, fail. */
function createChannel<M>() {
  const entries: { readonly listener: (message: M) => void }[] = [];
  let failing: number | null = null;
  let made = 0;
  const endless = new Set<number>();
  return {
    subscribe: (listener: (message: M) => void): (() => void) => {
      if (failing !== null) {
        failing -= 1;
        if (failing === 0) throw new Error('a subscription fails');
      }
      const entry = { listener };
      entries.push(entry);
      made += 1;
      const number = made;
      return () => {
        if (endless.has(number)) throw new Error('the end of a subscription fails');
        const index = entries.indexOf(entry);
        if (index !== -1) entries.splice(index, 1);
      };
    },
    /** The subscription with this number from now on throws. */
    failAt(number: number): void {
      failing = number;
    },
    /** The end of the subscription with this number, counted from the first, throws: it stays. */
    neverEnds(number: number): void {
      endless.add(number);
    },
    send(message: M): void {
      for (const { listener } of [...entries]) listener(message);
    },
    standing: () => entries.length,
  };
}

/** One side's facades: each method records its call and answers with an object of its own. */
function createSide(name: string, asked: Asked[]) {
  const notices = createChannel<BasketNotice>();
  const messages = createChannel<CallMessage>();
  const answers = new Map<string, object>();
  const answerOf = (method: string): object => {
    const known = answers.get(method) ?? Object.freeze({ answer: `${name} ${method}` });
    answers.set(method, known);
    return known;
  };
  const methodsOf = (group: Group): object =>
    Object.fromEntries(
      METHODS.filter(([own]) => own === group).map(([, method]) => [
        method,
        (...args: unknown[]) => {
          asked.push([name, method, ...args]);
          return answerOf(method);
        },
      ]),
    );
  const query = { ...methodsOf('query'), onNotice: notices.subscribe } as VoiceFacades['query'];
  return {
    query,
    draft: methodsOf('draft') as VoiceFacades['draft'],
    request: methodsOf('request') as VoiceFacades['request'],
    session: methodsOf('session') as VoiceFacades['session'],
    notices,
    messages,
    answerOf,
  };
}

/** The stand-in of a call's demo, as `SoloDemo` says a demo behaves. */
function createDemo(call: CallHandle, asked: Asked[]) {
  const name = `demo of ${call}`;
  const side = createSide(name, asked);
  /** What ended of it, in order: a second mute or close does nothing. */
  const life: string[] = [];
  const state = { busy: false, muteThrows: false, closeThrows: false };
  const once = (step: string): void => {
    if (!life.includes(step)) life.push(step);
  };
  const demo: SoloDemo = {
    query: side.query,
    draft: side.draft,
    request: side.request,
    signal(...args) {
      asked.push([name, 'signal', ...args]);
      return side.answerOf('signal') as ReturnType<SoloDemo['signal']>;
    },
    onMessage: side.messages.subscribe,
    busy: () => state.busy,
    mute() {
      once('mute');
      if (state.muteThrows) throw new Error('the mute of a demo fails');
    },
    close() {
      once('close');
      if (state.closeThrows) throw new Error('the close of a demo fails');
    },
  };
  return { ...side, name, demo, life, state };
}

type Demo = ReturnType<typeof createDemo>;

/** The solo calls over stand-ins. Every start gives a demo, unless a test says otherwise. */
function createWorld() {
  const { deps, capture } = serviceDeps();
  const asked: Asked[] = [];
  /** The arguments of every `SoloMode.start`. */
  const starts: unknown[][] = [];
  const demos: Demo[] = [];
  const during: {
    /** Runs inside `start`, with the demo it is about to give. */
    start: (demo: Demo) => Result<SoloDemo, 'unavailable'>;
  } = { start: ({ demo }) => ok(demo) };
  const solo: SoloMode = {
    start(...args) {
      starts.push(args);
      const made = createDemo(args[0], asked);
      demos.push(made);
      return during.start(made);
    },
  };
  const calls = createSoloCalls({ solo, logger: deps.logger });

  return {
    calls,
    asked,
    starts,
    demos,
    during,
    records: () => capture.records(),
    /** The demo that was made last. */
    demo(): Demo {
      const last = demos.at(-1);
      if (last === undefined) throw new Error('expected a demo');
      return last;
    },
    connect(call: CallHandle = CALL_A) {
      const name = `staffed side of ${call}`;
      const side = createSide(name, asked);
      const staffed = { ...side, name, standing: UNPAIRED };
      const facades = calls.facadesFor(call, {
        query: side.query,
        draft: side.draft,
        request: side.request,
        session: {
          ...side.session,
          standing() {
            side.session.standing();
            return staffed.standing;
          },
          startSolo: () => {
            throw new Error('the staffed side is never asked to start a demo');
          },
          soloSignal: () => {
            throw new Error('the staffed side is never given a solo key');
          },
          onMessage: side.messages.subscribe,
        },
      });
      const heard: (readonly [listener: string, said: unknown])[] = [];
      return {
        call,
        facades,
        staffed,
        /** What each listener below heard, in order. */
        heard,
        onNotice: (listener: string) =>
          facades.query.onNotice((notice) => heard.push([listener, notice])),
        onMessage: (listener: string) =>
          facades.session.onMessage((message) => heard.push([listener, message])),
      };
    },
  };
}

type World = ReturnType<typeof createWorld>;
type Call = ReturnType<World['connect']>;

/** Calls one method of a call's facades by its name. */
function ask(facades: VoiceFacades, group: Group, method: string, args: readonly unknown[]) {
  const methods = facades[group] as unknown as Record<string, (...args: unknown[]) => unknown>;
  const found = methods[method];
  if (found === undefined) throw new Error(`expected ${group}.${method}`);
  return found(...args);
}

/** Every method goes to this side with its arguments, and its answer comes back as it is. */
function expectOn(world: World, call: Call, side: Call['staffed'] | Demo, but: string[] = []) {
  for (const [group, method, { args, answers }] of METHODS) {
    if (but.includes(method)) continue;
    world.asked.length = 0;
    const answer = ask(call.facades, group, method, args);
    expect(world.asked).toEqual([[side.name, method, ...args]]);
    for (const [index, arg] of args.entries()) expect(world.asked[0]?.[index + 2]).toBe(arg);
    const expected = method === 'standing' ? call.staffed.standing : side.answerOf(method);
    expect(answer).toBe(answers ? expected : undefined);
  }
  world.asked.length = 0;
}

const noticeOf = (name: string): BasketNotice =>
  Object.freeze({ kind: 'availability', view: { name } as unknown as BasketView });
const messageOf = (name: string): CallMessage =>
  Object.freeze({ kind: 'announcement', announcement: { kind: 'basketReady', name } } as never);

const STARTED = { ok: true, value: null };
const refusal = (error: string) => ({ ok: false, error });

/** The level, the call and the fixed words of every line that was logged. */
const linesOf = (world: World) =>
  world.records().map((line) => [line['level'], line['call'], line['msg']]);
const START_FAILED = [50, CALL_A, 'A step of the start of a solo demo failed.'];
const NOT_ENDED = [50, CALL_A, 'A subscription of a call could not be ended.'];

/** The first notice of a demo: how its bill stands. */
const billOf = (demo: Demo) => ({ kind: 'availability', view: demo.answerOf('view') });

describe('[F01] which side a call’s facades reach', () => {
  it('[F01] the list of methods below is every one the facades have', () => {
    const { facades } = createWorld().connect();
    const all = Object.entries(facades as unknown as Record<string, object>).flatMap(
      ([group, methods]) => Object.keys(methods).map((method) => `${group}.${method}`),
    );
    const others = [
      'query.onNotice',
      'session.onMessage',
      'session.startSolo',
      'session.soloSignal',
    ];
    expect(all.sort()).toEqual(
      [...METHODS.map(([group, method]) => `${group}.${method}`), ...others].sort(),
    );
  });

  it('[F01] before a start every method reaches the staffed side with its arguments and gives its answer, and 9, 8 and a scan are notSolo', () => {
    const world = createWorld();
    const call = world.connect();
    expectOn(world, call, call.staffed);
    for (const signal of ['advance', 'reviewTotal', 'scanNext'] as const) {
      expect(call.facades.session.soloSignal(signal)).toEqual(refusal('notSolo'));
    }
    expect(world.asked).toEqual([]);
    expect(world.starts).toEqual([]);
  });

  it('[F01] after a start every one reaches the demo, the staffed side is asked nothing more, and the call stands as solo', () => {
    const world = createWorld();
    const call = world.connect();
    expect(call.facades.session.startSolo()).toEqual(STARTED);
    const demo = world.demo();
    expectOn(world, call, demo, ['standing', ...PAIRING_STEPS]);

    expect(call.facades.session.standing()).toEqual({ state: 'solo' });
    for (const signal of ['advance', 'reviewTotal'] as const) {
      expect(call.facades.session.soloSignal(signal)).toBe(demo.answerOf('signal'));
    }
    expect(world.asked).toEqual([
      [demo.name, 'signal', 'advance'],
      [demo.name, 'signal', 'reviewTotal'],
    ]);
  });

  it('[F01] each pairing step of a call in a demo is refused as solo, and reaches neither side', () => {
    const world = createWorld();
    const call = world.connect();
    call.facades.session.startSolo();
    world.asked.length = 0;
    for (const [group, method, { args }] of METHODS) {
      if (!PAIRING_STEPS.includes(method)) continue;
      expect(ask(call.facades, group, method, args)).toEqual(refusal('solo'));
    }
    expect(world.asked).toEqual([]);
  });

  it('[F01] the solo mode is given the handle of the call, and nothing else', () => {
    const world = createWorld();
    const [first, second] = [world.connect(CALL_A), world.connect(CALL_B)];
    second.facades.session.startSolo();
    first.facades.session.startSolo();
    expect(world.starts).toEqual([[CALL_B], [CALL_A]]);
  });
});

describe('[F01] when a call can start a demo', () => {
  it.each([
    ['reserved', { state: 'reserved', readback: READBACK }],
    ['confirmed', { state: 'confirmed', readback: READBACK }],
    ['linked', { state: 'linked', lane: LANE_A }],
  ] as const)(
    '[F01] a call that is %s is callBusy and stays on its staffed side; once it is unpaired again it can start one',
    (_, standing) => {
      const world = createWorld();
      const call = world.connect();
      call.staffed.standing = standing;
      expect(call.facades.session.startSolo()).toEqual(refusal('callBusy'));
      expect(world.starts).toEqual([]);
      expectOn(world, call, call.staffed);

      call.staffed.standing = { state: 'unpaired', failedAttempts: 2 };
      expect(call.facades.session.startSolo()).toEqual(STARTED);
      expect(world.starts).toHaveLength(1);
    },
  );

  it('[F01] a call goes over once and never back: in its demo it is callBusy, whatever the staffed side says', () => {
    const world = createWorld();
    const call = world.connect();
    expect(call.facades.session.startSolo()).toEqual(STARTED);
    const demo = world.demo();
    for (const standing of [UNPAIRED, { state: 'linked', lane: LANE_A }] as const) {
      call.staffed.standing = standing;
      expect(call.facades.session.startSolo()).toEqual(refusal('callBusy'));
      expect(call.facades.session.standing()).toEqual({ state: 'solo' });
    }
    expect(world.starts).toHaveLength(1);
    expect(demo.life).toEqual([]);
    expectOn(world, call, demo, ['standing', ...PAIRING_STEPS]);
  });

  it('[F01] a call that asks again while its demo is being started is callBusy, and gets the one demo', () => {
    const world = createWorld();
    const call = world.connect();
    const again: unknown[] = [];
    world.during.start = ({ demo }) => {
      again.push(call.facades.session.startSolo());
      return ok(demo);
    };
    call.facades.query.onNotice(() => again.push(call.facades.session.startSolo()));
    expect(call.facades.session.startSolo()).toEqual(STARTED);
    expect(again).toEqual([refusal('callBusy'), refusal('callBusy')]);
    expect(world.starts).toHaveLength(1);
    expect(world.demo().life).toEqual([]);
  });

  it('[T02] two calls in demos at once, one started inside the start of the other, never touch each other', () => {
    const world = createWorld();
    const first = world.connect(CALL_A);
    const second = world.connect(CALL_B);
    for (const call of [first, second]) {
      call.onNotice('notices');
      call.onMessage('messages');
    }
    world.during.start = ({ demo }) => {
      world.during.start = (inner) => ok(inner.demo);
      expect(second.facades.session.startSolo()).toEqual(STARTED);
      return ok(demo);
    };
    expect(first.facades.session.startSolo()).toEqual(STARTED);
    expect(world.starts).toEqual([[CALL_A], [CALL_B]]);
    const [demoOfFirst, demoOfSecond] = world.demos as [Demo, Demo];
    expect(first.heard).toEqual([['notices', billOf(demoOfFirst)]]);
    expect(second.heard).toEqual([['notices', billOf(demoOfSecond)]]);
    expectOn(world, first, demoOfFirst, ['standing', ...PAIRING_STEPS]);
    expectOn(world, second, demoOfSecond, ['standing', ...PAIRING_STEPS]);

    demoOfFirst.messages.send(messageOf('first'));
    demoOfSecond.notices.send(noticeOf('second'));
    expect(first.heard.slice(1)).toEqual([['messages', messageOf('first')]]);
    expect(second.heard.slice(1)).toEqual([['notices', noticeOf('second')]]);

    world.calls.mute(CALL_A);
    world.calls.close(CALL_A);
    expect([demoOfFirst.life, demoOfSecond.life]).toEqual([['mute', 'close'], []]);
    expect(second.facades.session.standing()).toEqual({ state: 'solo' });
    expectOn(world, second, demoOfSecond, ['standing', ...PAIRING_STEPS]);
  });
});

describe('[F01] a demo that does not start', () => {
  /** What goes wrong, whether a demo was built by then, and whether it is a failure to log. */
  const FAILURES: readonly (readonly [
    string,
    (demo: Demo) => Result<SoloDemo, 'unavailable'>,
    { readonly built: boolean; readonly logged: boolean },
  ])[] = [
    ['the start is refused', () => err('unavailable'), { built: false, logged: false }],
    [
      'the start throws',
      () => {
        throw new Error('a demo cannot be built');
      },
      { built: false, logged: true },
    ],
    ...(['notices', 'messages'] as const).flatMap((channel) =>
      [1, 2].map(
        (number) =>
          [
            `the demo refuses listener ${String(number)} to its ${channel}`,
            (demo: Demo): Result<SoloDemo, 'unavailable'> => {
              demo[channel].failAt(number);
              return ok(demo.demo);
            },
            { built: true, logged: true },
          ] as const,
      ),
    ),
  ];

  it.each(FAILURES)(
    '[F01] when %s, the call is unavailable and keeps everything as it was, nothing is left of the demo, and a later start can succeed',
    (_, start, { built, logged }) => {
      const world = createWorld();
      const call = world.connect();
      call.onNotice('notices 1');
      call.onMessage('messages 1');
      call.onNotice('notices 2');
      call.onMessage('messages 2');
      const { during } = world;
      const whole = during.start;
      during.start = start;

      expect(call.facades.session.startSolo()).toEqual(refusal('unavailable'));
      const demo = world.demo();
      expect(call.heard).toEqual([]);
      expect([demo.notices.standing(), demo.messages.standing()]).toEqual([0, 0]);
      expect(demo.life).toEqual(built ? ['mute', 'close'] : []);
      expect(world.calls.busy()).toBe(false);
      // The line has the call's handle and fixed words, none of them the error's.
      expect(world.records().map((line) => [line['level'], line['call'], line['msg']])).toEqual(
        logged ? [[50, CALL_A, 'A step of the start of a solo demo failed.']] : [],
      );

      expectOn(world, call, call.staffed);
      expect(call.facades.session.soloSignal('advance')).toEqual(refusal('notSolo'));
      call.staffed.messages.send(messageOf('staffed'));
      call.staffed.notices.send(noticeOf('staffed'));
      demo.messages.send(messageOf('demo'));
      demo.notices.send(noticeOf('demo'));
      expect(call.heard).toEqual([
        ['messages 1', messageOf('staffed')],
        ['messages 2', messageOf('staffed')],
        ['notices 1', noticeOf('staffed')],
        ['notices 2', noticeOf('staffed')],
      ]);

      call.heard.length = 0;
      during.start = whole;
      expect(call.facades.session.startSolo()).toEqual(STARTED);
      expect(world.demo()).not.toBe(demo);
      expect(world.demo().life).toEqual([]);
      world.demo().messages.send(messageOf('demo'));
      expect(call.heard).toEqual([
        ['notices 1', billOf(world.demo())],
        ['notices 2', billOf(world.demo())],
        ['messages 1', messageOf('demo')],
        ['messages 2', messageOf('demo')],
      ]);
      expect([call.staffed.notices.standing(), call.staffed.messages.standing()]).toEqual([0, 0]);
    },
  );

  it.each(['notices', 'messages'] as const)(
    '[F01] when one of its %s subscriptions cannot be ended as it is given up, the others are ended, the demo is closed and the call is unavailable',
    (channel) => {
      const world = createWorld();
      const call = world.connect();
      for (const name of ['first', 'second', 'third']) {
        call.onNotice(name);
        call.onMessage(name);
      }
      world.during.start = ({ demo, notices, messages }) => {
        messages.failAt(3);
        (channel === 'notices' ? notices : messages).neverEnds(1);
        return ok(demo);
      };
      expect(call.facades.session.startSolo()).toEqual(refusal('unavailable'));
      const demo = world.demo();
      expect(demo.notices.standing()).toBe(channel === 'notices' ? 1 : 0);
      expect(demo.messages.standing()).toBe(channel === 'messages' ? 1 : 0);
      expect(demo.life).toEqual(['mute', 'close']);
      expect(linesOf(world)).toEqual([NOT_ENDED, START_FAILED]);
      expect(call.heard).toEqual([]);
      expect([call.staffed.notices.standing(), call.staffed.messages.standing()]).toEqual([3, 3]);
      expectOn(world, call, call.staffed);
    },
  );

  it.each([
    ['refuses', () => err('unavailable' as const)],
    [
      'throws',
      () => {
        throw new Error('a demo cannot be built');
      },
    ],
  ] as const)(
    '[F01] a pairing step asked for inside a start that then %s is refused as solo and reaches nothing; after it the same step reaches the staffed side',
    (_, outcome) => {
      const world = createWorld();
      const call = world.connect();
      const steps = METHODS.filter(([, method]) => PAIRING_STEPS.includes(method));
      const inside: unknown[] = [];
      world.during.start = () => {
        world.asked.length = 0;
        for (const [group, method, { args }] of steps) {
          inside.push(ask(call.facades, group, method, args));
        }
        expect(world.asked).toEqual([]);
        return outcome();
      };
      expect(call.facades.session.startSolo()).toEqual(refusal('unavailable'));
      expect(inside).toEqual([refusal('solo'), refusal('solo'), refusal('solo')]);
      expectOn(world, call, call.staffed);
    },
  );
});

describe('[F01] the listeners of a call that goes over to its demo', () => {
  it.each(['notices', 'messages'] as const)(
    '[F01] when an old subscription to the staffed %s cannot be ended, the call is in its demo all the same, and every listener hears it once',
    (channel) => {
      const world = createWorld();
      const call = world.connect();
      const names = ['first', 'second', 'third'];
      for (const name of names) {
        call.onNotice(name);
        call.onMessage(name);
      }
      call.staffed[channel].neverEnds(1);
      expect(call.facades.session.startSolo()).toEqual(STARTED);
      const demo = world.demo();
      expect(call.facades.session.standing()).toEqual({ state: 'solo' });
      expect(demo.life).toEqual([]);
      expect(call.staffed.notices.standing()).toBe(channel === 'notices' ? 1 : 0);
      expect(call.staffed.messages.standing()).toBe(channel === 'messages' ? 1 : 0);
      expect(linesOf(world)).toEqual([NOT_ENDED]);

      demo.notices.send(noticeOf('demo'));
      demo.messages.send(messageOf('demo'));
      expect(call.heard).toEqual([
        ...names.map((name) => [name, billOf(demo)]),
        ...names.map((name) => [name, noticeOf('demo')]),
        ...names.map((name) => [name, messageOf('demo')]),
      ]);
    },
  );

  it('[F01] one that subscribes while the first notice is told is not told that one, and hears the demo from then on', () => {
    const world = createWorld();
    const call = world.connect();
    let subscribed = false;
    call.facades.query.onNotice(() => {
      if (subscribed) return;
      subscribed = true;
      call.onNotice('late');
      call.onMessage('late');
    });
    call.onNotice('early');
    expect(call.facades.session.startSolo()).toEqual(STARTED);
    const demo = world.demo();
    expect(call.heard).toEqual([['early', billOf(demo)]]);
    expect([call.staffed.notices.standing(), call.staffed.messages.standing()]).toEqual([0, 0]);
    demo.notices.send(noticeOf('demo'));
    demo.messages.send(messageOf('demo'));
    expect(call.heard.slice(1)).toEqual([
      ['early', noticeOf('demo')],
      ['late', noticeOf('demo')],
      ['late', messageOf('demo')],
    ]);
  });

  it('[F01] they hear the demo in the order they came, once each, and no more of the staffed side', () => {
    const world = createWorld();
    const call = world.connect();
    for (const name of ['first', 'second', 'third']) {
      call.onNotice(name);
      call.onMessage(name);
    }
    expect(call.facades.session.startSolo()).toEqual(STARTED);
    call.heard.length = 0;
    const demo = world.demo();

    call.staffed.notices.send(noticeOf('staffed'));
    call.staffed.messages.send(messageOf('staffed'));
    expect(call.heard).toEqual([]);
    expect([call.staffed.notices.standing(), call.staffed.messages.standing()]).toEqual([0, 0]);

    demo.notices.send(noticeOf('demo'));
    demo.messages.send(messageOf('demo'));
    expect(call.heard).toEqual([
      ...['first', 'second', 'third'].map((name) => [name, noticeOf('demo')]),
      ...['first', 'second', 'third'].map((name) => [name, messageOf('demo')]),
    ]);
  });

  it('[F01] one that unsubscribed before the start hears nothing of the demo, and one that subscribes after it hears the demo', () => {
    const world = createWorld();
    const call = world.connect();
    const gone = [call.onNotice('gone'), call.onMessage('gone')];
    call.onNotice('early');
    call.onMessage('early');
    for (const end of gone) end();
    call.facades.session.startSolo();
    call.onNotice('late');
    call.onMessage('late');
    const demo = world.demo();
    demo.notices.send(noticeOf('demo'));
    demo.messages.send(messageOf('demo'));
    call.staffed.messages.send(messageOf('staffed'));
    expect(call.heard).toEqual([
      ['early', billOf(demo)],
      ['early', noticeOf('demo')],
      ['late', noticeOf('demo')],
      ['early', messageOf('demo')],
      ['late', messageOf('demo')],
    ]);
  });

  it('[F01] one that unsubscribes after the start ends at the demo, once, and the others go on', () => {
    const world = createWorld();
    const call = world.connect();
    const ends = [call.onNotice('early'), call.onMessage('early')];
    call.onNotice('stays');
    call.onMessage('stays');
    call.facades.session.startSolo();
    ends.push(call.onNotice('late'), call.onMessage('late'));
    const demo = world.demo();
    expect([demo.notices.standing(), demo.messages.standing()]).toEqual([3, 3]);
    for (const end of [...ends, ...ends]) end();
    expect([demo.notices.standing(), demo.messages.standing()]).toEqual([1, 1]);
    call.heard.length = 0;
    demo.notices.send(noticeOf('demo'));
    demo.messages.send(messageOf('demo'));
    expect(call.heard).toEqual([
      ['stays', noticeOf('demo')],
      ['stays', messageOf('demo')],
    ]);
  });

  it('[F01] the notice listeners, and only they, are told once how the demo’s bill stands, with the demo’s view, before the start returns', () => {
    const world = createWorld();
    const call = world.connect();
    const order: string[] = [];
    call.onMessage('messages');
    call.onNotice('first');
    call.onNotice('second');
    call.facades.query.onNotice(() => {
      // The call is already on its demo when they are told.
      order.push(call.facades.session.standing().state);
      expect(call.facades.query.view()).toBe(world.demo().answerOf('view'));
    });
    world.during.start = ({ demo }) => {
      order.push('built');
      return ok(demo);
    };
    const started = call.facades.session.startSolo();
    order.push('returned');
    expect(started).toEqual(STARTED);
    expect(order).toEqual(['built', 'solo', 'returned']);
    expect(call.heard).toEqual([
      ['first', billOf(world.demo())],
      ['second', billOf(world.demo())],
    ]);
    const [told] = call.heard;
    expect((told?.[1] as { view: unknown }).view).toBe(world.demo().answerOf('view'));
  });

  it('[F01] one that throws as it is told is logged, and the others are told and the call is in its demo', () => {
    const world = createWorld();
    const call = world.connect();
    call.onNotice('first');
    call.facades.query.onNotice(() => {
      throw new Error('a listener fails');
    });
    call.onNotice('third');
    expect(call.facades.session.startSolo()).toEqual(STARTED);
    expect(call.heard.map(([name]) => name)).toEqual(['first', 'third']);
    expect(call.facades.session.standing()).toEqual({ state: 'solo' });
    expect(world.demo().life).toEqual([]);
    expect(world.records().map((line) => [line['level'], line['call'], line['msg']])).toEqual([
      [50, CALL_A, 'A listener of a call failed; the other listeners still ran.'],
    ]);
  });

  it('[F01] one that an earlier one unsubscribes as they are told is not told any more', () => {
    const world = createWorld();
    const call = world.connect();
    const ends: (() => void)[] = [];
    call.facades.query.onNotice(() => {
      for (const end of ends) end();
    });
    ends.push(call.onNotice('unsubscribed'));
    call.onNotice('stays');
    expect(call.facades.session.startSolo()).toEqual(STARTED);
    expect(call.heard.map(([name]) => name)).toEqual(['stays']);
  });
});

describe('[T02] the end of a call that can have a demo', () => {
  /** After the end, the staffed side says where the call stands, and no demo starts. */
  function expectOver(world: World, call: Call): void {
    const starts = world.starts.length;
    expect(call.facades.session.standing()).toBe(call.staffed.standing);
    expect(call.facades.session.startSolo()).toEqual(refusal('callBusy'));
    expect(world.starts).toHaveLength(starts);
    expect(world.calls.busy()).toBe(false);
  }

  it('[T02] its mute and its close reach its own demo only, each once', () => {
    const world = createWorld();
    const call = world.connect(CALL_A);
    const other = world.connect(CALL_B);
    other.facades.session.startSolo();
    const demoOfOther = world.demo();
    call.facades.session.startSolo();
    const demo = world.demo();

    world.calls.mute(CALL_A);
    expect(demo.life).toEqual(['mute']);
    expectOver(world, call);
    world.calls.close(CALL_A);
    expect(demo.life).toEqual(['mute', 'close']);
    expectOver(world, call);
    world.calls.mute(CALL_A);
    world.calls.close(CALL_A);
    expect(demo.life).toEqual(['mute', 'close']);
    expect(demoOfOther.life).toEqual([]);
    expect(other.facades.session.standing()).toEqual({ state: 'solo' });
  });

  it('[T02] a call without a demo ends with nothing to mute or close, and starts none after it', () => {
    const world = createWorld();
    const other = world.connect(CALL_B);
    other.facades.session.startSolo();
    const call = world.connect(CALL_A);
    world.calls.mute(CALL_A);
    expectOver(world, call);
    world.calls.close(CALL_A);
    expectOver(world, call);
    expect(world.demos.map((demo) => demo.life)).toEqual([[]]);
  });

  it('[T02] a close alone is an end too: the demo is muted before it is closed', () => {
    const world = createWorld();
    const call = world.connect();
    call.facades.session.startSolo();
    world.calls.close(CALL_A);
    expect(world.demo().life).toEqual(['mute', 'close']);
    expectOver(world, call);
  });

  /** The ways the end of a call can come: its first step alone, the rest later, or all at once. */
  const ENDS: readonly (readonly [string, (world: World) => void, (world: World) => void])[] = [
    [
      'is muted',
      ({ calls }) => {
        calls.mute(CALL_A);
      },
      ({ calls }) => {
        calls.close(CALL_A);
      },
    ],
    [
      'is muted and closed',
      ({ calls }) => {
        calls.mute(CALL_A);
        calls.close(CALL_A);
      },
      () => undefined,
    ],
  ];

  it.each(ENDS)(
    '[T02] a call that %s inside the start of its demo is callBusy, and the demo is muted and closed and heard by nobody',
    (_, end, later) => {
      const world = createWorld();
      const call = world.connect();
      call.onNotice('notices');
      call.onMessage('messages');
      world.during.start = ({ demo }) => {
        end(world);
        return ok(demo);
      };
      expect(call.facades.session.startSolo()).toEqual(refusal('callBusy'));
      const demo = world.demo();
      expect(demo.life).toEqual(['mute', 'close']);
      expect([demo.notices.standing(), demo.messages.standing()]).toEqual([0, 0]);
      expect(call.heard).toEqual([]);
      expectOver(world, call);
      later(world);
      expect(demo.life).toEqual(['mute', 'close']);
      expectOver(world, call);
      expect(world.records()).toEqual([]);
    },
  );

  it.each(
    ENDS.flatMap(([how, end, later]) =>
      (['notice', 'message'] as const).map((kind) => ({ how, end, later, kind })),
    ),
  )(
    '[T02] a call that $how while a $kind listener is subscribed to its demo does not go over: it is callBusy, and the demo is muted, then closed, and heard by nobody',
    ({ end, later, kind }) => {
      const world = createWorld();
      const call = world.connect();
      const ends = ['first', 'second'].flatMap((name) => [
        call.onNotice(name),
        call.onMessage(name),
      ]);
      /** Every mute and close of the demo, a repeated one too. */
      const steps: string[] = [];
      world.during.start = ({ demo, notices, messages }) => {
        const ending =
          <M>(subscribe: (listener: (message: M) => void) => () => void) =>
          (listener: (message: M) => void) => {
            const stop = subscribe(listener);
            end(world);
            return stop;
          };
        return ok({
          ...demo,
          ...(kind === 'notice'
            ? { query: { ...demo.query, onNotice: ending(notices.subscribe) } }
            : { onMessage: ending(messages.subscribe) }),
          mute() {
            steps.push('mute');
          },
          close() {
            steps.push('close');
          },
        });
      };
      expect(call.facades.session.startSolo()).toEqual(refusal('callBusy'));
      const demo = world.demo();
      expect(steps).toEqual(['mute', 'close']);
      expect([demo.notices.standing(), demo.messages.standing()]).toEqual([0, 0]);
      demo.notices.send(noticeOf('demo'));
      demo.messages.send(messageOf('demo'));
      expect(call.heard).toEqual([]);
      expectOver(world, call);
      later(world);
      expect(steps).toEqual(['mute', 'close']);
      expectOver(world, call);
      expect(world.records()).toEqual([]);

      // The staffed subscriptions are still the call's: its listeners end them, as at any end.
      expect([call.staffed.notices.standing(), call.staffed.messages.standing()]).toEqual([2, 2]);
      for (const stop of ends) stop();
      expect([call.staffed.notices.standing(), call.staffed.messages.standing()]).toEqual([0, 0]);
    },
  );

  /** A start that gives no demo to a call that ended inside it. A throw is a failure, and logged. */
  const WITHOUT_DEMO = ENDS.flatMap(([how, end, later]) => [
    { how, end, later, then: 'refuses', lines: [] },
    { how, end, later, then: 'throws', lines: [START_FAILED] },
  ]);

  it.each(WITHOUT_DEMO)(
    '[T02] a call that $how inside a start that then $then is callBusy, and nothing is left of the start',
    ({ end, later, then, lines }) => {
      const world = createWorld();
      const call = world.connect();
      call.onNotice('notices');
      call.onMessage('messages');
      world.during.start = () => {
        end(world);
        if (then === 'throws') throw new Error('a demo cannot be built');
        return err('unavailable');
      };
      expect(call.facades.session.startSolo()).toEqual(refusal('callBusy'));
      const demo = world.demo();
      expect([demo.notices.standing(), demo.messages.standing()]).toEqual([0, 0]);
      expect(call.heard).toEqual([]);
      expect(call.facades.session.soloSignal('advance')).toEqual(refusal('notSolo'));
      expectOver(world, call);
      later(world);
      expectOver(world, call);
      expect(linesOf(world)).toEqual(lines);
    },
  );

  it.each(ENDS)(
    '[T02] a call that %s inside the first notice of its demo is callBusy, the demo is muted and closed, and no other listener is told',
    (_, end, later) => {
      const world = createWorld();
      const call = world.connect();
      call.onNotice('first');
      call.facades.query.onNotice(() => {
        end(world);
      });
      call.onNotice('third');
      expect(call.facades.session.startSolo()).toEqual(refusal('callBusy'));
      const demo = world.demo();
      expect(demo.life[0]).toBe('mute');
      expect(call.heard.map(([name]) => name)).toEqual(['first']);
      expectOver(world, call);
      later(world);
      expect(demo.life).toEqual(['mute', 'close']);
      expectOver(world, call);
    },
  );

  it.each(['muteThrows', 'closeThrows'] as const)(
    '[T02] a demo whose end fails (%s) is still closed, and its call is forgotten',
    (failing) => {
      const world = createWorld();
      const call = world.connect();
      call.facades.session.startSolo();
      const demo = world.demo();
      demo.state[failing] = true;
      demo.state.busy = true;
      expect(world.calls.busy()).toBe(true);
      expect(() => {
        world.calls.close(CALL_A);
      }).toThrow();
      expect(demo.life).toEqual(['mute', 'close']);
      // A call that is still known would count as busy, and would throw again.
      expectOver(world, call);
      expect(() => {
        world.calls.mute(CALL_A);
        world.calls.close(CALL_A);
      }).not.toThrow();
    },
  );

  it('[T02] busy is true while a demo is started and while any demo is busy, and at no other time', () => {
    const world = createWorld();
    const first = world.connect(CALL_A);
    const second = world.connect(CALL_B);
    const inside: boolean[] = [];
    first.facades.query.onNotice(() => inside.push(world.calls.busy()));
    world.during.start = ({ demo }) => {
      inside.push(world.calls.busy());
      return ok(demo);
    };
    expect(world.calls.busy()).toBe(false);
    first.facades.session.startSolo();
    expect(inside).toEqual([true, true]);
    expect(world.calls.busy()).toBe(false);
    second.facades.session.startSolo();

    for (const demo of world.demos) {
      demo.state.busy = true;
      expect(world.calls.busy()).toBe(true);
      demo.state.busy = false;
      expect(world.calls.busy()).toBe(false);
    }
  });
});
