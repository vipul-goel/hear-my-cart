import type { CommandDraft, Panel } from '../../state/view.js';
import '../controls/register-controls.css';
import { formatClockTime } from '../lane/session.js';
import { buttonClass, nextStep } from '../next-step.js';
import {
  LINKED_NOTE,
  acceptDeadline,
  acceptPairCommand,
  codeValidUntil,
  issueButton,
  issuedCode,
  latestPairingRefusal,
  pairingRefusalText,
  pairingRoomClass,
  pairingStatusText,
  rejectPairCommand,
  spacedDigits,
} from './pairing.js';
import './pairing.css';

/**
 * Pairing: the lane's status in words; while a code is issued, its six digits and the time it
 * stays valid; a pending caller with Accept and Reject and the time to answer by; Issue code, or
 * Issue new code after any void, off while a call is linked. The code appears only here, never in
 * a live region. When the latest pairing command was refused, the reason is given in a polite
 * status region. The pending caller itself is announced by the register's live region. Focus never
 * moves. Accept caller, or the Issue button, is drawn solid while it is the next step.
 */
export const PairingPanel: Panel = ({ view, actions }) => {
  const offer = view.pairingOffer;
  const code = issuedCode(view.pairing);
  const validUntil = codeValidUntil(view);
  const deadline = offer === null ? null : acceptDeadline(offer, view.serverClockOffsetMs);
  const issue = issueButton(view);
  const accept = acceptPairCommand(view);
  const reject = rejectPairCommand(view);
  const refusal = latestPairingRefusal(view);
  const step = nextStep(view);
  const sendIfOn = (command: CommandDraft | null) => {
    if (command !== null) actions.send(command);
  };
  return (
    <>
      <p className={pairingRoomClass(view.pairing)}>{pairingStatusText(view.pairing)}</p>
      {code !== null && (
        <>
          <p className="pairing-code-line">
            Code: <span className="pairing-code">{spacedDigits(code)}</span>
          </p>
          <p className="register-note">
            {validUntil === null ? (
              'It stays valid for 90 seconds after it was issued.'
            ) : (
              <>
                Valid until{' '}
                <time dateTime={validUntil.toISOString()}>{formatClockTime(validUntil)}</time>.
              </>
            )}
          </p>
        </>
      )}
      {offer !== null && (
        <div className="pairing-waiting">
          <p>
            <strong>Pending caller:</strong> accept or reject the caller
            {deadline === null ? (
              '.'
            ) : (
              <>
                {' '}
                by <time dateTime={deadline.toISOString()}>{formatClockTime(deadline)}</time>.
              </>
            )}
          </p>
          <div className="register-actions">
            <button
              type="button"
              className={buttonClass(step?.control === 'acceptCaller')}
              disabled={accept === null}
              onClick={() => sendIfOn(accept)}
            >
              Accept caller
            </button>
            <button
              type="button"
              className="register-button"
              disabled={reject === null}
              onClick={() => sendIfOn(reject)}
            >
              Reject caller
            </button>
          </div>
        </div>
      )}
      {issue !== null && (
        <>
          <div className="register-actions">
            <button
              type="button"
              className={buttonClass(step?.control === 'issueCode')}
              disabled={issue.command === null}
              onClick={() => sendIfOn(issue.command)}
            >
              {issue.text}
            </button>
          </div>
          {issue.linked && <p className="register-note">{LINKED_NOTE}</p>}
        </>
      )}
      <p role="status" className="register-status">
        {refusal === null ? null : pairingRefusalText(refusal)}
      </p>
    </>
  );
};
