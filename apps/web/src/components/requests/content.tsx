import type { CardAction, RequestCard } from '@hear-my-cart/contracts';

import type { PanelProps, RegisterActions, SessionPhase } from '../../state/view.js';
import '../controls/register-controls.css';
import { buttonClass, nextStep } from '../next-step.js';
import { formatRupees } from '../total/money.js';
import {
  cardControls,
  cardLabel,
  closedWhileDisconnectedText,
  isNewRequest,
  isOpen,
  openCards,
  requestText,
  statusText,
} from './cards.js';
import './requests.css';

/** What the request panel shows besides the view: whether the chime is on, and how to change it. */
export interface RequestPanelContentProps extends PanelProps {
  readonly chimeOn: boolean;
  readonly onChimeChange: (on: boolean) => void;
}

/** Shown while no card has arrived. */
export const NO_REQUESTS_TEXT =
  'No requests yet. A request from the shopper appears here as a card.';

/** Shown above the cards while the lane is not live. */
export const NOT_LIVE_NOTE =
  'The lane is not live, so the request controls are off. These cards are as the server last sent them.';

/** The chime checkbox's label. */
export const CHIME_LABEL = 'Play a chime when a new request arrives';

/** Said under the chime checkbox. */
export const CHIME_NOTE =
  'With or without the chime, each new request is shown here and announced.';

interface RequestCardItemProps {
  readonly card: RequestCard;
  readonly phase: SessionPhase;
  readonly actions: RegisterActions;
  /** The control of this card that is the next step, drawn solid; null when none is. */
  readonly nextAction: CardAction | null;
}

/** The classes of a card's list item: open or closed, and whether it closed as verified. */
function cardClass(card: RequestCard): string {
  if (isOpen(card)) return 'request-card request-card-open';
  return card.status === 'VERIFIED' ? 'request-card request-card-verified' : 'request-card';
}

/**
 * The quantity an open card asks to change, as a pair of numbers for the eye: from the quantity the
 * request was made against to the one asked for, or to 0 for a removal. A review has none, and
 * neither has a card that names no quantity. The request's own words say the same below.
 */
function changeOf(card: RequestCard): { readonly from: number; readonly to: number } | null {
  if (!isOpen(card)) return null;
  if (card.kind === 'remove') return { from: card.existingQuantity, to: 0 };
  if (card.kind === 'setQuantity' && card.requestedQuantity !== null) {
    return { from: card.existingQuantity, to: card.requestedQuantity };
  }
  return null;
}

/** One persistent card: item and size, unit price, the request, its status and its controls. */
function RequestCardItem({ card, phase, actions, nextAction }: RequestCardItemProps) {
  const change = changeOf(card);
  return (
    <li className={cardClass(card)}>
      <h3 className="request-title">{cardLabel(card)}</h3>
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
        <div>
          <dt>Unit price</dt>
          <dd>{formatRupees(card.unitPricePaise)}</dd>
        </div>
        <div>
          <dt>Request</dt>
          <dd>{requestText(card)}</dd>
        </div>
        <div className="request-status">
          <dt>Status</dt>
          <dd>{statusText(card)}</dd>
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
 * The request panel without its effects: the unresolved marker at the top while any request is
 * open, then the requests that closed while the register was disconnected, then one persistent card
 * per request in the order each first arrived, then the chime setting. It holds no state of its own
 * and moves no focus.
 */
export function RequestPanelContent({
  view,
  actions,
  chimeOn,
  onChimeChange,
}: RequestPanelContentProps) {
  const { cards, closedWhileDisconnected, phase } = view;
  const open = openCards(cards);
  const step = nextStep(view);
  const nextActionOf = (card: RequestCard) =>
    step?.control === 'card' && step.requestId === card.requestId ? step.action : null;
  return (
    <>
      {open.length > 0 && (
        <div className="request-unresolved">
          {open.map((card) => (
            <p key={card.requestId}>
              <strong>Unresolved request:</strong> {cardLabel(card)}. {requestText(card)}.{' '}
              {statusText(card)}
            </p>
          ))}
          <p>Scanning can continue.</p>
        </div>
      )}
      {closedWhileDisconnected.map((card) => (
        <p key={card.requestId} className="request-closed">
          {closedWhileDisconnectedText(card)}
        </p>
      ))}
      {cards.length === 0 ? (
        closedWhileDisconnected.length === 0 && <p className="request-empty">{NO_REQUESTS_TEXT}</p>
      ) : (
        <>
          {phase !== 'live' && <p className="register-note">{NOT_LIVE_NOTE}</p>}
          <ol className="request-list">
            {cards.map((card) => (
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
      <label className="request-chime">
        <input
          type="checkbox"
          checked={chimeOn}
          onChange={(event) => onChimeChange(event.currentTarget.checked)}
        />
        <span>{CHIME_LABEL}</span>
      </label>
      <p className="register-note">{CHIME_NOTE}</p>
    </>
  );
}
