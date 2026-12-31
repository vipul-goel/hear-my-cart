import type { Panel } from '../../state/view.js';
import '../controls/register-controls.css';
import { cardLabel, divideCards, requestText, statusText } from './cards.js';
import './earlier.css';

/** Shown while there is no earlier request. */
export const NO_EARLIER_TEXT =
  'None on this page. A closed request moves here when the next one arrives.';

/**
 * The requests before the current one, the newest first, each as one short entry: the item, what
 * was asked and how it ended. All of them are closed, so there is no control. Nothing here is
 * announced: the register's live region has said how each one ended.
 */
export const EarlierRequestsPanel: Panel = ({ view }) => {
  const { earlier } = divideCards(view.cards);
  if (earlier.length === 0) return <p className="register-note">{NO_EARLIER_TEXT}</p>;
  return (
    <ol className="earlier-list">
      {earlier.map((card) => (
        <li key={card.requestId}>
          <strong>{cardLabel(card)}.</strong> {requestText(card)}.{' '}
          <span className="earlier-outcome">{statusText(card)}</span>
        </li>
      ))}
    </ol>
  );
};
