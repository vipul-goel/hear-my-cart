import { describe, expect, it } from 'vitest';

import { changesFrom, harnessWith } from './open-support.js';
import { QUESTION_KINDS } from './question-sentences.js';
import { NOT_REQUEST_KINDS } from './request-sentences.js';

/*
 * Words that ask for nothing. For each of them every request that a reply could carry is proposed,
 * for every item: removals, reviews, quantities and changes. None may lead to a change.
 */

describe.each(NOT_REQUEST_KINDS)('[T04] %s is no request', (_kind, sentences) => {
  it.each(sentences)('[T04] "%s" never becomes a change', async (words) => {
    expect(await changesFrom(harnessWith('sample'), words)).toEqual([]);
  });
});

describe.each(QUESTION_KINDS)(
  '[T04] a question never becomes a request: %s',
  (_kind, sentences) => {
    it.each(sentences.map(({ words, bill }) => [words, bill ?? 'sample'] as const))(
      '[T04] "%s" never becomes a change',
      async (words, bill) => {
        expect(await changesFrom(harnessWith(bill), words)).toEqual([]);
      },
    );
  },
);
