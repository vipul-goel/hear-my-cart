/*
 * Helpers for the specification of the solo demo: demos started as the app starts them, each with
 * its real simulated cashier, and all that can be seen and heard of one; and the app's staffed
 * register beside them, over the same clock, scheduler and random source.
 */
import {
  type CallHandle,
  type CommandResult,
  type Event,
  type Line,
  type Request,
  type RequestCard,
  type RequestStatus,
  type Sku,
} from '@hear-my-cart/contracts';
import type { Result } from '@hear-my-cart/domain/kernel';
import type { Proposal } from '@hear-my-cart/domain/requests';

import { callHandle, laneLabel, serviceDeps } from '../../../src/services/bus/test-support.js';
import type {
  BasketFacts,
  BasketNotice,
  CallMessage,
  Consent,
  LineDraftFacts,
  LineFacts,
  SoloDemo,
  SubmitRefusal,
} from '../../../src/services/facade.js';
import type { CashierAction, LaneMessage } from '../../../src/services/ports.js';
import { createRegisterServices } from '../../../src/services/register-services.js';
import { RECEIPT_DELAY_MS } from '../../../src/solo/actor/index.js';
import {
  createSimulatedCashier,
  createSoloMode,
  type SimulatedCashierDeps,
  type SoloAction,
} from '../../../src/solo/index.js';

export const CALL_A = callHandle('callera');
export const CALL_B = callHandle('callerb');
export const CALL_C = callHandle('callerc');

export const COFFEE: Sku = 'COF-I';
export const RICE: Sku = 'RIC';
export const BREAD: Sku = 'BRD';
export const TEA: Sku = 'TEA';

/** The sample basket's total. */
export const SAMPLE_PAISE = 114_000;
/** The total once the coffee is one packet. */
export const ONE_COFFEE_PAISE = 90_000;
export const ONE_COFFEE: Proposal = { kind: 'setQuantity', quantity: 1 };

/** How long after a request is sent its simulated cashier acknowledges it. */
export const RECEIPT_MS = RECEIPT_DELAY_MS;

export const APPLIED: CommandResult = { outcome: 'applied' };
export const NOT_ALLOWED: CommandResult = { outcome: 'rejected', reason: 'notAllowed' };
export const DONE = { ok: true, value: null };
export const refusedAs = (error: string) => ({ ok: false, error });

let consents = 0;

/** A confirmation as the consent gate reports one: consumed, unless a test says otherwise. */
export function consentOf(
  call: CallHandle,
  subject: Consent['subject'],
  targetVersion: number,
  state: Consent['state'] = 'consumed',
): Consent {
  consents += 1;
  return Object.freeze({
    id: `confirmation-${String(consents)}`,
    call,
    subject,
    targetVersion,
    state,
  });
}

/** The consent for a draft that was read back, for the call and at the line version of the draft. */
export const consentToDraft = (
  call: CallHandle,
  { draft }: LineDraftFacts,
  state?: Consent['state'],
): Consent => consentOf(call, { kind: 'draft', draftId: draft.draftId }, draft.lineVersion, state);

/** The consent for the withdrawal of a request, at its version. */
export const consentToWithdraw = (call: CallHandle, request: Request): Consent =>
  consentOf(call, { kind: 'withdrawal', requestId: request.requestId }, request.version);

/** One demo, and everything that can be seen and heard of it. */
function watch(
  call: CallHandle,
  demo: SoloDemo,
  { backstage, acted }: { backstage: SimulatedCashierDeps; acted: SoloAction['type'][] },
) {
  const notices: BasketNotice[] = [];
  const messages: CallMessage[] = [];
  const cards: RequestCard[] = [];
  const draftIds: string[] = [];
  demo.query.onNotice((notice) => notices.push(notice));
  demo.onMessage((message) => messages.push(message));
  backstage.onCard(({ card }) => cards.push(card));

  const bill = (): BasketFacts => {
    const view = demo.query.view();
    if (!view.available) throw new Error(`expected the bill, not ${view.reason}`);
    return view;
  };
  const line = (sku: Sku): LineFacts => {
    const found = bill().lines.find((entry) => entry.item.sku === sku);
    if (found === undefined) throw new Error(`expected ${sku} on the bill`);
    return found;
  };
  const draft = (sku: Sku, proposal: Proposal): LineDraftFacts => {
    const made = demo.draft.create(line(sku).lineId, proposal);
    if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
    draftIds.push(made.value.draft.draftId);
    return made.value;
  };
  const confirm = (
    facts: LineDraftFacts,
    state?: Consent['state'],
  ): Result<Request, SubmitRefusal> => demo.request.submit(consentToDraft(call, facts, state));
  /** The numbered events of the basket that the call's view applied, in order. */
  const events = (): Event[] =>
    notices.flatMap((notice) => (notice.kind === 'applied' ? [notice.event] : []));

  return {
    call,
    demo,
    /** What the demo gave its simulated cashier: its authority, its basket and its inbox. */
    backstage,
    /** Every action its simulated cashier asked of the register, in order. */
    acted,
    notices,
    messages,
    cards,
    bill,
    line,
    draft,
    confirm,
    /** A draft of the proposal, read back and confirmed with a fresh 1. */
    send(sku: Sku, proposal: Proposal): Request {
      const sent = confirm(draft(sku, proposal));
      if (!sent.ok) throw new Error(`expected a request, not ${sent.error}`);
      return sent.value;
    },
    /** The open request as it stands now. */
    open(): Request {
      const open = demo.request.open();
      if (open === null) throw new Error('expected an open request');
      return open;
    },
    total: () => bill().totalPaise,
    nine: () => demo.signal('advance'),
    eight: () => demo.signal('reviewTotal'),
    /** The call's solo dialog asks for the next item. */
    scan: () => demo.signal('scanNext'),
    /** Forgets what was seen, heard and asked so far, as if the test began now. */
    forget(): void {
      for (const record of [notices, messages, cards, draftIds, acted]) record.length = 0;
    },
    /** What the call was told: the status of a request, or the kind of anything else. */
    told: (): string[] =>
      messages.map((message) => {
        if (message.kind !== 'announcement') return message.kind;
        const { announcement } = message;
        return announcement.kind === 'requestStatus'
          ? announcement.request.status
          : announcement.kind;
      }),
    /** Every status any request of the demo entered, in order: its card is shown again at each. */
    statuses: (): RequestStatus[] => cards.map(({ status }) => status),
    /** How many register writes changed a line. */
    writes: () => events().filter((event) => event.kind === 'lineChanged').length,
    /** Every identifier of the demo: its basket, lines, drafts and requests. */
    identifiers(): { basket: string[]; lines: string[]; drafts: string[]; requests: string[] } {
      const basket = backstage.basket()?.basket;
      if (basket === undefined) throw new Error('expected the basket of a running demo');
      return {
        basket: [basket.id],
        lines: basket.lines.map(({ lineId }) => lineId),
        drafts: [...draftIds],
        requests: [...new Set(cards.map(({ requestId }) => requestId))],
      };
    },
    /** All that can be seen and heard of the demo so far, as a copy that nothing can change. */
    seen: () =>
      structuredClone({
        view: demo.query.view(),
        draft: demo.draft.current(),
        open: demo.request.open(),
        latest: demo.request.latest(),
        basket: backstage.basket(),
        notices,
        messages,
        cards,
      }),
  };
}

export type WatchedDemo = ReturnType<typeof watch>;

/** The solo demos of one app, on a fake clock and scheduler. */
export function createSoloWorld() {
  const { scheduler, deps } = serviceDeps();
  const built: { backstage: SimulatedCashierDeps; acted: SoloAction['type'][] }[] = [];
  const mode = createSoloMode({
    ...deps,
    createCashier: (backstage) => {
      const acted: SoloAction['type'][] = [];
      built.push({ backstage, acted });
      const { authority } = backstage;
      return createSimulatedCashier({
        ...backstage,
        authority: {
          capability: authority.capability,
          act: (presented, action) => {
            acted.push(action.type);
            return authority.act(presented, action);
          },
        },
      });
    },
  });
  const settle = (): Promise<void> => scheduler.advanceByAsync(0);
  /** Lets the time pass after which the simulated cashier acknowledges a request just sent. */
  const receive = (): Promise<void> => scheduler.advanceByAsync(RECEIPT_MS);

  /** Starts the demo of a call. Its bill can be read when this returns, and is empty. */
  function start(call: CallHandle): WatchedDemo {
    const before = built.length;
    const started = mode.start(call);
    if (!started.ok) throw new Error(`expected a demo, not ${started.error}`);
    const cashier = built[before];
    if (cashier === undefined || built.length !== before + 1) {
      throw new Error('expected one simulated cashier for the demo');
    }
    return watch(call, started.value, cashier);
  }

  /**
   * The simulated cashier scans the rest of its list, one item for each signal, as the call's solo
   * dialog asks for it, until nothing is left. What was seen and heard of it is then forgotten, so
   * that a test sees only what comes after.
   */
  async function scanAll(demo: WatchedDemo): Promise<void> {
    for (;;) {
      const asked = demo.scan();
      if (!asked.ok) {
        if (asked.error !== 'allScanned') throw new Error(`expected a scan, not ${asked.error}`);
        demo.forget();
        return;
      }
      const before = demo.total();
      await settle();
      if (demo.total() <= before) throw new Error('expected one more item on the bill');
    }
  }

  return {
    deps,
    scheduler,
    settle,
    receive,
    advance: (ms: number): Promise<void> => scheduler.advanceByAsync(ms),
    start,
    scanAll,
    /** A demo whose whole list was scanned: the sample is on the bill. */
    async open(call: CallHandle = CALL_A): Promise<WatchedDemo> {
      const demo = start(call);
      await scanAll(demo);
      return demo;
    },
  };
}

export type SoloWorld = ReturnType<typeof createSoloWorld>;

/** The app's staffed register, with the lanes a test opens on it. */
export function createStaffedRegister({ deps, settle }: Pick<SoloWorld, 'deps' | 'settle'>) {
  const services = createRegisterServices({ ...deps, faults: null });

  function openLane(number: number) {
    const lane = laneLabel(`Lane ${String(number)}`);
    const heard: LaneMessage[] = [];
    services.bus.subscribeLane(lane, (message) => heard.push(message));
    const scope = services.openLane(lane);
    const act = (action: CashierAction): Promise<CommandResult> =>
      services.cashier.act({ kind: 'lane', lane }, action);
    const basket = () => {
      const now = services.store.current(lane);
      if (now === null) throw new Error('expected an open lane');
      return now.basket;
    };
    const line = (sku: Sku): Line => {
      const found = basket().lines.find((entry) => entry.sku === sku && entry.quantity > 0);
      if (found === undefined) throw new Error(`expected ${sku} on the bill of the lane`);
      return found;
    };
    return {
      lane,
      generation: scope.generation,
      act,
      line,
      total: () => basket().totalPaise,
      async loadSample(): Promise<void> {
        const result = await act({ type: 'LoadSample', generation: scope.generation });
        if (result.outcome !== 'applied') throw new Error('expected the sample on the lane');
        await settle();
      },
      /** A request that waits on the lane for its cashier. */
      send(sku: Sku, proposal: Proposal): Request {
        const drafted = services.requests.draft(scope, line(sku).lineId, proposal);
        if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
        const submitted = services.requests.submit(scope, drafted.value.draftId);
        if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
        return submitted.value;
      },
      /** All that can be seen and heard of the lane so far: its basket, request, cards and events. */
      seen: () =>
        structuredClone({
          now: services.store.current(lane),
          open: services.requests.openRequest(scope),
          cards: services.requests.openCards(lane),
          pairing: services.pairing.laneView(lane),
          heard,
        }),
    };
  }

  return { services, openLane };
}

export type StaffedLane = ReturnType<ReturnType<typeof createStaffedRegister>['openLane']>;

/** The cashier's action on a request's card, at the version the request has. */
export function onCard<
  T extends 'CardRendered' | 'ApplyRequest' | 'CloseReview' | 'Discuss' | 'Decline',
>(type: T, { generation, requestId, version }: Request) {
  return { type, generation, requestId, requestVersion: version } as const;
}
