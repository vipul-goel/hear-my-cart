import {
  LaneLabelSchema,
  type CallHandle,
  type CommandResult,
  type Event,
  type LaneLabel,
} from '@hear-my-cart/contracts';
import type { Announcement, BasketScope } from '@hear-my-cart/domain/effects';
import type { Snapshot } from '@hear-my-cart/domain/events';
import { err, ok } from '@hear-my-cart/domain/kernel';
import { callPairingOf, createPairingBook } from '@hear-my-cart/domain/pairing';

import { createEventBus } from '../services/bus/index.js';
import { createRegisterCore } from '../services/cashier/index.js';
import type {
  EventBus,
  PairingService,
  PairingStepResult,
  RegisterCore,
  RegisterCoreDeps,
  ServiceDeps,
  Unsubscribe,
} from '../services/ports.js';
import { grantSoloAuthority } from './authority.js';
import type { SoloAuthority, SoloCard } from './types.js';

/**
 * The name a demo's register holds its one basket under. It stays in this module: the basket has no
 * lane, so no snapshot, event or card carries it, and nothing logs or says it: it is a text the
 * product has nowhere else, so a search can show that. Staffed lanes are labelled `Lane` and a
 * number, so no staffed lane ever has it.
 */
export const SOLO_KEY: LaneLabel = LaneLabelSchema.parse('solo-register');

export interface SoloRegisterDeps extends ServiceDeps, Pick<RegisterCoreDeps, 'catalog'> {
  /** The call the demo is for: it alone hears what the register announces. */
  readonly call: CallHandle;
}

/**
 * The register of one solo demo: a bus, a store, a request service and a cashier adapter of its own,
 * with one empty solo basket. The adapter itself is not given out: the simulated cashier acts through
 * `authority`, and the sample is loaded once through `loadSample`.
 */
export interface SoloRegister {
  readonly scope: BasketScope;
  /** The basket as the register shows it now; null once the demo is over. */
  snapshot(): Snapshot | null;
  /** Every numbered event of the basket from now on, in order. */
  onEvent(listener: (event: Event) => void): Unsubscribe;
  /** Everything the register announces about the basket and its requests, in order. */
  onAnnouncement(listener: (announcement: Announcement) => void): Unsubscribe;
  readonly requests: RegisterCore['requests'];
  /** The right to act on this demo's basket, for its simulated cashier alone. */
  readonly authority: SoloAuthority;
  /** Puts the sample on the basket, once. The write settles later, as every register write does. */
  loadSample(): Promise<CommandResult>;
  /** Every card the register shows, new or changed, in order. */
  onCard(listener: (card: SoloCard) => void): Unsubscribe;
  /**
   * The demo is over: the basket, its requests, their deadlines and every subscription made here are
   * gone, later writes and actions are refused, and nothing more is announced. A second call does
   * nothing.
   */
  close(): void;
}

/**
 * The pairing service of a demo's register. It knows no lane and no call, as a solo call never pairs:
 * it issues no code, links nothing and refuses every step the way the real one refuses a lane or a
 * call it does not know. A register asks pairing only for End, Reset, a code and an offer, and the
 * simulated cashier can do none of them.
 */
function noPairing(): PairingService {
  const unknownLane = (): PairingStepResult => err('unknownLane');
  const notReserved = (): PairingStepResult => err('notReserved');
  const book = createPairingBook();
  const service: PairingService = {
    laneOpened: unknownLane,
    basketClosed: unknownLane,
    laneReset: unknownLane,
    laneClosed: unknownLane,
    issueCode: unknownLane,
    cashierAccept: unknownLane,
    cashierReject: unknownLane,
    laneView: () => null,
    callerKey: () => {
      throw new Error('A solo demo has no caller to pair, so it makes no caller key.');
    },
    enterCode: (): PairingStepResult => err('codeNotAccepted'),
    shopperConfirm: notReserved,
    shopperReject: notReserved,
    callEnded: (): PairingStepResult => ok(null),
    callPairing: (call) => callPairingOf(book, call),
    linkOf: () => null,
  };
  return Object.freeze(service);
}

/** Builds the register of one demo, apart from every other, and opens its one basket. */
export function openSoloRegister(deps: SoloRegisterDeps): SoloRegister {
  const { call, catalog, config, logger, clock, scheduler, random } = deps;
  const shared: ServiceDeps = { config, logger, clock, scheduler, random };
  const own = createEventBus(shared);
  let open = true;
  // A demo's basket has no lane, so no link can name it. What the register announces about it goes
  // to the demo's one call directly.
  const bus: EventBus = Object.freeze({
    ...own,
    announce: (_to, announcement) => {
      if (open) own.announce({ kind: 'call', callHandle: call }, announcement);
    },
  } satisfies EventBus);
  const core = createRegisterCore({
    ...shared,
    catalog,
    bus,
    pairing: noPairing(),
    faults: null,
    mode: 'solo',
  });
  const { store, requests, cashier } = core;
  const scope = store.openLane(SOLO_KEY);

  /** Every subscription to the demo's bus, each ended with the demo. */
  const subscriptions = new Set<Unsubscribe>();
  const keep = (unsubscribe: Unsubscribe): Unsubscribe => {
    const end: Unsubscribe = () => {
      if (subscriptions.delete(end)) unsubscribe();
    };
    subscriptions.add(end);
    return end;
  };

  const register: SoloRegister = {
    scope,
    onEvent: (listener) => keep(bus.subscribeBasket(scope, listener)),
    onAnnouncement: (listener) =>
      keep(
        bus.subscribeCall(call, (message) => {
          if (message.kind === 'announcement') listener(message.announcement);
        }),
      ),
    snapshot: () => store.snapshot(scope),
    requests,
    authority: grantSoloAuthority(core, SOLO_KEY),
    loadSample: () =>
      cashier.act(
        { kind: 'lane', lane: SOLO_KEY },
        { type: 'LoadSample', generation: scope.generation },
      ),
    onCard: (listener) =>
      keep(
        bus.subscribeLane(SOLO_KEY, (message) => {
          if (message.kind === 'card') listener(message);
        }),
      ),
    close: () => {
      open = false;
      store.closeLane(SOLO_KEY);
      for (const end of [...subscriptions]) end();
    },
  };
  return Object.freeze(register);
}
