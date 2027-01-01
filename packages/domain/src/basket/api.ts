/**
 * Basket: lines, aggregation, tombstones, the rice offer, totals, revisions and line versions.
 *
 * The basket is the contracts `Basket` record. Every function here is pure: it returns a new,
 * frozen basket and the events that describe the change, and never mutates its input. A refusal
 * leaves lines, revision and total exactly as they were.
 *
 * Rules the implementation keeps:
 * - Money: a line's net is `quantity × unitPricePaise − discountPaise`, never negative; the total
 *   is the sum of the nets. All arithmetic goes through the money module; a result outside the
 *   safe integer range is refused with `amountUnsafe`. No tax or fee is ever added.
 * - Aggregation: a scan adds one to the active line (quantity above zero) with the same SKU and
 *   `STANDARD_VARIANT`, or creates a line with a new ID from `ids.lineId()`, quantity 1, no
 *   discount. A result above 99 is refused with `quantityOutOfRange`.
 * - Addition: `addItem` creates the line of an item that has no active line, with a new ID from
 *   `ids.lineId()`, the quantity given (1 to 99), the catalog's price and no discount. It never
 *   changes a line that is there: an item with an active line is refused with `itemOnBill`,
 *   whatever that line's quantity. An item the catalog does not list is `unknownItem`; a quantity
 *   that is not a whole number from 1 to 99 is `quantityOutOfRange`.
 * - Tombstones: quantity zero keeps the line in `lines` with its ID and drops its discount. A
 *   tombstone is never edited again; scanning or adding the item again creates a new line with a
 *   new ID and no discount.
 * - Quantities are absolute, 0 to 99, never relative. Setting the quantity a line already has is
 *   refused with `noChange`. A quantity that is not a whole number from 0 to 99 (a fraction, NaN,
 *   a negative number, 100 or more) is refused with `quantityOutOfRange`.
 * - The offer: the catalog's fixed line discount applies at most once per line identity, only
 *   while the quantity is positive and the line has no discount, whatever the quantity. It stays
 *   with the line through later quantity changes and goes when the line is removed.
 * - Guards of a line edit, in this order: basket not CLOSED (`basketClosed`); line exists
 *   (`lineNotFound`); line version equals the expected version (`lineChanged`); line not a
 *   tombstone (`lineRemoved`); then the rule of the operation. Guards of an addition, in this
 *   order: basket not CLOSED (`basketClosed`); item in the catalog (`unknownItem`); no active line
 *   of the item (`itemOnBill`); then the quantity.
 * - Versions: a new line starts at version 1; every change to a line adds one to its version.
 * - Revisions: a new basket is revision 0. Every basket-change event takes the next revision, so
 *   revisions strictly increase within a generation and the basket's revision is the revision of
 *   its last event. `loadSample` is one `sampleLoaded` event; a scan, quantity change, offer or
 *   addition is one `lineChanged` event. The event of an addition has the cause `addItem` and no
 *   line before it.
 * - Editing a READY basket first returns it to SCANNING: a `basketStateChanged` event
 *   (READY to SCANNING, reason `edited`) at the next revision, then the `lineChanged` event at the
 *   one after. The review total is the total of a READY basket and is never stored.
 * - `loadSample` is accepted only at revision 0, adds every catalog sample line at version 1 in
 *   fixture order, each with a new ID from `ids.lineId()`, and is refused with `emptySample` when
 *   the catalog has none.
 * - Event drafts carry the basket ID and generation, the revision, the command ID and the full
 *   lines and total the contracts event schemas require; every draft must pass them.
 * - Source health: this module knows nothing of heartbeats. `createBasket` gives every basket
 *   `sourceHealth: 'live'` and no function here changes it, so the module's baskets always say
 *   `live`. Nobody takes the source health from such a basket alone: the events module's `resync`
 *   and the reconcile module's `reconcile` take it as an input from the lane's source-health
 *   state, and count the source as live only when that input and the basket both say `live`.
 */
import type {
  Basket,
  BasketId,
  BasketMode,
  BasketState,
  CommandId,
  Generation,
  LaneLabel,
  Line,
  LineId,
  Quantity,
  Sku,
  Variant,
  Version,
} from '@hear-my-cart/contracts';
import type { Catalog } from '../catalog/api.js';
import type { EventDraft } from '../effects.js';
import type { IdSource, Result } from '../kernel/index.js';
import type { Paise } from '../money/index.js';

/** What a new basket generation needs. `lane` is null exactly when the mode is `solo`. */
export interface BasketInit {
  readonly id: BasketId;
  readonly generation: Generation;
  readonly mode: BasketMode;
  readonly lane: LaneLabel | null;
}

/** The events a basket change can produce: the ones that carry a basket revision. */
export type BasketEventDraft = Extract<
  EventDraft,
  { readonly kind: 'basketStarted' | 'sampleLoaded' | 'lineChanged' | 'basketStateChanged' }
>;

/** A new basket and the events, in order, that produced it from the previous one. */
export interface BasketChange {
  readonly basket: Basket;
  readonly events: readonly BasketEventDraft[];
}

export const BASKET_REFUSALS = [
  'basketClosed',
  'notAtRevisionZero',
  'emptySample',
  'unknownItem',
  'itemOnBill',
  'lineNotFound',
  'lineChanged',
  'lineRemoved',
  'quantityOutOfRange',
  'noChange',
  'offerNotApplicable',
  'notScanning',
  'notReady',
  'amountUnsafe',
] as const;
/** Why a basket operation was refused. */
export type BasketRefusal = (typeof BASKET_REFUSALS)[number];

/** An addition: the item of the store and the quantity its new line is to show. */
export interface AddItemInput {
  readonly sku: Sku;
  readonly variant: Variant;
  /** The absolute quantity of the new line, 1 to 99. */
  readonly quantity: Quantity;
}

/** A quantity change bound to the line version the caller saw. */
export interface SetQuantityInput {
  readonly lineId: LineId;
  readonly expectedLineVersion: Version;
  /** The absolute quantity, 0 to 99. Zero removes the line and leaves a tombstone. */
  readonly absoluteQuantity: Quantity;
}

/** An edit of one line bound to the line version the caller saw. */
export interface LineEditInput {
  readonly lineId: LineId;
  readonly expectedLineVersion: Version;
}

/** Why a basket closes: End from READY, End from SCANNING, or Reset. */
export type CloseReason = 'checkoutCompleted' | 'laneCancelled' | 'laneReset';

/**
 * An empty basket at revision 0, SCANNING, total 0, with its `basketStarted` event. Its
 * `sourceHealth` says `live`, as every basket of this module does whatever the source's state:
 * never read the source health from it alone (see the rules above).
 */
export type CreateBasket = (init: BasketInit) => BasketChange;

/** Adds the catalog's sample lines, each with a new line ID from `ids`. Only at revision 0. */
export type LoadSample = (
  basket: Basket,
  catalog: Catalog,
  commandId: CommandId,
  ids: IdSource,
) => Result<BasketChange, BasketRefusal>;

/** Adds one of an item: aggregates on its active line or creates a line. */
export type ScanItem = (
  basket: Basket,
  catalog: Catalog,
  sku: Sku,
  commandId: CommandId,
  ids: IdSource,
) => Result<BasketChange, BasketRefusal>;

/**
 * Creates the line of an item that has no active line, with the quantity given and a new line ID
 * from `ids`. Refused with `itemOnBill` when the item has an active line: it never adds to one.
 */
export type AddItem = (
  basket: Basket,
  catalog: Catalog,
  input: AddItemInput,
  commandId: CommandId,
  ids: IdSource,
) => Result<BasketChange, BasketRefusal>;

/** Sets a line's absolute quantity. */
export type SetLineQuantity = (
  basket: Basket,
  input: SetQuantityInput,
  commandId: CommandId,
) => Result<BasketChange, BasketRefusal>;

/** Applies the catalog offer of the line's item. Refused with `offerNotApplicable` when not eligible. */
export type ApplyLineOffer = (
  basket: Basket,
  catalog: Catalog,
  input: LineEditInput,
  commandId: CommandId,
) => Result<BasketChange, BasketRefusal>;

/** SCANNING to READY (`notScanning` otherwise; `basketClosed` when CLOSED). Lane policy is not here. */
export type MarkReady = (basket: Basket) => Result<BasketChange, BasketRefusal>;

/**
 * Closes the basket: `checkoutCompleted` only from READY (`notReady`), `laneCancelled` only from
 * SCANNING (`notScanning`), `laneReset` from either; a CLOSED basket is `basketClosed`.
 */
export type CloseBasket = (
  basket: Basket,
  reason: CloseReason,
) => Result<BasketChange, BasketRefusal>;

/** What a would-be total reads of a line. A `Line` of a basket is one. */
export type WouldBeLine = Pick<Line, 'lineId' | 'quantity' | 'unitPricePaise' | 'discountPaise'>;

/** The bill a would-be total starts from. It is only read, and a `Basket` is one. */
export interface WouldBeBasket {
  readonly state: BasketState;
  readonly lines: readonly WouldBeLine[];
}

/**
 * A change that is only thought of. Nothing is written, so it carries no line version.
 * - `setQuantity`: as `setLineQuantity`. The discount stays, and quantity zero drops it.
 * - `applyOffer`: as `applyLineOffer`, with the amount of the offer of the line's item.
 * - `addItem`: as that many scans of an item that has no active line: a new line, no discount. More
 *   of an item that has one is a `setQuantity` of its line.
 */
export type WouldBeChange =
  | { readonly kind: 'setQuantity'; readonly lineId: LineId; readonly absoluteQuantity: Quantity }
  | { readonly kind: 'applyOffer'; readonly lineId: LineId; readonly offerPaise: number }
  | { readonly kind: 'addItem'; readonly unitPricePaise: number; readonly quantity: Quantity };

/** Why there is no would-be total: the refusals of the operations that a change stands for. */
export type WouldBeRefusal = Extract<
  BasketRefusal,
  | 'basketClosed'
  | 'lineNotFound'
  | 'lineRemoved'
  | 'quantityOutOfRange'
  | 'noChange'
  | 'offerNotApplicable'
  | 'amountUnsafe'
>;

/**
 * The total the bill would have after these changes, made in this order on a copy. The first change
 * that its operation would refuse refuses the whole, for the same reason; so does any value that is
 * no valid amount. With no change it is the total of the lines as they stand.
 */
export type WouldBeTotal = (
  basket: WouldBeBasket,
  changes: readonly WouldBeChange[],
) => Result<Paise, WouldBeRefusal>;

/** The line with this ID, tombstone or not, or null. */
export type FindLine = (basket: Basket, lineId: LineId) => Line | null;

/** The active line (quantity above zero) for an item, or null. */
export type ActiveLineFor = (basket: Basket, sku: Sku, variant?: Variant) => Line | null;

/** True when the basket's state accepts edits: SCANNING or READY. */
export type IsEditable = (state: BasketState) => boolean;
