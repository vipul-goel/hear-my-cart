import { describe, expect, it } from 'vitest';

import { clauseStarts } from './clauses.js';

/*
 * Where a run of words without a mark is cut into clauses. A bar shows each cut that is expected.
 */

const ITEMS = new Set(['tea', 'teas', 'bread', 'breads', 'rice', 'coffee', 'coffees', 'instant']);

/** The words with a bar at each place where a clause begins. */
function cut(marked: string): string {
  const words = marked.split(' ').filter((word) => word !== '|');
  const starts = new Set(clauseStarts(words, (word) => ITEMS.has(word)));
  return words.map((word, at) => (starts.has(at) ? `| ${word}` : word)).join(' ');
}

const same = (all: readonly string[]) => all.map((marked) => [marked] as const);

describe('[F04] a clause that begins without a mark', () => {
  it.each(
    same([
      // A plain verb with its object, after words that are whole.
      'the tea came by mistake | kindly take it out',
      'the bread is stale | cancel it',
      'my bag is heavy | please leave the rice',
      'the bread is torn | swap it',
      'the tea price is wrong | please check',
      // Someone asked, a question, someone who does something, an amount.
      'the rice is not mine | can you remove it',
      'the bread looks old | how much is it',
      'i do not drink tea | they put it by mistake',
      'we are only two | one coffee is enough',
      'my guests are coming | three breads please',
      // What takes back or sets apart.
      'remove the bread | no leave it',
      'i was looking at the tea | do not add it',
      'give me coffee one | tea two',
      // Said by the caller, or by someone of theirs.
      'my wife says | take the rice off',
      'i told them | take the rice off',
    ]),
  )('[F04] %s', (marked) => {
    expect(cut(marked)).toBe(marked);
  });

  it.each(
    same([
      // A verb that belongs to the words before it.
      'can you take the bread off',
      'i want to remove the tea',
      'they took it off',
      'did they remove the bread',
      'ask them to take it off',
      'let the cashier check the price',
      'they are not letting me remove the tea',
      // What someone else said, saw or knows.
      'the lady said remove the bread',
      'i saw them take it off',
      'i thought you said remove the rice',
      'the lady told me take the bread off',
      // A noun that is also a verb, and a number that is no clause.
      'i asked for the price review',
      'my number is four',
      'the tea i bought',
    ]),
  )('[F04] "%s" is one clause', (words) => {
    expect(cut(words)).toBe(words);
  });

  it('[F04] the first word of a run is never a cut, and an empty run has none', () => {
    expect(clauseStarts([], () => false)).toEqual([]);
    expect(clauseStarts(['please', 'remove', 'it'], () => false)).toEqual([]);
  });
});
