/**
 * Guarded register commands: every write to a basket, each with an immutable command ID.
 *
 * Rules the implementation keeps:
 * - Exactly four commands write to a basket: `LoadSample`, `Scan`, `SetQuantity` and
 *   `ApplyRiceOffer`. Approving a request card is the requests module's `approve`, which emits one
 *   of these bound to the request; there is no other write path.
 * - `applyCommand` is pure and atomic: it checks every guard against the basket it is given and
 *   either returns the changed basket or refuses with a typed reason and changes nothing. The
 *   executor runs it inside the basket's serial queue, so guard and write see the same state.
 * - Guards: the command's basket ID and generation must be the basket's (`staleGeneration`); then
 *   the basket module's guards in its order. A quantity is always absolute; nothing subtracts a
 *   relative amount.
 * - A command bound to a request carries the request ID, the line ID, the line version it expects
 *   and its absolute target: the quantity for `SetQuantity` (zero for a removal); `ApplyRiceOffer`
 *   names no amount, because the offer comes from the catalog. It does not carry the request
 *   version. The approval step checks that version: the requests module refuses an approval at any
 *   other version with `staleVersion` before `approve` emits the command. Under the executor
 *   contract, approval is a task of the basket generation's serial queue and the write it emits
 *   runs as a later task of the same queue, so the version is checked in that queue before the
 *   write. A register that rechecks the request inside the write, as the `ApplyRequest` guard of
 *   docs/TRD.md section 6.2 asks, must read the request version from the request book.
 * - A command never names a price, a discount amount or a line total: prices come from the
 *   catalog and the offer amount from its offer.
 * - Effects: one `publish` per event of the change, in order, and when the change returned a
 *   READY basket to SCANNING, an `announce` of `reviewWithdrawn` to the basket's call.
 * - `classifyRejection` is the only mapping from a rejection to what it means for an approved
 *   request: `lineChanged` (the bound line changed: STALE, or VERIFIED with origin MANUAL when the
 *   line already meets the request) or the `FailedReason` to record. `lineChanged` and
 *   `lineRemoved` mean the line changed; `staleGeneration` and `basketClosed` give `basketClosed`;
 *   `quantityOutOfRange` and `offerNotApplicable` keep their names; anything else is
 *   `registerRejected`.
 */
import type {
  Basket,
  BasketId,
  CommandId,
  FailedReason,
  Generation,
  LineId,
  Quantity,
  RequestId,
  Sku,
  Version,
} from '@hear-my-cart/contracts';
import type { BasketRefusal } from '../basket/api.js';
import type { Catalog } from '../catalog/api.js';
import type { DomainContext, Effect } from '../effects.js';
import type { Result } from '../kernel/index.js';

/** Fields every register command carries. */
export interface CommandScope {
  /** Immutable: a repeat of the same ID applies nothing and returns the first result. */
  readonly commandId: CommandId;
  readonly basketId: BasketId;
  readonly generation: Generation;
  /** The request this write carries out, or null for a cashier's direct register action. */
  readonly requestId: RequestId | null;
}

export interface LoadSampleCommand extends CommandScope {
  readonly type: 'LoadSample';
}

export interface ScanCommand extends CommandScope {
  readonly type: 'Scan';
  readonly sku: Sku;
}

export interface SetQuantityCommand extends CommandScope {
  readonly type: 'SetQuantity';
  readonly lineId: LineId;
  readonly expectedLineVersion: Version;
  /** Absolute, 0 to 99. Zero removes the line. */
  readonly absoluteQuantity: Quantity;
}

export interface ApplyRiceOfferCommand extends CommandScope {
  readonly type: 'ApplyRiceOffer';
  readonly lineId: LineId;
  readonly expectedLineVersion: Version;
}

export type RegisterCommand =
  LoadSampleCommand | ScanCommand | SetQuantityCommand | ApplyRiceOfferCommand;

export type RegisterCommandType = RegisterCommand['type'];

/** Why a command was refused. The basket module's reasons, less the state-change ones. */
export type CommandRejection =
  'staleGeneration' | Exclude<BasketRefusal, 'notScanning' | 'notReady'>;

/**
 * Every `CommandRejection`, in guard order: `staleGeneration`, then the basket module's reasons in
 * the order of `BASKET_REFUSALS`. For checking a rejection read from outside, such as a port result.
 */
export const COMMAND_REJECTIONS = [
  'staleGeneration',
  'basketClosed',
  'notAtRevisionZero',
  'emptySample',
  'unknownItem',
  'lineNotFound',
  'lineChanged',
  'lineRemoved',
  'quantityOutOfRange',
  'noChange',
  'offerNotApplicable',
  'amountUnsafe',
] as const satisfies readonly CommandRejection[];

/** An applied command: the new basket and the effects to perform. */
export interface CommandApplied {
  readonly basket: Basket;
  readonly effects: readonly Effect[];
}

/** What a rejection means for an approved request: the line changed, or the write failed. */
export type RejectionClass = 'lineChanged' | FailedReason;

/**
 * Checks the guards and applies one command, atomically. `ctx.ids` mints line IDs for scans and
 * for the sample lines.
 */
export type ApplyCommand = (
  basket: Basket,
  command: RegisterCommand,
  catalog: Catalog,
  ctx: DomainContext,
) => Result<CommandApplied, CommandRejection>;

export type ClassifyRejection = (rejection: CommandRejection) => RejectionClass;
