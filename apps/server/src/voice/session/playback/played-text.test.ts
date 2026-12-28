import { describe, expect, it } from 'vitest';

import { PLAYED_TEXTS, comparePlayed, putTogether, type PlayedTexts } from './index.js';

const A = 'Your total is ninety rupees. There are two items.';
const B = 'Press 1 to send it.';

interface Case {
  readonly name: string;
  readonly played: readonly string[];
  readonly sent: readonly string[];
  readonly earlier?: readonly string[];
  readonly answer: PlayedTexts;
}

const CASES: readonly Case[] = [
  { name: 'one line in one piece', played: [A], sent: [A], answer: 'played' },
  { name: 'two lines in one piece', played: [`${A} ${B}`], sent: [A, B], answer: 'played' },
  { name: 'a line in many pieces', played: A.split(' '), sent: [A], answer: 'played' },
  {
    name: 'white space that differs',
    played: ['  Your total is\n ninety rupees.', '\tThere are  two items. '],
    sent: [A],
    answer: 'played',
  },
  { name: 'nothing was reported', played: [], sent: [A], answer: 'textShorter' },
  { name: 'only empty pieces', played: ['', ' ', '\n'], sent: [A], answer: 'textShorter' },
  { name: 'nothing was reported and nothing sent', played: [], sent: [], answer: 'textShorter' },
  { name: 'nothing but white space was sent', played: [''], sent: [' '], answer: 'textShorter' },
  { name: 'the end is missing', played: ['Your total is'], sent: [A], answer: 'textShorter' },
  {
    name: 'the last letter is missing',
    played: [A.slice(0, -2)],
    sent: [A],
    answer: 'textShorter',
  },
  { name: 'the last line is missing', played: [A], sent: [A, B], answer: 'textShorter' },
  { name: 'more than was sent', played: [A, B], sent: [A], answer: 'textLonger' },
  { name: 'a line twice', played: [A, A], sent: [A], answer: 'textLonger' },
  { name: 'the beginning is missing', played: ['two items.'], sent: [A], answer: 'textDiffers' },
  { name: 'the lines the other way round', played: [B, A], sent: [A, B], answer: 'textDiffers' },
  { name: 'another word', played: [A.replace('two', 'ten')], sent: [A], answer: 'textDiffers' },
  { name: 'another case', played: [A.toUpperCase()], sent: [A], answer: 'textDiffers' },
  { name: 'no full stop', played: [A.replaceAll('.', '')], sent: [A], answer: 'textDiffers' },
  { name: 'numbers in words', played: ['Press one to send it.'], sent: [B], answer: 'textDiffers' },
  {
    name: 'a space where a line has none',
    played: ['Your total is ninety ru', 'pees. There are two items.'],
    sent: [A],
    answer: 'textSpacing',
  },
  {
    name: 'no space where a line has one',
    played: ['Yourtotal is ninety rupees. There are two items.'],
    sent: [A],
    answer: 'textSpacing',
  },
  // Lines sent earlier that may be played first.
  {
    name: 'an earlier line was played first',
    played: [A, B],
    sent: [B],
    earlier: [A],
    answer: 'played',
  },
  {
    name: 'an earlier line was not played',
    played: [B],
    sent: [B],
    earlier: [A],
    answer: 'played',
  },
  {
    name: 'the second of two earlier lines was played first',
    played: [A, B],
    sent: [B],
    earlier: ['It is ready.', A],
    answer: 'played',
  },
  {
    name: 'both earlier lines were played, the other way round',
    played: [A, 'It is ready.', B],
    sent: [B],
    earlier: ['It is ready.', A],
    answer: 'textDiffers',
  },
  { name: 'only the earlier line', played: [A], sent: [B], earlier: [A], answer: 'textShorter' },
  { name: 'the same words, once', played: [A], sent: [A], earlier: [A], answer: 'sameWords' },
  { name: 'the same words, twice', played: [A, A], sent: [A], earlier: [A], answer: 'played' },
  {
    name: 'the same words three times, with two earlier lines',
    played: [A, A, A],
    sent: [A],
    earlier: [A, A],
    answer: 'played',
  },
  {
    name: 'the same words twice, with two earlier lines',
    played: [A, A],
    sent: [A],
    earlier: [A, A],
    answer: 'sameWords',
  },
  {
    name: 'an earlier line that has the words of both lines sent',
    played: [A, B],
    sent: [A, B],
    earlier: [`${A} ${B}`],
    answer: 'sameWords',
  },
  {
    name: 'only the earlier lines and no line sent',
    played: [A],
    sent: [],
    earlier: [A],
    answer: 'played',
  },
];

describe('[T06] the texts reported as played against the texts sent', () => {
  it.each(CASES)('[T06] $name: $answer', ({ played, sent, earlier = [], answer }) => {
    expect(comparePlayed(played, sent, earlier)).toBe(answer);
  });

  it('[T06] every answer is one of the fixed words, and each of them occurs', () => {
    expect(new Set(CASES.map(({ answer }) => answer))).toEqual(new Set(PLAYED_TEXTS));
  });

  it('[T06] texts are put together with one space for every run of white space, and none at the ends', () => {
    expect(putTogether([' a\n\n b ', '', '\tc'])).toBe('a b c');
    expect(putTogether([])).toBe('');
  });
});
