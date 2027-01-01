import {
  isAddition,
  isLineTopic,
  isTopic,
  type CardAction,
  type RequestCard,
} from '@hear-my-cart/contracts';

import type { Panel, RegisterActions, SessionPhase } from '../../state/view.js';
import '../controls/register-controls.css';
import { buttonClass, nextStep } from '../next-step.js';
import { formatRupees } from '../total/money.js';
import {
  cardControls,
  cardLabel,
  cardTitle,
  closedWhileDisconnectedText,
  divideCards,
  isNewRequest,
  isOpen,
  openCards,
  otherStatusText,
  requestText,
  statusText,
  unresolvedText,
} from './cards.js';
import './requests.css';

/** Shown while no card has arrived. */
export const NO_REQUESTS_TEXT =
  'No requests yet. A request from the shopper appears here as a card.';

/** Shown above the cards while the lane is not live. */
export const NOT_LIVE_NOTE =
  'The lane is not live, so the request controls are off. These cards are as the server last sent them.';

/** What each line of the unresolved marker begins with, in bold. */
const UNRESOLVED_LEAD = 'Unresolved request:';

interface RequestCardItemProps {
  readonly card: RequestCard;
  readonly phase: SessionPhase;
  readonly actions: RegisterActions;
  /** The control of this card that is the next step, drawn solid; null when none is. */
  readonly nextAction: CardAction | null;
}

/**
 * The classes of a card's list item: open or closed; and for a closed one whether it closed as
 * verified, and whether it asked for a quantity, a removal or an addition. In one column the
 * stylesheet needs the last to know how much room to keep below: such a card was higher while it was
 * open than a review or a topic, because it showed the change as large numbers.
 */
function cardClass(card: RequestCard): string {
  if (isOpen(card)) return 'request-card request-card-open';
  const classes = ['request-card'];
  if (card.status === 'VERIFIED') classes.push('request-card-verified');
  if (card.kind === 'setQuantity' || card.kind === 'remove' || isAddition(card)) {
    classes.push('request-card-quantity');
  }
  return classes.join(' ');
}

/**
 * The quantity an open card asks to change, as a pair of numbers for the eye: from the quantity the
 * request was made against to the one asked for, or to 0 for a removal. An addition starts from 0,
 * because its item is not on the bill. A review and a topic have none, and neither has a card that
 * names no quantity. The request's own words say the same below.
 */
function changeOf(card: RequestCard): { readonly from: number; readonly to: number } | null {
  if (!isOpen(card)) return null;
  if (isAddition(card)) return { from: 0, to: card.requestedQuantity };
  if (card.kind === 'remove') return { from: card.existingQuantity, to: 0 };
  if (card.kind === 'setQuantity' && card.requestedQuantity !== null) {
    return { from: card.existingQuantity, to: card.requestedQuantity };
  }
  return null;
}

/**
 * One line of the unresolved marker. While Check with shopper can change its status, the line's
 * other wording lies unseen in the same place, drawn by the stylesheet from the attributes, so that
 * the line has room for the longer of the two. The line of a change that is not confirmed is marked
 * for the stylesheet, which sets it narrower, because its words are the longest.
 */
function UnresolvedLine({ card }: { readonly card: RequestCard }) {
  const other = otherStatusText(card);
  return (
    <div className={card.status === 'UNCERTAIN' ? 'request-room request-unsure' : 'request-room'}>
      <p>
        <strong>{UNRESOLVED_LEAD}</strong> {unresolvedText(card, statusText(card))}
      </p>
      {other !== null && (
        <span
          className="request-twin"
          aria-hidden="true"
          data-lead={UNRESOLVED_LEAD}
          data-rest={` ${unresolvedText(card, other)}`}
        />
      )}
    </div>
  );
}

/** A card's status in words, with room for its other wording as in the marker. */
function StatusValue({ card }: { readonly card: RequestCard }) {
  const other = otherStatusText(card);
  if (other === null) return <dd>{statusText(card)}</dd>;
  return (
    <dd className="request-room" data-other={other}>
      <span>{statusText(card)}</span>
    </dd>
  );
}

/**
 * What a card says between its title and its status: the unit price and the request, or the item of
 * a topic about one. A topic alone has its title and nothing more.
 */
function CardFacts({ card }: { readonly card: RequestCard }) {
  if (isTopic(card)) {
    if (!isLineTopic(card)) return null;
    return (
      <div>
        <dt>Item</dt>
        <dd>{cardLabel(card)}</dd>
      </div>
    );
  }
  return (
    <>
      <div>
        <dt>Unit price</dt>
        <dd>{formatRupees(card.unitPricePaise)}</dd>
      </div>
      <div>
        <dt>Request</dt>
        <dd>{requestText(card)}</dd>
      </div>
    </>
  );
}

/** One persistent card: its title, its facts, its status and its controls. */
function RequestCardItem({ card, phase, actions, nextAction }: RequestCardItemProps) {
  const change = changeOf(card);
  return (
    <li className={cardClass(card)}>
      <h3 className="request-title">{cardTitle(card)}</h3>
      {isNewRequest(card) && <p className="request-new">New request</p>}
      {change !== null && (
        // The two numbers are drawn by the stylesheet from these attributes, around the arrow.
        <span
          className="request-change"
          aria-hidden="true"
          data-from={change.from}
          data-to={change.to}
        >
          <svg className="request-change-arrow" viewBox="0 0 52 36">
            <path d="M0 18h44M29 3l15 15-15 15" />
          </svg>
        </span>
      )}
      <dl className="request-facts">
        <CardFacts card={card} />
        <div className="request-status">
          <dt>Status</dt>
          <StatusValue card={card} />
        </div>
      </dl>
      <div className="register-actions">
        {cardControls(card, phase).map((control) => (
          <button
            key={control.action}
            type="button"
            className={buttonClass(control.action === nextAction)}
            disabled={control.command === null}
            onClick={() => {
              if (control.command !== null) actions.send(control.command);
            }}
          >
            {control.label}
            <span className="visually-hidden">{control.itemText}</span>
          </button>
        ))}
      </div>
    </li>
  );
}

/**
 * The persistent request panel (docs/FEATURES.md sections 7.1 to 7.4): first the requests that closed
 * while the register was disconnected, if any, then the current request in a block of its own. The
 * block has the unresolved marker at its top while any request is open, then the newest request as a
 * card with the controls of the card table, open or closed, below any older one that is still open.
 * It is there with nothing in it too, because the stylesheet keeps the room for a card from its top
 * on. The panel holds no state of its own and moves no focus; the register's live region announces
 * the cards.
 */
export const RequestPanel: Panel = ({ view, actions }) => {
  const { cards, closedWhileDisconnected, phase } = view;
  const open = openCards(cards);
  const step = nextStep(view);
  const nextActionOf = (card: RequestCard) =>
    step?.control === 'card' && step.requestId === card.requestId ? step.action : null;
  return (
    <>
      {closedWhileDisconnected.map((card) => (
        <p key={card.requestId} className="request-closed">
          {closedWhileDisconnectedText(card)}
        </p>
      ))}
      <div className="request-current">
        {open.length > 0 && (
          <div className="request-unresolved">
            {open.map((card) => (
              <UnresolvedLine key={card.requestId} card={card} />
            ))}
            <p>Scanning can continue.</p>
          </div>
        )}
        {cards.length === 0 ? (
          closedWhileDisconnected.length === 0 && (
            <p className="request-empty">{NO_REQUESTS_TEXT}</p>
          )
        ) : (
          <>
            {phase !== 'live' && <p className="register-note">{NOT_LIVE_NOTE}</p>}
            <ol className="request-list">
              {divideCards(cards).current.map((card) => (
                <RequestCardItem
                  key={card.requestId}
                  card={card}
                  phase={phase}
                  actions={actions}
                  nextAction={nextActionOf(card)}
                />
              ))}
            </ol>
          </>
        )}
      </div>
    </>
  );
};
