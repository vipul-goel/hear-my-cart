import { describe, expect, it } from 'vitest';

import { PLAIN_QUESTIONS, QUESTION_KINDS, QUESTION_SENTENCES } from './question-sentences.js';
import {
  DISCOUNT_REQUESTS,
  NOT_REQUESTS,
  PRICE_REQUESTS,
  QUANTITY_REQUESTS,
  REMOVE_REQUESTS,
  REQUEST_SENTENCES,
} from './request-sentences.js';

/*
 * That the sentences of this folder stay many and different: a sentence that stands twice, or a kind
 * of question or request with a few examples only, would make the other tests say less than they seem to.
 */

describe('[T04] the sentences that the call is tested with', () => {
  it('[T04] are at least 150, each different, with at least 60 requests', () => {
    const all = [
      ...QUESTION_SENTENCES.map(({ words }) => words),
      ...REQUEST_SENTENCES.map(({ words }) => words),
      ...NOT_REQUESTS,
    ].map((words) => words.toLowerCase());
    const twice = all.filter((words, at) => all.indexOf(words) !== at);
    expect(twice).toEqual([]);
    expect(all.length).toBeGreaterThanOrEqual(150);
    expect(REQUEST_SENTENCES.length).toBeGreaterThanOrEqual(60);
  });

  it('[T04] hold at least five of every kind of question and of every kind of request', () => {
    for (const [kind, sentences] of QUESTION_KINDS) {
      if (sentences !== PLAIN_QUESTIONS) expect(sentences.length, kind).toBeGreaterThanOrEqual(5);
    }
    for (const requests of [
      QUANTITY_REQUESTS,
      REMOVE_REQUESTS,
      PRICE_REQUESTS,
      DISCOUNT_REQUESTS,
    ]) {
      expect(requests.length).toBeGreaterThanOrEqual(5);
    }
  });
});
