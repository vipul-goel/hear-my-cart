import type { Panel } from '../../state/view.js';
import '../controls/register-controls.css';
import { formatRupees } from './money.js';
import './total.css';
import { BASKET_STATE_WORDS, SOURCE_HEALTH_WORDS } from './words.js';

/**
 * The running total in rupees, the basket's state and the register feed's health, each in words.
 * Each figure is a polite status region, so that a screen reader hears it change, for example after
 * a scan or Ready, without focus moving.
 */
export const TotalPanel: Panel = ({ view }) => {
  const { basket } = view;
  if (basket === null) {
    return <p>No basket yet. The running total appears when the lane connects.</p>;
  }
  return (
    <>
      <p role="status" className="total-line">
        Running total: <strong className="total-amount">{formatRupees(basket.totalPaise)}</strong>
      </p>
      <p role="status" className="total-line">
        Basket state: {BASKET_STATE_WORDS[basket.state]}
      </p>
      <p role="status" className="total-line">
        Register feed: {SOURCE_HEALTH_WORDS[basket.sourceHealth]}
      </p>
      {view.phase !== 'live' && (
        <p className="register-note">
          These are the last figures the server sent. They may be out of date.
        </p>
      )}
    </>
  );
};
