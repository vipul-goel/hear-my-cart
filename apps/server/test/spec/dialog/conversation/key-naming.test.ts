import { describe, expect, it } from 'vitest';

import {
  EXCEPTIONS,
  namesAKey,
  wrongKeyNaming,
  type Before,
  type CallEvent,
} from './key-naming.js';

/*
 * The check of `key-naming.ts` itself: which lines it lets pass, and that it finds each kind of line
 * that names a key where it may not (docs/FEATURES.md, sections 6.5, 6.7 and 6.8). The walks over whole
 * calls are in `key-naming-walks.test.ts`.
 */

/** The questions alone, and as they are read: with how to answer them, or with the keys instead. */
const ASKS = 'Instant coffee, 200 g packet. Ask the cashier to change two packets to one?';
const OFFERS = 'Do you want to withdraw your request for instant coffee?';
const QUESTION = `${ASKS} Please say yes to send it, or no to cancel it.`;
const OFFER = `${OFFERS} Please say yes to withdraw it, or no to keep it.`;
const WITH_KEYS = `${ASKS} Say yes or no, or press 1 for yes, 2 for no.`;
const OFFER_WITH_KEYS = `${OFFERS} Say yes or no, or press 1 for yes, 2 for no.`;
const HASH_OR_HELP = 'Press the hash key for the keypad menu, or 0 for help.';
const NO_KEY_HERE = 'That key does nothing here. Press 0 for help.';
const HELP_KEYS =
  'Press 0 to hear these keys again, 3 for the total, 4 for the latest changes, 5 for discounts, 6 for your request status, 7 to repeat the last answer, star to pause speech, or the hash key for the keypad menu.';
const PAUSED =
  'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused. Press star to resume.';
const STOPPED =
  'The message was interrupted three times, so nothing was sent. Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.';
const STOPPED_OFFER =
  'The message was interrupted three times, so your request was not withdrawn. Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.';
/** Wrong: an offer is about a request that was sent. */
const STOPPED_OFFER_AS_IF_SENT = STOPPED_OFFER.replace(
  'your request was not withdrawn',
  'nothing was sent',
);
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
const WITHHELD_WITH_KEYS =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';
/** From this line on the call reads the question no more by itself. */
const GIVES_UP =
  'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.';
const GIVES_UP_OFFER =
  'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.';
/** For a yes that may have come too early, of a request and of an offer. */
const TOO_EARLY = 'That may have come too early, so nothing was sent. Let me ask again.';
const TOO_EARLY_OFFER =
  'That may have come too early, so your request was not withdrawn yet. Let me ask again.';
const CANNOT_CONFIRM =
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.';
/** What the caller can do then with the question that waits. */
const HEAR_REQUEST =
  'Say repeat or press 7 to hear the request again, or say no or press 2 to cancel it.';
const HEAR_OFFER =
  'Say repeat or press 7 to hear the offer again, or say no or press 2 to keep your request.';
const TRY_AGAIN = 'Say repeat or press 7 to try again, or say no or press 2 to cancel it.';
const TOTAL = 'Your current total is nine hundred rupees.';
/** STOPPED and WITHHELD as they are while speech is paused, and only then. */
const STOPPED_KEYS_ALONE =
  'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.';
const WITHHELD_KEYS_ALONE =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Press 7 to try again, or 2 to cancel it.';
const IN_MENU = 'In the keypad menu, please use the keys. Press 0 to leave it.';

/** The events of a record, one second apart. */
type Step =
  | readonly ['speech', string]
  /** The same over a reading, as far as the call can tell. */
  | readonly ['over', string]
  | readonly ['key', string]
  | readonly ['cut']
  | readonly ['bill', boolean]
  | readonly ['line', string, Before];

const record = (...steps: readonly Step[]): CallEvent[] =>
  steps.map((step, index): CallEvent => {
    const at = index * 1_000;
    switch (step[0]) {
      case 'speech':
        return { at, kind: 'speech', words: step[1] };
      case 'over':
        return { at, kind: 'speech', words: step[1], over: true };
      case 'key':
        return { at, kind: 'key', key: step[1] };
      case 'cut':
        return { at, kind: 'cut' };
      case 'bill':
        return { at, kind: 'bill', readable: step[1] };
      case 'line':
        return { at, kind: 'line', text: step[1], before: step[2] };
    }
  });

const wrongLines = (...steps: readonly Step[]): string[] =>
  wrongKeyNaming(record(...steps)).map(({ text }) => text);

/** The caller says something, and the call answers with these lines. */
const answered = (words: string, ...lines: readonly string[]): Step[] => [
  ['speech', words],
  ...lines.map((line) => ['line', line, 'speech'] as const),
];
const keyed = (key: string, ...lines: readonly string[]): Step[] => [
  ['key', key],
  ...lines.map((line) => ['line', line, 'key'] as const),
];
/** The call gives up on a question that nobody answered. No answer has failed. */
const givenUpInSilence = (question = QUESTION, line = GIVES_UP): Step[] => [
  ...answered('Make the coffee one.', question),
  ['line', CANNOT_CONFIRM, 'nothing'],
  ['line', question, 'nothing'],
  // A 1 whose reading was not heard to its end is no failed answer either.
  ...keyed('1', CANNOT_CONFIRM, question),
  ['line', line, 'nothing'],
];
/** The same after three yeses that did not count. */
const givenUpByVoice = (): Step[] => [
  ...answered('Make the coffee one.', QUESTION),
  ...answered('Yes.', CANNOT_CONFIRM, QUESTION),
  ...answered('Yes.', CANNOT_CONFIRM, WITH_KEYS),
  ...answered('Yes.', GIVES_UP),
];
const DID_NOT_CATCH = "Sorry, I didn't catch that.";
const FIRST_FAILURE = `${DID_NOT_CATCH} Please say it again.`;

describe('[T12][F08] what counts as naming a key', () => {
  it.each([
    'Press 6 for its status.',
    'Or press star.',
    'Use the hash key.',
    'You can say 3 for the total.',
    HELP_KEYS,
  ])('[T12][F08] "%s" does', (text) => {
    expect(namesAKey(text)).toBe(true);
  });

  it.each([
    'To hear the keys, say, which keys.',
    'That key does nothing here.',
    'That key came too early, so it did not count. Nothing was sent.',
    'You can use the keypad instead.',
    QUESTION,
    'Your bill now shows one packet. Your current total is nine hundred rupees.',
    'Pressed juice, one litre bottle. Ask the cashier to remove it?',
  ])('[T12][F08] "%s" does not', (text) => {
    expect(namesAKey(text)).toBe(false);
  });
});

describe('[T12][F08] lines the check must find', () => {
  const FOUND: readonly (readonly [title: string, line: string, ...steps: Step[]])[] = [
    [
      'the keypad options at a first model failure',
      `Sorry, I didn't catch that. ${HASH_OR_HELP}`,
      ...answered('hello there', `Sorry, I didn't catch that. ${HASH_OR_HELP}`),
    ],
    [
      '"Press 0" at a first refusal',
      "I can't help with that. Press 0 for help.",
      ...answered('sing a song', "I can't help with that. Press 0 for help."),
    ],
    [
      'the keypad options for a first sound with no words',
      `I did not catch that. ${HASH_OR_HELP}`,
      ['line', `I did not catch that. ${HASH_OR_HELP}`, 'nothing'],
    ],
    [
      'the keypad options at a second failure with an answer between the two',
      `Sorry, I didn't catch that. ${HASH_OR_HELP}`,
      ...answered('hello there', "Sorry, I didn't catch that. Please say it again."),
      ...answered('What is my total?', 'Your current total is nine hundred rupees.'),
      ...answered('hello there', `Sorry, I didn't catch that. ${HASH_OR_HELP}`),
    ],
    [
      'the same with a key that acted between the two',
      `Sorry, I didn't catch that. ${HASH_OR_HELP}`,
      ...answered('hello there', "Sorry, I didn't catch that. Please say it again."),
      ...keyed('3', 'Your current total is nine hundred rupees.'),
      ...answered('hello there', `Sorry, I didn't catch that. ${HASH_OR_HELP}`),
    ],
    [
      'the key for the status in answer to speech',
      'A request is already open. Press 6 for its status.',
      ...answered('Remove the tea.', 'A request is already open. Press 6 for its status.'),
    ],
    [
      'the words for the status in answer to a key',
      'A request is already open. You can ask for its status.',
      ...keyed('1', 'A request is already open. You can ask for its status.'),
    ],
    [
      'the words for the status while speech is paused',
      'A request is already open. You can ask for its status.',
      ...keyed('*', PAUSED),
      ...keyed('1', 'A request is already open. You can ask for its status.'),
    ],
    [
      'the key to repeat in the review total, said by itself',
      'Your basket is marked ready for checkout. Your current total is nine hundred rupees. Press 7 to hear it again.',
      [
        'line',
        'Your basket is marked ready for checkout. Your current total is nine hundred rupees. Press 7 to hear it again.',
        'nothing',
      ],
    ],
    [
      'the same after 8: the review total is always the call’s own',
      'Your basket is marked ready for checkout. Your current total is nine hundred rupees. Press 7 to hear it again.',
      ...keyed(
        '8',
        'Your basket is marked ready for checkout. Your current total is nine hundred rupees. Press 7 to hear it again.',
      ),
    ],
    [
      'the key for the status in the refused Ready, though a key was last',
      'Your basket cannot be marked ready yet, because your request for instant coffee is still open. Press 6 for its status.',
      ...keyed(
        '3',
        'Your basket cannot be marked ready yet, because your request for instant coffee is still open. Press 6 for its status.',
      ),
    ],
    [
      'the start of the call with a key',
      'Connected. Ask about your bill or press 0 for help.',
      ['line', 'Connected. Ask about your bill or press 0 for help.', 'nothing'],
    ],
    [
      'an alert with a key',
      'Bread was added. Press 4 for the latest changes.',
      ['line', 'Bread was added. Press 4 for the latest changes.', 'nothing'],
    ],
    ['help in answer to "help" that lists the keys', HELP_KEYS, ...answered('help', HELP_KEYS)],
    [
      'the question with its keys once a question about the bill was answered after "which keys"',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Which keys?', WITH_KEYS),
      ...answered('What is my total?', 'Your current total is nine hundred rupees.', WITH_KEYS),
    ],
    [
      'another question with its keys, though they were asked for at the one before',
      OFFER_WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Which keys?', WITH_KEYS),
      ...answered('What is the status?', 'Your request is on the screen.', OFFER_WITH_KEYS),
    ],
    [
      'the same question with its keys, when the one before it was sent',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Which keys?', WITH_KEYS),
      ...answered('Yes.', 'Sending your request.'),
      ...answered('Make the coffee one.', WITH_KEYS),
    ],
    [
      'the question with its keys, when they were asked for before there was a question',
      WITH_KEYS,
      ...answered('Which keys?', HELP_KEYS),
      ...answered('Make the coffee one.', WITH_KEYS),
    ],
    [
      'the question with its keys after 7, when nothing failed and nobody asked for them',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...keyed('7', WITH_KEYS),
    ],
    [
      'the same after one 1 that did not count',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...keyed('1', 'Nothing was sent yet. Let me ask again.', WITH_KEYS),
    ],
    [
      'the question with its keys after one failure and a question back',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('sing a song', "I can't help with that.", QUESTION),
      ...answered('that one', 'Do you mean instant coffee?', WITH_KEYS),
    ],
    [
      'the keypad offered for two questions back, when nothing was asked back',
      `You can use the keypad instead. ${HASH_OR_HELP}`,
      ...answered('that one', `You can use the keypad instead. ${HASH_OR_HELP}`),
    ],
    [
      'the keys alone in place of a question, in answer to a key',
      WITHHELD_KEYS_ALONE,
      ['bill', false],
      ...keyed('7', WITHHELD_KEYS_ALONE),
    ],
    [
      'the keypad offered for two questions back, when the bill was asked about in between',
      `You can use the keypad instead. ${HASH_OR_HELP}`,
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('What is my total?', 'Your current total is nine hundred rupees.'),
      ...answered('that one', `You can use the keypad instead. ${HASH_OR_HELP}`),
    ],
    [
      'the line for three interruptions of an offer that says that nothing was sent',
      STOPPED_OFFER_AS_IF_SENT,
      ...answered('Take back my request.', OFFER),
      ['cut'],
      ['cut'],
      ['cut'],
      ['line', STOPPED_OFFER_AS_IF_SENT, 'nothing'],
    ],
    [
      'the line for three interruptions of an offer, while a request waits',
      STOPPED_OFFER,
      ...answered('Make the coffee one.', QUESTION),
      ['cut'],
      ['cut'],
      ['cut'],
      ['line', STOPPED_OFFER, 'nothing'],
    ],
    [
      'the line for three interruptions of a request, while an offer waits',
      STOPPED,
      ...answered('Take back my request.', OFFER),
      ['cut'],
      ['cut'],
      ['cut'],
      ['line', STOPPED, 'nothing'],
    ],
    [
      'the question with its keys alone, in answer to a key',
      `${ASKS} Press 1 for yes, 2 for no.`,
      ...keyed('7', `${ASKS} Press 1 for yes, 2 for no.`),
    ],
    [
      'the keys alone after three interruptions, though a key was last',
      STOPPED_KEYS_ALONE,
      ['cut'],
      ['cut'],
      ['key', '7'],
      ['cut'],
      ['line', STOPPED_KEYS_ALONE, 'key'],
    ],
    [
      'words to say in place of a question while speech is paused',
      WITHHELD,
      ...keyed('*', PAUSED),
      ['bill', false],
      ...keyed('7', WITHHELD),
    ],
    [
      'words and keys in place of a question while speech is paused',
      WITHHELD_WITH_KEYS,
      ...keyed('*', PAUSED),
      ['bill', false],
      ...keyed('1', WITHHELD_WITH_KEYS),
    ],
    [
      'the keys in place of a question the first time, in answer to speech',
      WITHHELD_WITH_KEYS,
      ['bill', false],
      ...answered('Make the coffee one.', WITHHELD_WITH_KEYS),
    ],
    [
      'the same by itself, when the reading is tried again',
      WITHHELD_WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ['bill', false],
      ['cut'],
      ['line', WITHHELD_WITH_KEYS, 'nothing'],
    ],
    [
      'the same after 7, which asks for the reading',
      WITHHELD_WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ['bill', false],
      ...keyed('7', WITHHELD_WITH_KEYS),
    ],
    [
      'the same after the key of the menu that made the request',
      WITHHELD_WITH_KEYS,
      ...keyed('#', 'Keypad menu. Bread, one loaf. Press 1 to choose it, or 2 for the next item.'),
      ['bill', false],
      ...keyed('2', WITHHELD_WITH_KEYS),
    ],
    [
      'the same after one failed answer',
      WITHHELD_WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ['bill', false],
      ...answered('Okay.', "I can't help with that.", WITHHELD_WITH_KEYS),
    ],
    [
      'the same after one 1 that did not count',
      WITHHELD_WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ['bill', false],
      ...keyed('1', 'Nothing was sent yet. Let me ask again.', WITHHELD_WITH_KEYS),
    ],
    [
      'the same after an answer between two that failed',
      WITHHELD_WITH_KEYS,
      ['bill', false],
      ...answered('Make the coffee one.', WITHHELD),
      ...answered('Okay.', "I can't help with that.", WITHHELD),
      ...answered('What is my total?', 'I cannot check the bill right now.', WITHHELD),
      ...answered('Okay.', "I can't help with that.", WITHHELD_WITH_KEYS),
    ],
    [
      'the same for a new request, though the keys were asked for at the one before',
      WITHHELD_WITH_KEYS,
      ['bill', false],
      ...answered('Make the coffee one.', WITHHELD),
      ...answered('Which keys?', WITHHELD_WITH_KEYS),
      ...answered('No.', 'Request cancelled. Nothing was sent.'),
      ...answered('Make the coffee one.', WITHHELD_WITH_KEYS),
    ],
    [
      'the words in place of a question, though the bill can be checked',
      WITHHELD,
      ...answered('Make the coffee one.', WITHHELD),
    ],
    [
      'the words in place of a question, though the bill can be checked again',
      WITHHELD,
      ['bill', false],
      ['bill', true],
      ...answered('Make the coffee one.', WITHHELD),
    ],
    [
      'the words with the keys when the bill can be checked',
      WITHHELD_WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Which keys?', WITH_KEYS),
      ['bill', false],
      ['bill', true],
      ...answered('Repeat.', WITHHELD_WITH_KEYS),
    ],
    [
      'the question with its keys after a reminder in a silence and one "okay"',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ['line', 'Please say yes or no.', 'nothing'],
      ...answered('Okay.', 'Please say yes or no.', WITH_KEYS),
    ],
    [
      'the question with its keys after two silences and one failed answer',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ['line', CANNOT_CONFIRM, 'nothing'],
      ['line', QUESTION, 'nothing'],
      ['line', CANNOT_CONFIRM, 'nothing'],
      ['line', QUESTION, 'nothing'],
      ...answered('Okay.', "I can't help with that.", WITH_KEYS),
    ],
    [
      'the keys of the menu, when a question waits that is not read again',
      `Sorry, I didn't catch that. ${HASH_OR_HELP}`,
      ...givenUpByVoice(),
      ...answered('hello there', `Sorry, I didn't catch that. ${HASH_OR_HELP}`),
    ],
    [
      'the line for three interruptions after two of them and a yes over the question, which is none',
      STOPPED,
      ...answered('Make the coffee one.', QUESTION),
      ['over', 'What is my total?'],
      ['line', TOTAL, 'speech'],
      ['line', QUESTION, 'speech'],
      ['over', 'What is my total?'],
      ['line', TOTAL, 'speech'],
      ['line', QUESTION, 'speech'],
      ['over', 'Yes.'],
      ['line', 'Nothing was sent yet. Let me ask again.', 'speech'],
      ['line', STOPPED, 'speech'],
    ],
    [
      'the question with its keys after two failures and a question back, which sets the count to none',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('sing a song', "I can't help with that.", QUESTION),
      ...answered('sing a song', "I can't help with that.", WITH_KEYS),
      ...answered('that one', 'Do you mean instant coffee?'),
      ['line', WITH_KEYS, 'nothing'],
    ],
    [
      'the question with its keys after a failure, a question back and a failure',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('sing a song', "I can't help with that.", QUESTION),
      ...answered('that one', 'Do you mean instant coffee?'),
      ...answered('sing a song', "I can't help with that.", WITH_KEYS),
    ],
    [
      'the same when a 1 that did not count follows the question back',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('sing a song', "I can't help with that.", QUESTION),
      ...answered('that one', 'Do you mean instant coffee?'),
      ...keyed('1', 'Nothing was sent yet. Let me ask again.', WITH_KEYS),
    ],
    [
      'the question with its keys after the offer of the keypad and an answer about the bill: the offer is no wish for the keys',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('the other', 'You can use the keypad instead.', WITH_KEYS),
      ...answered('What is my total?', TOTAL, WITH_KEYS),
    ],
    [
      'the question with its keys after one yes, for which the call read it again twice',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Yes.', CANNOT_CONFIRM, QUESTION, CANNOT_CONFIRM, WITH_KEYS),
    ],
    [
      'the ways to go on at the first failure after a question back, though three yeses failed before',
      `${DID_NOT_CATCH} ${HEAR_REQUEST}`,
      ...givenUpByVoice(),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`),
    ],
    [
      'the question with its keys that "repeat" brings after three yeses and a question back',
      WITH_KEYS,
      ...givenUpByVoice(),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('Repeat.', CANNOT_CONFIRM, WITH_KEYS),
    ],
    [
      'the question without its keys right after the offer of the keypad',
      QUESTION,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('the other', 'You can use the keypad instead.', QUESTION),
    ],
    [
      'the same when it is asked for again',
      QUESTION,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('the other', 'You can use the keypad instead.', WITH_KEYS),
      ...answered('Repeat.', QUESTION),
    ],
    [
      'the same after one more failure',
      QUESTION,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('the other', 'You can use the keypad instead.', WITH_KEYS),
      ...answered('sing a song', "I can't help with that.", QUESTION),
    ],
    [
      'the question without its keys after the offer of the keypad once the call reads it no more by itself',
      QUESTION,
      ...givenUpInSilence(),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('the other', `You can use the keypad instead. ${HEAR_REQUEST}`),
      ...answered('Repeat.', QUESTION),
    ],
    [
      'a failure that names no key right after that offer',
      FIRST_FAILURE,
      ...givenUpInSilence(),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('the other', `You can use the keypad instead. ${HEAR_REQUEST}`),
      ...answered('hello there', FIRST_FAILURE),
    ],
    [
      'that offer without a key',
      'You can use the keypad instead.',
      ...givenUpInSilence(),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('the other', 'You can use the keypad instead.'),
    ],
    [
      'the question without its keys at the second failure in a row',
      QUESTION,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('sing a song', "I can't help with that.", QUESTION),
      ...answered('Yes.', TOO_EARLY, QUESTION),
    ],
    [
      'the question without its keys after a question back, though the caller asked for the keys before',
      QUESTION,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Which keys?', WITH_KEYS),
      ...answered('that one', 'Do you mean instant coffee?'),
      ['line', QUESTION, 'nothing'],
    ],
    [
      'the words alone in place of a question at the second failure in a row',
      WITHHELD,
      ['bill', false],
      ...answered('Make the coffee one.', WITHHELD),
      ...answered('Okay.', "I can't help with that.", WITHHELD),
      ...answered('Okay.', "I can't help with that.", WITHHELD),
    ],
    [
      'a second failure in a row that names no key once the call has given up on the question',
      FIRST_FAILURE,
      ...givenUpInSilence(),
      ...answered('hello there', FIRST_FAILURE),
      ...answered('hello there', FIRST_FAILURE),
    ],
    [
      'a second failure in a row that names no key, with nothing waiting',
      FIRST_FAILURE,
      ...answered('hello there', FIRST_FAILURE),
      ...answered('hello there', FIRST_FAILURE),
    ],
    [
      'a failure that names no key right after the offer of the keypad, with nothing waiting',
      FIRST_FAILURE,
      ...answered('that one', 'Do you mean tea?'),
      ...answered('the other', `You can use the keypad instead. ${HASH_OR_HELP}`),
      ...answered('hello there', FIRST_FAILURE),
    ],
    [
      'the keypad offered with the ways to go on, when help was given after the one question back',
      `You can use the keypad instead. ${HEAR_REQUEST}`,
      ...givenUpInSilence(),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('Help.', 'You can say no to cancel your request, or ask about your bill.'),
      ...answered('that one', `You can use the keypad instead. ${HEAR_REQUEST}`),
    ],
    [
      'the keypad offered with nothing waiting, when something the call cannot do came after the one question back',
      `You can use the keypad instead. ${HASH_OR_HELP}`,
      ...answered('that one', 'Do you mean tea?'),
      ...answered(
        'sing a song',
        "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.",
      ),
      ...answered('that one', `You can use the keypad instead. ${HASH_OR_HELP}`),
    ],
    [
      'the question with its keys, read by itself after one failure and a sound that was not caught',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('sing a song', "I can't help with that.", QUESTION),
      ['line', 'I did not catch that.', 'nothing'],
      ['line', WITH_KEYS, 'nothing'],
    ],
    [
      'the ways to go on at the first failure after a sound that was not caught',
      `${DID_NOT_CATCH} ${HEAR_REQUEST}`,
      ...givenUpInSilence(),
      ['line', 'I did not catch that. Please say it again.', 'nothing'],
      ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`),
    ],
    [
      'the question with its keys after one failure and "repeat", which is none',
      WITH_KEYS,
      ...givenUpInSilence(),
      ...answered('hello there', FIRST_FAILURE),
      ...answered('Repeat.', CANNOT_CONFIRM, WITH_KEYS),
    ],
    [
      'the keys in place of the question of a new request, asked for right after a sound cut in',
      WITHHELD_WITH_KEYS,
      ['bill', false],
      ...answered('Make the coffee one.', WITHHELD),
      ...answered('hello there', DID_NOT_CATCH, WITHHELD),
      ...answered('hello there', DID_NOT_CATCH, WITHHELD_WITH_KEYS),
      ['cut'],
      ...answered('Remove the tea.', WITHHELD_WITH_KEYS),
    ],
    [
      'the question with its keys, when the same request is asked for anew after two failures',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('hello there', DID_NOT_CATCH, QUESTION),
      ...answered('hello there', DID_NOT_CATCH, WITH_KEYS),
      ...answered('Make the coffee one.', WITH_KEYS),
    ],
    [
      'the same right after a sound cut in',
      WITH_KEYS,
      ...answered('Make the coffee one.', QUESTION),
      ...answered('hello there', DID_NOT_CATCH, QUESTION),
      ...answered('hello there', DID_NOT_CATCH, WITH_KEYS),
      ['cut'],
      ...answered('Make the coffee one.', WITH_KEYS),
    ],
    [
      'words to say after three interruptions while speech is paused',
      STOPPED,
      ...keyed('*', PAUSED),
      ['cut'],
      ['cut'],
      ['cut'],
      ['line', STOPPED, 'nothing'],
    ],
  ];

  it.each(FOUND.map(([title, line, ...steps]) => ({ title, line, steps })))(
    '[T12][F08] $title',
    ({ line, steps }) => {
      expect(wrongLines(...steps)).toEqual([line]);
    },
  );
});

describe('[T12][F08] the same lines where they belong', () => {
  const PASSES: readonly (readonly [title: string, ...steps: Step[]])[] = [
    ['the keys and an offer in answer to keys', ...keyed('0', HELP_KEYS), ...keyed('6', OFFER)],
    [
      'the question with its keys after 7, once they were asked for, and after a second 1 in vain',
      ...answered('Make the coffee one.', QUESTION),
      ...keyed('1', 'Nothing was sent yet. Let me ask again.', QUESTION),
      ...keyed('1', 'Nothing was sent yet. Let me ask again.', WITH_KEYS),
      ...answered('No.', 'Request cancelled. Nothing was sent.'),
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Which keys?', WITH_KEYS),
      ...keyed('7', WITH_KEYS),
    ],
    [
      'the question with its keys after a second yes that came too early',
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Yes.', TOO_EARLY, QUESTION),
      ...answered('Yes.', TOO_EARLY, WITH_KEYS),
      ...answered('Take back my request.', OFFER),
      ...answered('Yes.', TOO_EARLY_OFFER, OFFER),
      ...answered('Yes.', TOO_EARLY_OFFER, OFFER_WITH_KEYS),
    ],
    [
      'the keypad offered for a second question back, with the end of the request between the two',
      ...answered('Make the coffee one.', QUESTION),
      ...answered('that one', 'Do you mean instant coffee?'),
      ['line', 'That request timed out. Nothing was sent.', 'speech'],
      ...answered('hello there', FIRST_FAILURE),
      ...answered('that one', `You can use the keypad instead. ${HASH_OR_HELP}`),
    ],
    [
      'the second failure in a row, of another kind, with "One moment." and an alert between the two',
      ...answered('hello there', "Sorry, I didn't catch that. Please say it again."),
      ['line', 'Bread was added.', 'nothing'],
      ...answered('hello there', 'One moment.', "I can't help with that. Press 0 for help."),
      ...answered('hello there', `Sorry, I didn't catch that. ${HASH_OR_HELP}`),
    ],
    [
      'three interruptions by words over the readings, where the call cannot tell that they were over',
      ...answered('Make the coffee one.', QUESTION),
      ['over', 'What is my total?'],
      ['line', TOTAL, 'speech'],
      ['line', QUESTION, 'speech'],
      ['over', 'What is my total?'],
      ['line', TOTAL, 'speech'],
      ['line', QUESTION, 'speech'],
      ['over', 'that one'],
      ['line', 'Do you mean instant coffee?', 'speech'],
      ['line', STOPPED, 'speech'],
    ],
    [
      'the question without its keys after two failures and a question back, and with them after two more',
      ...answered('Make the coffee one.', QUESTION),
      ...answered('sing a song', "I can't help with that.", QUESTION),
      ...answered('sing a song', "I can't help with that.", WITH_KEYS),
      ...answered('that one', 'Do you mean instant coffee?', QUESTION),
      ...answered('sing a song', "I can't help with that.", QUESTION),
      ...answered('sing a song', "I can't help with that.", WITH_KEYS),
    ],
    [
      'the question with its keys from the offer of the keypad on, until the call understands a turn',
      ...answered('Make the coffee one.', QUESTION),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ['line', QUESTION, 'nothing'],
      ...answered('the other', 'You can use the keypad instead.', WITH_KEYS),
      ...answered('Repeat.', WITH_KEYS),
      ...keyed('7', WITH_KEYS),
      ...answered('hello there', DID_NOT_CATCH, WITH_KEYS),
      ...answered('What is my total?', TOTAL, QUESTION),
      ...answered('hello there', DID_NOT_CATCH, QUESTION),
    ],
    [
      'the same once the call reads the question no more by itself',
      ...givenUpInSilence(),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('the other', `You can use the keypad instead. ${HEAR_REQUEST}`),
      ...answered('Repeat.', WITH_KEYS),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('hello there', FIRST_FAILURE),
      ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`),
    ],
    [
      'the keys that the caller asked for, through a question back and the offer of the keypad',
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Which keys?', WITH_KEYS),
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ['line', WITH_KEYS, 'nothing'],
      ...answered('the other', 'You can use the keypad instead.', WITH_KEYS),
      ...answered('Help.', 'You can say yes or no, or ask about your bill.', WITH_KEYS),
    ],
    [
      'a first failure told again for a 7 and for "repeat", which is no second one',
      ...answered('hello there', FIRST_FAILURE),
      ...keyed('7', FIRST_FAILURE),
      ...answered('Repeat.', FIRST_FAILURE),
      ...answered('hello there', FIRST_FAILURE),
      ...answered('hello there', `Sorry, I didn't catch that. ${HASH_OR_HELP}`),
    ],
    [
      'the question with its keys after "okay" twice, with a reminder in a silence between the two',
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Okay.', 'Please say yes or no.', QUESTION),
      ['line', 'Please say yes or no.', 'nothing'],
      ...answered('Right.', 'Please say yes or no.', WITH_KEYS),
    ],
    [
      'a key with no action between two failures',
      ...answered('hello there', "Sorry, I didn't catch that. Please say it again."),
      ...keyed('1', NO_KEY_HERE),
      ...answered('hello there', `Sorry, I didn't catch that. ${HASH_OR_HELP}`),
    ],
    [
      'the question with the keys the caller asked for, after answers that state no fact of the bill',
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Which keys?', WITH_KEYS),
      ...answered('What is my total?', 'I cannot check the bill right now.', WITH_KEYS),
      ...answered('Remove the pears.', 'Pears are not on the bill.', WITH_KEYS),
    ],
    [
      'a question back, the keypad at the second one, and the failure after it',
      ...answered('that one', 'Do you mean tea?'),
      ...answered('the other', `You can use the keypad instead. ${HASH_OR_HELP}`),
      ...answered('hello there', `Sorry, I didn't catch that. ${HASH_OR_HELP}`),
    ],
    [
      'the keypad at the second question back, with words that were not caught between the two',
      ...answered('that one', 'Do you mean tea?'),
      ...answered('hello there', FIRST_FAILURE),
      ...answered('that one', `You can use the keypad instead. ${HASH_OR_HELP}`),
    ],
    [
      'the line for three interruptions, with a yes over the question between the second and the third',
      ...answered('Make the coffee one.', QUESTION),
      ['cut'],
      ['line', QUESTION, 'nothing'],
      ['cut'],
      ['line', QUESTION, 'nothing'],
      ['over', 'Yes.'],
      ['line', 'Nothing was sent yet. Let me ask again.', 'speech'],
      ['line', QUESTION, 'speech'],
      ['cut'],
      ['line', STOPPED, 'nothing'],
    ],
    [
      'the line for three interruptions of an offer',
      ...answered('Take back my request.', OFFER),
      ['cut'],
      ['cut'],
      ['cut'],
      ['line', STOPPED_OFFER, 'nothing'],
    ],
    [
      'everything while speech is paused',
      ...keyed('*', PAUSED),
      ['line', 'A request is already open. Press 6 for its status.', 'nothing'],
      [
        'line',
        'Your basket is marked ready for checkout. Your current total is nine hundred rupees. Press 7 to hear it again.',
        'nothing',
      ],
      ['bill', false],
      ...keyed('7', WITHHELD_KEYS_ALONE),
      ['cut'],
      ['cut'],
      ['cut'],
      ['line', STOPPED_KEYS_ALONE, 'nothing'],
    ],
    [
      'the words in place of a question in answer to 7, and the keys after them for a key in vain',
      ...answered('Make the coffee one.', QUESTION),
      ['bill', false],
      ...keyed('7', WITHHELD),
      ...keyed('1', WITHHELD_WITH_KEYS),
      ...keyed('5', WITHHELD_WITH_KEYS),
      ...keyed('7', WITHHELD),
      ['cut'],
      ['cut'],
      ['key', '7'],
      ['cut'],
      ['line', STOPPED, 'key'],
    ],
    [
      'the keys in place of a question once they were asked for, also by itself and after 7',
      ['bill', false],
      ...answered('Make the coffee one.', WITHHELD),
      ...answered('Which keys?', WITHHELD_WITH_KEYS),
      ...answered('What is my total?', 'I cannot check the bill right now.', WITHHELD_WITH_KEYS),
      ...keyed('7', WITHHELD_WITH_KEYS),
      ['cut'],
      ['line', WITHHELD_WITH_KEYS, 'nothing'],
      ['bill', true],
      ...answered('Repeat.', WITH_KEYS),
    ],
    [
      'the keys in place of a question from the second failed answer in a row on, whichever came first',
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Okay.', "I can't help with that.", QUESTION),
      ['bill', false],
      ...answered('Yes.', 'Nothing was sent yet. Let me ask again.', WITHHELD_WITH_KEYS),
      ...answered('Okay.', "I can't help with that.", WITHHELD_WITH_KEYS),
      ...answered('What is my total?', 'I cannot check the bill right now.', WITHHELD),
      ...answered('Okay.', "I can't help with that.", WITHHELD),
      ['bill', true],
      ...answered('Okay.', "I can't help with that.", WITH_KEYS),
    ],
    [
      'the word forms in answer to speech and by itself',
      ...answered('Remove the tea.', 'A request is already open. You can ask for its status.'),
      [
        'line',
        'Your basket is marked ready for checkout. Your current total is nine hundred rupees. Say repeat to hear it again.',
        'nothing',
      ],
    ],
    [
      'the review total after 8, in words',
      ...keyed(
        '8',
        'Your basket is marked ready for checkout. Your current total is nine hundred rupees. Say repeat to hear it again.',
      ),
    ],
  ];

  it.each(PASSES.map(([title, ...steps]) => ({ title, steps })))(
    '[T12][F08] $title',
    ({ steps }) => {
      expect(wrongLines(...steps)).toEqual([]);
    },
  );
});

/** For each exception: the line where it applies, and the same line where it does not. */
const EXCEPTED: Readonly<
  Record<
    keyof typeof EXCEPTIONS,
    { readonly line: string; readonly applies: readonly Step[]; readonly not: readonly Step[][] }
  >
> = {
  threeInterruptions: {
    line: STOPPED,
    applies: [
      ...answered('Make the coffee one.', QUESTION),
      ['cut'],
      ['cut'],
      ['cut'],
      ['line', STOPPED, 'nothing'],
      // Once the readings have stopped, one that was asked for and is cut off stops them again.
      ...answered('Repeat.', QUESTION),
      ['cut'],
      ['line', STOPPED, 'nothing'],
    ],
    not: [
      [['cut'], ['cut'], ['line', STOPPED, 'nothing']],
      answered('What is my total?', STOPPED),
      // Words over two readings only.
      [
        ...answered('Make the coffee one.', QUESTION),
        ['over', 'What is my total?'],
        ['line', QUESTION, 'speech'],
        ['over', 'What is my total?'],
        ['line', STOPPED, 'speech'],
      ],
      // The third reading was cut off by words, which have their own answer.
      [
        ...answered('Make the coffee one.', QUESTION),
        ['cut'],
        ['cut'],
        ['cut'],
        ...answered('What is my total?', STOPPED),
      ],
      // The readings have stopped, and none was cut off since.
      [
        ...answered('Make the coffee one.', QUESTION),
        ['cut'],
        ['cut'],
        ['cut'],
        ['line', STOPPED, 'nothing'],
        ...answered('Repeat.', QUESTION),
        ['line', STOPPED, 'nothing'],
      ],
      // What was cut off belongs to another question.
      [
        ...answered('Make the coffee one.', QUESTION),
        ['cut'],
        ['cut'],
        ...answered('What is the status?', 'Your request is on the screen.', OFFER),
        ['cut'],
        ['line', STOPPED, 'nothing'],
      ],
      [
        ...answered('Make the coffee one.', QUESTION),
        ['cut'],
        ['cut'],
        ['cut'],
        ['line', STOPPED, 'nothing'],
        ...answered('No.', 'Request cancelled. Nothing was sent.'),
        ...answered('Make the coffee one.', QUESTION),
        ['cut'],
        ['line', STOPPED, 'nothing'],
      ],
    ],
  },
  questionGivenUp: {
    line: `${DID_NOT_CATCH} ${HEAR_REQUEST}`,
    applies: [
      // The failures before the call gave up count too.
      ...givenUpByVoice(),
      ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`),
      ...answered('What is my total?', TOTAL),
      ...answered('hello there', FIRST_FAILURE),
      ...answered('sing a song', `I can't help with that. ${HEAR_REQUEST}`),
      ['bill', false],
      ...answered('hello there', `${DID_NOT_CATCH} ${TRY_AGAIN}`),
      ['bill', true],
      ...answered('What is my total?', TOTAL),
      // Two questions back bring them, whatever failed before.
      ...answered('that one', 'Do you mean instant coffee or filter coffee?'),
      ...answered('the other', `You can use the keypad instead. ${HEAR_REQUEST}`),
      ...answered('No.', 'Request cancelled. Nothing was sent.'),
      ...givenUpInSilence(OFFER, GIVES_UP_OFFER),
      ...answered('hello there', FIRST_FAILURE),
      ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_OFFER}`),
      ['bill', false],
      ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_OFFER}`),
    ],
    not: [
      // The first failure: the silence before it, and a 1 that could not count, are none.
      [...givenUpInSilence(), ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`)],
      // The first one after a turn that was understood.
      [
        ...givenUpByVoice(),
        ...answered('What is my total?', TOTAL),
        ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`),
      ],
      // The question is still read again by itself.
      [
        ...answered('Make the coffee one.', QUESTION),
        ...answered('Okay.', "I can't help with that.", QUESTION),
        ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`),
      ],
      // Nothing waits any more.
      [
        ...givenUpByVoice(),
        ...answered('No.', 'Request cancelled. Nothing was sent.'),
        ...answered('hello there', FIRST_FAILURE),
        ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`),
      ],
      // The ways on of another question, or of a bill in another state.
      [...givenUpByVoice(), ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_OFFER}`)],
      [...givenUpByVoice(), ...answered('hello there', `${DID_NOT_CATCH} ${TRY_AGAIN}`)],
      [
        ...givenUpByVoice(),
        ['bill', false],
        ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`),
      ],
      [
        ...givenUpInSilence(OFFER, GIVES_UP_OFFER),
        ...answered('hello there', FIRST_FAILURE),
        ...answered('hello there', `${DID_NOT_CATCH} ${HEAR_REQUEST}`),
      ],
      // The keypad is offered, and the call asked nothing back.
      [
        ...givenUpByVoice(),
        ...answered('that one', `You can use the keypad instead. ${HEAR_REQUEST}`),
      ],
    ],
  },
  keypadMenu: {
    line: IN_MENU,
    applies: [
      ...keyed('#', 'Keypad menu. Bread, one loaf. Press 1 to choose it, or 2 for the next item.'),
      ...answered('What is my total?', IN_MENU),
      ...keyed(
        '#',
        'A quantity must be from zero to ninety-nine. Enter the new quantity for bread, then press the hash key.',
      ),
      ...answered('What is my total?', IN_MENU),
    ],
    not: [
      answered('What is my total?', IN_MENU),
      [
        ...keyed('#', 'Keypad menu. Bread, one loaf. Press 1 to choose it, or 2 for the next.'),
        ...keyed('0', 'You left the keypad menu.'),
        ...answered('What is my total?', IN_MENU),
      ],
    ],
  },
  questionWithKeys: {
    line: WITH_KEYS,
    applies: [
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Okay.', "I can't help with that.", QUESTION),
      ...answered('Yes.', 'Nothing was sent yet. Let me ask again.', WITH_KEYS),
      ...answered('Repeat.', WITH_KEYS),
      ...answered('No.', 'Request cancelled. Nothing was sent.'),
      ...answered('Make the coffee one.', QUESTION),
      ...answered('Which keys?', WITH_KEYS),
      ['cut'],
      ['line', WITH_KEYS, 'speech'],
    ],
    not: [
      // A sound over a question that was read without its keys does not bring them.
      [...answered('Make the coffee one.', QUESTION), ['cut'], ['line', WITH_KEYS, 'speech']],
      answered('What is my total?', 'Your current total is nine hundred rupees.', WITH_KEYS),
      [
        ...answered('Okay.', "I can't help with that.", QUESTION),
        ...answered('What is my total?', 'Your current total is nine hundred rupees.', QUESTION),
        ...answered('Okay.', "I can't help with that.", WITH_KEYS),
      ],
      [
        ...answered('Make the coffee one.', QUESTION),
        ...answered('Which keys?', WITH_KEYS),
        ...answered('No.', 'Request cancelled. Nothing was sent.'),
        ...answered('Make the coffee one.', WITH_KEYS),
      ],
      answered('Make the coffee one.', WITH_KEYS),
      [['line', WITH_KEYS, 'nothing']],
    ],
  },
  pausedJustNow: {
    line: PAUSED,
    applies: answered('Stop listening.', PAUSED),
    not: [answered('What is my total?', 'Press star to resume.')],
  },
  keysAskedFor: {
    line: HELP_KEYS,
    applies: [
      ...answered('Which keys?', HELP_KEYS),
      ...answered('What is my total?', 'Your current total is nine hundred rupees.'),
      ...keyed('0', HELP_KEYS),
      ...answered('Repeat.', HELP_KEYS),
    ],
    not: [
      answered('What can I say?', HELP_KEYS),
      // The last answer was not the list of the keys.
      [
        ...keyed('0', HELP_KEYS),
        ...answered('What is my total?', 'Your current total is nine hundred rupees.'),
        ...answered('Repeat.', HELP_KEYS),
      ],
      [...keyed('0', HELP_KEYS), ...answered('Help.', HELP_KEYS)],
      [...answered('Which keys?', HELP_KEYS), ...answered('Help.', HELP_KEYS)],
      [
        ...answered('Which keys?', HELP_KEYS),
        ...answered('What is my total?', 'Your current total is nine hundred rupees.'),
        ...answered('Help.', HELP_KEYS),
      ],
    ],
  },
  keyWithoutActionAgain: {
    line: NO_KEY_HERE,
    applies: [...keyed('1', NO_KEY_HERE), ...answered('Repeat.', NO_KEY_HERE)],
    not: [
      answered('Repeat.', NO_KEY_HERE),
      [...keyed('1', NO_KEY_HERE), ...answered('What is my total?', NO_KEY_HERE)],
      [...keyed('1', NO_KEY_HERE), ...answered('Which keys?', NO_KEY_HERE)],
      // The last answer was another one.
      [
        ...keyed('1', NO_KEY_HERE),
        ...answered('What is my total?', 'Your current total is nine hundred rupees.'),
        ...answered('Repeat.', NO_KEY_HERE),
      ],
    ],
  },
};

describe('[T12][F08] help while a question waits', () => {
  it.each([
    'You can say yes or no, or ask about your bill. To hear the keys, say, which keys.',
    'You can say no to cancel your request, or ask about your bill. To hear the keys, say, which keys.',
    'You can say no to keep your request, or ask about your bill. To hear the keys, say, which keys.',
    'You can say no to cancel your request. To hear the keys, say, which keys.',
  ])('[T12][F08] "%s" names no key, and is found once it does', (line) => {
    expect(namesAKey(line)).toBe(false);
    expect(wrongLines(...answered('Help.', line))).toEqual([]);
    const withKey = line
      .replace('say no', 'say no or press 2')
      .replace('or no', 'or no, or press 2');
    expect(withKey).not.toBe(line);
    expect(wrongLines(...answered('Help.', withKey))).toEqual([withKey]);
  });
});

describe('[T12][F08] the lines that are excepted, each by name', () => {
  it('[T12][F08] there are seven, and a failure of the model is none of them', () => {
    expect(Object.keys(EXCEPTIONS).sort()).toEqual(Object.keys(EXCEPTED).sort());
    expect(Object.keys(EXCEPTIONS).join(' ')).not.toMatch(/model|recover|failure/i);
  });

  it.each(Object.entries(EXCEPTED))(
    '[T12][F08] %s: passes where it applies, and is found anywhere else',
    (_name, { line, applies, not }) => {
      expect(namesAKey(line)).toBe(true);
      expect(wrongLines(...applies)).toEqual([]);
      for (const steps of not) expect(wrongLines(...steps)).toHaveLength(1);
    },
  );

  it('[T12][F08] none of them covers a line of another', () => {
    const everywhere: readonly Step[] = [
      ['cut'],
      ['cut'],
      ['cut'],
      ['bill', false],
      ...keyed('#', 'Keypad menu. Bread, one loaf. Press 1 to choose it, or 2 for the next item.'),
    ];
    for (const line of [
      'Press 1 to send it.',
      `Sorry, I didn't catch that. ${HASH_OR_HELP}`,
      'A request is already open. Press 6 for its status.',
    ]) {
      expect(wrongLines(...everywhere, ...answered('hello there', line))).toEqual([line]);
    }
  });
});
