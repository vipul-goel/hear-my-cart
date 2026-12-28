import { describe, expect, it } from 'vitest';

import type { BasketNotice, QueryFacade } from '../../../services/facade.js';
import { createQueryFacade } from '../../../services/query/index.js';
import {
  SKU,
  createTestRegister,
  type TestRegister,
} from '../../../services/query/test-support.js';
import type { FlowSession } from '../../session/types.js';
import { CHECKOUT_COMPLETED } from '../../templates/outcomes/index.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import type { PairingDialog, PairingStep } from '../pairing/types.js';
import type { DialogDeps } from '../types.js';
import { conversationParts, createConversationFlow, type NoticeListener } from './index.js';
import { conversationHarness, type ConversationHarness } from './test-support.js';

/*
 * The route from the call's query facade notices to the notice listeners the conversation is built
 * with (docs/TRD.md, section 10; docs/EDGE_CASES.md, EC-FRESH-01 and EC-FRESH-07). One listener is
 * plugged into a call, its record of spoken facts, which says the feed-loss notice and corrects a
 * value that turned out stale as it was said. The listeners here are the tests' own, in its place,
 * so neither is heard, and most only write down what they hear.
 *
 * Each call has the real query facade over a test register, with the sample loaded and the call
 * linked to it, so the notices are those the facade gives today: a stale source and live again, a
 * gap and the snapshot that makes it whole, the link ending and live again, and the applied events
 * of a basket that changes. The draft dialog and the resolver of the call subscribe to the same
 * facade as they are built; the conversation's own subscription is the one made as the call
 * starts. The rest of the call is the conversation harness: the fake facades for everything else,
 * and a real call session at the welcome.
 */

/** A subscription to the query facade, as the test sees it. */
interface Subscription {
  /** True once its own unsubscribe was called. */
  ended: boolean;
}

interface RoutedCallOptions {
  /** The notice listeners the conversation is built with, writing to `heard` and `sessions`. */
  readonly listeners: (heard: string[], sessions: FlowSession[]) => readonly NoticeListener[];
  /** A subscription made once the dialogs are built, as the conversation's is, throws. */
  readonly refuse?: boolean;
  /** Ending a subscription throws, and closing the facade ends none. */
  readonly stuck?: boolean;
  /** Runs once the conversation is built, before the call starts. */
  readonly beforeStart?: (register: TestRegister) => void;
  /** The pairing dialog of the call, built over the register and the real query facade. */
  readonly pairing?: (register: TestRegister, query: QueryFacade) => PairingDialog;
}

interface RoutedCall {
  readonly h: ConversationHarness;
  readonly register: TestRegister;
  /** The call's real query facade. */
  readonly query: QueryFacade;
  /** Every subscription to the query facade, in order. */
  readonly subscriptions: readonly Subscription[];
  /** How many subscriptions were made before the call started: the dialogs' own. */
  readonly beforeStart: number;
  /**
   * The ends of subscriptions and the closes of the query facade, in order: `unsubscribe <n>` for
   * the subscription at index n of `subscriptions`, and `close`.
   */
  readonly ends: readonly string[];
  /** What the listeners heard, in order: `name: notice`. */
  readonly heard: string[];
  /** The session handed with each notice, in order. */
  readonly sessions: FlowSession[];
  /** The session the welcome menu was started with: the one every dialog is handed. */
  welcomeSession(): FlowSession | null;
}

function routedCall(options: RoutedCallOptions): RoutedCall {
  const register = createTestRegister();
  register.loadSample();
  register.source.link(register.scope());
  const real = createQueryFacade({ catalog: register.catalog, source: register.source });
  const subscriptions: Subscription[] = [];
  const ends: string[] = [];
  let built = false;
  const query: QueryFacade = {
    view: () => real.view(),
    onNotice(listener) {
      if (options.refuse === true && built) throw new Error('No subscription.');
      const off = real.onNotice(listener);
      const subscription: Subscription = { ended: false };
      const index = subscriptions.length;
      subscriptions.push(subscription);
      return () => {
        subscription.ended = true;
        ends.push(`unsubscribe ${String(index)}`);
        if (options.stuck === true) throw new Error('The subscription cannot end.');
        off();
      };
    },
    close() {
      ends.push('close');
      if (options.stuck !== true) real.close();
    },
  };
  const heard: string[] = [];
  const sessions: FlowSession[] = [];
  let welcomeSession: FlowSession | null = null;
  let beforeStart = 0;
  const h = conversationHarness({
    flow: (deps) => {
      const routed: DialogDeps = { ...deps, facades: { ...deps.facades, query } };
      const parts = conversationParts(routed);
      const flow = createConversationFlow(routed, {
        ...parts,
        ...(options.pairing === undefined ? {} : { pairing: options.pairing(register, real) }),
        welcome: {
          ...parts.welcome,
          start: (session) => {
            welcomeSession = session;
            parts.welcome.start(session);
          },
        },
        noticeListeners: options.listeners(heard, sessions),
      });
      beforeStart = subscriptions.length;
      built = true;
      options.beforeStart?.(register);
      return flow;
    },
  });
  return {
    h,
    register,
    query: real,
    subscriptions,
    beforeStart,
    ends,
    heard,
    sessions,
    welcomeSession: () => welcomeSession,
  };
}

function label(notice: BasketNotice): string {
  if (notice.kind === 'applied') return `applied ${notice.event.kind}`;
  return notice.view.available ? 'available' : notice.view.reason;
}

/** A listener that writes down each notice it hears, under its name, and the session handed. */
function recording(name: string, heard: string[], sessions: FlowSession[]): NoticeListener {
  return {
    noticed(notice, session) {
      heard.push(`${name}: ${label(notice)}`);
      sessions.push(session);
    },
  };
}

/** A listener that throws at every notice. */
const BROKEN: NoticeListener = {
  noticed() {
    throw new Error('The listener is broken.');
  },
};

/**
 * The notices the facade gives today, one after another: a stale source and live again, a gap and
 * the snapshot that makes it whole, the link ending and live again.
 */
function noticesOfToday(register: TestRegister, query: QueryFacade): void {
  register.health('stale');
  register.health('live');
  register.source.snapshotsFrom('none');
  register.source.holdEvents();
  register.scan(SKU.tea);
  register.source.deliver(register.scan(SKU.bread));
  register.source.snapshotsFrom('register');
  query.view();
  register.source.deliverAsStored();
  register.source.link(null);
  register.source.link(register.scope());
}

const NOTICES_OF_TODAY = [
  'applied sourceHealthChanged',
  'stale',
  'applied sourceHealthChanged',
  'available',
  'gap',
  'available',
  'notLinked',
  'available',
];

function failures(h: ConversationHarness, step: string): number {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed' && record.step === step).length;
}

describe('[F08] the query facade’s notices, routed to the notice listeners', () => {
  it('[F08] every notice reaches each listener once, in the order the facade gives them and in the listeners’ order, with the session every dialog is handed; the route itself says nothing', async () => {
    const call = routedCall({
      listeners: (heard, sessions) => [
        recording('first', heard, sessions),
        recording('second', heard, sessions),
      ],
    });
    const { h, register, query } = call;
    await h.settle();
    expect(h.fresh()).toEqual([welcome()]);
    const queued = h.queued.length;
    // What the facade gives, in order, to a listener of its own subscribed after the call's.
    const given: string[] = [];
    query.onNotice((notice) => {
      given.push(label(notice));
    });

    noticesOfToday(register, query);
    await h.settle();

    expect(given, 'what the facade gives').toEqual(NOTICES_OF_TODAY);
    expect(call.heard).toEqual(
      given.flatMap((notice) => [`first: ${notice}`, `second: ${notice}`]),
    );
    expect(call.sessions).toHaveLength(given.length * 2);
    const welcomed = call.welcomeSession();
    expect(welcomed, 'the session the welcome menu was started with').not.toBeNull();
    expect(call.sessions.every((session) => session === welcomed)).toBe(true);
    expect(h.queued, 'what the route queued').toHaveLength(queued);
    expect(h.fresh(), 'what the route said').toEqual([]);
  });

  it('[F08] the call subscribes once, as it starts, so a notice before then reaches no listener; it unsubscribes as the call ends', async () => {
    const call = routedCall({
      listeners: (heard, sessions) => [recording('only', heard, sessions)],
      beforeStart: (register) => {
        register.health('stale');
      },
    });
    const { h, register } = call;
    await h.settle();
    expect(call.heard, 'before the start').toEqual([]);
    expect(call.subscriptions.length - call.beforeStart, 'made as the call started').toBe(1);
    const own = call.subscriptions[call.beforeStart];

    register.health('live');
    expect(call.heard).toEqual(['only: applied sourceHealthChanged', 'only: available']);
    expect(own?.ended, 'ended during the call').toBe(false);

    h.hangUp();
    await h.settle();
    expect(own?.ended, 'ended with the call').toBe(true);
    expect(call.subscriptions.length - call.beforeStart, 'made in all').toBe(1);
  });

  it('[F08] as the call ends, the call’s own subscription to the notices ends before the query facade is closed', async () => {
    const call = routedCall({
      listeners: (heard, sessions) => [recording('only', heard, sessions)],
    });
    const { h } = call;
    await h.settle();
    const own = `unsubscribe ${String(call.beforeStart)}`;
    const ownEnds = (): string[] => call.ends.filter((end) => end === own || end === 'close');
    expect(ownEnds(), 'during the call').toEqual([]);

    h.hangUp();
    await h.settle();
    expect(ownEnds(), 'as the call ends').toEqual([own, 'close']);
  });

  it('[F08] the applied notices of a basket that changes reach the listeners as the facade gives them: a line changed, the basket ready, a new generation with its sample loaded', async () => {
    const call = routedCall({
      listeners: (heard, sessions) => [recording('only', heard, sessions)],
    });
    const { h, register, query } = call;
    await h.settle();
    expect(h.fresh()).toEqual([welcome()]);
    const given: string[] = [];
    query.onNotice((notice) => {
      given.push(label(notice));
    });

    register.scan(SKU.tea);
    register.ready();
    register.reset();
    register.source.link(register.scope());
    register.loadSample();
    await h.settle();

    expect(given, 'what the facade gives').toEqual(
      expect.arrayContaining([
        'applied lineChanged',
        'applied basketStateChanged',
        'applied sampleLoaded',
      ]),
    );
    expect(call.heard).toEqual(given.map((notice) => `only: ${notice}`));
    expect(h.fresh(), 'what the route said').toEqual([]);
  });

  it('[F08] a line a listener queues once the end of the call was asked: an answer is dropped, with one log line of fixed words, and a safety line is said before the words that end the call', async () => {
    const SAFETY_LINE = 'A safety line of the listener.';
    const ANSWER_LINE = 'An answer of the listener.';
    const call = routedCall({
      listeners: () => [
        {
          noticed(notice, session) {
            if (notice.kind !== 'availability' || notice.view.available) return;
            session.speech.say({ priority: 'answer', render: () => ANSWER_LINE });
            session.speech.say({ priority: 'safety', render: () => SAFETY_LINE });
          },
        },
      ],
    });
    const { h, register } = call;
    await h.settle();
    h.fresh();

    h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'checkoutCompleted' } });
    register.health('stale');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([SAFETY_LINE, CHECKOUT_COMPLETED]);
    expect(h.types().filter((type) => type === 'end')).toHaveLength(1);
    expect(h.types().at(-1)).toBe('end');
    const dropped = h.capture
      .records()
      .filter((record) => record.event === 'conversationLineDropped');
    expect(dropped.map((record) => record.priority)).toEqual(['answer']);
    for (const record of dropped) {
      const own = Object.keys(record).filter(
        (key) => !['level', 'time', 'call', 'msg'].includes(key),
      );
      expect(own.sort()).toEqual(['event', 'priority']);
    }
  });

  it('[F08] once the call is over a notice reaches no listener, also when the subscription could not be ended, which is logged', async () => {
    const call = routedCall({
      listeners: (heard, sessions) => [recording('only', heard, sessions)],
      stuck: true,
    });
    const { h, register } = call;
    await h.settle();
    h.hangUp();
    await h.settle();
    expect(failures(h, 'noticeUnsubscribe')).toBe(1);

    // The facade was not closed and still delivers to the call's own listener.
    register.health('stale');
    register.health('live');
    expect(call.heard).toEqual([]);
  });

  it('[F08] a listener that throws is logged with fixed words, nothing of the notice, and the listeners after it still get every notice; the register’s step does not fail', async () => {
    const call = routedCall({
      listeners: (heard, sessions) => [BROKEN, recording('after', heard, sessions), BROKEN],
    });
    const { h, register } = call;
    await h.settle();

    expect(() => {
      register.health('stale');
    }).not.toThrow();
    expect(call.heard).toEqual(['after: applied sourceHealthChanged', 'after: stale']);

    const records = h.capture.records();
    const logged = records.filter((record) => record.event === 'noticeListenerFailed');
    expect(logged, 'one line for each listener that threw at each notice').toHaveLength(4);
    for (const record of logged) {
      expect(record.msg).toBe('a listener of the basket notices failed');
      const own = Object.keys(record).filter((key) => !['level', 'time', 'call'].includes(key));
      expect(own.sort()).toEqual(['event', 'msg']);
    }
    // No failed step: a turn being handled as a notice arrives is not failed by a listener.
    expect(records.filter((record) => record.event === 'conversationFailed')).toEqual([]);
  });

  it('[F08] a line a listener queues through the session it is handed is said', async () => {
    const STALE_LINE = 'The register feed is not current right now.';
    const call = routedCall({
      listeners: () => [
        {
          noticed(notice, session) {
            if (notice.kind === 'availability' && !notice.view.available) {
              session.speech.say({ priority: 'safety', render: () => STALE_LINE });
            }
          },
        },
      ],
    });
    const { h, register } = call;
    await h.settle();
    h.fresh();
    register.health('stale');
    await h.settle();
    expect(h.fresh()).toEqual([STALE_LINE]);
  });

  it('[F08] a notice that a read of the view delivers inside a step of the pairing dialog: the line a listener queues for it is its own, said though the step’s own line is withdrawn as the call moves on before it is sent', async () => {
    const CODE_PROMPT = 'Please enter the code shown on the cashier’s screen.';
    const READBACK = 'This is the store and lane readback.';
    const LISTENER_LINE = 'The register feed is current again.';
    const STAY: PairingStep = { kind: 'stay' };
    const call = routedCall({
      listeners: (heard, sessions) => [
        recording('first', heard, sessions),
        {
          noticed(notice, session) {
            if (notice.kind === 'availability' && notice.view.available) {
              session.speech.say({ priority: 'answer', render: () => LISTENER_LINE });
            }
          },
        },
      ],
      pairing: (register, query) => ({
        start(session) {
          // The snapshot that makes the gap whole is taken by this read, inside the step.
          register.source.snapshotsFrom('register');
          query.view();
          session.speech.say({ priority: 'answer', render: () => CODE_PROMPT });
          return { kind: 'code' };
        },
        code(_digits, session) {
          session.speech.say({ priority: 'answer', render: () => READBACK });
          return { kind: 'readback' };
        },
        cleared: () => STAY,
        restarted: () => STAY,
        act: () => STAY,
        speech: () => STAY,
        spokenCode: () => STAY,
        spokenAnswer: () => STAY,
        callerActive: () => undefined,
        lineSent: () => undefined,
        heard: () => STAY,
        stop: () => undefined,
      }),
    });
    const { h, register } = call;
    await h.settle();
    h.fresh();
    // A gap: an event held back and a later one delivered, with no snapshot to be had yet.
    register.source.snapshotsFrom('none');
    register.source.holdEvents();
    register.scan(SKU.tea);
    register.source.deliver(register.scan(SKU.bread));
    expect(call.heard).toEqual(['first: gap']);

    h.press('2');
    expect(call.heard, 'delivered inside the step for 2').toEqual([
      'first: gap',
      'first: available',
    ]);
    // A full code before the code prompt is sent: the call leaves the code entry, and the prompt,
    // held for it, is withdrawn.
    h.press('123456');
    await h.settle();
    expect(h.fresh()).toEqual([LISTENER_LINE, READBACK]);
  });

  it('[F08] a subscription that fails is logged, and the call goes on', async () => {
    const call = routedCall({
      listeners: (heard, sessions) => [recording('only', heard, sessions)],
      refuse: true,
    });
    const { h, register } = call;
    await h.settle();
    expect(failures(h, 'noticeSubscribe')).toBe(1);
    expect(h.fresh()).toEqual([welcome()]);

    register.health('stale');
    expect(call.heard).toEqual([]);
    h.press('0');
    await h.settle();
    expect(h.fresh()).toEqual([welcomeChoices()]);
  });
});
