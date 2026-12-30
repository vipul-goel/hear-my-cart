import { MAX_QUANTITY, MIN_QUANTITY } from '@hear-my-cart/contracts';
import type { ActionId, Line } from '@hear-my-cart/contracts';
import type { ChangeEvent, FormEvent } from 'react';

import type { PanelProps } from '../../state/view.js';
import { lineItemName, lineLabel } from '../catalog/items.js';
import '../controls/register-controls.css';
import { formatRupees } from '../total/money.js';
import { askOfLine, askText, isLineVerified } from './asks.js';
import './basket.css';
import {
  parseQuantity,
  removeLineCommand,
  setQuantityCommand,
  shownLines,
  type SetQuantityDraft,
} from './lines.js';

/** The name of the quantity field in each line's form. */
const QUANTITY_FIELD = 'quantity';

/** The text typed in a line form's quantity field, or an empty string. */
function typedQuantity(form: HTMLFormElement): string {
  const field = form.elements.namedItem(QUANTITY_FIELD);
  return field !== null && 'value' in field && typeof field.value === 'string' ? field.value : '';
}

/** What the quantity fields show, and what is told of them. */
export interface QuantityFields {
  /** The text of the line's field. */
  textOf(line: Line): string;
  /** The cashier typed in the line's field, which now holds `text`. */
  typed(line: Line, text: string): void;
  /** The line's form sent a quantity or a removal. */
  sent(line: Line, actionId: ActionId): void;
}

export interface BasketPanelProps extends PanelProps {
  /** Left out, each field starts at its line's quantity and the browser alone keeps its text. */
  readonly fields?: QuantityFields;
}

interface LineRowProps extends BasketPanelProps {
  readonly line: Line;
}

/**
 * One basket line. Its quantity form sets an absolute quantity; the browser checks that the typed
 * value is a whole number from 0 to 99 before the form is sent.
 *
 * A line that an open request is about is marked, and what the shopper asks stands under the item's
 * name. A screen reader repeats a row's header with its cells, so the header's name stays the item's
 * alone: the words under it are for the eye, and the same words follow the size, the first cell read
 * after the item. There they stand in brackets, because the browser puts a space between the two and
 * a full stop would stand alone. They are not announced; the request card is.
 */
function LineRow({ view, actions, line, fields }: LineRowProps) {
  const label = lineLabel(view.catalog, line);
  const removal = removeLineCommand(view, line.lineId);
  const off = removal === null;
  const card = askOfLine(view, line.lineId);
  const ask = card === null ? null : askText(card);
  const settled = isLineVerified(view, line.lineId);

  const send = (command: SetQuantityDraft | null) => {
    const actionId = command === null ? null : actions.send(command);
    if (actionId !== null) fields?.sent(line, actionId);
  };
  const fieldText =
    fields === undefined
      ? { defaultValue: line.quantity }
      : {
          value: fields.textOf(line),
          onChange: (event: ChangeEvent<HTMLInputElement>) =>
            fields.typed(line, event.currentTarget.value),
        };
  const setQuantity = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const quantity = parseQuantity(typedQuantity(event.currentTarget));
    send(quantity === null ? null : setQuantityCommand(view, line.lineId, quantity));
  };

  return (
    <tr className={ask !== null ? 'line-asked' : settled ? 'line-settled' : undefined}>
      <th scope="row">
        {lineItemName(view.catalog, line)}
        {ask !== null && (
          <span className="line-ask" aria-hidden="true">
            {ask}
          </span>
        )}
      </th>
      <td data-label="Size">
        {line.size}
        {ask !== null && <span className="visually-hidden"> ({ask})</span>}
      </td>
      <td data-label="Unit price" className="amount">
        {formatRupees(line.unitPricePaise)}
      </td>
      <td data-label="Quantity">
        <div className="quantity-cell">
          <span className="line-quantity">{line.quantity}</span>
          <form className="quantity-form" onSubmit={setQuantity}>
            <label className="quantity-field">
              <span className="visually-hidden">New quantity of {label}</span>
              <input
                className="register-input"
                type="number"
                name={QUANTITY_FIELD}
                min={MIN_QUANTITY}
                max={MAX_QUANTITY}
                step={1}
                inputMode="numeric"
                required
                {...fieldText}
                disabled={off}
              />
            </label>
            <button type="submit" className="register-button register-link" disabled={off}>
              Set quantity<span className="visually-hidden"> of {label}</span>
            </button>
            <button
              type="button"
              className="register-button register-link"
              disabled={off}
              onClick={() => send(removal)}
            >
              Remove<span className="visually-hidden"> {label}</span>
            </button>
          </form>
        </div>
      </td>
      <td data-label="Discount" className="amount">
        {line.discountPaise > 0 ? formatRupees(line.discountPaise) : 'None'}
      </td>
      <td data-label="Line amount" className="amount line-amount">
        {formatRupees(line.extendedNetPaise)}
      </td>
    </tr>
  );
}

/**
 * The itemised basket: a table of the lines with a positive quantity, each with a field and
 * buttons to set its quantity or remove it. Item names come from the catalog by SKU and variant.
 * While the lane is not live the last basket stays visible with every control off; a CLOSED basket
 * takes no quantity change. `LiveBasketPanel` is this panel with what the cashier types kept.
 */
export const BasketPanel = ({ view, actions, fields }: BasketPanelProps) => {
  const { basket } = view;
  if (basket === null) {
    return <p className="register-note">No basket yet. It arrives when the lane connects.</p>;
  }
  const lines = shownLines(basket);
  if (lines.length === 0) {
    return <p className="register-note">The basket is empty.</p>;
  }
  return (
    <table className="basket-table">
      <caption>Items in the basket</caption>
      <thead>
        <tr>
          <th scope="col">Item</th>
          <th scope="col">Size</th>
          <th scope="col">Unit price</th>
          <th scope="col">Quantity</th>
          <th scope="col">Discount</th>
          <th scope="col">Line amount</th>
        </tr>
      </thead>
      <tbody>
        {lines.map((line) => (
          <LineRow key={line.lineId} view={view} actions={actions} line={line} fields={fields} />
        ))}
      </tbody>
    </table>
  );
};
