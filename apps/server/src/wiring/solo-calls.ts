import type { CallHandle } from '@hear-my-cart/contracts';
import { err, ok, type Result } from '@hear-my-cart/domain/kernel';

import type {
  BasketNotice,
  CallMessage,
  CallStanding,
  PairingStepRefusal,
  SessionFacade,
  SoloDemo,
  SoloMode,
  SoloSignal,
  SoloSignalRefusal,
  SoloStartRefusal,
  Unsubscribe,
  VoiceFacades,
} from '../services/facade.js';
import type { ServiceDeps } from '../services/ports.js';

/*
 * The calls that can start a solo demo, and the one place where a call goes over from its staffed
 * facades to those of its demo.
 *
 * - A call has its staffed facades, as they are, until `startSolo` starts a demo for it. From then
 *   on its bill, notices, drafts, requests and messages are the demo's, it stands as `solo`, and
 *   its solo signals go to the demo's simulated cashier. It goes over once, and never back; a call
 *   that has ended stands as its staffed session facade says.
 * - The solo module is given the call's handle and nothing else: no facade, link or message of a
 *   staffed call.
 * - Only an unpaired call starts a demo: one that holds a reservation, a link or a demo is
 *   `callBusy`, and so is one that has ended. From the start of a demo on, the call takes no pairing
 *   step: each is refused as `solo` here, and reaches neither the pairing service nor the demo.
 * - A demo that does not start, or that the call's listeners cannot be subscribed to, is
 *   `unavailable`: the call keeps its staffed facades and its subscriptions there, and the demo is
 *   closed.
 * - A listener subscribed before the demo started hears the demo from then on, and the staffed side
 *   no more. The listeners of the bill's notices are then told how the demo's bill stands, as they
 *   are told of a link: it is open, and still empty, since the simulated cashier has yet to scan.
 * - The end of the call mutes its demo and closes it. A call that ends while its demo is being
 *   built, or while its listeners are being subscribed there, does not go over: the demo is closed
 *   before the start returns.
 */

export interface SoloCallsDeps {
  readonly solo: SoloMode;
  /** Hears of a step that failed. Lines carry the call's handle and fixed words. */
  readonly logger: ServiceDeps['logger'];
}

export interface SoloCalls {
  /** The facades of a call that has just connected, over its staffed ones. Once for each call. */
  facadesFor(call: CallHandle, staffed: VoiceFacades): VoiceFacades;
  /** True while a demo is being started, or a delivery or a step of one is under way. */
  busy(): boolean;
  /** The call ended: its demo tells it nothing more, and it can start none. */
  mute(call: CallHandle): void;
  /** The call's demo, if it has one, is over, and the call is forgotten. */
  close(call: CallHandle): void;
}

type Subscribe<M> = (listener: (message: M) => void) => Unsubscribe;

/** Subscriptions of a call's listeners to a new source, made but not yet the ones that count. */
interface Move {
  /** They count from now on: those to the old source end. */
  commit(): void;
  /** They end, and those to the old source stay. */
  abandon(): void;
}

/** One call's listeners to one kind of message. They follow the call to its demo. */
interface Followers<M> {
  readonly listen: Subscribe<M>;
  /**
   * Subscribes every listener to the new source, in the order they came.
   * @throws the error of a subscription that failed, with the others ended.
   */
  prepare(next: Subscribe<M>): Move;
  /**
   * Hands each listener to `work`, in the order they came; not one that came, or that an earlier one
   * unsubscribed, in the meantime.
   */
  each(work: (listener: (message: M) => void) => void): void;
}

/** `endAll` ends every subscription it is given, also when one of them throws, and throws nothing. */
function followersOf<M>(
  first: Subscribe<M>,
  endAll: (ends: readonly Unsubscribe[]) => void,
): Followers<M> {
  interface Entry {
    readonly listener: (message: M) => void;
    end: Unsubscribe;
  }
  const entries = new Set<Entry>();
  let source = first;
  return {
    listen(listener) {
      const entry: Entry = { listener, end: source(listener) };
      entries.add(entry);
      return () => {
        if (entries.delete(entry)) entry.end();
      };
    },
    prepare(next) {
      const made: { readonly entry: Entry; readonly end: Unsubscribe }[] = [];
      const abandon = (): void => {
        endAll(made.map(({ end }) => end));
      };
      try {
        for (const entry of entries) made.push({ entry, end: next(entry.listener) });
      } catch (error: unknown) {
        abandon();
        throw error;
      }
      return {
        abandon,
        commit(): void {
          source = next;
          const old = made.map(({ entry }) => entry.end);
          for (const { entry, end } of made) entry.end = end;
          endAll(old);
        },
      };
    },
    each(work) {
      for (const entry of [...entries]) if (entries.has(entry)) work(entry.listener);
    },
  };
}

/** One call, as its end sees it. */
interface SoloCall {
  readonly facades: VoiceFacades;
  busy(): boolean;
  mute(): void;
  close(): void;
}

const IN_DEMO: CallStanding = Object.freeze({ state: 'solo' });

function createSoloCall(
  call: CallHandle,
  staffed: VoiceFacades,
  { solo, logger }: SoloCallsDeps,
): SoloCall {
  let demo: SoloDemo | null = null;
  let starting = false;
  let ended = false;

  const report = (error: unknown, message: string): void => {
    try {
      logger.error({ call, err: error }, message);
    } catch {
      // A failing log line changes nothing.
    }
  };

  const endAll = (ends: readonly Unsubscribe[]): void => {
    for (const end of ends) {
      try {
        end();
      } catch (error: unknown) {
        report(error, 'A subscription of a call could not be ended.');
      }
    }
  };

  const notices = followersOf<BasketNotice>((to) => staffed.query.onNotice(to), endAll);
  const messages = followersOf<CallMessage>((to) => staffed.session.onMessage(to), endAll);

  /** Where the call's bill, drafts and requests are now. */
  const now = (): Pick<VoiceFacades, 'query' | 'draft' | 'request'> => demo ?? staffed;

  /**
   * The call goes over to its demo, with its listeners, or keeps everything as it was: when a
   * subscription fails, or when the call ended in the meantime.
   */
  const goOver = (next: SoloDemo): void => {
    const moves: Move[] = [];
    const abandon = (): void => {
      for (const move of moves) move.abandon();
    };
    try {
      moves.push(notices.prepare((listener) => next.query.onNotice(listener)));
      moves.push(messages.prepare((listener) => next.onMessage(listener)));
    } catch (error: unknown) {
      abandon();
      throw error;
    }
    if (ended) {
      abandon();
      return;
    }
    demo = next;
    for (const move of moves) move.commit();
  };

  /** Tells the listeners of the bill's notices how the demo's bill stands. */
  const tellView = (): void => {
    const notice: BasketNotice = Object.freeze({ kind: 'availability', view: now().query.view() });
    notices.each((listener) => {
      if (ended) return;
      try {
        listener(notice);
      } catch (error: unknown) {
        report(error, 'A listener of a call failed; the other listeners still ran.');
      }
    });
  };

  const closeDemo = (over: SoloDemo): void => {
    try {
      over.mute();
    } finally {
      over.close();
    }
  };

  /** The answer to a start that gave the call no demo. */
  const notStarted = (): Result<null, SoloStartRefusal> => err(ended ? 'callBusy' : 'unavailable');

  /** Builds the demo of the call and takes the call there. */
  const start = (): Result<null, SoloStartRefusal> => {
    const built = solo.start(call);
    if (!built.ok) return notStarted();
    try {
      if (!ended) goOver(built.value);
    } finally {
      if (demo === null) closeDemo(built.value);
    }
    if (!ended) tellView();
    return ended ? notStarted() : ok(null);
  };

  const startSolo = (): Result<null, SoloStartRefusal> => {
    if (ended || starting || demo !== null) return err('callBusy');
    if (staffed.session.standing().state !== 'unpaired') return err('callBusy');
    starting = true;
    try {
      return start();
    } catch (error: unknown) {
      report(error, 'A step of the start of a solo demo failed.');
      return demo === null || ended ? notStarted() : ok(null);
    } finally {
      starting = false;
    }
  };

  /** A pairing step, taken only while the call has no demo and none is being started for it. */
  const pairing = <T>(step: () => Result<T, PairingStepRefusal>): Result<T, PairingStepRefusal> =>
    demo === null && !starting ? step() : err('solo');

  const session: SessionFacade = {
    standing: () => (demo === null || ended ? staffed.session.standing() : IN_DEMO),
    enterCode: (code) => pairing(() => staffed.session.enterCode(code)),
    confirmLane: () => pairing(() => staffed.session.confirmLane()),
    rejectLane: () => pairing(() => staffed.session.rejectLane()),
    startSolo,
    soloSignal: (signal: SoloSignal): Result<null, SoloSignalRefusal> =>
      demo === null ? err('notSolo') : demo.signal(signal),
    onMessage: messages.listen,
  };

  const query: VoiceFacades['query'] = {
    view: () => now().query.view(),
    onNotice: notices.listen,
    close: () => {
      now().query.close();
    },
  };
  const draft: VoiceFacades['draft'] = {
    create: (lineId, proposal) => now().draft.create(lineId, proposal),
    createAddition: (item, quantity) => now().draft.createAddition(item, quantity),
    createTopic: (topic) => now().draft.createTopic(topic),
    current: () => now().draft.current(),
    targetVersion: (draftId) => now().draft.targetVersion(draftId),
    discard: (draftId, reason) => {
      now().draft.discard(draftId, reason);
    },
  };
  const request: VoiceFacades['request'] = {
    open: () => now().request.open(),
    latest: () => now().request.latest(),
    submit: (consent) => now().request.submit(consent),
    withdraw: (consent) => now().request.withdraw(consent),
  };

  return {
    facades: Object.freeze({
      query: Object.freeze(query),
      draft: Object.freeze(draft),
      request: Object.freeze(request),
      session: Object.freeze(session),
    }),
    busy: () => starting || demo?.busy() === true,
    mute(): void {
      ended = true;
      demo?.mute();
    },
    close(): void {
      ended = true;
      if (demo !== null) closeDemo(demo);
    },
  };
}

/** The solo calls of one app. */
export function createSoloCalls(deps: SoloCallsDeps): SoloCalls {
  const calls = new Map<CallHandle, SoloCall>();
  return Object.freeze({
    facadesFor(call: CallHandle, staffed: VoiceFacades): VoiceFacades {
      const joined = createSoloCall(call, staffed, deps);
      calls.set(call, joined);
      return joined.facades;
    },
    busy: () => [...calls.values()].some((call) => call.busy()),
    mute(call: CallHandle): void {
      calls.get(call)?.mute();
    },
    close(call: CallHandle): void {
      const ending = calls.get(call);
      calls.delete(call);
      ending?.close();
    },
  });
}
