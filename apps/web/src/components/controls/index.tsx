import type { CommandDraft, Panel } from '../../state/view.js';
import { buttonClass, nextStep } from '../next-step.js';
import {
  END_TEXT,
  READY_TEXT,
  RESET_TEXT,
  endCommand,
  latestCheckoutRefusal,
  readyCommand,
  refusalText,
  resetCommand,
} from './checkout.js';
import './register-controls.css';
import './checkout.css';

/**
 * Ready, End and Reset, each acting on the basket's current generation. End's text says what it
 * does now, and its command names the same state. When the latest of them was refused, the reason is
 * given in a polite status region; focus never moves. Ready or End is drawn solid while it is the
 * next step.
 */
export const ControlsPanel: Panel = ({ view, actions }) => {
  const { basket } = view;
  const refusal = latestCheckoutRefusal(view);
  const ready = readyCommand(view);
  const end = endCommand(view);
  const reset = resetCommand(view);
  const step = nextStep(view);
  const sendIfOn = (command: CommandDraft | null) => {
    if (command !== null) actions.send(command);
  };
  return (
    <>
      {basket === null ? (
        <p className="register-note">
          Ready, End and Reset act on the basket once the lane connects.
        </p>
      ) : (
        <>
          <div className="register-actions">
            <button
              type="button"
              className={buttonClass(step?.control === 'ready')}
              disabled={ready === null}
              onClick={() => sendIfOn(ready)}
            >
              {READY_TEXT}
            </button>
            <button
              type="button"
              className={buttonClass(step?.control === 'end')}
              disabled={end === null}
              onClick={() => sendIfOn(end)}
            >
              {END_TEXT[basket.state]}
            </button>
            <button
              type="button"
              className="register-button"
              disabled={reset === null}
              onClick={() => sendIfOn(reset)}
            >
              {RESET_TEXT[basket.state]}
            </button>
          </div>
          {basket.state === 'CLOSED' && (
            <p className="register-note">
              The basket is closed. Reset starts a new basket on this lane.
            </p>
          )}
        </>
      )}
      <p role="status" className="register-status">
        {refusal === null ? null : refusalText(refusal)}
      </p>
    </>
  );
};
