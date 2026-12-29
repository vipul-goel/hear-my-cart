import { describe, expect, it } from 'vitest';

import { sentencesInLog } from './log.js';

/*
 * The search for typed sentences in a server's log. The call logs what it made of an answer to its
 * question as a fixed word, "yes" among them, which is no sentence somebody typed. That one field is
 * passed over, and nothing else is.
 */

const line = (fields: Readonly<Record<string, unknown>>): string => JSON.stringify(fields);
const found = (sentences: readonly string[], ...lines: readonly string[]): string[] =>
  sentencesInLog({ lines }, sentences);

const ANSWER = { event: 'spokenAnswer', answer: 'yes', result: 'consented' };

describe('[T06] the search for typed sentences in a log', () => {
  it.each([
    ['yes', 'Yes.'],
    ['no', 'No.'],
    ['unclear', 'Unclear.'],
  ])('[T06] passes over the fixed word "%s" for an answer', (answer, typed) => {
    expect(found([typed], line({ ...ANSWER, answer }))).toEqual([]);
  });

  it('[T06] finds the sentence anywhere else in the same line', () => {
    expect(found(['Yes.'], line({ ...ANSWER, msg: 'the caller said yes' }))).toEqual(['Yes.']);
    expect(found(['Yes.'], line({ ...ANSWER, result: 'yes' }))).toEqual(['Yes.']);
    expect(found(['Yes.'], line({ ...ANSWER, more: { answer: 'yes' } }))).toEqual(['Yes.']);
    expect(found(['Yes.'], line({ ...ANSWER, yes: true }))).toEqual(['Yes.']);
  });

  it('[T06] finds it in every other line, also in a field of the same name', () => {
    const others = [
      line({ event: 'playbackJudged', answer: 'yes' }),
      line({ answer: 'yes' }),
      line({ event: 'prompt', text: 'Yes.' }),
      'yes',
      'spokenAnswer yes',
    ];
    for (const other of others) {
      expect(found(['Yes.'], line(ANSWER), other), other).toEqual(['Yes.']);
    }
  });

  it('[T06] finds what was typed in the field itself when it is more than the fixed word', () => {
    expect(found(['Yes, please.'], line({ ...ANSWER, answer: 'yes, please' }))).toEqual([
      'Yes, please.',
    ]);
    expect(found(['Yes.'], line({ ...ANSWER, answer: 'Yes.' }))).toEqual(['Yes.']);
    expect(found(['Yes.'], line({ ...ANSWER, answer: ['yes'] }))).toEqual(['Yes.']);
  });
});
