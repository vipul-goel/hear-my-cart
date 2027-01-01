import {
  BasketSchema,
  type Basket,
  type BasketState,
  type BasketStateChangeReason,
  type CommandId,
  type Line,
  type LineChangeCause,
} from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '../catalog/api.js';
import { err, ok, type Result } from '../kernel/index.js';
import {
  ZERO_PAISE,
  multiplyPaise,
  subtractPaise,
  sumPaise,
  toPaise,
  toQuantity,
  type Paise,
} from '../money/index.js';
import type {
  ActiveLineFor,
  AddItem,
  ApplyLineOffer,
  BasketChange,
  BasketEventDraft,
  BasketRefusal,
  CloseBasket,
  CloseReason,
  CreateBasket,
  FindLine,
  IsEditable,
  LineEditInput,
  LoadSample,
  MarkReady,
  ScanItem,
  SetLineQuantity,
} from './api.js';

/*
 * Lookups
 */

export const isEditable: IsEditable = (state) => state === 'SCANNING' || state === 'READY';

export const findLine: FindLine = (basket, lineId) =>
  basket.lines.find((line) => line.lineId === lineId) ?? null;

export const activeLineFor: ActiveLineFor = (basket, sku, variant = STANDARD_VARIANT) =>
  basket.lines.find((line) => line.sku === sku && line.variant === variant && line.quantity > 0) ??
  null;

/*
 * Lines and amounts
 */

/** Everything a line holds except its net, which is always computed. */
type LineFields = Omit<Line, 'extendedNetPaise'>;

/**
 * A frozen line whose net is `quantity × unitPricePaise − discountPaise`, computed by the money
 * module. The quantity has already been checked. Any amount that is not whole paise within the
 * safe integer range, a net below zero included, is `amountUnsafe`; nothing is rounded.
 */
function buildLine(fields: LineFields): Result<Line, 'amountUnsafe'> {
  const unitPrice = toPaise(fields.unitPricePaise);
  const discount = toPaise(fields.discountPaise);
  if (!unitPrice.ok || !discount.ok) return err('amountUnsafe');
  const gross = multiplyPaise(unitPrice.value, fields.quantity);
  if (!gross.ok) return err('amountUnsafe');
  const net = subtractPaise(gross.value, discount.value);
  if (!net.ok) return err('amountUnsafe');
  const line: Line = {
    lineId: fields.lineId,
    sku: fields.sku,
    variant: fields.variant,
    version: fields.version,
    size: fields.size,
    quantity: fields.quantity,
    unitPricePaise: unitPrice.value,
    discountPaise: discount.value,
    extendedNetPaise: net.value,
  };
  return ok(Object.freeze(line));
}

/**
 * A line as a frozen record with exactly the contract's fields. Lines of a basket this module
 * returned are frozen already and are shared as they are; any other line is copied, so a caller's
 * object is never frozen or changed.
 */
function frozenLine(line: Line): Line {
  if (Object.isFrozen(line)) return line;
  const copy: Line = {
    lineId: line.lineId,
    sku: line.sku,
    variant: line.variant,
    version: line.version,
    size: line.size,
    quantity: line.quantity,
    unitPricePaise: line.unitPricePaise,
    discountPaise: line.discountPaise,
    extendedNetPaise: line.extendedNetPaise,
  };
  return Object.freeze(copy);
}

/** The register total: the sum of the line nets, by the money module. */
function totalOf(lines: readonly Line[]): Result<Paise, 'amountUnsafe'> {
  const nets: Paise[] = [];
  for (const line of lines) {
    const net = toPaise(line.extendedNetPaise);
    if (!net.ok) return err('amountUnsafe');
    nets.push(net.value);
  }
  const total = sumPaise(nets);
  return total.ok ? total : err('amountUnsafe');
}

/** The lines with the line of the same ID replaced by `after`. */
function replaced(lines: readonly Line[], after: Line): Line[] {
  return lines.map((line) => (line.lineId === after.lineId ? after : line));
}

/*
 * Baskets and events
 */

/**
 * Freezes a basket and its lines after checking it against the contracts schema. A basket the
 * schema rejects can only come from a broken input, such as an identifier source that repeats a
 * line ID, a catalog that contradicts itself or an invalid init. That is a programming mistake,
 * so it is thrown rather than returned as a basket nobody could trust.
 */
function sealed(basket: Basket): Basket {
  const lines = basket.lines.map(frozenLine);
  Object.freeze(lines);
  const next: Basket = {
    id: basket.id,
    generation: basket.generation,
    mode: basket.mode,
    lane: basket.lane,
    revision: basket.revision,
    state: basket.state,
    lines,
    totalPaise: basket.totalPaise,
    sourceHealth: basket.sourceHealth,
  };
  const checked = BasketSchema.safeParse(next);
  if (!checked.success) {
    const problems = checked.error.issues.map(
      (issue) => `${issue.path.map(String).join('.')}: ${issue.message}`,
    );
    throw new Error(`A basket change would break the basket record: ${problems.join('; ')}.`);
  }
  return Object.freeze(next);
}

/** Freezes the events of a change, and the change itself. Every payload part is already frozen. */
function changeOf(basket: Basket, events: readonly BasketEventDraft[]): BasketChange {
  for (const event of events) {
    Object.freeze(event.payload);
    Object.freeze(event);
  }
  const change: BasketChange = { basket, events: Object.freeze([...events]) };
  return Object.freeze(change);
}

function stateChanged(
  basket: Basket,
  revision: number,
  from: BasketState,
  to: BasketState,
  reason: BasketStateChangeReason,
): BasketEventDraft {
  return {
    basketId: basket.id,
    generation: basket.generation,
    revision,
    kind: 'basketStateChanged',
    payload: { from, to, reason },
  };
}

/** What an edit did: loaded the sample, or changed one line. */
type Edit =
  | { readonly kind: 'sampleLoaded' }
  | {
      readonly kind: 'lineChanged';
      readonly cause: LineChangeCause;
      /** Null only when the edit created the line: a scan, or an addition. */
      readonly before: Line | null;
      readonly after: Line;
    };

/**
 * Commits an edit: the basket with the new lines and their total, and the edit's event at the
 * next revision. A READY basket first returns to SCANNING: a `basketStateChanged` event (READY to
 * SCANNING, reason `edited`) takes the next revision and the edit's event the one after.
 */
function commitEdit(
  basket: Basket,
  lines: readonly Line[],
  edit: Edit,
  commandId: CommandId,
): Result<BasketChange, BasketRefusal> {
  const total = totalOf(lines);
  if (!total.ok) return total;

  const events: BasketEventDraft[] = [];
  let revision = basket.revision;
  if (basket.state === 'READY') {
    revision += 1;
    events.push(stateChanged(basket, revision, 'READY', 'SCANNING', 'edited'));
  }
  revision += 1;

  const next = sealed({
    ...basket,
    revision,
    state: 'SCANNING',
    lines: [...lines],
    totalPaise: total.value,
  });
  const scope = { basketId: next.id, generation: next.generation, revision };
  if (edit.kind === 'sampleLoaded') {
    events.push({
      ...scope,
      kind: 'sampleLoaded',
      payload: { commandId, lines: next.lines, totalPaise: next.totalPaise },
    });
  } else {
    events.push({
      ...scope,
      kind: 'lineChanged',
      payload: {
        commandId,
        cause: edit.cause,
        before: edit.before === null ? null : frozenLine(edit.before),
        after: edit.after,
        totalPaise: next.totalPaise,
      },
    });
  }
  return ok(changeOf(next, events));
}

/** Moves the basket to another state at the next revision. Lines and total stay as they are. */
function commitState(
  basket: Basket,
  to: BasketState,
  reason: BasketStateChangeReason,
): BasketChange {
  const revision = basket.revision + 1;
  const next = sealed({ ...basket, revision, state: to });
  return changeOf(next, [stateChanged(next, revision, basket.state, to, reason)]);
}

/** The guards every line edit shares, in order. Returns the line the edit targets. */
function editableLine(basket: Basket, input: LineEditInput): Result<Line, BasketRefusal> {
  if (!isEditable(basket.state)) return err('basketClosed');
  const line = findLine(basket, input.lineId);
  if (line === null) return err('lineNotFound');
  if (line.version !== input.expectedLineVersion) return err('lineChanged');
  if (line.quantity === 0) return err('lineRemoved');
  return ok(line);
}

/** Why a close is refused from an open state, or null when the reason allows it. */
function closeRefusal(state: BasketState, reason: CloseReason): BasketRefusal | null {
  switch (reason) {
    case 'checkoutCompleted':
      return state === 'READY' ? null : 'notReady';
    case 'laneCancelled':
      return state === 'SCANNING' ? null : 'notScanning';
    case 'laneReset':
      return null;
    default:
      throw new Error('A basket closes only for a checkout, a cancellation or a reset.');
  }
}

/*
 * Operations
 */

export const createBasket: CreateBasket = (init) => {
  const basket = sealed({
    id: init.id,
    generation: init.generation,
    mode: init.mode,
    lane: init.lane,
    revision: 0,
    state: 'SCANNING',
    lines: [],
    totalPaise: ZERO_PAISE,
    sourceHealth: 'live',
  });
  return changeOf(basket, [
    {
      basketId: basket.id,
      generation: basket.generation,
      revision: 0,
      kind: 'basketStarted',
      payload: { mode: basket.mode, lane: basket.lane },
    },
  ]);
};

export const loadSample: LoadSample = (basket, catalog, commandId, ids) => {
  if (!isEditable(basket.state)) return err('basketClosed');
  if (basket.revision !== 0) return err('notAtRevisionZero');
  if (catalog.sampleLines.length === 0) return err('emptySample');

  const added: Line[] = [];
  for (const sample of catalog.sampleLines) {
    const item = catalog.item(sample.sku, sample.variant);
    if (item === null) return err('unknownItem');
    const quantity = toQuantity(sample.quantity);
    if (!quantity.ok || quantity.value === 0) return err('quantityOutOfRange');
    const line = buildLine({
      lineId: ids.lineId(),
      sku: item.sku,
      variant: item.variant,
      version: 1,
      size: item.size,
      quantity: quantity.value,
      unitPricePaise: item.unitPricePaise,
      discountPaise: ZERO_PAISE,
    });
    if (!line.ok) return line;
    added.push(line.value);
  }
  return commitEdit(basket, [...basket.lines, ...added], { kind: 'sampleLoaded' }, commandId);
};

export const scanItem: ScanItem = (basket, catalog, sku, commandId, ids) => {
  if (!isEditable(basket.state)) return err('basketClosed');
  const item = catalog.item(sku, STANDARD_VARIANT);
  if (item === null) return err('unknownItem');

  const active = activeLineFor(basket, item.sku, item.variant);
  if (active !== null) {
    const quantity = toQuantity(active.quantity + 1);
    if (!quantity.ok) return err('quantityOutOfRange');
    const after = buildLine({ ...active, version: active.version + 1, quantity: quantity.value });
    if (!after.ok) return after;
    return commitEdit(
      basket,
      replaced(basket.lines, after.value),
      { kind: 'lineChanged', cause: 'scan', before: active, after: after.value },
      commandId,
    );
  }

  // No active line: a new line, even when a removed line of the same item is still kept.
  const created = buildLine({
    lineId: ids.lineId(),
    sku: item.sku,
    variant: item.variant,
    version: 1,
    size: item.size,
    quantity: 1,
    unitPricePaise: item.unitPricePaise,
    discountPaise: ZERO_PAISE,
  });
  if (!created.ok) return created;
  return commitEdit(
    basket,
    [...basket.lines, created.value],
    { kind: 'lineChanged', cause: 'scan', before: null, after: created.value },
    commandId,
  );
};

export const addItem: AddItem = (basket, catalog, input, commandId, ids) => {
  if (!isEditable(basket.state)) return err('basketClosed');
  const item = catalog.item(input.sku, input.variant);
  if (item === null) return err('unknownItem');
  // The guard of an addition: it creates a line and never adds to one that is there.
  if (activeLineFor(basket, item.sku, item.variant) !== null) return err('itemOnBill');
  const quantity = toQuantity(input.quantity);
  if (!quantity.ok || quantity.value === 0) return err('quantityOutOfRange');

  // A new line, even when a removed line of the same item is still kept.
  const created = buildLine({
    lineId: ids.lineId(),
    sku: item.sku,
    variant: item.variant,
    version: 1,
    size: item.size,
    quantity: quantity.value,
    unitPricePaise: item.unitPricePaise,
    discountPaise: ZERO_PAISE,
  });
  if (!created.ok) return created;
  return commitEdit(
    basket,
    [...basket.lines, created.value],
    { kind: 'lineChanged', cause: 'addItem', before: null, after: created.value },
    commandId,
  );
};

export const setLineQuantity: SetLineQuantity = (basket, input, commandId) => {
  const target = editableLine(basket, input);
  if (!target.ok) return target;
  const line = target.value;

  const quantity = toQuantity(input.absoluteQuantity);
  if (!quantity.ok) return err('quantityOutOfRange');
  if (quantity.value === line.quantity) return err('noChange');

  const after = buildLine({
    ...line,
    version: line.version + 1,
    quantity: quantity.value,
    // Zero removes the line: it stays as a tombstone with its ID, and its discount goes with it.
    discountPaise: quantity.value === 0 ? ZERO_PAISE : line.discountPaise,
  });
  if (!after.ok) return after;
  return commitEdit(
    basket,
    replaced(basket.lines, after.value),
    { kind: 'lineChanged', cause: 'setQuantity', before: line, after: after.value },
    commandId,
  );
};

export const applyLineOffer: ApplyLineOffer = (basket, catalog, input, commandId) => {
  const target = editableLine(basket, input);
  if (!target.ok) return target;
  const line = target.value;

  // At most once per line identity: a line with a discount gets no other, and only a removal
  // takes a discount away. An offer above the unit price could make a later net negative, so it
  // never applies.
  const offer = catalog.offerFor(line.sku, line.variant);
  if (offer === null || line.discountPaise !== 0 || offer.discountPaise > line.unitPricePaise) {
    return err('offerNotApplicable');
  }

  const after = buildLine({
    ...line,
    version: line.version + 1,
    discountPaise: offer.discountPaise,
  });
  if (!after.ok) return after;
  return commitEdit(
    basket,
    replaced(basket.lines, after.value),
    { kind: 'lineChanged', cause: 'riceOffer', before: line, after: after.value },
    commandId,
  );
};

export const markReady: MarkReady = (basket) => {
  if (!isEditable(basket.state)) return err('basketClosed');
  if (basket.state !== 'SCANNING') return err('notScanning');
  return ok(commitState(basket, 'READY', 'ready'));
};

export const closeBasket: CloseBasket = (basket, reason) => {
  if (!isEditable(basket.state)) return err('basketClosed');
  const refusal = closeRefusal(basket.state, reason);
  if (refusal !== null) return err(refusal);
  return ok(commitState(basket, 'CLOSED', reason));
};
