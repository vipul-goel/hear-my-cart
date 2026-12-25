import type { RefusalKind, RegisterView } from '../../state/view.js';
import '../controls/register-controls.css';
import { commandRefusalText } from './refusals.js';

export interface RefusalStatusProps {
  readonly view: RegisterView;
  readonly kind: RefusalKind;
}

/**
 * The refusal of one kind of command, in a polite status region of the section that sends it. The
 * region is there in every phase, empty while nothing stands refused, so that a screen reader hears
 * each refusal when it comes. Two refusals in a row with the same words are two elements, so that
 * the region changes. Focus never moves.
 */
export function RefusalStatus({ view, kind }: RefusalStatusProps) {
  const refusal = view.refusals[kind];
  return (
    <p role="status" className="register-status">
      {refusal !== undefined && (
        <span key={refusal.actionId}>{commandRefusalText(view.catalog, refusal, view.basket)}</span>
      )}
    </p>
  );
}
