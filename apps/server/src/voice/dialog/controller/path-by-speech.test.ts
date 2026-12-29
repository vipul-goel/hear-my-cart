import { afterEach, describe, expect, it } from 'vitest';

import { relayMessages } from '../../twilio/messages/index.js';
import {
  KEYS_IN_CODE_ENTRY,
  NOT_ACCEPTED,
  NOT_CONNECTED,
  NOT_UNDERSTOOD,
  PAIRING_UNAVAILABLE,
  START_AGAIN,
  WAITING_FOR_CASHIER,
  allSixPrompt,
  codePrompt,
} from '../../templates/pairing/index.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import { DROP_AT_LATEST_MS, SO_FAR_AT_LATEST_MS } from '../pairing/index.js';
import {
  CODE,
  LANE,
  LANE_ALONE,
  QUESTION,
  QUESTION_WITH_KEYS,
  SPOKEN_CODE,
} from '../pairing/test-support.js';
import {
  KEYS_AT_WELCOME,
  LONGEST_WAIT_MS,
  estimatedSpeakingMs,
  notUnderstoodAtWelcome,
} from '../welcome/index.js';
import {
  WELCOME_SILENCE_MS,
  WELCOME_TO_GOODBYE_MS,
  conversationHarness,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';
import { CONNECTED, SOLO_STARTED } from './words.js';

/*
 * A call that goes from the welcome to its bill by speech (docs/FEATURES.md, F01 and section 8
 * "Before pairing"), through the real conversation, its real dialogs and a real call session, over
 * fake facades of a call that has not paired and whose cashier has handed out one code. What the
 * call hears is what was sent to the caller.
 *
 * After each test every call it built is checked: nothing said before the link reached the resolver
 * or the language model, and the log holds no word of a number, no store and no lane. The harness
 * checks that it holds no digit.
 */

/** Without a sign of the caller for this long, the call says how many digits it has heard. */
const SO_FAR_MS = 3_000;
/** Without more digits for this long, those said before are dropped. */
const DROPPED_MS = 10_000;

/** A code that nobody handed out, as a caller says it, and as the call says it back. */
const WRONG_CODE = '294650';
const SPOKEN_WRONG_CODE = 'Two nine four, six five oh.';
const WRONG_CODE_HEARD = 'I heard two, nine, four, six, five, zero.';
const REFUSED = `${NOT_ACCEPTED} ${WRONG_CODE_HEARD} ${codePrompt()}`;

/** Every word of a digit or a count. No fixed log line holds one. */
const NUMBER_WORDS =
  /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|double|triple)\b/i;
/** Every word of a store or a lane. */
const PLACE_WORDS = /\b(?:lane|store|demo)\b/i;
/** The session's own notice after three platform errors in a row. */
const FEED_LOSS = 'There is a connection problem. I cannot give current bill details right now.';
/** Speech that chooses, enters and answers nothing. */
const CHATTER = 'marmalade with gherkins';
const CHATTER_WORDS = /marmalade|gherkins/i;

const callsOfThisTest: ConversationHarness[] = [];

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    const linked = h.trace.indexOf('facade session.startSolo');
    const before = linked === -1 ? h.trace : h.trace.slice(0, linked);
    expect(
      before.filter((entry) => entry === 'resolver.resolve'),
      'speech handed to the resolver before the link',
    ).toEqual([]);
    expect(h.intents.calls, 'requests to the language model').toBe(0);
    const logged = h.capture.textWithoutLoggerNumbers();
    expect(logged, 'a log line holds a word of a number').not.toMatch(NUMBER_WORDS);
    expect(logged, 'a log line holds a store or a lane').not.toMatch(PLACE_WORDS);
    expect(logged, 'a log line holds what the caller said').not.toMatch(CHATTER_WORDS);
  }
});

/** A new call that has not paired, before anything was sent. */
function newCall(options: ConversationHarnessOptions = {}): ConversationHarness {
  const h = conversationHarness({ pairing: { code: CODE, lane: LANE }, ...options });
  callsOfThisTest.push(h);
  return h;
}

/** Moves time on by `ms` and gives the lines sent since the last look. */
async function heard(h: ConversationHarness, ms = 0): Promise<string[]> {
  await h.settle(ms);
  return h.fresh();
}

/** The caller says this; the lines it gets. */
function says(h: ConversationHarness, words: string): Promise<string[]> {
  h.speak(words);
  return heard(h);
}

/** The platform's event that the caller began to speak. */
function callerSpeaks(h: ConversationHarness): void {
  const event = relayMessages.parseInbound(
    JSON.stringify({ type: 'info', name: 'clientSpeaking', value: 'on' }),
  );
  if (event.type === 'setup') throw new Error('not a call message');
  h.callSession.onMessage(event);
}

/** Nothing is said up to 1 ms before `ms` from now, and `lines` exactly then. */
async function saidAt(h: ConversationHarness, ms: number, lines: readonly string[]): Promise<void> {
  expect(await heard(h, ms - 1), `said in the ${ms - 1} ms before`).toEqual([]);
  expect(await heard(h, 1), `said after ${ms} ms`).toEqual(lines);
}

/** Gives an input as the time runs out, before the lines queued at that moment are sent. */
async function atThatMoment(h: ConversationHarness, ms: number, input: () => void): Promise<void> {
  h.scheduler.schedule(ms, input);
  await h.settle(ms);
}

/** The steps taken through the session facade, in order, with the codes looked up. */
function steps(h: ConversationHarness): string[] {
  return h.fakes.calls.map((call) =>
    call.method === 'session.enterCode' ? `enterCode ${call.code}` : call.method,
  );
}

async function atWelcome(options?: ConversationHarnessOptions): Promise<ConversationHarness> {
  const h = newCall(options);
  expect(await heard(h), 'the welcome').toEqual([welcome()]);
  return h;
}

async function inCodeEntry(options?: ConversationHarnessOptions): Promise<ConversationHarness> {
  const h = await atWelcome(options);
  expect(await says(h, 'Code.'), 'said for the choice').toEqual([codePrompt()]);
  expect(h.inputMode(), 'the input in the code entry').toBe('codeDigits');
  return h;
}

async function atReadback(options?: ConversationHarnessOptions): Promise<ConversationHarness> {
  const h = await inCodeEntry(options);
  expect(await says(h, SPOKEN_CODE), 'said for the code').toEqual([QUESTION]);
  return h;
}

async function inWait(): Promise<ConversationHarness> {
  const h = await atReadback();
  expect(await says(h, 'Yes.'), 'said for the yes').toEqual([WAITING_FOR_CASHIER]);
  return h;
}

describe('[T01][F01] from the welcome to the bill by speech alone', () => {
  it('[T01][F01] the demo: "demo" starts it exactly as 1 does', async () => {
    const byKey = await atWelcome();
    byKey.press('1');
    const h = await atWelcome();
    expect(await says(h, 'Demo.'), 'said for the choice').toEqual([SOLO_STARTED]);
    expect(await heard(byKey), 'said for 1').toEqual([SOLO_STARTED]);
    expect(h.fakes.session.standing().state, 'where the call stands').toBe('solo');
    expect(h.inputMode(), 'the input').toBe('conversation');
    const facade = (call: ConversationHarness): string[] =>
      call.trace.filter((entry) => entry.startsWith('facade '));
    expect(facade(h), 'steps through the facades').toEqual(facade(byKey));
    expect(await heard(h, 60_000), 'said by the welcome after the choice').toEqual([]);
  });

  it('[T01][F01] a code: chosen, said, and connected with a yes; the link comes only from the cashier', async () => {
    const h = await inWait();
    expect(h.fakes.session.standing().state, 'before the cashier accepts').toBe('confirmed');
    expect(h.inputMode(), 'the input before the cashier accepts').toBe('menu');
    h.fakes.pairing.accept();
    expect(await heard(h), 'said as the cashier accepts').toEqual([CONNECTED]);
    expect(h.inputMode(), 'the input once linked').toBe('conversation');
    expect(steps(h)).toEqual([`enterCode ${CODE}`, 'session.confirmLane']);
  });

  it('[T01][F01] the code said in groups is entered with its sixth digit', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero')).toEqual([]);
    expect(await heard(h, 2_000)).toEqual([]);
    expect(await says(h, 'seven three')).toEqual([]);
    expect(await heard(h, 2_000)).toEqual([]);
    expect(steps(h)).toEqual([]);
    expect(await says(h, 'eight one.')).toEqual([QUESTION]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
  });

  it('[T01][F01] the code said at the welcome is entered at once, with no prompt before it', async () => {
    const h = await atWelcome();
    expect(await says(h, `My code is ${CODE}.`)).toEqual([QUESTION]);
    expect(h.inputMode()).toBe('menu');
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
    expect(await says(h, 'Yes.')).toEqual([WAITING_FOR_CASHIER]);
  });

  it('[T01][F01] the code said before the welcome was sent: the welcome without its choices, then the question', async () => {
    const h = newCall();
    h.speak(SPOKEN_CODE);
    const [first, ...rest] = await heard(h);
    expect(first).toBe(welcome(false));
    expect(rest).toEqual([QUESTION]);
  });

  it('[T01][F01] a wrong code said at the welcome leads into the code entry, which takes keys and speech', async () => {
    const h = await atWelcome();
    expect(await says(h, SPOKEN_WRONG_CODE)).toEqual([REFUSED]);
    expect(h.inputMode()).toBe('codeDigits');
    expect(await heard(h, 60_000), 'said by the welcome in the code entry').toEqual([]);
    h.press(CODE);
    expect(await heard(h)).toEqual([QUESTION]);
    expect(steps(h)).toEqual([`enterCode ${WRONG_CODE}`, `enterCode ${CODE}`]);
  });

  it('[T01][F01] a no at the question leads back to the welcome, and the choice is open again', async () => {
    const h = await atReadback();
    expect(await says(h, 'No.')).toEqual([NOT_CONNECTED, welcomeChoices()]);
    expect(h.fakes.session.standing().state).toBe('unpaired');
    expect(await says(h, 'Code.')).toEqual([codePrompt()]);
  });

  it('[T01][F01] the third wrong code says its digits and leads back to the welcome; no fourth is looked up', async () => {
    const h = await inCodeEntry();
    expect(await says(h, SPOKEN_WRONG_CODE)).toEqual([REFUSED]);
    expect(await says(h, SPOKEN_WRONG_CODE)).toEqual([
      `${NOT_ACCEPTED} ${WRONG_CODE_HEARD} ${codePrompt(true)}`,
    ]);
    expect(await says(h, SPOKEN_WRONG_CODE)).toEqual([
      `${NOT_ACCEPTED} ${WRONG_CODE_HEARD} ${PAIRING_UNAVAILABLE}`,
      welcomeChoices(),
    ]);
    expect(h.inputMode()).toBe('menu');
    expect(await says(h, SPOKEN_CODE)).toEqual([PAIRING_UNAVAILABLE, welcomeChoices()]);
    expect(steps(h)).toHaveLength(3);
  });
});

describe('[T01][F01] at the welcome, speech that chooses nothing', () => {
  it('[T01][F01] gets the two words to say, and from the second time in a row 1 and 2 as well; a key starts the count again', async () => {
    const h = await atWelcome();
    expect(await says(h, CHATTER)).toEqual([notUnderstoodAtWelcome()]);
    expect(await says(h, 'Yes.')).toEqual([notUnderstoodAtWelcome(true)]);
    expect(await says(h, CHATTER)).toEqual([notUnderstoodAtWelcome(true)]);
    h.press('0');
    expect(await heard(h)).toEqual([welcomeChoices()]);
    expect(await says(h, 'No.')).toEqual([notUnderstoodAtWelcome()]);
    expect(await says(h, 'Say that again.')).toEqual([welcomeChoices()]);
    expect(await says(h, 'Which keys?')).toEqual([KEYS_AT_WELCOME]);
    expect(await says(h, CHATTER)).toEqual([notUnderstoodAtWelcome()]);
    expect(h.inputMode()).toBe('menu');
    expect(steps(h)).toEqual([]);
  });
});

describe('[T01][F01] typed and spoken digits never make one code', () => {
  it('[T01][F01] a spoken code empties what was typed: the next six typed digits are a code of their own', async () => {
    const h = await inCodeEntry();
    h.press('99');
    expect(await says(h, SPOKEN_WRONG_CODE)).toEqual([REFUSED]);
    h.press(CODE.slice(0, 4));
    expect(await heard(h), 'said for four typed digits').toEqual([]);
    expect(steps(h), 'codes looked up').toEqual([`enterCode ${WRONG_CODE}`]);
    h.press(CODE.slice(4));
    expect(await heard(h)).toEqual([QUESTION]);
    expect(steps(h)).toEqual([`enterCode ${WRONG_CODE}`, `enterCode ${CODE}`]);
  });

  it('[T01][F01] a code typed in full drops what was said: the next spoken digits start a new one', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero seven')).toEqual([]);
    h.press(WRONG_CODE);
    expect(await heard(h)).toEqual([`${NOT_ACCEPTED} ${codePrompt()}`]);
    expect(await says(h, 'three eight one')).toEqual([]);
    expect(steps(h)).toEqual([`enterCode ${WRONG_CODE}`]);
    expect(await says(h, 'five zero seven')).toEqual([
      `${NOT_ACCEPTED} ${'I heard three, eight, one, five, zero, seven.'} ${codePrompt(true)}`,
    ]);
  });

  it('[T01][F01] every line that asks for all six digits leaves nothing typed either', async () => {
    const h = await inCodeEntry();
    h.press('99');
    expect(await says(h, 'One two three four five six seven')).toEqual([
      `I heard seven digits. ${allSixPrompt()}`,
    ]);
    h.press(CODE);
    expect(await heard(h)).toEqual([QUESTION]);
  });

  it.each([
    ['No, wait.', `${NOT_UNDERSTOOD} ${codePrompt()}`],
    ['Sorry.', `${NOT_UNDERSTOOD} ${codePrompt()}`],
    ['Pardon?', codePrompt()],
    ['Say that again.', codePrompt()],
  ] as const)(
    '[T01][F01] "%s" with no digit said before leaves what was typed: the rest of the code, typed after it, completes it',
    async (words, answer) => {
      const h = await inCodeEntry();
      h.press(CODE.slice(0, 4));
      expect(await says(h, words)).toEqual([answer]);
      h.press(CODE.slice(4));
      expect(await heard(h), 'said for the last two typed digits').toEqual([QUESTION]);
      expect(steps(h)).toEqual([`enterCode ${CODE}`]);
    },
  );

  it('[T01][F01] a typed part and spoken digits left alone run out together, with one line', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero')).toEqual([]);
    h.press('7');
    await saidAt(h, SO_FAR_MS, ['I heard two digits so far.']);
    await saidAt(h, DROPPED_MS - SO_FAR_MS, [expect.stringMatching(/^Please say /)]);
    expect(await heard(h, 60_000)).toEqual([]);
    h.press(CODE);
    expect(await heard(h)).toEqual([QUESTION]);
  });
});

describe('[T01][F01] star and hash in the code entry, with digits said before', () => {
  it('[T01][F01] star takes back what was said, and what was typed: the digits said after it start a code of their own', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero seven')).toEqual([]);
    h.press('9*');
    expect(await heard(h)).toEqual([`${START_AGAIN} ${allSixPrompt()}`]);
    expect(await says(h, 'three eight one')).toEqual([]);
    expect(steps(h), 'the two halves are no code').toEqual([]);
    await saidAt(h, SO_FAR_MS, ['I heard three digits so far.']);
    h.press('*');
    expect(await heard(h)).toEqual([`${START_AGAIN} ${allSixPrompt(true)}`]);
    h.press(CODE);
    expect(await heard(h)).toEqual([QUESTION]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
  });

  it('[T01][F01] star with nothing said before is silent, in an empty entry and in a typed one, whose next six digits are the code', async () => {
    const h = await inCodeEntry();
    h.press('*');
    h.press('294*');
    expect(await heard(h, 60_000)).toEqual([]);
    h.press(`29*${CODE}`);
    expect(await heard(h)).toEqual([QUESTION]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
  });

  it('[T01][F01] the hash key leaves the digits said before as they are', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero seven')).toEqual([]);
    h.press('#');
    expect(await heard(h)).toEqual(['That key does nothing here.']);
    expect(await says(h, 'three eight one')).toEqual([QUESTION]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
  });

  it('[T15][F01] star leaves no log line but that of the line it is answered with', async () => {
    const h = await inCodeEntry();
    const events = async (keys: string): Promise<unknown[]> => {
      const before = h.capture.records().length;
      h.press(keys);
      await h.settle();
      return h.capture
        .records()
        .slice(before)
        .map(({ event }) => event);
    };
    expect(await events('29*')).toEqual([]);
    expect(await says(h, 'Five zero seven')).toEqual([]);
    expect(await events('*')).toEqual(['speechSent']);
  });
});

describe('[T01][F01] a caller who is speaking at the welcome', () => {
  const quietAfterWelcome = estimatedSpeakingMs(welcome()) + WELCOME_SILENCE_MS;

  it('[T01][F01] is not talked over by the choices: they wait for the silence after the words begun', async () => {
    const h = await atWelcome();
    expect(await heard(h, quietAfterWelcome - 1)).toEqual([]);
    h.speak('I have', false);
    expect(await heard(h, WELCOME_SILENCE_MS - 1)).toEqual([]);
    expect(await says(h, 'I have a code.')).toEqual([codePrompt()]);

    const silent = await atWelcome();
    expect(await heard(silent, quietAfterWelcome - 1)).toEqual([]);
    silent.speak('I have', false);
    await saidAt(silent, WELCOME_SILENCE_MS, [welcomeChoices()]);
  });

  it('[T01][F01] is not hung up on: the goodbye waits as well, and the words that follow choose', async () => {
    const h = await atWelcome();
    expect(await heard(h, WELCOME_TO_GOODBYE_MS - 1)).toEqual([
      welcomeChoices(),
      welcomeChoices(true),
    ]);
    h.speak('I have', false);
    expect(await heard(h, WELCOME_SILENCE_MS - 1)).toEqual([]);
    expect(h.types(), 'the call goes on').not.toContain('end');
    expect(await says(h, 'I have a code.')).toEqual([codePrompt()]);
  });

  it('[T01][F01] a noise that never ends holds the choices for 30 seconds after the welcome, and no longer', async () => {
    const h = await atWelcome();
    const noise = (): void => {
      h.speak('and', false);
      h.scheduler.schedule(1_300, noise);
    };
    noise();
    await saidAt(h, estimatedSpeakingMs(welcome()) + LONGEST_WAIT_MS, [welcomeChoices()]);
  });
});

describe('[T01][F01] digits held in the code entry, and time', () => {
  it('[T01][F01] the call says once how many it has heard, then drops them and asks for all six', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero seven')).toEqual([]);
    await saidAt(h, SO_FAR_MS, ['I heard three digits so far.']);
    await saidAt(h, DROPPED_MS - SO_FAR_MS, [allSixPrompt()]);
    expect(await says(h, 'three eight one')).toEqual([]);
    expect(steps(h), 'the two halves are no code').toEqual([]);
  });

  it('[T01][F01] speech that has begun puts both times off, so that nobody is cut short', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero seven')).toEqual([]);
    for (const begun of ['three', 'three eight']) {
      expect(await heard(h, SO_FAR_MS - 1)).toEqual([]);
      h.speak(begun, false);
    }
    await saidAt(h, SO_FAR_MS, ['I heard three digits so far.']);
    expect(await heard(h, DROPPED_MS - SO_FAR_MS - 1)).toEqual([]);
    h.speak('three', false);
    expect(await heard(h, DROPPED_MS - 1)).toEqual([]);
    expect(await says(h, 'three eight one')).toEqual([QUESTION]);
  });

  it.each([
    ['partial prompts', (h: ConversationHarness) => h.speak('and', false)],
    ['interruptions', (h: ConversationHarness) => h.interrupt()],
    ['events that the caller is speaking', callerSpeaks],
  ] as const)(
    '[T01][F01] %s that never end put neither time off for ever: the count is said 10 seconds after the last digits, and 30 seconds after them they are dropped and all six asked for',
    async (_name, sign) => {
      const h = await inCodeEntry();
      expect(await says(h, 'Five zero seven')).toEqual([]);
      const noise = (): void => {
        sign(h);
        h.scheduler.schedule(1_300, noise);
      };
      noise();
      await saidAt(h, SO_FAR_AT_LATEST_MS, ['I heard three digits so far.']);
      await saidAt(h, DROP_AT_LATEST_MS - SO_FAR_AT_LATEST_MS, [allSixPrompt()]);
      expect(await heard(h, 60_000), 'nothing more is said of them').toEqual([]);
      expect(await says(h, 'three eight one')).toEqual([]);
      expect(steps(h), 'the two halves are no code').toEqual([]);
    },
  );

  it('[T01][F01] a typed digit, which completes nothing, puts them off too', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero seven')).toEqual([]);
    expect(await heard(h, SO_FAR_MS - 1)).toEqual([]);
    h.press('4');
    await saidAt(h, SO_FAR_MS, ['I heard three digits so far.']);
  });

  it('[T01][F01] once the call has left the code entry nothing more is said of the digits, also with the line already waiting', async () => {
    const left = await inCodeEntry();
    expect(await says(left, 'Five zero')).toEqual([]);
    left.press(CODE);
    expect(await heard(left)).toEqual([QUESTION]);
    // Nothing of the digits: only what the question itself says, once, when no answer comes.
    expect(await heard(left, 60_000)).toEqual(['Please say yes or no.']);

    for (const [at, before] of [
      [SO_FAR_MS, []],
      [DROPPED_MS, ['I heard two digits so far.']],
    ] as const) {
      const h = await inCodeEntry();
      expect(await says(h, 'Five zero')).toEqual([]);
      await atThatMoment(h, at, () => {
        h.press(CODE);
      });
      expect(h.fresh(), `the code typed as ${at} ms ran out`).toEqual([...before, QUESTION]);
    }
  });

  it('[T01][F01] once the call is over no time runs and nothing is said', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero')).toEqual([]);
    h.hangUp();
    expect(await heard(h, 60_000)).toEqual([]);
  });

  it('[T01][F01] a correction, an unclear group, asking again and asking for the keys, on a whole call', async () => {
    const h = await inCodeEntry();
    expect(await says(h, 'Five zero')).toEqual([]);
    expect(await says(h, 'No, sorry.')).toEqual([`${START_AGAIN} ${allSixPrompt()}`]);
    expect(await says(h, 'Say that again.')).toEqual([codePrompt()]);
    expect(await says(h, 'Which keys?')).toEqual([KEYS_IN_CODE_ENTRY]);
    expect(await says(h, CHATTER)).toEqual([`${NOT_UNDERSTOOD} ${codePrompt(true)}`]);
    expect(await says(h, SPOKEN_CODE)).toEqual([QUESTION]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
  });
});

describe('[T01][F01] a yes counts only for a question the caller was asked', () => {
  const YES = 'Yes.';

  it('[T01][F01] a yes that came before the question was sent connects nothing; the question is asked once, and the next yes counts', async () => {
    const h = await inCodeEntry();
    h.speak(SPOKEN_CODE);
    h.speak(YES);
    expect(await heard(h)).toEqual([QUESTION]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
    expect(await says(h, YES)).toEqual([WAITING_FOR_CASHIER]);
  });

  it('[T01][F01] so does one said while the question still waits behind another line', async () => {
    const h = newCall();
    h.speak('Code.');
    h.speak(SPOKEN_CODE);
    h.speak(YES);
    expect(await heard(h)).toEqual([welcome(false), QUESTION]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
  });

  it('[T01][F01] a 1 as early keeps its action: the store and the lane are said, then the wait', async () => {
    const h = await inCodeEntry();
    h.speak(SPOKEN_CODE);
    h.press('1');
    expect(await heard(h)).toEqual([LANE_ALONE, WAITING_FOR_CASHIER]);
  });

  it('[T01][F01] after a question that could not be sent, a yes has it asked again', async () => {
    let failing = false;
    const h = await inCodeEntry({ sendThrows: () => failing });
    failing = true;
    expect(await says(h, SPOKEN_CODE), 'the question is lost').toEqual([]);
    failing = false;
    expect(await says(h, YES)).toEqual([`${NOT_UNDERSTOOD} ${QUESTION}`]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
    expect(await says(h, YES)).toEqual([WAITING_FOR_CASHIER]);
  });

  it('[T01][F01] a question that could not be sent is not taken as asked when a notice of the call itself goes out after it', async () => {
    let failing = false;
    const h = await inCodeEntry({ sendThrows: () => failing });
    failing = true;
    expect(await says(h, SPOKEN_CODE), 'the question is lost').toEqual([]);
    failing = false;
    // Three platform errors in a row: the session says its notice, which is no line of the
    // conversation, and the line sent last before the lost one again.
    for (let count = 0; count < 3; count += 1) {
      const error = relayMessages.parseInbound(JSON.stringify({ type: 'error' }));
      if (error.type === 'setup') throw new Error('not a call message');
      h.callSession.onMessage(error);
    }
    expect(await heard(h)).toEqual([FEED_LOSS, codePrompt()]);
    expect(await says(h, YES), 'the yes answers a question nobody heard').toEqual([
      `${NOT_UNDERSTOOD} ${QUESTION}`,
    ]);
    expect(steps(h), 'nothing is confirmed').toEqual([`enterCode ${CODE}`]);
    expect(await says(h, YES)).toEqual([WAITING_FOR_CASHIER]);
  });

  it('[T01][F01] after a question certainly cut off before any of it was heard, a yes has it asked again', async () => {
    const h = await inCodeEntry();
    const speaking = (value: 'on' | 'off'): void => {
      const event = { type: 'info', name: 'agentSpeaking', value };
      const message = relayMessages.parseInbound(JSON.stringify(event));
      if (message.type === 'setup') throw new Error('not a call message');
      h.callSession.onMessage(message);
    };
    speaking('on');
    speaking('off');
    expect(await says(h, SPOKEN_CODE)).toEqual([QUESTION]);
    h.interrupt();
    expect(await says(h, YES)).toEqual([`${NOT_UNDERSTOOD} ${QUESTION}`]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
    speaking('on');
    expect(await says(h, YES)).toEqual([WAITING_FOR_CASHIER]);
  });

  it('[T01][F01] an answer not understood has the question asked again, from the second time in a row with 1 and 2', async () => {
    const h = await atReadback();
    expect(await says(h, CHATTER)).toEqual([QUESTION]);
    expect(await says(h, CHATTER)).toEqual([QUESTION_WITH_KEYS]);
    expect(await says(h, 'Say that again.')).toEqual([QUESTION]);
    expect(await says(h, 'Which keys?')).toEqual([QUESTION_WITH_KEYS]);
    expect(steps(h)).toEqual([`enterCode ${CODE}`]);
  });
});

describe('[T15][F01] speech before the link stays on the call', () => {
  /** What the caller says at each place; the words that must not be logged are in all of them. */
  const PLACES: readonly {
    readonly place: string;
    readonly at: () => Promise<ConversationHarness>;
    readonly utterances: readonly string[];
  }[] = [
    {
      place: 'the welcome',
      at: () => atWelcome(),
      utterances: [CHATTER, 'Yes.', 'Five zero seven', 'Say that again.', 'Which keys?', '\t'],
    },
    {
      place: 'the code entry',
      at: () => inCodeEntry(),
      utterances: [
        'Five',
        'zero seven',
        CHATTER,
        'double three',
        'No, sorry.',
        '3 8 1',
        'One two three four',
        'Say that again.',
        SPOKEN_WRONG_CODE,
        'Twenty nine',
      ],
    },
    {
      place: 'the store and lane question',
      at: () => atReadback(),
      utterances: [CHATTER, SPOKEN_CODE, 'Say that again.', 'Which keys?', 'One.'],
    },
    {
      place: 'the wait for the cashier',
      at: () => inWait(),
      utterances: [CHATTER, 'Yes.', 'No.', SPOKEN_CODE, 'Demo.'],
    },
  ];

  it.each(PLACES)(
    '[T15][F01] at $place: neither the model nor a log line gets a word, a digit or a count, whether it was understood or not, whole or begun',
    async ({ at, utterances }) => {
      const h = await at();
      const turns = h.turns.length;
      for (const words of utterances) {
        h.speak(words, false);
        await h.settle(100);
        h.speak(words);
        await h.settle(SO_FAR_MS + 100);
      }
      await h.settle(DROPPED_MS);
      expect(h.turns.length - turns, 'the utterances the conversation was handed').toBe(
        utterances.length,
      );
      // The check after each test reads the log and counts the requests to the model.
      expect(h.capture.lines.length, 'log lines to check').toBeGreaterThan(0);
    },
  );

  it('[T15][F01] a part of a code leaves only the log lines that every spoken line leaves, the same for two digits as for five', async () => {
    const logOf = async (digits: string): Promise<Record<string, unknown>[]> => {
      const h = await inCodeEntry();
      const before = h.capture.records().length;
      expect(await says(h, digits)).toEqual([]);
      expect(await heard(h, SO_FAR_MS)).toHaveLength(1);
      expect(await heard(h, DROPPED_MS - SO_FAR_MS)).toEqual([allSixPrompt()]);
      // Without the logger's own time, which is the real one.
      return h.capture
        .records()
        .slice(before)
        .map((record) => ({ ...record, time: null }));
    };
    const two = await logOf('Five zero');
    expect(two.map((record) => record['event'])).toEqual(['speechSent', 'speechSent']);
    expect(await logOf('Five zero seven three eight')).toEqual(two);
  });
});
