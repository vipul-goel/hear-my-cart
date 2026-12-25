import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger, type LineCapture } from '../logging/index.js';
import { createMetricsRecorder, type LatencyMeasure, type MetricsRecorder } from './index.js';

/* The lines the recorder writes, as they come out of the server's own logger and its redaction. */

function setup(): { recorder: MetricsRecorder; capture: LineCapture } {
  const capture = createLineCapture();
  const logger = createLogger({ destination: capture.destination });
  return { recorder: createMetricsRecorder({ logger }), capture };
}

/** Every line without the logger's own time, which is checked to be there. */
function linesOf(capture: LineCapture): Record<string, unknown>[] {
  return capture.records().map(({ time, ...rest }) => {
    expect(time).toEqual(expect.any(Number));
    return rest;
  });
}

const INFO = 30;

describe('[F10] the line of one latency', () => {
  it('[F10] holds the level, the time, the message, the measure and the duration, and no more', () => {
    const { recorder, capture } = setup();
    recorder.latency('reply', 420);
    expect(linesOf(capture)).toEqual([
      { level: INFO, measure: 'reply', durationMs: 420, msg: 'latency' },
    ]);
    expect(Object.keys(capture.records()[0] ?? {}).sort()).toEqual([
      'durationMs',
      'level',
      'measure',
      'msg',
      'time',
    ]);
  });

  it('[F10] keeps a time of five digits as a number through the redaction', () => {
    const { recorder, capture } = setup();
    recorder.latency('correction', 12_345);
    expect(linesOf(capture)).toEqual([
      { level: INFO, measure: 'correction', durationMs: 12_345, msg: 'latency' },
    ]);
    expect(capture.lines.join('')).toContain('"durationMs":12345,');
  });

  it('[F10] is written once for each time, in order, also when two times are the same', () => {
    const { recorder, capture } = setup();
    recorder.latency('reply', 300);
    recorder.latency('correction', 750);
    recorder.latency('reply', 300);
    expect(linesOf(capture).map(({ measure, durationMs }) => [measure, durationMs])).toEqual([
      ['reply', 300],
      ['correction', 750],
      ['reply', 300],
    ]);
  });

  it('[F10] gives the time as a whole number of milliseconds', () => {
    const { recorder, capture } = setup();
    recorder.latency('reply', 419.6);
    recorder.latency('reply', 1_200.4);
    expect(linesOf(capture).map(({ durationMs }) => durationMs)).toEqual([420, 1_200]);
  });

  it('[F10] is written for a time of 0', () => {
    const { recorder, capture } = setup();
    recorder.latency('reply', 0);
    expect(linesOf(capture)).toEqual([
      { level: INFO, measure: 'reply', durationMs: 0, msg: 'latency' },
    ]);
  });

  it.each([
    ['a negative time', -1],
    ['a time just under 0', -0.4],
    ['a time that is not a number', Number.NaN],
    ['an endless time', Number.POSITIVE_INFINITY],
    ['an endless negative time', Number.NEGATIVE_INFINITY],
  ])('[F10] is not written for %s', (_name, elapsed) => {
    const { recorder, capture } = setup();
    recorder.latency('reply', elapsed);
    recorder.latency('correction', elapsed);
    expect(capture.lines).toEqual([]);
  });

  it('[F10] is not written for a measure that is not one of the two', () => {
    const { recorder, capture } = setup();
    recorder.latency('other' as LatencyMeasure, 420);
    expect(capture.lines).toEqual([]);
  });
});
