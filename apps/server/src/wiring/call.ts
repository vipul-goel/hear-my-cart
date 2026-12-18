import type {
  CallHandle,
  DraftId,
  Event,
  LaneLabel,
  Request,
  RequestId,
} from '@hear-my-cart/contracts';
import type { BasketScope, CallLink } from '@hear-my-cart/domain/effects';
import type { Snapshot } from '@hear-my-cart/domain/events';
import { err, ok, type Result, type Scheduler } from '@hear-my-cart/domain/kernel';

import { createDraftFacade } from '../services/draft/index.js';
import type {
  CallBasketSource,
  CallMessage,
  CallStanding,
  Consent,
  LaneReadback,
  PairingStepRefusal,
  RequestFacade,
  SessionFacade,
  SoloSignalRefusal,
  SoloStartRefusal,
  SubmitRefusal,
  Unsubscribe,
  VoiceFacades,
  WithdrawRefusal,
} from '../services/facade.js';
import type {
  CallerKey,
  RegisterServices,
  RequestService,
  ServiceDeps,
} from '../services/ports.js';
import { createQueryFacade } from '../services/query/index.js';

/*
 * The four facades of one connected call, over the register's own services and bound to that call
 * alone. Nothing here names a lane or a basket scope that the call was not given by pairing, so the
 * call reaches only the basket generation it is linked to.
 *
 * Where each answer comes from
 * - The call's basket source is its link as pairing records it (`PairingService.linkOf`). The call
 *   hears every change of its link from the bus (`EventBus.subscribeCall`), and it reads snapshots
 *   and events only of the generation it is linked to now.
 * - The query and draft facades are the services' own (`services/query`, `services/draft`) over
 *   that source; drafts go to the request service.
 * - `open()` is the open request of the generation the call's link names, never the lane's current
 *   generation: while End or Reset tells the call that the lane ended, its link still names the old
 *   generation, so `open()` names that generation's open request, an approved one included.
 * - `latest()` is the request this call sent most recently, read again from the request service.
 * - `submit` and `withdraw` take only a consent that is a consumed confirmation of this call for
 *   that kind of subject, each consent once, whatever the outcome; anything else is `notConsented`
 *   and changes nothing. A call whose link does not name its lane's current generation gets
 *   `notLinked`. A withdrawal names only a request this call sent.
 * - The session facade takes the pairing steps for this call. Every code entry goes to pairing
 *   with the call's caller key, the keyed hash of the caller's number that the composition root
 *   made as the call connected, or with none when the call has no number, so that the call shares
 *   the limit of every caller whose number is withheld. The wiring never holds the number itself.
 *   No solo demo is built: `startSolo` is refused `callBusy` and every solo signal `notSolo`.
 *
 * Deliveries
 * - One subscription to the call's messages on the bus. A change of link goes first to the basket
 *   source's listeners (the query and draft facades), so the call's view follows a new link before
 *   any dialog hears of it; then every message goes to the session facade's listeners, in order.
 * - A listener that throws is reported to the logger and the others still run.
 * - Every delivery, and every step that changes something through the services, runs inside
 *   `within`, so that the composition root can tell when a call's end arrives inside one. Most
 *   steps are taken at once. Two discards are taken later, each put off to the scheduler's next
 *   turn and run inside `within` when that turn comes: the draft facade's own discard, and the
 *   wiring's discard of the call's own draft (below). A withdrawal is taken later too, but not
 *   inside `within`: the request service puts it on the basket's serial queue and takes it inside
 *   a step of the register's core, where the service refuses a hang-up by throwing, so an end
 *   that arrives inside it is put off on that refusal instead.
 *
 * The call's own draft
 * - The wiring keeps the latest draft the request book took for the call, by its ID, with the
 *   generation the call's link named when the call made it, until a submit sends it.
 * - When the call's link ends or names another generation, and when the call closes, the wiring
 *   discards that draft in that generation's book, by its ID only, through the request service's
 *   `discardDraft`. The discard is put off to the scheduler's next turn: a change of link arrives
 *   inside a delivery to the call, often inside a step of the register's core, where the request
 *   service refuses a discard. It never touches another draft and changes nothing else in any
 *   book: no terminate, and no request expires by it.
 * - A refusal changes nothing: `draftNotFound` when the book no longer holds the draft, and
 *   `unknownBasket` when its generation is no longer the lane's current one, or the lane has
 *   closed and the store has forgotten it. A throw changes nothing either and is logged; the
 *   book's own deadline then ends the draft.
 *
 * The end of the call
 * - `mute`, from the moment the call ends: nothing more reaches its listeners, and its facades
 *   take no new step. Every step that would pair the call, prepare a draft, or send or withdraw a
 *   request is refused (`notLinked`, `callBusy` or `notReserved`), so that a late step of a call
 *   that is gone can never reserve a lane or send a request; and a discard asked of the draft
 *   facade does nothing, since a muted call has no scope. Three kinds of step still reach the
 *   request service: a discard put off before the mute, by the draft facade or by the wiring; the
 *   wiring's discard of the call's own draft, which `close` puts off; and a withdrawal the shopper
 *   confirmed before the end, which keeps its turn on the basket's queue. Each can only take a
 *   draft of the call away or withdraw a request this call sent.
 * - `close`: closes the query facade, has the draft facade let go of its draft and of the draft's
 *   timer, puts off the discard of the call's own draft, and ends every subscription made for the
 *   call.
 * - Facades that cannot be built end every subscription made for them before the error goes on.
 */

export interface CallWiringDeps {
  readonly call: CallHandle;
  /**
   * The pairing service's key of the caller's number, or null when the call has none: every code
   * entry of the call goes to pairing with it. It is never logged.
   */
  readonly callerKey: CallerKey | null;
  readonly services: RegisterServices;
  /**
   * The draft facade keeps each draft's time, and puts off its discards, on it; the wiring puts
   * off its discard of the call's own draft on it.
   */
  readonly scheduler: Scheduler;
  /** Hears of a listener or a step that failed. */
  readonly logger: ServiceDeps['logger'];
  /**
   * Runs a delivery to the call, or a step that changes something through the services, and gives
   * back its result: a step a facade takes at once, or a discard put off to the scheduler's next
   * turn when that turn comes. A withdrawal's step, which the request service takes later on the
   * basket's queue, does not run inside it.
   */
  readonly within: <T>(work: () => T) => T;
}

export interface CallWiring {
  readonly facades: VoiceFacades;
  /** The basket generation pairing records the call as linked to now, or null. */
  link(): CallLink | null;
  /**
   * The call ended: nothing more reaches its listeners, and its facades take no new step. A
   * discard asked of the draft facade does nothing, since a muted call has no scope, and every
   * other step is refused. A discard put off before the mute, by the draft facade or by the
   * wiring, still reaches the request service, and so does the discard of the call's own draft
   * that `close` puts off.
   */
  mute(): void;
  /**
   * Mutes the call, closes its query facade, has its draft facade let go of its draft, puts off
   * the discard of the call's own draft in the request book to the scheduler's next turn, and ends
   * every subscription made for the call. A second call does nothing.
   */
  close(): void;
}

/** One listener, active until it is unsubscribed. */
interface Entry<M> {
  readonly listener: (message: M) => void;
  active: boolean;
}

const NOTHING_TO_END: Unsubscribe = () => undefined;

const UNPAIRED: CallStanding = Object.freeze({ state: 'unpaired', failedAttempts: 0 });

function scopeOf(link: CallLink | null): BasketScope | null {
  return link === null
    ? null
    : Object.freeze({ basketId: link.basketId, generation: link.generation });
}

function sameScope(a: BasketScope, b: BasketScope): boolean {
  return a.basketId === b.basketId && a.generation === b.generation;
}

function settled<T>(value: T): Promise<T> {
  return Promise.resolve(value);
}

/**
 * Builds the facades of one call over the register's services.
 * @throws the error that stopped the build, once every subscription made for the call has ended.
 */
export function wireCall(deps: CallWiringDeps): CallWiring {
  /** Every subscription to the services made for the call, each ended when the call closes. */
  const subscriptions = new Set<Unsubscribe>();
  try {
    return buildCall(deps, subscriptions);
  } catch (error: unknown) {
    // Facades that were never built are never closed: end what was subscribed for them now.
    for (const end of [...subscriptions]) {
      try {
        end();
      } catch {
        // The error that stopped the build is the one to pass on.
      }
    }
    throw error;
  }
}

function buildCall(deps: CallWiringDeps, subscriptions: Set<Unsubscribe>): CallWiring {
  const { call, callerKey, services, scheduler, logger, within } = deps;
  const { bus, catalog, pairing, requests, store } = services;

  let muted = false;
  let closed = false;
  const scopeListeners: Entry<BasketScope | null>[] = [];
  const messageListeners: Entry<CallMessage>[] = [];

  const report = (error: unknown, message: string): void => {
    try {
      logger.error({ err: error }, message);
    } catch {
      // A failing log line changes nothing.
    }
  };

  /** Tells each listener subscribed when the delivery starts, in order, while the call lives. */
  function tell<M>(entries: Entry<M>[], message: M): void {
    for (const entry of [...entries]) {
      if (muted) return;
      if (!entry.active) continue;
      try {
        entry.listener(message);
      } catch (error: unknown) {
        report(error, 'A listener of a call failed; the other listeners still ran.');
      }
    }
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

  /** Keeps a subscription to the services until the call closes; ending it early forgets it. */
  function keep(unsubscribe: Unsubscribe): Unsubscribe {
    if (closed) {
      unsubscribe();
      return NOTHING_TO_END;
    }
    let active = true;
    const end: Unsubscribe = () => {
      if (!active) return;
      active = false;
      subscriptions.delete(end);
      unsubscribe();
    };
    subscriptions.add(end);
    return end;
  }

  /**
   * The call's own draft: the latest draft the request book took for the call, with the generation
   * the call's link named when the call made it, until a submit sends it or the wiring puts off its
   * discard.
   */
  let own: { readonly scope: BasketScope; readonly draftId: DraftId } | null = null;

  /**
   * The request service's side of drafts. A new draft is refused once the call has ended, and a
   * draft the book takes becomes the call's own draft. A discard still goes through. The draft
   * facade's names a draft the book took for this call: the one that facade holds, or a new one
   * it never held because its second check failed after the book took it. The wiring's names the
   * call's own draft.
   */
  const drafts: Pick<RequestService, 'draft' | 'discardDraft'> = Object.freeze({
    draft(...args: Parameters<RequestService['draft']>): ReturnType<RequestService['draft']> {
      if (muted) return err('unknownBasket');
      const drafted = within(() => requests.draft(...args));
      if (drafted.ok) {
        const [scope] = args;
        own = Object.freeze({
          scope: Object.freeze({ basketId: scope.basketId, generation: scope.generation }),
          draftId: drafted.value.draftId,
        });
      }
      return drafted;
    },
    discardDraft: (
      ...args: Parameters<RequestService['discardDraft']>
    ): ReturnType<RequestService['discardDraft']> => within(() => requests.discardDraft(...args)),
  });

  /**
   * Hands the request service the discard of the call's own draft, by its ID, in the generation
   * the draft was made in, on the scheduler's next turn: so never inside a delivery to the call or
   * a step of the register's core. A refusal changes nothing; a throw is logged.
   */
  const discardOwnLater = (): void => {
    const held = own;
    if (held === null) return;
    own = null;
    try {
      scheduler.schedule(0, () => {
        try {
          drafts.discardDraft(held.scope, held.draftId, 'cancelled');
        } catch (error: unknown) {
          report(error, 'A discard of the draft of a call failed.');
        }
      });
    } catch (error: unknown) {
      report(error, 'A discard of the draft of a call could not be put off.');
    }
  };

  keep(
    bus.subscribeCall(call, (message) => {
      if (muted) return;
      within(() => {
        if (message.kind === 'link') {
          const scope = scopeOf(message.link);
          // The call's own draft stays only while its link names the draft's generation.
          if (own !== null && (scope === null || !sameScope(scope, own.scope))) discardOwnLater();
          tell(scopeListeners, scope);
        }
        tell(messageListeners, message);
      });
    }),
  );

  /** The call's link, while the call lives. */
  const linkNow = (): CallLink | null => (muted ? null : pairing.linkOf(call));
  const scopeNow = (): BasketScope | null => scopeOf(linkNow());

  /** The call's link as a scope, when it names its lane's current generation; otherwise null. */
  const currentScope = (): BasketScope | null => {
    const link = linkNow();
    if (link === null) return null;
    const current = store.current(link.lane);
    if (current === null) return null;
    const { id, generation } = current.basket;
    return id === link.basketId && generation === link.generation ? scopeOf(link) : null;
  };

  const source: CallBasketSource = Object.freeze({
    scope: scopeNow,
    onScope: (listener: (scope: BasketScope | null) => void): Unsubscribe =>
      listen(scopeListeners, listener),
    snapshot(scope: BasketScope): Snapshot | null {
      const now = scopeNow();
      return now !== null && sameScope(now, scope) ? store.snapshot(now) : null;
    },
    events(scope: BasketScope, listener: (event: Event) => void): Unsubscribe {
      const now = scopeNow();
      if (closed || now === null || !sameScope(now, scope)) return NOTHING_TO_END;
      return keep(
        bus.subscribeBasket(now, (event) => {
          if (muted) return;
          within(() => {
            listener(event);
          });
        }),
      );
    },
  });

  const query = createQueryFacade({ catalog, source });
  const draft = createDraftFacade({ catalog, source, query, requests: drafts, scheduler });

  /* Requests */

  /** The confirmations already used for a submit or a withdrawal. */
  const used = new Set<string>();
  /** Every request this call sent. */
  const sent = new Set<RequestId>();
  let lastSent: { readonly scope: BasketScope; readonly requestId: RequestId } | null = null;

  /**
   * The subject of a consent that is a consumed confirmation of this call for that kind of subject
   * and was not used before, which uses it up; null for anything else, which changes nothing.
   */
  const takes = <K extends Consent['subject']['kind']>(
    consent: Consent,
    kind: K,
  ): Extract<Consent['subject'], { readonly kind: K }> | null => {
    try {
      const { subject, id } = consent;
      if (consent.call !== call || consent.state !== 'consumed') return null;
      if (subject.kind !== kind || typeof id !== 'string' || used.has(id)) return null;
      used.add(id);
      return subject as Extract<Consent['subject'], { readonly kind: K }>;
    } catch {
      return null;
    }
  };

  const request: RequestFacade = Object.freeze({
    open(): Request | null {
      try {
        const scope = scopeNow();
        return scope === null ? null : requests.openRequest(scope);
      } catch {
        return null;
      }
    },

    latest(): Request | null {
      try {
        return lastSent === null ? null : requests.request(lastSent.scope, lastSent.requestId);
      } catch {
        return null;
      }
    },

    submit(consent: Consent): Result<Request, SubmitRefusal> {
      const subject = takes(consent, 'draft');
      if (subject === null) return err('notConsented');
      try {
        const scope = currentScope();
        if (scope === null) return err('notLinked');
        // The consent holds for the draft as it was read back, at the line version it is bound to.
        const held = draft.current();
        if (
          held !== null &&
          held.draft.draftId === subject.draftId &&
          held.draft.lineVersion !== consent.targetVersion
        ) {
          return err('targetChanged');
        }
        const submitted = within(() => requests.submit(scope, subject.draftId));
        if (submitted.ok) {
          sent.add(submitted.value.requestId);
          lastSent = { scope, requestId: submitted.value.requestId };
          // The book consumed the draft it sent: nothing of it is left to discard.
          if (own?.draftId === subject.draftId) own = null;
        }
        return submitted;
      } catch (error: unknown) {
        report(error, 'A submit of a call failed; nothing was sent.');
        return err('notAllowed');
      }
    },

    withdraw(consent: Consent): Promise<Result<Request, WithdrawRefusal>> {
      const subject = takes(consent, 'withdrawal');
      if (subject === null) return settled(err('notConsented'));
      try {
        const scope = currentScope();
        if (scope === null) return settled(err('notLinked'));
        if (!sent.has(subject.requestId)) return settled(err('notFound'));
        return requests.withdraw(scope, subject.requestId, consent.targetVersion).then(
          (withdrawn): Result<Request, WithdrawRefusal> => withdrawn,
          (error: unknown): Result<Request, WithdrawRefusal> => {
            report(error, 'A withdrawal of a call failed.');
            return err('notAllowed');
          },
        );
      } catch (error: unknown) {
        report(error, 'A withdrawal of a call failed.');
        return settled(err('notAllowed'));
      }
    },
  });

  /* The call's session */

  const readbackOf = (lane: LaneLabel): LaneReadback =>
    Object.freeze({ store: catalog.store.name, lane });

  const standing = (): CallStanding => {
    if (muted) return UNPAIRED;
    const held = pairing.callPairing(call);
    switch (held.state) {
      case 'unpaired':
        return Object.freeze({ state: 'unpaired', failedAttempts: held.failedAttempts });
      case 'reserved':
        return held.lane === null
          ? UNPAIRED
          : Object.freeze({ state: 'reserved', readback: readbackOf(held.lane) });
      case 'confirmed':
        return held.lane === null
          ? UNPAIRED
          : Object.freeze({ state: 'confirmed', readback: readbackOf(held.lane) });
      case 'linked':
        return held.lane === null ? UNPAIRED : Object.freeze({ state: 'linked', lane: held.lane });
    }
  };

  /** A pairing step of the call; one that throws is logged and refused as `refusal`. */
  const pairingStep = <T>(
    work: () => Result<T, PairingStepRefusal>,
    refusal: PairingStepRefusal,
  ): Result<T, PairingStepRefusal> => {
    try {
      return within(work);
    } catch (error: unknown) {
      report(error, 'A pairing step of a call failed.');
      return err(refusal);
    }
  };

  const session: SessionFacade = Object.freeze({
    standing(): CallStanding {
      try {
        return standing();
      } catch {
        return UNPAIRED;
      }
    },

    enterCode: (code: string): Result<LaneReadback, PairingStepRefusal> =>
      pairingStep((): Result<LaneReadback, PairingStepRefusal> => {
        if (muted) return err('callBusy');
        const entered = pairing.enterCode(call, code, callerKey);
        if (!entered.ok) return err(entered.error);
        const held = pairing.callPairing(call);
        return held.state === 'reserved' && held.lane !== null
          ? ok(readbackOf(held.lane))
          : err('notReserved');
      }, 'codeNotAccepted'),

    confirmLane: (): Result<null, PairingStepRefusal> =>
      pairingStep(() => (muted ? err('notReserved') : pairing.shopperConfirm(call)), 'notReserved'),

    rejectLane: (): Result<null, PairingStepRefusal> =>
      pairingStep(() => (muted ? err('notReserved') : pairing.shopperReject(call)), 'notReserved'),

    startSolo: (): Result<null, SoloStartRefusal> => err('callBusy'),

    soloSignal: (): Result<null, SoloSignalRefusal> => err('notSolo'),

    onMessage: (listener: (message: CallMessage) => void): Unsubscribe =>
      listen(messageListeners, listener),
  });

  return Object.freeze({
    facades: Object.freeze({ query, draft, request, session }),

    link: (): CallLink | null => pairing.linkOf(call),

    mute(): void {
      muted = true;
    },

    close(): void {
      if (closed) return;
      closed = true;
      muted = true;
      try {
        query.close();
      } catch (error: unknown) {
        report(error, 'The query facade of a call could not be closed.');
      }
      try {
        // A muted call has no scope, so the draft facade lets go of its draft and of its timer.
        draft.current();
      } catch (error: unknown) {
        report(error, 'The draft facade of a call could not let go of its draft.');
      }
      // The call's own draft goes from the book too, if the book still holds it.
      discardOwnLater();
      for (const end of [...subscriptions]) {
        try {
          end();
        } catch (error: unknown) {
          report(error, 'A subscription of a call could not be ended.');
        }
      }
      for (const entry of [...scopeListeners, ...messageListeners]) entry.active = false;
      scopeListeners.length = 0;
      messageListeners.length = 0;
    },
  });
}
