import type { Panel } from '../../state/view.js';
import '../controls/register-controls.css';
import { buttonClass, nextStep } from '../next-step.js';
import './lane.css';
import {
  LANE_ERROR_WORDS,
  PHASE_WORDS,
  SERVER_ERROR_WORDS,
  canOpenLane,
  extendSessionCommand,
  formatClockTime,
  idleWarning,
  loadSampleCommand,
  showsLaneStart,
  showsLoadSample,
} from './session.js';

/**
 * The lane: its label; the connection, a failed lane request, the server's last error and the idle
 * warning, in a polite status region; Stay signed in; and opening a lane with an empty basket or
 * with the sample lines, which is drawn solid while it is the next step. Focus never moves.
 */
export const LanePanel: Panel = ({ view, actions }) => {
  const warning = idleWarning(view);
  const extend = extendSessionCommand(view);
  const sample = loadSampleCommand(view);
  const canOpen = canOpenLane(view.phase);
  const step = nextStep(view);
  return (
    <>
      {view.lane !== null && (
        <p className="lane-label">
          Lane label: <strong>{view.lane}</strong>
        </p>
      )}
      <div role="status">
        <p className={`lane-phase lane-phase-${view.phase}`}>{PHASE_WORDS[view.phase]}</p>
        {view.laneError !== null && (
          <p className="register-alert">{LANE_ERROR_WORDS[view.laneError]}</p>
        )}
        {view.serverError !== null && (
          <p className="register-alert">{SERVER_ERROR_WORDS[view.serverError]}</p>
        )}
        {warning !== null && (
          <p className="register-alert">
            <strong>Idle warning:</strong>{' '}
            {warning.expiresAt === null ? (
              'this session ends soon'
            ) : (
              <>
                this session ends at{' '}
                <time dateTime={warning.expiresAt.toISOString()}>
                  {formatClockTime(warning.expiresAt)}
                </time>
              </>
            )}{' '}
            unless you stay signed in.
          </p>
        )}
      </div>
      {warning !== null && (
        <div className="register-actions">
          <button
            type="button"
            className="register-button"
            disabled={extend === null}
            onClick={() => {
              if (extend !== null) actions.send(extend);
            }}
          >
            Stay signed in
          </button>
        </div>
      )}
      {showsLaneStart(view.phase) && (
        <>
          <p className="register-note">
            Open a lane with an empty basket, or with the sample lines loaded.
          </p>
          <div className="register-actions">
            <button
              type="button"
              className="register-button"
              disabled={!canOpen}
              onClick={() => {
                if (canOpen) actions.openLane('empty');
              }}
            >
              Start empty
            </button>
            <button
              type="button"
              className={buttonClass(step?.control === 'loadSample')}
              disabled={!canOpen}
              onClick={() => {
                if (canOpen) actions.openLane('sample');
              }}
            >
              Load sample
            </button>
          </div>
        </>
      )}
      {showsLoadSample(view) && (
        <>
          <p className="register-note lane-sample-note">
            This basket is new, so it can still start from the sample lines.
          </p>
          <div className="register-actions lane-sample-actions">
            <button
              type="button"
              className="register-button"
              disabled={sample === null}
              onClick={() => {
                if (sample !== null) actions.send(sample);
              }}
            >
              Load sample
            </button>
          </div>
        </>
      )}
    </>
  );
};
