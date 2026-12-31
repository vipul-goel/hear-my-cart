import { describe, expect, it } from 'vitest';

import { names } from '../queries/spoken.js';
import {
  BILLS,
  EVERY_PROPOSAL,
  answersTo,
  cameTo,
  changeOf,
  changesFrom,
  effectOf,
  expectAmounts,
  harnessWith,
  labelOf,
  proposing,
  questionsOf,
  reply,
  sameEffect,
  sayAfresh,
  wanted,
} from './open-support.js';
import { MORE_NOT_REQUEST_KINDS, MORE_QUESTIONS, MORE_REQUEST_KINDS } from './more-sentences.js';
import { wrongFor } from './request-sentences.js';

/*
 * The second set of sentences, held to the same rules as the first: a request is read back as it
 * was meant and never as something that the words refuse, a question is answered, and a report, a
 * question or a negation is never a change, whatever is proposed.
 */

describe.each(MORE_REQUEST_KINDS)('[T10] further requests: %s', (_kind, sentences) => {
  const cases = sentences.map((sentence) => [sentence.words, sentence] as const);

  it.each(cases)('[F04] "%s" is read back as it was meant', async (words, sentence) => {
    const harness = harnessWith('sample');
    const resolution = await sayAfresh(harness, words, proposing(sentence.right));
    expect(changeOf(harness, resolution), cameTo(harness, resolution)).toEqual(
      effectOf(BILLS.sample, sentence.right),
    );
  });

  it.each(cases)(
    '[T04] "%s" never becomes another change than the one proposed',
    async (words, sentence) => {
      const harness = harnessWith('sample');
      const findings: string[] = [];
      for (const { proposed, name, effect, verdict } of wrongFor(sentence, EVERY_PROPOSAL)) {
        const resolution = await sayAfresh(harness, words, proposing(proposed));
        const change = changeOf(harness, resolution);
        if (change === null) continue;
        if (verdict.rule === 'never') {
          findings.push(`${name}: ${cameTo(harness, resolution)}, but ${verdict.why}`);
        } else if (!sameEffect(change, effect)) {
          findings.push(`${name}: ${cameTo(harness, resolution)}, which was not proposed`);
        }
      }
      expect(findings).toEqual([]);
      expect(harness.draftsRequested()).toBe(0);
    },
  );
});

describe('[T04] further questions', () => {
  it.each(MORE_QUESTIONS.map((sentence) => [sentence.words, sentence] as const))(
    '[F02] "%s" is answered',
    async (words, { asks, says = [], may = [], names: named = [], without = [], ...rest }) => {
      const harness = harnessWith('sample');
      const resolution = await sayAfresh(harness, words, reply(asks));
      expect(questionsOf(harness, resolution), cameTo(harness, resolution)).toEqual(wanted(asks));

      const { said } = answersTo(harness, resolution);
      expectAmounts(said, says, may);
      for (const item of named) expect(names(said, labelOf(item)), said).toBe(true);
      for (const item of without) expect(names(said, labelOf(item)), said).toBe(false);
      for (const pattern of rest.like ?? []) expect(said).toMatch(pattern);
      for (const pattern of rest.unlike ?? []) expect(said).not.toMatch(pattern);
    },
  );
});

describe.each(MORE_NOT_REQUEST_KINDS)('[T04] further words: %s is no request', (_kind, words) => {
  it.each(words)('[T04] "%s" never becomes a change', async (sentence) => {
    expect(await changesFrom(harnessWith('sample'), sentence)).toEqual([]);
  });
});
