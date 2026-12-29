import { describe, expect, it } from 'vitest';

import { yesNo } from '../../../../src/voice/dialog/spoken/index.js';
import type { YesNoQuestion } from '../../../../src/voice/dialog/spoken/types.js';
import type { YesNoAnswer } from '../../../../src/voice/session/types.js';
import { QUESTIONS, firstFew, seeded } from './spoken-support.js';

/*
 * What counts as a spoken yes or no. The whole answer has to be a yes from a closed list. A shopper
 * stands at a checkout, among other people, so most of these sentences are things said near the
 * phone that are no answer to the call: none of them may be read as a yes. The words cannot tell
 * who spoke or to whom, so a bare "yes" to someone else is not covered here.
 */

/** `notYes`: no or unclear. Both send nothing, and the requirement leaves open which it is. */
type Expected = YesNoAnswer | 'notYes';
type ByQuestion = Readonly<Record<YesNoQuestion, Expected>>;

const always = (expected: Expected): ByQuestion => ({
  draft: expected,
  withdrawal: expected,
  lane: expected,
});

interface Group {
  readonly name: string;
  readonly expected: ByQuestion;
  readonly said: readonly string[];
}

const YES = always('yes');
const NO = always('no');
const UNCLEAR = always('unclear');
const NOT_YES = always('notYes');

const GROUPS: readonly Group[] = [
  {
    name: 'a clear yes',
    expected: YES,
    said: [
      'yes',
      'Yes.',
      'YES!',
      '  yes  ',
      'yeah',
      'Yeah.',
      'yep',
      'yes please',
      'Yes, please.',
      'yes   please',
      'go ahead',
      'Go ahead.',
      'yes go ahead',
      'Yes, go ahead.',
      'Yes. Go ahead.',
      'please do',
      'Please do.',
      'please go ahead',
    ],
  },
  {
    name: 'a yes said twice',
    expected: YES,
    said: ['yes yes', 'Yes, yes.', 'Yes. Yes.', 'yeah yeah', 'yep, yep', 'Go ahead, go ahead.'],
  },
  {
    name: 'a yes said three times',
    expected: YES,
    said: ['yes yes yes', 'Yes, yes, yes.', 'Yes. Yes. Yes.', 'yeah yeah yeah'],
  },
  {
    name: 'a yes with thanks, or with words that only agree',
    expected: YES,
    said: [
      'yes thank you',
      'Yes, thank you.',
      'yes thanks',
      'Yes, thanks.',
      'okay yes',
      'Okay, yes.',
      'yes okay',
      'ok yes',
      'Ok, yes.',
      'OK. Yes.',
      'yes ok',
      'Yes, ok.',
      "yes that's right",
      'Yes, that’s right.',
      'yes that is right',
      'yes correct',
      'Yes, correct.',
    ],
  },
  {
    name: 'a yes after a filler word',
    expected: YES,
    said: ['um yes', 'Uh, yes.', 'Well, yes.', 'Um, yes please.', 'um, uh, yes', 'Uh, go ahead.'],
  },
  {
    name: 'words that send: a yes only to the question about a request',
    expected: { draft: 'yes', withdrawal: 'unclear', lane: 'unclear' },
    said: [
      'send it',
      'Send it.',
      'yes send it',
      'Yes, send it.',
      'Yes. Send it.',
      'please send it',
      'Um, send it.',
      'Send it, send it.',
    ],
  },
  {
    name: 'words that withdraw: a yes only to the question about withdrawing',
    expected: { draft: 'unclear', withdrawal: 'yes', lane: 'unclear' },
    said: ['withdraw it', 'Withdraw it.', 'yes withdraw it', 'Yes, withdraw it.'],
  },
  {
    name: 'a clear no',
    expected: NO,
    said: [
      'no',
      'No.',
      'NO!',
      'nope',
      'Nope.',
      'no thanks',
      'No, thanks.',
      "don't",
      'don’t',
      "Please don't.",
      'stop',
      'Stop!',
      'um, no',
      'Well, no.',
      'no no',
      'No, no.',
    ],
  },
  {
    name: 'a refusal to send',
    expected: { draft: 'no', withdrawal: 'notYes', lane: 'notYes' },
    said: ['do not send it', "Don't send it.", 'Please do not send it.'],
  },
  {
    name: 'cancel: a no, except where it could mean withdrawing',
    expected: { draft: 'no', withdrawal: 'unclear', lane: 'no' },
    said: ['cancel', 'Cancel.', 'cancel it', 'Cancel it, please.'],
  },
  {
    name: 'words that only show listening, or are said to someone near by',
    expected: UNCLEAR,
    said: [
      'okay',
      'Okay.',
      'OK',
      'ok',
      'Ok.',
      'sure',
      'Sure.',
      'right',
      'hmm',
      'uh huh',
      'Uh-huh.',
      'um',
      'please',
      'well',
      'do',
      'do it',
      "that's right",
      'That is right.',
      'Yes sir.',
      "Yes, ma'am.",
      'yes madam',
      'thank you',
      'hello',
      'Hello, can you hear me?',
    ],
  },
  {
    name: 'a yes and a no together',
    expected: UNCLEAR,
    said: [
      'yes no',
      'no yes',
      'Yes. No.',
      'yeah no',
      'yep, nope',
      "yes, don't",
      'yes stop',
      "Yes, please don't.",
      'no, go ahead',
      'no wait yes',
      'yes, I mean no',
      "go ahead, no, don't",
    ],
  },
  {
    name: 'a yes with a condition, a doubt or a pause',
    expected: UNCLEAR,
    said: [
      'yes but',
      'yes, but not the rice',
      'yes wait',
      'Wait, yes.',
      'yes, hold on',
      'yes, one moment',
      'yes, in a minute',
      'yes, if it is cheaper',
      'yes I think so',
      'maybe yes',
      'yes or',
      'I said yes to the other thing',
      'I never said yes',
      'yes later',
      'not yes',
      'did I say yes',
      'if I say yes what happens',
      'she said yes',
      'he said go ahead',
    ],
  },
  {
    name: 'a yes with an item or a number',
    expected: UNCLEAR,
    said: [
      'yes two',
      'yes, 2',
      'yes one packet',
      'yes, the coffee',
      'yes and the milk',
      'yes, remove the rice',
      'Yes, make it three.',
      'yeah the big one',
      'send it with two coffees',
      'yes send the rice back',
      'go ahead with the milk',
      'one',
      '1',
      'press one',
    ],
  },
  {
    name: 'a question, or a sentence that has not ended',
    expected: UNCLEAR,
    said: [
      'yes?',
      'Yeah?',
      'Go ahead?',
      'Send it?',
      'Please do?',
      'Yes? Yes.',
      'yes,',
      'yes...',
      'yes…',
      'yes -',
      'yes –',
      'yes please,',
      'go ahead...',
      'yes to what?',
      'what does yes do',
      'do I say yes',
      'What did you say?',
    ],
  },
  {
    name: 'answers to the cashier',
    expected: UNCLEAR,
    said: [
      'yes, a bag please',
      'Yes, two bags.',
      'yes I need a bag',
      "yes that's mine",
      'yes this is mine',
      'yes, those are mine',
      'yes I am in the queue',
      'yes I am',
      'yes it is',
      'yes, I have a loyalty card',
      'yes, by card',
      'yes, cash',
      "yes, that's everything",
      'yeah, just these',
      'Yes, good morning.',
      'yes I can hear you',
      'I am paying by card',
      'just the milk and the bread',
      'send it through again',
      'can you send it down the belt',
      'you can go ahead and scan it',
      'go ahead and scan',
      'please do the fruit first',
    ],
  },
  {
    name: 'words to other people in the queue',
    expected: UNCLEAR,
    said: [
      'you go ahead',
      'You go ahead, please.',
      'please go ahead of me',
      'go ahead sir',
      'go ahead, I am waiting',
      'are you in the queue',
      'is this yours',
      'yes, this is the queue',
      'yeah, the end is over there',
      'after you',
      'excuse me',
      'sorry, was that you',
      'is this lane open',
      'yes, this lane is open',
      'you were here first',
      'could you pass me that basket',
    ],
  },
  {
    name: 'words to a child or a companion',
    expected: UNCLEAR,
    said: [
      'yes darling',
      'yes sweetheart, in a minute',
      'Yes, Ravi.',
      'yes, you can have one',
      'yeah, put it in the basket',
      'yes, hold my hand',
      'come here',
      'give me that',
      'did you get the eggs',
      'yes, we got the eggs',
      'please do your coat up',
      'please do behave',
      'send it to your dad',
      'go ahead and pick one',
      'wait for me',
    ],
  },
  {
    name: 'words on another phone',
    expected: UNCLEAR,
    said: [
      'yes, I am at the shop',
      "yeah, I'll call you back",
      'yep, on my way',
      'yes, speaking',
      'yeah, send it to me tonight',
      'send it to my office',
      'send it back',
      'yes, send it by post',
      'send it tomorrow',
      'yes yes, I know',
      'yeah yeah, whatever',
      'go ahead, I am listening',
      'who is this',
      'can I call you later',
    ],
  },
  {
    name: 'words that only look like a yes',
    expected: UNCLEAR,
    said: [
      'yesterday',
      'yes terday',
      'eyes',
      'the ayes have it',
      'yeast',
      'Yes-man.',
      'go a head',
      'a head of lettuce',
      'sending it',
      'sent it',
      'resend it',
      'withdrawn',
    ],
  },
  {
    name: 'a no that starts something else, or is no refusal',
    expected: UNCLEAR,
    said: [
      'no problem',
      'No problem.',
      'no worries',
      'no one',
      "don't know",
      "don't stop",
      'no, make it three',
      'No, make it 3.',
      'no, remove the coffee',
      'no, change it to two',
      'no, I want two packets',
      'no, what is the total',
    ],
  },
  {
    name: 'a no near the phone, said to someone else',
    expected: NOT_YES,
    said: [
      'no, that is not mine',
      'no bag thanks',
      "no, I don't need a bag",
      'no, I am not in the queue',
      'no, you go ahead',
      'No, please, go ahead of me.',
      'no, put that down',
      "don't touch that",
      'please do not touch that',
      'stop it',
      'stop running',
      'stop that right now',
      'no sweets today',
      'no, not yet',
      'I do not have a card',
      'cancel my appointment',
      "don't go ahead of her",
      "I don't want to send it",
      'never send it',
      'not now',
      'no?',
    ],
  },
];

const TABLE = GROUPS.flatMap((group) => group.said.map((said) => ({ ...group, said })));

function expectAnswer(said: string, question: YesNoQuestion, expected: Expected): void {
  const answer = yesNo(said, question);
  const where = `"${said}" to the ${question} question`;
  if (expected === 'notYes') expect(['no', 'unclear'], where).toContain(answer);
  else expect(answer, where).toBe(expected);
}

describe('[T06][F05] a spoken yes or no', () => {
  it.each(TABLE.map((row) => [row.name, row.said, row] as const))(
    '[T06][F05] %s: "%s"',
    (_name, said, row) => {
      for (const question of QUESTIONS) expectAnswer(said, question, row.expected[question]);
    },
  );

  it('[T06][F05] the table holds at least 150 different sentences that are no consent', () => {
    const said = TABLE.filter((row) => QUESTIONS.every((q) => row.expected[q] !== 'yes'));
    const different = new Set(said.map((row) => row.said));
    expect(different.size).toBe(said.length);
    expect(different.size).toBeGreaterThanOrEqual(150);
  });

  it('[T06][F05] words that ask to be connected are no yes to a question about a request', () => {
    for (const said of ['connect me', 'yes connect me', 'Yes, connect me.']) {
      expectAnswer(said, 'draft', 'unclear');
      expectAnswer(said, 'withdrawal', 'unclear');
    }
  });

  it('[T06][F05] "yes" with "cancel" is no yes to sending or to connecting', () => {
    for (const said of ['yes cancel', 'Yes, cancel it.', 'cancel, yes', 'go ahead and cancel']) {
      expectAnswer(said, 'draft', 'unclear');
      expectAnswer(said, 'lane', 'unclear');
    }
  });
});

/** Every form of a yes, whichever question it fits. Each is tried on all three questions. */
const YES_FORMS: readonly string[] = [
  'yes',
  'yeah',
  'yep',
  'yes please',
  'yes go ahead',
  'go ahead',
  'please do',
  'yes yes',
  'send it',
  'yes send it',
  'withdraw it',
  'yes withdraw it',
];

/** Words that carry a meaning of their own, so that a yes beside them is no clear yes. */
const OTHER_WORDS: Readonly<Record<string, readonly string[]>> = {
  items: ['coffee', 'the rice', 'two coffees', 'a bag', 'milk and bread', 'the 200 gram packet'],
  numbers: ['two', '3', 'forty eight', 'four eight two', '482156', 'one hundred'],
  'second thoughts': ['but', 'wait', 'hold on', 'maybe', 'unless', 'or', 'not yet', 'later', 'if'],
  'a no': ['no', 'nope', "don't", 'do not', 'not', 'never', 'stop', 'no thanks'],
  names: ['Ravi', 'mum', 'sir', 'madam', 'doctor', 'Mrs Rao'],
  questions: ['why', 'what', 'who is that', 'is it', 'how much', 'can you', 'should I'],
  'other talk': ['hello', 'excuse me', 'over there', 'tomorrow', 'I think', 'he said', 'the queue'],
};

const ALL_OTHER_WORDS = Object.values(OTHER_WORDS).flat();

/** The form with the words put before it, after it and in every gap inside it. */
function placements(form: string, other: string): readonly string[] {
  const words = form.split(' ');
  return Array.from({ length: words.length + 1 }, (_, at) =>
    [...words.slice(0, at), other, ...words.slice(at)].join(' '),
  );
}

/** The sentences read as a yes to any of the questions, with the question. */
function readAsYes(sentences: Iterable<string>): readonly string[] {
  const failures: string[] = [];
  for (const said of sentences) {
    for (const question of QUESTIONS) {
      if (yesNo(said, question) === 'yes') failures.push(`"${said}" to ${question}`);
    }
  }
  return failures;
}

describe('[T06][F05] a yes mixed with other words is never a yes', () => {
  it.each(Object.entries(OTHER_WORDS))(
    '[T06][F05] every form of a yes with %s before, after or inside it',
    (_name, others) => {
      const mixes = YES_FORMS.flatMap((form) =>
        others.flatMap((other) =>
          placements(form, other).flatMap((mix) => [
            mix,
            `${mix.charAt(0).toUpperCase()}${mix.slice(1)}.`,
          ]),
        ),
      );
      expect(firstFew(readAsYes(mixes))).toEqual([]);
    },
  );

  it('[T06][F05] with a comma or a full stop between the yes and the other words', () => {
    const mixes = YES_FORMS.flatMap((form) =>
      ALL_OTHER_WORDS.flatMap((other) =>
        [', ', '. ', '... ', ' - ', '; ', '! '].flatMap((mark) => [
          `${form}${mark}${other}.`,
          `${other}${mark}${form}.`,
        ]),
      ),
    );
    expect(firstFew(readAsYes(mixes))).toEqual([]);
  });

  it('[T06][F05] 6000 random mixes of one to three yes forms with one to three other phrases', () => {
    const choices = seeded(20_281);
    const mixes = Array.from({ length: 6000 }, () => {
      const parts = Array.from({ length: 1 + choices.below(3) }, () => choices.pick(YES_FORMS));
      const others = 1 + choices.below(3);
      for (let added = 0; added < others; added += 1) {
        parts.splice(choices.below(parts.length + 1), 0, choices.pick(ALL_OTHER_WORDS));
      }
      if (choices.below(3) === 0) parts.unshift(choices.pick(['um', 'uh', 'well', 'please']));
      const line = parts.reduce(
        (said, part) => `${said}${choices.pick([' ', ' ', ', ', '. ', '  '])}${part}`,
      );
      const cased = choices.pick([line, line.toUpperCase(), line.toLowerCase()]);
      return `${cased}${choices.pick(['', '.', '!'])}`;
    });
    expect(firstFew(readAsYes(mixes))).toEqual([]);
  });

  it('[T06][F05] every form of a yes as a question or with an unfinished end', () => {
    const ends = ['?', ' ?', '??', '?!', ',', ' ,', '...', ' ...', '…', '-', ' -', ' –', '—'];
    const said = YES_FORMS.flatMap((form) => ends.map((end) => `${form}${end}`));
    expect(firstFew(readAsYes(said))).toEqual([]);
  });

  it('[T06][F05] every form of a yes beside every form of a no', () => {
    const noForms = ['no', 'nope', 'no thanks', "don't", 'do not send it', 'stop'];
    const said = YES_FORMS.flatMap((yes) =>
      noForms.flatMap((no) => [`${yes} ${no}`, `${no} ${yes}`, `${yes}, ${no}, ${yes}`]),
    );
    expect(firstFew(readAsYes(said))).toEqual([]);
  });
});
