import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps, createTestApp } from '../../../../../tests/support/harness.js';
import { runPipedDemo } from './real-server/test-support.js';
import { agentLine as agent, labelled } from './test-support.js';

/*
 * Questions about discounts in a typed call through the full conversation: typed words, the local
 * intent provider's keyword rules, the resolver and the spoken answer, over the real server. The
 * bill of the solo demo has no discount on it, and the store has an offer on its rice.
 */

afterEach(closeAllTestApps);

const BREAD = 'How much is the bread?';
const BREAD_ANSWER = 'The line price of bread is one hundred rupees, for one loaf.';
const DISCOUNTS = 'Are there any discounts?';
/** The offer of the store on the rice, in its two sentences, each printed as it is said. */
const RICE_OFFER = [
  'Rice has an offer of forty rupees off, which is not on your bill yet. (more)',
  'You can ask the cashier for it.',
];
const TOTAL = 'What is the total?';
const TOTAL_ANSWER = 'Your current total is one thousand one hundred forty rupees.';

/**
 * What is printed from the first typed question to the end of the input, in a solo demo whose items
 * were all scanned before that question.
 */
async function ask(...questions: readonly string[]): Promise<string[]> {
  const { code, terminal } = await runPipedDemo(await createTestApp(), ['/1', ...questions]);
  expect(code).toBe(0);
  expect(terminal.err.text()).toBe('');
  const lines = terminal.out.lines();
  const first = lines.indexOf(labelled(`You said: ${questions[0] ?? ''}`));
  const end = lines.indexOf(labelled('End of input.'));
  expect(first).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(first);
  return lines.slice(first, end);
}

/** One question and its one spoken answer, sentence by sentence, as printed. */
const exchange = (question: string, ...answer: readonly string[]): string[] => [
  labelled(`You said: ${question}`),
  ...answer.map(agent),
];

describe('questions about discounts in a typed call', () => {
  it('[F10] after a question about the bread, a question that names no item is about every discount', async () => {
    expect(await ask(BREAD, DISCOUNTS)).toEqual([
      ...exchange(BREAD, BREAD_ANSWER),
      ...exchange(DISCOUNTS, ...RICE_OFFER),
    ]);
  });

  it('[F10] asked twice in a row after the bread, it gets the same answer both times', async () => {
    expect(await ask(BREAD, DISCOUNTS, DISCOUNTS)).toEqual([
      ...exchange(BREAD, BREAD_ANSWER),
      ...exchange(DISCOUNTS, ...RICE_OFFER),
      ...exchange(DISCOUNTS, ...RICE_OFFER),
    ]);
  });

  it('[F10] with the total asked in between, it is still about every discount', async () => {
    expect(await ask(BREAD, TOTAL, DISCOUNTS)).toEqual([
      ...exchange(BREAD, BREAD_ANSWER),
      ...exchange(TOTAL, TOTAL_ANSWER),
      ...exchange(DISCOUNTS, ...RICE_OFFER),
    ]);
  });

  it('[F10] a question that points back is about the bread', async () => {
    const pointing = 'Is there a discount on it?';
    expect(await ask(BREAD, pointing)).toEqual([
      ...exchange(BREAD, BREAD_ANSWER),
      ...exchange(pointing, 'No item discount is listed for bread.'),
    ]);
  });
});
