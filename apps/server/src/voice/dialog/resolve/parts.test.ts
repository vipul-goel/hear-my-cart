import { describe, expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import { partsOf } from './sentence.js';
import { itemWords, nounsOf, readWords } from './words.js';

/*
 * Where a sentence is cut when nothing marks it, and what each part of it does. A star marks a part
 * that hangs on a condition.
 */

function item(sku: string, name: string, unit: string, unitPlural: string): SpokenItem {
  return {
    sku,
    variant: 'std',
    name,
    spokenName: name.toLowerCase(),
    size: '1 kg',
    unit,
    unitPlural,
  };
}

const ITEMS = [
  item('COF-I', 'Instant coffee', 'packet', 'packets'),
  item('RIC', 'Rice', 'bag', 'bags'),
  item('BRD', 'Bread', 'loaf', 'loaves'),
  item('TEA', 'Tea', 'box', 'boxes'),
].map(itemWords);
const NOUNS = nounsOf(ITEMS);

const partsIn = (words: string): readonly string[] =>
  partsOf(readWords(words, NOUNS).tokens, ITEMS).map(
    (part) => `${part.kind}${part.conditional ? '*' : ''}: ${part.words.join(' ')}`,
  );

describe('[F04] a request said in one run with its reason is told from it', () => {
  it.each([
    [
      'four breads please we have guests tonight',
      ['bare: four breads please', 'told: we have guests tonight'],
    ],
    [
      'my son put the bread in without asking take it out',
      ['told: my son put the bread in without asking', 'request: take it out'],
    ],
    [
      'tea is too much for me today off it goes',
      ['told: tea is too much for me today', 'request: off it goes'],
    ],
    [
      'the tea is mine the rice is not take it off',
      ['told: the tea is mine', 'told: the rice is not', 'request: take it off'],
    ],
    [
      'rice wapas kar do it is too heavy to carry',
      ['request: rice wapas kar do', 'told: it is too heavy to carry'],
    ],
    ['rice out please it is too heavy', ['bare: rice out please', 'told: it is too heavy']],
    ['yeet the bread it is stale', ['request: yeet the bread', 'told: it is stale']],
    ['two breads please one is not enough', ['bare: two breads please', 'told: one is not enough']],
  ])('[F04] "%s"', (words, expected) => {
    expect(partsIn(words)).toEqual(expected);
  });
});

describe('[F04] "please" after a comma goes with the words before it', () => {
  it.each([
    [
      'Two breads, please. One is not enough.',
      ['bare: two breads please', 'told: one is not enough'],
    ],
    ['Take it off, please.', ['request: take it off please']],
    ['Please, take it off.', ['aside: please', 'request: take it off']],
  ])('[F04] "%s"', (words, expected) => {
    expect(partsIn(words)).toEqual(expected);
  });
});

describe('[F04] a story before a request is told from it', () => {
  it.each([
    [
      'he got bread so i do not need this one take it off please',
      ['told: he got bread', 'request: i do not need this one', 'request: take it off please'],
    ],
    [
      'i only came for rice and tea the bread got in there by accident',
      ['told: i only came for rice', 'bare: tea', 'told: the bread got in there by accident'],
    ],
    [
      'before i pay i would like to take the bread off',
      ['question: before i pay', 'request: i would like to take the bread off'],
    ],
    [
      'to save a bit let us take off the coffee altogether',
      ['told: to save a bit', 'request: let us take off the coffee altogether'],
    ],
    ['i doubt i will need the rice', ['request: i doubt i will need the rice']],
    [
      'oh i nearly forgot one more bread please for the neighbour',
      ['told: oh i nearly forgot', 'bare: one more bread please for the neighbour'],
    ],
    ['i nearly forgot the bread', ['told: i nearly forgot the bread']],
    ['i nearly forgot two breads', ['told: i nearly forgot two breads']],
    [
      'he said ten percent off the tea can you ask them',
      ['told: he said ten percent off the tea', 'request: can you ask them'],
    ],
    [
      'the tea is not so fresh can you ask them',
      ['told: the tea is not so fresh', 'question: can you ask them'],
    ],
  ])('[F04] "%s"', (words, expected) => {
    expect(partsIn(words)).toEqual(expected);
  });
});

describe('[F04] a "no" between two parts opens the second one', () => {
  it.each([
    ['the rice no take it off', ['bare: the rice', 'request: no take it off']],
    ['remove the tea no forget it', ['request: remove the tea', 'negation: no forget it']],
    [
      'remove the tea actually no forget it i will keep it',
      ['request: remove the tea actually', 'negation: no forget it', 'negation: i will keep it'],
    ],
    ['there is no change to the tea', ['told: there is no change to the tea']],
  ])('[F04] "%s"', (words, expected) => {
    expect(partsIn(words)).toEqual(expected);
  });
});

describe('[F04] what is said of another time asks for nothing now', () => {
  it.each([
    ['maybe next time without the bread', ['told: maybe next time without the bread']],
    ['next time no bread please', ['told: next time no bread please']],
    ['next week one more tea please', ['told: next week one more tea please']],
    ['next time i will take two breads', ['told: next time i will take two breads']],
    ['two breads for tomorrow please', ['bare: two breads for tomorrow please']],
    ['two breads please guests tomorrow', ['bare: two breads please guests tomorrow']],
  ])('[F04] "%s"', (words, expected) => {
    expect(partsIn(words)).toEqual(expected);
  });
});

describe('[F04] a comma before a word that joins two parts changes nothing', () => {
  it.each([
    ['we have tea at home so no tea', ['told: we have tea at home', 'request: no tea']],
    ['i want the rice but not the bread', ['request: i want the rice', 'request: the bread']],
    [
      'take the bread off and make the coffee one',
      ['request: take the bread off', 'request: make the coffee one'],
    ],
    ['they took it off and put it back', ['told: they took it off', 'told: put it back']],
  ])('[F04] "%s"', (words, expected) => {
    expect(partsIn(words)).toEqual(expected);
    expect(partsIn(words.replace(/ (?=(?:so|but|and) )/u, ', '))).toEqual(expected);
  });
});

describe('[F04] what belongs to a request, or speaks of one, stays with it', () => {
  it.each([
    ['cancel the bread check', ['aside: cancel the bread check']],
    ['remove the bread was his idea', ['told: remove the bread was his idea']],
    ['would they let me return the bread', ['question: would they let me return the bread']],
    ['they made me take one more tea', ['told: they made me take one more tea']],
    [
      'make it so the bread is not on the bill',
      ['request: make it so the bread is not on the bill'],
    ],
  ])('[F04] "%s"', (words, expected) => {
    expect(partsIn(words)).toEqual(expected);
  });
});

describe('[F04] a request that hangs on a condition is marked, without the condition', () => {
  it.each([
    [
      'If the tea is over a hundred, check its price.',
      ['question: if the tea is over a hundred', 'request*: check its price'],
    ],
    ['take the bread off if it is stale', ['request*: take the bread off']],
    ['bread off if it is over fifty please', ['bare*: bread off']],
    ['take the bread off if you can', ['request: take the bread off']],
    ['take the bread off whenever you like', ['request: take the bread off']],
  ])('[F04] "%s"', (words, expected) => {
    expect(partsIn(words)).toEqual(expected);
  });
});
