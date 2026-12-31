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
import type { WouldBeChange, WouldBeLine, WouldBeRefusal, WouldBeTotal } from './api.js';
import { isEditable } from './basket.js';

/*
 * What the total would be after a change that nobody has made. The operations of `basket.ts` return
 * a new basket with its events, and need a line version, a command ID and new identifiers: too much
 * for a question. The rules here are theirs, and `would-be.test.ts` holds the two together over
 * generated baskets. Nothing is written, and the basket given is not changed.
 */

/** A line of the copy. One that is only thought of has no ID, so no later change can name it. */
type CopiedLine = Omit<WouldBeLine, 'lineId'> & { readonly lineId: WouldBeLine['lineId'] | null };

/** The net of a line: nothing is rounded, and it is never negative. */
function netOf(line: CopiedLine): Result<Paise, 'amountUnsafe'> {
  const unitPrice = toPaise(line.unitPricePaise);
  const discount = toPaise(line.discountPaise);
  if (!unitPrice.ok || !discount.ok) return err('amountUnsafe');
  const gross = multiplyPaise(unitPrice.value, line.quantity);
  if (!gross.ok) return err('amountUnsafe');
  const net = subtractPaise(gross.value, discount.value);
  return net.ok ? net : err('amountUnsafe');
}

function totalOf(lines: readonly CopiedLine[]): Result<Paise, 'amountUnsafe'> {
  const nets: Paise[] = [];
  for (const line of lines) {
    const net = netOf(line);
    if (!net.ok) return net;
    nets.push(net.value);
  }
  const total = sumPaise(nets);
  return total.ok ? total : err('amountUnsafe');
}

/** A line after a change of it. */
function changedLine(
  line: CopiedLine,
  change: Exclude<WouldBeChange, { readonly kind: 'addItem' }>,
): Result<CopiedLine, WouldBeRefusal> {
  if (line.quantity === 0) return err('lineRemoved');
  if (change.kind === 'applyOffer') {
    const { offerPaise } = change;
    return line.discountPaise !== 0 || offerPaise > line.unitPricePaise
      ? err('offerNotApplicable')
      : ok({ ...line, discountPaise: offerPaise });
  }
  const quantity = toQuantity(change.absoluteQuantity);
  if (!quantity.ok) return err('quantityOutOfRange');
  if (quantity.value === line.quantity) return err('noChange');
  const discountPaise = quantity.value === 0 ? ZERO_PAISE : line.discountPaise;
  return ok({ ...line, quantity: quantity.value, discountPaise });
}

/** The lines after one change. */
function changedLines(
  lines: readonly CopiedLine[],
  change: WouldBeChange,
): Result<readonly CopiedLine[], WouldBeRefusal> {
  if (change.kind === 'addItem') {
    const quantity = toQuantity(change.quantity);
    if (!quantity.ok) return err('quantityOutOfRange');
    if (quantity.value === 0) return err('noChange');
    const { unitPricePaise } = change;
    const added = { lineId: null, unitPricePaise, discountPaise: ZERO_PAISE };
    return ok([...lines, { ...added, quantity: quantity.value }]);
  }
  const target = lines.find(({ lineId }) => lineId === change.lineId);
  if (target === undefined) return err('lineNotFound');
  const after = changedLine(target, change);
  if (!after.ok) return after;
  return ok(lines.map((line) => (line === target ? after.value : line)));
}

export const wouldBeTotal: WouldBeTotal = (basket, changes) => {
  let lines: readonly CopiedLine[] = basket.lines;
  let total = totalOf(lines);
  if (changes.length > 0 && !isEditable(basket.state)) return err('basketClosed');
  for (const change of changes) {
    const after = changedLines(lines, change);
    if (!after.ok) return after;
    lines = after.value;
    total = totalOf(lines);
    if (!total.ok) return total;
  }
  return total;
};
