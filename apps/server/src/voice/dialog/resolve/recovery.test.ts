import { INTENT_FAILURES } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import type { ClarifyQuestion } from '../types.js';
import { itemIdOf } from './items.js';
import {
  CLARIFICATION_LIMIT,
  UNUSABLE_REPLY,
  clarifyOrRecover,
  recoverFrom,
  type Clarification,
} from './recovery.js';
import { EMPTY_MEMORY, type Memory } from './refs.js';

/*
 * The recovery prompt, and the keypad offer that replaces a second clarification in a row on one
 * task.
 */

const INSTANT_ITEM: SpokenItem = {
  sku: 'COF-I',
  variant: 'std',
  name: 'Instant coffee',
  spokenName: 'instant coffee',
  size: '200 g',
  unit: 'packet',
  unitPlural: 'packets',
};
const INSTANT = itemIdOf(INSTANT_ITEM);

const WHICH: ClarifyQuestion = { kind: 'whichItem', items: [INSTANT_ITEM] };
const which: Clarification = {
  kind: 'whichItem',
  items: [INSTANT],
  question: WHICH,
  questionText: 'Do you mean instant coffee?',
};
const ASKER = { text: 'Remove coffee.', asking: false };

describe('[T12] recovery', () => {
  it('[T12] every failure of the provider gives the recovery prompt with that reason', () => {
    for (const failure of INTENT_FAILURES) {
      expect(recoverFrom(failure)).toEqual({ kind: 'recover', reason: failure });
    }
    expect(UNUSABLE_REPLY).toEqual({ kind: 'recover', reason: 'invalid' });
  });

  it('[T12] the first clarification of a task is asked and remembered with the task', () => {
    const outcome = clarifyOrRecover(EMPTY_MEMORY, which, ASKER);
    expect(outcome.resolution).toEqual({ kind: 'clarify', question: WHICH });
    expect(outcome.memory).toEqual({
      recent: { items: [INSTANT], text: 'Remove coffee.' },
      pending: {
        kind: 'whichItem',
        items: [INSTANT],
        questionText: 'Do you mean instant coffee?',
        taskText: 'Remove coffee.',
        asking: false,
        clarifications: 1,
      },
    });
  });

  it('[T12] the second clarification in a row on the same task offers the keypad menu instead', () => {
    expect(CLARIFICATION_LIMIT).toBe(2);
    const first = clarifyOrRecover(EMPTY_MEMORY, which, ASKER);
    const second = clarifyOrRecover(first.memory, which, { text: 'The coffee.', asking: false });
    expect(second).toEqual({
      resolution: { kind: 'recover', reason: 'clarificationLimit' },
      memory: EMPTY_MEMORY,
    });
  });

  it('[T12] the task keeps the words and the kind it began with', () => {
    const asking: Memory = clarifyOrRecover(EMPTY_MEMORY, which, {
      text: 'How much is it?',
      asking: true,
    }).memory;
    expect(asking.pending?.taskText).toBe('How much is it?');
    expect(asking.pending?.asking).toBe(true);
  });

  it('[T12] a question about no item keeps the latest reference as it was', () => {
    const memory: Memory = { recent: { items: [INSTANT], text: 'Coffee.' }, pending: null };
    const none: Clarification = {
      kind: 'whichItem',
      items: [],
      question: { kind: 'whichItem', items: [] },
      questionText: 'Which item do you mean?',
    };
    expect(clarifyOrRecover(memory, none, ASKER).memory.recent).toBe(memory.recent);
  });
});
