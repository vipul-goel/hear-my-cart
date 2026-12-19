import type { CallHandle, CommandResult, Event } from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { err, ok, type Result } from '@hear-my-cart/domain/kernel';

import { createDraftFacade } from '../../services/draft/index.js';
import type {
  BasketNotice,
  CallBasketSource,
  CallMessage,
  QueryFacade,
  SoloDemo,
  SoloSignal,
  Unsubscribe,
} from '../../services/facade.js';
import type { RequestService } from '../../services/ports.js';
import { createQueryFacade } from '../../services/query/index.js';
import { createRequestFacade } from '../../services/request-facade/index.js';
import { loadCatalog } from '../../services/register-services.js';
import { openSoloRegister } from '../register.js';
import type { CreateSoloMode, SimulatedCashierRefusal, SoloModeDeps } from '../types.js';
import { createDemoTimers } from './timers.js';

/*
 * The solo demos of the app, one for each start (`SoloMode` and `SoloDemo` in services/facade.ts,
 * docs/TRD.md section 13).
 *
 * What a demo has
 * - A catalog, timers and a register of its own, the services' query, draft and request facades over
 *   that register, and a simulated cashier. No demo is kept here: only the caller of `start` holds
 *   it, so there is no list or name by which anything else could find one. Of the app, two demos
 *   share the configuration, logger, clock, scheduler and random source.
 *
 * The sample
 * - The demo's basket source has no scope until the register has answered that the sample is on the
 *   bill. Then the scope opens and its listeners are told, so the call's view starts from a bill
 *   that has the sample, and the sample is none of its changes.
 * - Any other answer closes the demo and logs one line, unless the call has ended.
 *
 * Deliveries
 * - Every delivery to the call, and every draft, discard, submit and signal, runs inside `within`,
 *   which `busy` reports. A withdrawal waits for its turn at the register, so only what the call is
 *   told of it is inside.
 * - A listener that throws is logged and the others still run.
 *
 * The end
 * - A muted demo has no scope, so its facades refuse every step, and it tells no listener anything.
 *   A withdrawal the register was already given keeps its turn.
 * - The close ends the parts in the reverse of the order they were built in, each also when another
 *   fails. A start that fails closes what it had built in the same way.
 */

/** One listener, active until it is unsubscribed. */
interface Entry<M> {
  readonly listener: (message: M) => void;
  active: boolean;
}

const NOTHING_TO_END: Unsubscribe = () => undefined;

function sameScope(a: BasketScope, b: BasketScope): boolean {
  return a.basketId === b.basketId && a.generation === b.generation;
}

function startDemo(call: CallHandle, deps: SoloModeDeps): Result<SoloDemo, 'unavailable'> {
  const { createCashier, ...services } = deps;
  const { logger } = services;

  /** The call ended, or the demo is over. */
  let muted = false;
  let closed = false;
  /** The sample is on the bill. */
  let sampleOn = false;
  /** How many deliveries and steps are under way, one inside another. */
  let depth = 0;
  const scopeListeners: Entry<BasketScope | null>[] = [];
  const messageListeners: Entry<CallMessage>[] = [];
  /** The parts built so far that have to be closed, the latest first. */
  const parts: { close(): void }[] = [];

  const log = (fields: Readonly<Record<string, unknown>>, message: string): void => {
    try {
      logger.error({ call, ...fields }, message);
    } catch {
      // A failing log line changes nothing.
    }
  };
  const report = (error: unknown, message: string): void => {
    log({ err: error }, message);
  };

  const within = <T>(work: () => T): T => {
    depth += 1;
    try {
      return work();
    } finally {
      depth -= 1;
    }
  };

  /** Tells each listener subscribed when the delivery starts, in order, while the call lives. */
  function tell<M>(entries: readonly Entry<M>[], message: M): void {
    within(() => {
      for (const entry of [...entries]) {
        if (muted) return;
        if (!entry.active) continue;
        try {
          entry.listener(message);
        } catch (error: unknown) {
          report(error, 'A listener of a solo demo failed; the other listeners still ran.');
        }
      }
    });
  }

  function listen<M>(entries: Entry<M>[], listener: (message: M) => void): Unsubscribe {
    if (closed) return NOTHING_TO_END;
    const entry: Entry<M> = { listener, active: true };
    entries.push(entry);
    return () => {
      if (!entry.active) return;
      entry.active = false;
      const index = entries.indexOf(entry);
      if (index !== -1) entries.splice(index, 1);
    };
  }

  const close = (): void => {
    if (closed) return;
    closed = true;
    muted = true;
    for (const part of parts.splice(0)) {
      try {
        part.close();
      } catch (error: unknown) {
        report(error, 'A part of a solo demo could not be closed; the others still were.');
      }
    }
    scopeListeners.length = 0;
    messageListeners.length = 0;
  };

  const build = (): SoloDemo => {
    const timers = createDemoTimers(services.scheduler);
    parts.unshift(timers);
    const { scheduler } = timers;
    const catalog = loadCatalog();
    const register = openSoloRegister({ ...services, scheduler, catalog, call });
    parts.unshift(register);
    const { requests } = register;
    register.onAnnouncement((announcement) => {
      tell(messageListeners, Object.freeze({ kind: 'announcement', announcement }));
    });

    const scopeNow = (): BasketScope | null => (sampleOn && !muted ? register.scope : null);
    const isNow = (scope: BasketScope): boolean => {
      const now = scopeNow();
      return now !== null && sameScope(now, scope);
    };
    const source: CallBasketSource = Object.freeze({
      scope: scopeNow,
      onScope: (listener: (scope: BasketScope | null) => void) => listen(scopeListeners, listener),
      snapshot: (scope: BasketScope) => (isNow(scope) ? register.snapshot() : null),
      events: (scope: BasketScope, listener: (event: Event) => void) =>
        isNow(scope) ? register.onEvent(listener) : NOTHING_TO_END,
    });

    const followed = createQueryFacade({ catalog, source });
    parts.unshift(followed);
    const query: QueryFacade = Object.freeze({
      ...followed,
      // The facade tells every listener of a notice: one that mutes the demo is the last to hear it.
      onNotice: (listener: (notice: BasketNotice) => void) =>
        followed.onNotice((notice) => {
          if (muted) return;
          within(() => {
            listener(notice);
          });
        }),
    });

    const drafts: Pick<RequestService, 'draft' | 'discardDraft'> = Object.freeze({
      draft: (...args: Parameters<RequestService['draft']>) =>
        within(() => requests.draft(...args)),
      discardDraft: (...args: Parameters<RequestService['discardDraft']>) =>
        within(() => requests.discardDraft(...args)),
    });
    const draft = createDraftFacade({ catalog, source, query, requests: drafts, scheduler });

    const request = createRequestFacade({
      call,
      scope: scopeNow,
      currentScope: () => (register.snapshot() === null ? null : scopeNow()),
      draft,
      requests,
      draftSent: () => undefined,
      within,
      report,
    });

    const cashier = createCashier({
      authority: register.authority,
      onCard: (listener) => register.onCard(listener),
      basket: () => register.snapshot(),
      openRequest: () => requests.openRequest(register.scope),
      scheduler,
      logger,
    });
    parts.unshift(cashier);

    const signal = (asked: SoloSignal): Result<null, SimulatedCashierRefusal> => {
      if (muted) return err('basketClosed');
      if (!sampleOn) return err('nothingWaiting');
      try {
        return within(() => cashier.signal(asked));
      } catch (error: unknown) {
        report(error, 'The simulated cashier of a solo demo failed at a signal.');
        // What the call says for a refusal must be true now, so the register decides which it is.
        const scope = scopeNow();
        if (scope === null) return err('basketClosed');
        return err(requests.openRequest(scope) === null ? 'nothingWaiting' : 'requestOpen');
      }
    };

    const demo: SoloDemo = Object.freeze({
      query,
      draft,
      request,
      signal,
      onMessage: (listener: (message: CallMessage) => void) => listen(messageListeners, listener),
      busy: () => depth > 0,
      mute: () => {
        muted = true;
      },
      close,
    });

    /** The register did not put the sample on the bill, so there is no demo to show. */
    const noSample = (outcome: 'rejected' | 'unknown' | 'failed'): void => {
      if (!muted) log({ outcome }, 'A solo demo has no sample on its bill, so it was closed.');
      close();
    };
    register.loadSample().then(
      ({ outcome }: CommandResult) => {
        if (outcome !== 'applied') {
          noSample(outcome);
          return;
        }
        sampleOn = true;
        tell(scopeListeners, register.scope);
      },
      () => {
        noSample('failed');
      },
    );
    return demo;
  };

  try {
    return ok(build());
  } catch (error: unknown) {
    close();
    report(error, 'A solo demo could not be built.');
    return err('unavailable');
  }
}

/** The solo demos of the app. Nothing is loaded, drawn or logged until one is started. */
export const createSoloMode: CreateSoloMode = (deps) =>
  Object.freeze({ start: (call: CallHandle) => startDemo(call, deps) });
