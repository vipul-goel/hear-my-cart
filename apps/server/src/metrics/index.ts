import { LATENCY_MEASURES, type CreateMetricsRecorder, type MetricsRecorder } from './types.js';

export {
  LATENCY_MEASURES,
  NO_METRICS,
  type CreateMetricsRecorder,
  type LatencyMeasure,
  type MetricsRecorder,
  type MetricsRecorderDeps,
} from './types.js';

/** The message of every latency line. `scripts/latency-summary.mjs` finds the lines by it. */
const LINE_MESSAGE = 'latency';

/**
 * The recorder of an app: one info line for each time, holding the measure's name and the time in
 * whole milliseconds, and no identifier. The time is named `durationMs`, at the top level of the
 * line, because the log redaction removes a number of four or more digits under other names.
 *
 * A time that is negative (the clock was set back) or not a finite number is not written: a false
 * figure would move the median. Nor is a measure that the contract does not name.
 */
export const createMetricsRecorder: CreateMetricsRecorder = ({ logger }) => {
  const recorder: MetricsRecorder = {
    latency: (measure, elapsedMs) => {
      if (!LATENCY_MEASURES.includes(measure)) return;
      if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return;
      logger.info({ measure, durationMs: Math.round(elapsedMs) }, LINE_MESSAGE);
    },
  };
  return Object.freeze(recorder);
};
