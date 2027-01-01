/*
 * Test helpers of the solo demos: a stand-in for the simulated cashier, and one started demo with
 * everything its call hears of it. Nothing here is used by production code.
 */
import type {
  CallHandle,
  CommandResult,
  LineId,
  Request,
  RequestId,
  Version,
} from '@hear-my-cart/contracts';
import { ok, type Result } from '@hear-my-cart/domain/kernel';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { expect } from 'vitest';

import type {
  BasketFacts,
  BasketNotice,
  CallMessage,
  Consent,
  DraftFacts,
  SoloDemo,
  SoloSignal,
} from '../../services/facade.js';
import { SOLO_SCANS } from '../scan-list.js';
import type {
  SimulatedCashierDeps,
  SimulatedCashierRefusal,
  SoloAction,
  SoloCard,
  SoloMode,
} from '../types.js';

export const APPLIED: CommandResult = { outcome: 'applied' };
export const SAMPLE_PAISE = 114_000;
export const ONE_COFFEE_PAISE = 90_000;
export const ONE_DAY_MS = 24 * 60 * 60 * 1_000;
export const COFFEE = 'COF-I';
export const RICE = 'RIC';
export const NOT_LINKED = { available: false, reason: 'notLinked' };
export const refused = (error: string) => ({ ok: false, error });

/** Lets this many promise callbacks run, with no timer and no time. */
export async function turns(count: number): Promise<void> {
  for (let turn = 0; turn < count; turn += 1) await Promise.resolve();
}
/** More turns than any write of a demo's register needs to settle. */
export const ENOUGH_TURNS = 40;

/** A cashier that does only what a test asks of it, with what the demo gave it. */
export interface StandInCashier {
  readonly deps: SimulatedCashierDeps;
  readonly cards: SoloCard[];
  readonly signals: SoloSignal[];
  /** How often it was closed. */
  closes(): number;
  /** What it answers a signal with. */
  answer: (signal: SoloSignal) => Result<null, SimulatedCashierRefusal>;
  /** Runs inside the delivery of every card. */
  duringCard: () => void;
  /** Runs inside its close. */
  duringClose: () => void;
  /** A card action on the open request, at its version now, or Ready. */
  act(type: Exclude<SoloAction['type'], 'Scan'>): Promise<CommandResult>;
  /** The scan of one item. */
  scan(sku: string): Promise<CommandResult>;
}

/** Makes stand-in cashiers, and keeps each one in the order they were made. */
export function standInCashiers() {
  const made: StandInCashier[] = [];
  const create = (deps: SimulatedCashierDeps) => {
    let closes = 0;
    const { authority } = deps;
    const standIn: StandInCashier = {
      deps,
      cards: [],
      signals: [],
      closes: () => closes,
      answer: () => ok(null),
      duringCard: () => undefined,
      duringClose: () => undefined,
      act(type) {
        const { generation } = authority.capability.scope;
        if (type === 'Ready') return authority.act(authority.capability, { type, generation });
        const open = deps.openRequest();
        if (open === null) throw new Error('expected an open request');
        const { requestId, version } = open;
        return authority.act(authority.capability, {
          type,
          generation,
          requestId,
          requestVersion: version,
        });
      },
      scan(sku) {
        const { generation } = authority.capability.scope;
        return authority.act(authority.capability, { type: 'Scan', generation, sku });
      },
    };
    deps.onCard((card) => {
      standIn.cards.push(card);
      standIn.duringCard();
    });
    made.push(standIn);
    return {
      signal(signal: SoloSignal) {
        standIn.signals.push(signal);
        return standIn.answer(signal);
      },
      close() {
        closes += 1;
        standIn.duringClose();
      },
    };
  };
  return { made, create };
}

let consents = 0;
/** A consumed confirmation of a call for a draft, of any kind, as the consent gate reports it. */
export function consentTo(call: CallHandle, { draft, targetVersion }: DraftFacts): Consent {
  consents += 1;
  return {
    id: `consent-${String(consents)}`,
    call,
    subject: { kind: 'draft', draftId: draft.draftId },
    targetVersion,
    state: 'consumed',
  };
}
/** The same for the withdrawal of a request. */
export function consentToWithdraw(
  call: CallHandle,
  requestId: RequestId,
  targetVersion: Version,
): Consent {
  consents += 1;
  return {
    id: `consent-${String(consents)}`,
    call,
    subject: { kind: 'withdrawal', requestId },
    targetVersion,
    state: 'consumed',
  };
}

/** The demo a call gets when it starts one, with its cashier and all that the call hears. */
export function startDemo(
  mode: SoloMode,
  cashiers: ReturnType<typeof standInCashiers>,
  call: CallHandle,
) {
  const started = mode.start(call);
  if (!started.ok) throw new Error('expected a demo');
  const cashier = cashiers.made.at(-1);
  if (cashier === undefined) throw new Error('expected a cashier');
  const demo: SoloDemo = started.value;
  const notices: BasketNotice[] = [];
  const messages: CallMessage[] = [];
  demo.query.onNotice((notice) => notices.push(notice));
  demo.onMessage((message) => messages.push(message));

  const facts = (): BasketFacts => {
    const view = demo.query.view();
    if (!view.available) throw new Error(`expected the bill, not ${view.reason}`);
    return view;
  };
  const lineOf = (sku: string): LineId => {
    const line = facts().lines.find(({ item }) => item.sku === sku);
    if (line === undefined) throw new Error(`expected a ${sku} line`);
    return line.lineId;
  };
  const prepare = (sku: string, proposal: Proposal): DraftFacts => {
    const drafted = demo.draft.create(lineOf(sku), proposal);
    if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
    return drafted.value;
  };
  return {
    call,
    demo,
    cashier,
    notices,
    messages,
    facts,
    lineOf,
    prepare,
    /** Every item of the list scanned by the cashier, with no timer and no time. */
    async allScanned(): Promise<void> {
      for (const sku of SOLO_SCANS) expect(await cashier.scan(sku)).toEqual(APPLIED);
      expect(facts().totalPaise).toBe(SAMPLE_PAISE);
    },
    /** The shopper's request, confirmed. */
    send(sku: string, proposal: Proposal): Request {
      const submitted = demo.request.submit(consentTo(call, prepare(sku, proposal)));
      if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
      return submitted.value;
    },
    withdraw: ({ requestId, version }: Request) =>
      demo.request.withdraw(consentToWithdraw(call, requestId, version)),
    /** The request outcomes the call heard, and the kind of anything else. */
    heard: () => messages.map(spoken),
    /** All that the call can see and has heard of its demo. */
    seen: () =>
      JSON.stringify([
        demo.query.view(),
        demo.draft.current(),
        demo.request.open(),
        demo.request.latest(),
        notices,
        messages,
      ]),
  };
}
export type StartedDemo = ReturnType<typeof startDemo>;

function spoken(message: CallMessage): string {
  if (message.kind !== 'announcement') return message.kind;
  const { announcement } = message;
  return announcement.kind === 'requestStatus' ? announcement.request.status : announcement.kind;
}
