import { describe, expect, it } from 'vitest';

import { apartFromTheReading, linesOfTheReading } from './test-support.js';

/*
 * The helper that leaves out of a test what a call reads of its bill by itself: it tells the lines
 * apart by the log, and it never lets one pass that came between a question and its answer.
 */

const CALL = 'call-a';
const sent = (priority: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  call: CALL,
  event: 'speechSent',
  priority,
  gate: false,
  ...more,
});
const QUESTION = sent('answer', { gate: true });
const READ = sent('reading');
const ended = (event: string): Record<string, unknown> => ({ call: CALL, event });

describe('[F03] what a call read of its bill, told apart by its log', () => {
  it('[F03] the lines of the reading and the others, each in order, also when they sound the same', () => {
    const records = [sent('answer'), READ, sent('answer'), READ];
    expect(
      apartFromTheReading(records, CALL, ['Hello.', 'Tea.', 'The total.', 'The total.']),
    ).toEqual({ said: ['Hello.', 'The total.'], read: ['Tea.', 'The total.'] });
  });

  it('[F03] the lines of another call count for nothing, and nor does any other record', () => {
    const records = [{ ...READ, call: 'call-b' }, { event: 'speechSent' }, sent('alert'), READ];
    expect(linesOfTheReading(records, CALL)).toEqual([false, true]);
  });

  it('[F03] a line that the log does not have is no line to be told apart', () => {
    expect(() => apartFromTheReading([READ], CALL, ['Tea.', 'Bread.'])).toThrow(/lacks a line/u);
  });

  it.each(['consentGiven', 'confirmationEnded'])(
    '[T06][F03] a line of the reading between a question and its answer fails the test; one after %s does not',
    (event) => {
      expect(() => linesOfTheReading([QUESTION, READ], CALL)).toThrow(/between a question/u);
      expect(() => linesOfTheReading([QUESTION, sent('answer'), READ], CALL)).toThrow(
        /between a question/u,
      );
      expect(linesOfTheReading([QUESTION, ended(event), READ], CALL)).toEqual([false, true]);
      expect(() => linesOfTheReading([QUESTION, ended(event), QUESTION, READ], CALL)).toThrow();
    },
  );
});
