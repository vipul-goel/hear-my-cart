import { NO_METRICS, type CreateMetricsRecorder } from './types.js';

export {
  LATENCY_MEASURES,
  NO_METRICS,
  type CreateMetricsRecorder,
  type LatencyMeasure,
  type MetricsRecorder,
  type MetricsRecorderDeps,
} from './types.js';

/** The recorder of an app. It records nothing yet. */
export const createMetricsRecorder: CreateMetricsRecorder = () => NO_METRICS;
