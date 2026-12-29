import { describe, expect, it } from 'vitest';

import { yesNo, type YesNoQuestion } from './index.js';

/*
 * A yes is meant to send a request to a cashier, so the tests ask above all what is no yes. Every
 * list below is written out, not taken from the code.
 */

const QUESTIONS: readonly YesNoQuestion[] = ['draft', 'withdrawal', 'lane'];

/** What may stand beside a yes word, and one yes word three times. */
const BESIDE_YES = ['yes', 'yeah', 'yep', 'yup'].flatMap((word) => [
  `okay ${word}`,
  `${word} okay`,
  `ok ${word}`,
  `${word} ok`,
  `${word} thanks`,
  `${word} thank you`,
  `${word} correct`,
  `${word} that's right`,
  `${word} that is right`,
  `${word} ${word} ${word}`,
]);
const ANY_YES = [
  'yes',
  'yeah',
  'yep',
  'yup',
  'yes please',
  'please yes',
  'go ahead',
  'please go ahead',
  'yes go ahead',
  'yeah go ahead',
  'yes please go ahead',
  'please do',
  'yes please do',
  'yes yes',
  'yeah yeah',
  'go ahead go ahead',
  'please do please do',
  'yes please yes please',
  ...BESIDE_YES,
  'yes thats right',
  'yes please thank you',
];
const ACT_YES: Readonly<Record<YesNoQuestion, readonly string[]>> = {
  draft: ['send it', 'yes send it', 'yep send it please', 'send it send it'],
  withdrawal: ['withdraw it', 'yes withdraw it', 'please withdraw it'],
  lane: ['connect me', 'yes connect me', 'connect me please'],
};
const ANY_NO = [
  'no',
  'nope',
  'nah',
  'no no',
  'no no no',
  'no thanks',
  'no thank you',
  'no please',
  "don't",
  'dont',
  'don’t',
  'do not',
  "please don't",
  "no don't",
  'no do not',
  "no don't do it",
  'stop',
  'no stop',
  'stop stop',
];
const DROPS = ['cancel', 'cancel it', 'please cancel it', 'no cancel it', 'never mind'];
const ACT_NO: Readonly<Record<YesNoQuestion, readonly string[]>> = {
  draft: ["don't send it", 'do not send it', "no don't send it", 'no no don’t send it'],
  withdrawal: ["don't withdraw it", 'no do not withdraw it'],
  lane: ["don't connect me", 'no dont connect me'],
};

const NEITHER = [
  '',
  '   ',
  '...',
  'um',
  'please',
  'well',
  'um please',
  'do',
  'okay',
  'ok',
  'okay okay',
  'ok ok',
  'ok okay',
  'ok please',
  'ok go ahead',
  'ok that is right',
  'sure',
  'right',
  "that's right",
  'that is right',
  'correct',
  'thanks',
  'thank you',
  'hmm',
  'mm hmm',
  'uh huh',
  'uh-huh',
  'haan',
  'do it',
  'go on',
  'yes sir',
  'yes madam',
  'yes right',
  'correct yes',
  'thank you yes',
  "that's right yes",
  'yes that',
  "yes that's",
  'yes that is',
  'okay yes okay',
  'ok yes ok',
  'ok yes okay',
  'yes to all',
  'yes one',
  'yes 1',
  'yes ask him',
  'yes do',
  'yes do it',
  'please do it',
  'yes we’ll',
  'yes yes yes yes',
  'yes yes yes yes yes yes',
  'yes yes yeah',
  'yes yeah',
  'yes but not the rice',
  'yes wait',
  'yes no',
  'no yes',
  'yes the coffee',
  'go ahead and pay',
  'no problem',
  'no worries',
  'no idea',
  'no one',
  "don't know",
  "I don't know",
  "don't stop",
  'no wait',
  'no make it three',
  'no, the rice',
  'no 3',
  'no send it',
  'stop listening',
  'yesterday',
  '"yes"',
  'yes & no',
  'sí',
];

/** The words without "please", which says nothing of its own but in "please do". */
const withoutPlease = (phrase: string): string =>
  phrase
    .split(' ')
    .filter((word, at, words) => word !== 'please' || words[at + 1] === 'do')
    .join(' ');

/** A phrase as a transcript may write it. */
function written(phrase: string): string[] {
  const capital = phrase.charAt(0).toUpperCase() + phrase.slice(1);
  return [phrase, phrase.toUpperCase(), `${capital}.`, `  ${capital}!  `, `Um, ${phrase}.`];
}

describe('[F05][T06] a spoken yes', () => {
  it.each(QUESTIONS)('[F05][T06] is read from the listed forms at the %s question', (question) => {
    for (const phrase of [...ANY_YES, ...ACT_YES[question]].flatMap(written)) {
      expect(yesNo(phrase, question), phrase).toBe('yes');
    }
  });

  it('[F05][T06] naming an act counts only at the question it fits', () => {
    for (const question of QUESTIONS) {
      for (const other of QUESTIONS.filter((each) => each !== question)) {
        for (const phrase of ACT_YES[other]) {
          expect(yesNo(phrase, question), `${question}: ${phrase}`).toBe('unclear');
        }
      }
    }
  });

  it('[F05][T06] is not read from a question or an unfinished answer', () => {
    for (const question of QUESTIONS) {
      for (const phrase of [...ANY_YES, ...ACT_YES[question]]) {
        for (const end of ['?', '?!', ',', ' -', '–', '—', '…', '...', '. . .', ';', ':', ', um']) {
          expect(yesNo(phrase + end, question), phrase + end).toBe('unclear');
        }
      }
      expect(yesNo('Yes? Yes.', question)).toBe('unclear');
    }
  });

  it('[F05][T06] is never read from a yes mixed with other words', () => {
    const others = [
      'but wait okay ok sure right sir madam no not never stop cancel hmm oh and then if when',
      'maybe later now one two 2 3 the it that rice coffee him her them they cashier is what why',
      "how thanks sorry haan ji do done don't we'll make remove keep add all both pay",
    ].flatMap((line) => line.split(' '));
    let mixes = 0;
    for (const question of QUESTIONS) {
      const listed = new Set([...ANY_YES, ...ACT_YES[question]]);
      for (const yes of listed) {
        const words = yes.split(' ');
        for (const other of others) {
          for (let at = 0; at <= words.length; at += 1) {
            const mix = [...words.slice(0, at), other, ...words.slice(at)].join(' ');
            // One word more can make another listed form, such as "yes okay" or "please do".
            if (listed.has(withoutPlease(mix))) {
              expect(yesNo(mix, question), `${question}: ${mix}`).toBe('yes');
              continue;
            }
            expect(yesNo(mix, question), `${question}: ${mix}`).not.toBe('yes');
            expect(yesNo(mix.replaceAll(' ', ', '), question), mix).not.toBe('yes');
            mixes += 1;
          }
        }
      }
    }
    expect(mixes).toBeGreaterThan(5000);
  });

  it('[F05][T06] at an unknown question is read only from forms that name no act', () => {
    for (const name of ['', 'toString', '__proto__', undefined, null, 7]) {
      const question = name as unknown as YesNoQuestion;
      expect(yesNo('yes', question)).toBe('yes');
      expect(yesNo('no', question)).toBe('no');
      for (const phrase of [...Object.values(ACT_YES).flat(), 'cancel it']) {
        expect(yesNo(phrase, question), phrase).toBe('unclear');
      }
    }
  });
});

describe('[F05][T06] a spoken no', () => {
  it.each(QUESTIONS)('[F05][T06] is read from the listed forms at the %s question', (question) => {
    for (const phrase of [...ANY_NO, ...ACT_NO[question]].flatMap(written)) {
      expect(yesNo(phrase, question), phrase).toBe('no');
    }
  });

  it('[F05][T06] is read from "cancel" except at a withdrawal, where it can mean either', () => {
    for (const phrase of DROPS.flatMap(written)) {
      expect(yesNo(phrase, 'draft'), phrase).toBe('no');
      expect(yesNo(phrase, 'lane'), phrase).toBe('no');
      expect(yesNo(phrase, 'withdrawal'), phrase).toBe('unclear');
    }
    expect(yesNo("don't send it", 'withdrawal')).toBe('unclear');
  });

  it('[F05][T06] may trail off, since it only cancels, but is no question', () => {
    expect(yesNo('No, um,', 'draft')).toBe('no');
    expect(yesNo('No...', 'draft')).toBe('no');
    expect(yesNo('No?', 'draft')).toBe('unclear');
  });
});

describe('[F05][T06] anything else', () => {
  it.each(QUESTIONS)('[F05][T06] is unclear at the %s question', (question) => {
    for (const phrase of NEITHER) expect(yesNo(phrase, question), phrase).toBe('unclear');
  });

  it('[F05][T06] is unclear when it is too long', () => {
    for (const answer of ['yes', 'no']) {
      expect(yesNo(answer.padEnd(199), 'draft')).toBe(answer);
      expect(yesNo(answer.padEnd(200), 'draft')).toBe('unclear');
    }
  });
});
