import type { Panel } from '../../state/view.js';
import '../controls/register-controls.css';
import { formatRupees } from '../total/money.js';
import './catalog.css';
import { itemLabel } from './items.js';
import { scanCommand } from './scan.js';

/**
 * The catalog: one Scan button per item, named with the item and its size and showing its unit
 * price. Scanning is off unless the lane is live, and on a CLOSED basket.
 */
export const CatalogPanel: Panel = ({ view, actions }) => {
  if (view.catalog.length === 0) {
    return <p>No catalog yet. It arrives when the lane connects.</p>;
  }
  return (
    <ul className="scan-list">
      {view.catalog.map((item) => {
        const command = scanCommand(view, item);
        return (
          <li key={`${item.sku} ${item.variant}`}>
            <button
              type="button"
              className="register-button scan-button"
              disabled={command === null}
              onClick={() => {
                if (command !== null) actions.send(command);
              }}
            >
              Scan {itemLabel(item.name, item.size)}{' '}
              <span className="scan-price">{formatRupees(item.unitPricePaise)} each</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
};
