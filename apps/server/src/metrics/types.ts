import type { AppLogger } from '../logging/index.js';

/*
 * The contract of the server's two latency measurements (docs/TRD.md, section 16). The call session
 * takes them; a recorder is told the measure's name and a time, and nothing else: no identifier of a
 * call, a request or a line, no words and no key.
 */

export const LATENCY_MEASURES = ['reply', 'correction'] as const;
/**
 * What a time was taken of.
 * - `reply`: from a final caller prompt reaching the session to the first text the socket took in
 *   answer to it.
 * - `correction`: from the clock time at which a request was settled as verified to the first text
 *   the socket took that tells the caller so. The coalescing window is part of it.
 */
export type LatencyMeasure = (typeof LATENCY_MEASURES)[number];

/** Takes the times. One recorder serves every phone call of an app. */
export interface MetricsRecorder {
  /**
   * One time, in milliseconds, as the difference of two readings of the injected clock. A clock that
   * was set back in between gives a negative one: the recorder decides what becomes of it.
   */
  latency(measure: LatencyMeasure, elapsedMs: number): void;
}

export interface MetricsRecorderDeps {
  /**
   * The app's own logger, not a call's, so that a line written with it carries no call handle. A
   * number of four or more digits is kept in a log line only under a few names, `durationMs` among
   * them (`TOP_LEVEL_NUMBER_ALLOWLIST` in logging/redact.ts).
   */
  readonly logger: AppLogger;
}

export type CreateMetricsRecorder = (deps: MetricsRecorderDeps) => MetricsRecorder;

/** Records nothing. A call typed at a terminal is given this one. */
export const NO_METRICS: MetricsRecorder = Object.freeze({
  latency: (): void => undefined,
});
