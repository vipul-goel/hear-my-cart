import {
  ActionIdSchema,
  BasketSchema,
  LaneLabelSchema,
  LineSchema,
  RegisterCatalogItemSchema,
  RequestCardSchema,
  ServerEventSchema,
  type Basket,
  type BasketState,
  type CommandResult,
  type LanePairingStatus,
  type Line,
  type RegisterCatalogItem,
  type RequestCard,
  type RequestStatus,
  type ServerErrorReason,
  type ServerEvent,
  type SourceHealth,
} from '@hear-my-cart/contracts';

import {
  INITIAL_REGISTER_STATE,
  reduceRegister,
  type RegisterInput,
  type RegisterState,
} from './reducer.js';
import type { CommandDraft } from './view.js';

/*
 * Server events for the register's tests. Each is parsed with the protocol's own schemas, so every
 * fixture is one the server could send.
 */

/** The time the fixtures start from: 1 January 2026, 00:00 UTC. */
export const T0 = 1_767_225_600_000;

export const LANE = LaneLabelSchema.parse('Lane 7Q');

export type EventOf<T extends ServerEvent['type']> = Extract<ServerEvent, { type: T }>;

function parseEvent<T extends ServerEvent['type']>(
  type: T,
  fields: Record<string, unknown>,
): EventOf<T> {
  const event = ServerEventSchema.parse({ ...fields, type });
  if (event.type !== type) throw new Error(`expected a ${type} event`);
  return event as EventOf<T>;
}

export const COFFEE = RegisterCatalogItemSchema.parse({
  sku: 'COF-I',
  variant: 'std',
  name: 'Instant coffee',
  size: '200 g',
  unitPricePaise: 24000,
  offerDiscountPaise: null,
});
export const RICE = RegisterCatalogItemSchema.parse({
  sku: 'RIC',
  variant: 'std',
  name: 'Rice',
  size: '5 kg',
  unitPricePaise: 40000,
  offerDiscountPaise: 4000,
});
export const TEA = RegisterCatalogItemSchema.parse({
  sku: 'TEA',
  variant: 'std',
  name: 'Tea',
  size: '250 g',
  unitPricePaise: 15000,
  offerDiscountPaise: null,
});
export const CATALOG: readonly RegisterCatalogItem[] = [COFFEE, RICE, TEA];

/** A line of `item` with its amounts worked out. */
export function lineOf(
  item: RegisterCatalogItem,
  lineId: string,
  quantity: number,
  version = 1,
  discountPaise = 0,
): Line {
  return LineSchema.parse({
    lineId,
    sku: item.sku,
    variant: item.variant,
    version,
    size: item.size,
    quantity,
    unitPricePaise: item.unitPricePaise,
    discountPaise,
    extendedNetPaise: quantity * item.unitPricePaise - discountPaise,
  });
}

const totalOf = (lines: readonly Line[]): number =>
  lines.reduce((sum, line) => sum + line.extendedNetPaise, 0);

export interface BasketFields {
  readonly id?: string;
  readonly generation?: number;
  readonly revision?: number;
  readonly state?: BasketState;
  readonly lines?: readonly Line[];
  readonly lane?: string;
  readonly sourceHealth?: SourceHealth;
}

/** A staffed basket on `LANE`, with its total worked out. Generation 0, revision 0 by default. */
export function basketOf(fields: BasketFields = {}): Basket {
  const lines = fields.lines ?? [];
  return BasketSchema.parse({
    id: fields.id ?? 'basket-a',
    generation: fields.generation ?? 0,
    mode: 'staffed',
    lane: fields.lane ?? LANE,
    revision: fields.revision ?? 0,
    state: fields.state ?? 'SCANNING',
    lines,
    totalPaise: totalOf(lines),
    sourceHealth: fields.sourceHealth ?? 'live',
  });
}

export interface SnapshotFields {
  readonly catalog?: readonly RegisterCatalogItem[];
  readonly heartbeatMs?: number;
  readonly serverTime?: number;
}

export function snapshotOf(basket: Basket, fields: SnapshotFields = {}): EventOf<'Snapshot'> {
  return parseEvent('Snapshot', {
    basket,
    catalog: fields.catalog ?? CATALOG,
    heartbeatMs: fields.heartbeatMs ?? 5000,
    serverTime: fields.serverTime ?? T0,
  });
}

export interface DeltaFields {
  readonly basketId?: string;
  readonly generation?: number;
  readonly fromRevision?: number;
  readonly revision?: number;
  readonly state?: BasketState;
  readonly totalPaise?: number;
}

/**
 * A Delta on top of `basket` that changes `lines`: by default from the basket's revision to the
 * next, with the total the changed basket adds up to.
 */
export function deltaOn(
  basket: Basket,
  lines: readonly Line[],
  fields: DeltaFields = {},
): EventOf<'Delta'> {
  const changed = new Map(lines.map((line) => [line.lineId, line]));
  const held = new Set(basket.lines.map((line) => line.lineId));
  const merged = [
    ...basket.lines.map((line) => changed.get(line.lineId) ?? line),
    ...lines.filter((line) => !held.has(line.lineId)),
  ];
  const fromRevision = fields.fromRevision ?? basket.revision;
  return parseEvent('Delta', {
    basketId: fields.basketId ?? basket.id,
    generation: fields.generation ?? basket.generation,
    fromRevision,
    revision: fields.revision ?? fromRevision + 1,
    lines,
    totalPaise: fields.totalPaise ?? totalOf(merged),
    state: fields.state ?? basket.state,
  });
}

const OPEN_CARD_STATUSES: ReadonlySet<RequestStatus> = new Set(['QUEUED', 'DELIVERED', 'DISCUSS']);

/** A card asking to change instant coffee from two to one. */
export function cardOf(
  requestId: string,
  requestVersion: number,
  fields: { readonly generation?: number; readonly status?: RequestStatus } = {},
): RequestCard {
  const status = fields.status ?? 'QUEUED';
  return RequestCardSchema.parse({
    requestId,
    generation: fields.generation ?? 0,
    requestVersion,
    kind: 'setQuantity',
    itemName: COFFEE.name,
    size: COFFEE.size,
    unitPricePaise: COFFEE.unitPricePaise,
    existingQuantity: 2,
    requestedQuantity: 1,
    offerDiscountPaise: null,
    lineId: 'line-coffee',
    expectedLineVersion: 2,
    status,
    origin: status === 'VERIFIED' ? 'COMMAND' : null,
    expiredReason: status === 'EXPIRED' ? 'timeout' : null,
    failedReason: status === 'FAILED' ? 'registerRejected' : null,
    actions: OPEN_CARD_STATUSES.has(status) ? ['ApplyRequest', 'Discuss', 'Decline'] : [],
  });
}

export function cardEvent(
  card: RequestCard,
  type: 'Card' | 'CardUpdate' = 'Card',
): EventOf<'Card' | 'CardUpdate'> {
  return parseEvent(type, { card });
}

/** The lane's pairing state, with a code while it is issued and a reason when it is void. */
export function pairingStateOf(
  generation: number,
  status: LanePairingStatus,
): EventOf<'PairingState'> {
  const issued = status === 'issued';
  return parseEvent('PairingState', {
    generation,
    status,
    code: issued ? '482915' : null,
    codeExpiresAt: issued ? T0 + 90_000 : null,
    voidReason: status === 'void' ? 'expired' : null,
  });
}

export function pairingOfferOf(generation: number, offerId = 'offer-1'): EventOf<'PairingOffer'> {
  return parseEvent('PairingOffer', { generation, offerId, expiresAt: T0 + 30_000 });
}

export function ackOf(
  actionId: string,
  result: CommandResult = { outcome: 'applied' },
): EventOf<'Ack'> {
  return parseEvent('Ack', { actionId, result });
}

export function sessionWarningOf(expiresAt: number | null): EventOf<'SessionWarning'> {
  return parseEvent('SessionWarning', { expiresAt });
}

export function errorOf(reason: ServerErrorReason): EventOf<'Error'> {
  return parseEvent('Error', { reason });
}

/* The reducer's inputs, as the register client makes them. */

export const CONNECTING: RegisterInput = { type: 'connecting' };
export const LOST: RegisterInput = { type: 'closed', sessionEnded: false };
export const SESSION_ENDED: RegisterInput = { type: 'closed', sessionEnded: true };

/** A server event arriving. */
export function received(event: ServerEvent, receivedAt = T0): RegisterInput {
  return { type: 'event', event, receivedAt };
}

/** The client sending a command with this action ID. */
export function sending(actionId: string, command: CommandDraft): RegisterInput {
  return { type: 'sent', actionId: ActionIdSchema.parse(actionId), command };
}

/** The state after these inputs, one after another. */
export function after(state: RegisterState, ...inputs: readonly RegisterInput[]): RegisterState {
  return inputs.reduce(reduceRegister, state);
}

/** Connected and live on `basket`: a connect, then its first snapshot. */
export function liveOnBasket(basket: Basket): RegisterState {
  return after(INITIAL_REGISTER_STATE, CONNECTING, received(snapshotOf(basket)));
}
