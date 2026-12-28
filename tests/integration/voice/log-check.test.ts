import { createLineCapture, type LineCapture } from '@hear-my-cart/server/logging';
import { describe, expect, it } from 'vitest';

import { expectCleanLog } from './voice-call.js';

/*
 * The shared log check, shown to look for a value of digits alone only outside the logger's time,
 * and to keep failing on a real leak, in any other numeric field too.
 */

const DIGITS = '7356';
const TIME = Number(`17976160${DIGITS}`);

function captureOf(...lines: Record<string, unknown>[]): LineCapture {
  const capture = createLineCapture();
  for (const line of lines) capture.destination.write(`${JSON.stringify(line)}\n`);
  return capture;
}

/** The message the failed search for `value` gives. */
function notContain(value: string): RegExp {
  return new RegExp(`not to contain '${value.replace(/\+/g, '\\+')}'`);
}

describe('[T15] the shared log check', () => {
  it('[T15] a value of digits alone that only the logger time holds does not fail', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line' });
    expect(capture.lines.join('')).toContain(DIGITS);
    expect(() => expectCleanLog(capture, [DIGITS])).not.toThrow();
  });

  it('[T15] a value of digits alone leaked in a message fails in the search for the value', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: `heard ${DIGITS}` });
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(notContain(DIGITS));
  });

  it('[T15] a value of digits alone leaked in a field fails in the search for the value', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', code: DIGITS });
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(notContain(DIGITS));
  });

  it('[T15] a value of digits alone as a nested number under a logger name fails in the search for the value', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', req: { time: 7356 } });
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(notContain(DIGITS));
  });

  it('[T15] a value of digits alone as a nested string fails in the search for the value', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', detail: { code: DIGITS } });
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(notContain(DIGITS));
  });

  it('[T15] a value of digits alone as a top-level number under another name fails in the search for the value', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', code: 7356 });
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(notContain(DIGITS));
  });

  it('[T15] a value of digits alone as a string under a logger name fails in the search for the value', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', port: DIGITS });
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(notContain(DIGITS));
  });

  it('[T15] a value of digits alone as a durationMs number fails in the search for the value', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', durationMs: 7356 });
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(notContain(DIGITS));
  });

  it('[T15] a value of digits alone as a statusCode number fails in the search for the value', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', statusCode: 7356 });
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(notContain(DIGITS));
  });

  it('[T15] a value of digits alone as a port number fails in the search for the value', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', port: 7356 });
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(notContain(DIGITS));
  });

  it('[T15] a line with a key written twice fails the check, so no value is lost before the search', () => {
    const capture = createLineCapture();
    capture.destination.write('{"level":30,"time":1,"code":"7356","code":"x"}\n');
    expect(() => expectCleanLog(capture, [DIGITS])).toThrow(/not the same after parsing/);
  });

  it('[T15] a value with a letter that is leaked fails in the search for the value', () => {
    const value = 'CA' + 'e'.repeat(12);
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', call: value });
    expect(() => expectCleanLog(capture, [value])).toThrow(notContain(value));
  });

  it('[T15] a value with a plus sign that is leaked fails in the search for the value', () => {
    const value = '+15005550006';
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line', from: value });
    expect(() => expectCleanLog(capture, [value])).toThrow(notContain(value));
  });

  it.each([
    ['a value of digits alone', { note: DIGITS }, [DIGITS]],
    ['a value with letters', { note: 'xylophone' }, ['xylophone']],
    ['a single key', { note: '7' }, []],
    ['separated digits', { note: ['7', '3', '5', '6'] }, []],
  ] as const)(
    '[T15] a failure for %s begins with the place, the event and the field names of the line',
    (_name, fields, forbidden) => {
      const capture = captureOf(
        { level: 30, time: TIME, msg: 'a line' },
        { level: 30, time: TIME, event: 'speechSent', ...fields, msg: 'another line' },
      );
      expect(() => expectCleanLog(capture, forbidden)).toThrow(
        /^log line 1 \(event speechSent, fields level, time, event, note, msg\): expected /,
      );
    },
  );

  it('[T15] a leaked value that stands as an event name or in a field name is withheld from the names', () => {
    const capture = captureOf({ level: 30, time: TIME, event: 'xylophone', xylophones: true });
    expect(() => expectCleanLog(capture, ['xylophone'])).toThrow(
      /^log line 0 \(event \(withheld\), fields level, time, event, \(withheld\)\): expected /,
    );
  });

  it('[T15] a value that only two lines together hold still fails, with no line named', () => {
    const capture = captureOf({ level: 30, msg: 'a line' }, { level: 30, msg: 'another line' });
    const across = '}\n{"level"';
    expect(() => expectCleanLog(capture, [across])).toThrow(/^no log line alone: expected /);
  });

  it('[T15] a value of three characters or fewer is refused', () => {
    const capture = captureOf({ level: 30, time: TIME, msg: 'a line' });
    expect(() => expectCleanLog(capture, ['735'])).toThrow();
    expect(() => expectCleanLog(capture, ['abc'])).toThrow();
  });
});
