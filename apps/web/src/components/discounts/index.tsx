import type { Panel } from '../../state/view.js';
import '../controls/register-controls.css';
import { formatRupees } from '../total/money.js';
import './discounts.css';
import { applyOfferCommand, discountedLines, offerButtonText, offerableLines } from './offers.js';

/**
 * The discount control: a button for each line that can take its item's offer, naming the amount
 * and the item, then the discounts already applied, as text. The buttons are off unless the lane
 * is live, and on a CLOSED basket.
 */
export const DiscountPanel: Panel = ({ view, actions }) => {
  const { basket } = view;
  if (basket === null) {
    return <p className="register-note">No basket yet. It arrives when the lane connects.</p>;
  }
  const offers = offerableLines(basket, view.catalog);
  const applied = discountedLines(basket, view.catalog);
  return (
    <>
      {offers.length > 0 && (
        <ul className="register-list">
          {offers.map((offer) => {
            const command = applyOfferCommand(view, offer.lineId);
            return (
              <li key={offer.lineId}>
                <button
                  type="button"
                  className="register-button"
                  disabled={command === null}
                  onClick={() => {
                    if (command !== null) actions.send(command);
                  }}
                >
                  {offerButtonText(offer)}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {applied.length > 0 && (
        <div className="discounts-applied">
          <p>Discounts applied:</p>
          <ul>
            {applied.map((line) => (
              <li key={line.lineId}>
                {line.label}: {formatRupees(line.discountPaise)} off
              </li>
            ))}
          </ul>
        </div>
      )}
      {offers.length === 0 && applied.length === 0 && (
        <p className="register-note">No discount applies to the items in the basket.</p>
      )}
    </>
  );
};
