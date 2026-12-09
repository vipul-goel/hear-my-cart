import { MAX_QUANTITY, MIN_QUANTITY } from '@hear-my-cart/contracts';
import type { Line } from '@hear-my-cart/contracts';
import type { FormEvent } from 'react';

import type { Panel, PanelProps } from '../../state/view.js';
import { lineItemName, lineLabel } from '../catalog/items.js';
import '../controls/register-controls.css';
import { formatRupees } from '../total/money.js';
import './basket.css';
import { parseQuantity, removeLineCommand, setQuantityCommand, shownLines } from './lines.js';

/** The name of the quantity field in each line's form. */
const QUANTITY_FIELD = 'quantity';

/** The text typed in a line form's quantity field, or an empty string. */
function typedQuantity(form: HTMLFormElement): string {
  const field = form.elements.namedItem(QUANTITY_FIELD);
  return field !== null && 'value' in field && typeof field.value === 'string' ? field.value : '';
}

interface LineRowProps extends PanelProps {
  readonly line: Line;
}

/**
 * One basket line. Its quantity form sets an absolute quantity; the browser checks that the typed
 * value is a whole number from 0 to 99 before the form is sent.
 */
function LineRow({ view, actions, line }: LineRowProps) {
  const label = lineLabel(view.catalog, line);
  const removal = removeLineCommand(view, line.lineId);
  const off = removal === null;

  const setQuantity = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const quantity = parseQuantity(typedQuantity(event.currentTarget));
    const command = quantity === null ? null : setQuantityCommand(view, line.lineId, quantity);
    if (command !== null) actions.send(command);
  };

  return (
    <tr>
      <th scope="row">{lineItemName(view.catalog, line)}</th>
      <td data-label="Size">{line.size}</td>
      <td data-label="Unit price" className="amount">
        {formatRupees(line.unitPricePaise)}
      </td>
      <td data-label="Quantity">
        <span className="line-quantity">{line.quantity}</span>
        <form className="quantity-form" onSubmit={setQuantity}>
          <label className="quantity-field">
            <span>
              New quantity<span className="visually-hidden"> of {label}</span>
            </span>
            <input
              className="register-input"
              type="number"
              name={QUANTITY_FIELD}
              min={MIN_QUANTITY}
              max={MAX_QUANTITY}
              step={1}
              inputMode="numeric"
              required
              defaultValue={line.quantity}
              disabled={off}
            />
          </label>
          <button type="submit" className="register-button" disabled={off}>
            Set quantity<span className="visually-hidden"> of {label}</span>
          </button>
          <button
            type="button"
            className="register-button"
            disabled={off}
            onClick={() => {
              if (removal !== null) actions.send(removal);
            }}
          >
            Remove<span className="visually-hidden"> {label}</span>
          </button>
        </form>
      </td>
      <td data-label="Discount" className="amount">
        {line.discountPaise > 0 ? formatRupees(line.discountPaise) : 'None'}
      </td>
      <td data-label="Line amount" className="amount">
        {formatRupees(line.extendedNetPaise)}
      </td>
    </tr>
  );
}

/**
 * The itemised basket: a table of the lines with a positive quantity, each with a field and
 * buttons to set its quantity or remove it. Item names come from the catalog by SKU and variant.
 * While the lane is not live the last basket stays visible with every control off; a CLOSED basket
 * takes no quantity change.
 */
export const BasketPanel: Panel = ({ view, actions }) => {
  const { basket } = view;
  if (basket === null) {
    return <p>No basket yet. It arrives when the lane connects.</p>;
  }
  const lines = shownLines(basket);
  if (lines.length === 0) {
    return <p>The basket is empty.</p>;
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
          <LineRow key={line.lineId} view={view} actions={actions} line={line} />
        ))}
      </tbody>
    </table>
  );
};
