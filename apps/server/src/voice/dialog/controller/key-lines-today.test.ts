import { expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import { codePrompt } from '../../templates/pairing/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import {
  ANSWER_KEYS,
  ANSWER_TO_WITHDRAW,
  draftReadback,
  withdrawOffer,
} from '../../templates/readback/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import type { DtmfKey } from '../../twilio/types.js';
import {
  READBACK_WITHHELD_WORDS,
  draftEndedText,
  draftRefusalText,
  keyResultText,
  statusSentence,
  withdrawalEndedText,
} from '../draft/spoken.js';
import type { WaitingSubject } from '../draft/waiting.js';
import { actionLine, quantityPrompt, quantityRangePrompt } from '../guided/index.js';
import { SPOKEN_HELP, helpWords, keyName } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import { recoveryText, refusalText } from '../resolve/spoken.js';
import type { CallMode, Resolution, ResolveRefusal } from '../types.js';
import { estimatedSpeakingMs, notUnderstoodAtWelcome } from '../welcome/index.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  HELP_IN_OTHER_WORDS,
  REPEAT_IN_OTHER_WORDS,
  RICE,
  TEA,
  WAITING_HELP,
  askQuantity,
  chooseCoffee,
  coalesceMs,
  cutIn,
  draftRemoval,
  endingNow,
  feedLossLine,
  hearToTheEnd,
  itemLineOf,
  lineOf,
  offerWithdrawal,
  openMenu,
  pendingOf,
  pressKey,
  saidWithin,
  sayWords,
  sendRemoval,
  stageOf,
  statusForSix,
  stopReplays,
  stoppedLine,
  wordsResolver,
  yesOrNoLine,
  type WaitingStage,
  type WordsResolver,
} from './key-lines-support.js';
import {
  WELCOME_SILENCE_MS,
  conversationHarness,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';
import {
  CONNECTED,
  REVIEW_TOTAL_WAITS,
  SOLO_NOT_STARTED,
  SOLO_STARTED,
  keypadMenuSpeech,
  noActionWords,
} from './words.js';

/*
 * Today's words of every line that names a key, for one input at a time (docs/FEATURES.md,
 * sections 6.1 to 6.7; docs/TEST_PLAN.md, T06 and T12). Each key, utterance or interruption is
 * given only once every line said for the one before it has been sent. Each test checks the whole
 * list of lines sent for its input, built from the exported words and templates, and then what
 * follows by itself, which is mostly nothing; where a request waits for its answer, it also checks
 * the state of the consent gate afterwards. No test looks at which module a line came from.
 *
 * The calls run on the fake scheduler, with the scripted playback tracker and, for speech, a test
 * resolver instead of the model: the welcome of a new call; the linked call of a solo demo and of
 * a staffed checkout, each with speech on and paused; the keypad menu of a staffed call; and a
 * staffed call whose draft (the removal of instant coffee, from the keypad menu) or whose offer to
 * withdraw that request once sent (6) waits for its key, in each state: being read, heard to the
 * end (armed), or once three interrupted readings have stopped the replays (stopped).
 *
 * Where each line is pinned. In each table below, `yes` in a column is the test named
 * "<column>: <row>" after its IDs, with the row's text from the list above the table. A letter is
 * a line that cannot be said there, for the reason given under the table. Some lines name no key
 * in some states, such as the recovery prompt while a request is being read: they are pinned all
 * the same, since a line said there must not come to name one.
 *
 * Left out: lines that name no key, such as the answers to 3, 4 and 5, the line for 0 that leaves
 * the keypad menu, and the lines for 1 and 2 that send, cancel, withdraw or keep a request; lines
 * said for a change on the register or in a request's status rather than for an input, such as the
 * end of an offer whose request changed, except the receipt of a request (table 2); and the
 * pairing steps and the keypad test call, which are not among these contexts.
 *
 * 1. The welcome: a new call, before a mode is chosen. Column: welcome.
 *    1. the first line of the call is the welcome itself
 *    2. 0 gets the choices
 *    3. with no input, the choices are said again after the silence
 *    4. 2 on a new call gets the prompt for the six-digit code
 *    5. 1 where no solo demo can start gets that it could not start, then the choices
 *    6. speech that chooses nothing gets the two words to choose from
 *    7. <key> has no action and gets the prompt for a key with no action: one test for each of 3,
 *       4, 5, 6, 7, 8, 9, star and the hash key
 *    8. 1 gets the solo start line
 *    9. 2 on a call already linked to its lane gets "Connected."
 *   10. help, by key or in speech
 *   11. 7, or a spoken repeat
 *   12. star: the pause message
 *   13. the recovery prompt, the line after two questions back, the refusal of an unsupported
 *       request, the open-request line
 *   14. 6 or 8 with a request open; the keypad menu's lines
 *
 *   | Row | welcome |
 *   |-----|---------|
 *   | 1   | yes     |
 *   | 2   | yes     |
 *   | 3   | yes     |
 *   | 4   | yes     |
 *   | 5   | yes     |
 *   | 6   | yes     |
 *   | 7   | yes     |
 *   | 8   | yes     |
 *   | 9   | yes     |
 *   | 10  | a       |
 *   | 11  | b       |
 *   | 12  | c       |
 *   | 13  | d       |
 *   | 14  | e       |
 *
 *   a. No key gives help at the welcome: 0 says the choices (row 2), and speech gets row 6.
 *   b. 7 has no action at the welcome (row 7), and speech gets row 6.
 *   c. Star has no action at the welcome (row 7).
 *   d. Speech is never interpreted before a mode is chosen: it gets row 6.
 *   e. There is no basket and no request before a mode is chosen, and 6, 8 and the hash key have
 *      no action at the welcome (row 7).
 *
 * 2. The linked call. Columns: solo call; solo call, paused; staffed call; staffed call, paused.
 *    1. 1 has no action and gets the prompt for a key with no action
 *    2. 0 gets help
 *    3. words that ask for the keys get help
 *    4. 7 after help says the help again
 *    5. a spoken repeat after help says the help again
 *    6. 7 right after the first line says it again
 *    7. a spoken repeat right after the first line says it again
 *    8. 7 after the prompt for a key with no action says it again
 *    9. star gets the pause message
 *   10. 7 right after the pause message says it again
 *   11. star resumes speech, with a line that names no key
 *   12. the recovery prompt, the first time in a row, asks for the words again and names no key
 *   13. 7 after the recovery prompt says it again
 *   14. the line after two questions back names the hash key and 0
 *   15. the refusal of an unsupported request, the first time in a row, says how to ask for help
 *       and names no key
 *   16. 7 after the refusal of an unsupported request says it again
 *   17. with a request open, a question back about a change gets the open-request line, which says
 *       in words how to get the status
 *   18. 7 after the open-request line says it again, with the key for the status
 *   19. with a request open, 6 gets its status, then the offer to withdraw it
 *   20. with a request open, 8 gets that the review total waits
 *   21. 7 after the review total waits says it again
 *   22. the receipt of the request is said, and names no key
 *   23. 6 with the request received gets its status, then the offer to withdraw it
 *   24. the welcome's lines; the keypad menu's lines
 *   25. spoken help says what the caller can say, and names no key
 *
 *   | Row | solo call | solo call, paused | staffed call | staffed call, paused |
 *   |-----|-----------|-------------------|--------------|----------------------|
 *   | 1   | yes       | yes               | yes          | yes                  |
 *   | 2   | yes       | yes               | yes          | yes                  |
 *   | 3   | yes       | f                 | yes          | f                    |
 *   | 4   | yes       | yes               | yes          | yes                  |
 *   | 5   | yes       | f                 | yes          | f                    |
 *   | 6   | yes       | g                 | yes          | g                    |
 *   | 7   | yes       | f                 | yes          | f                    |
 *   | 8   | yes       | yes               | yes          | yes                  |
 *   | 9   | yes       | h                 | yes          | h                    |
 *   | 10  | h         | yes               | h            | yes                  |
 *   | 11  | h         | yes               | h            | yes                  |
 *   | 12  | yes       | f                 | yes          | f                    |
 *   | 13  | yes       | f                 | yes          | f                    |
 *   | 14  | yes       | f                 | yes          | f                    |
 *   | 15  | yes       | f                 | yes          | f                    |
 *   | 16  | yes       | f                 | yes          | f                    |
 *   | 17  | yes       | f                 | yes          | f                    |
 *   | 18  | yes       | f                 | yes          | f                    |
 *   | 19  | yes       | yes               | yes          | yes                  |
 *   | 20  | yes       | yes               | i            | i                    |
 *   | 21  | yes       | yes               | i            | i                    |
 *   | 22  | yes       | yes               | yes          | yes                  |
 *   | 23  | yes       | yes               | yes          | yes                  |
 *   | 24  | j         | j                 | j            | j                    |
 *   | 25  | yes       | f                 | yes          | f                    |
 *
 *   f. Speech is dropped while paused: no line answers it. A line said for speech before the pause
 *      is not the line said last any more: the pause message is (row 10).
 *   g. In the paused call the line said last before any input is the pause message: 7 says that
 *      again (row 10).
 *   h. With speech on, star pauses (row 9); while paused, star resumes (row 11).
 *   i. 8 and 9 are silent on a staffed call: nothing is said, so 7 has nothing new to repeat.
 *   j. Said only in their own contexts: tables 1 and 3.
 *   On a staffed call the receipt, and the status in row 23, say that the request is on the
 *   cashier's screen, and on a solo call that the simulated cashier received it and is checking it.
 *   Neither names a key; the offer after it does only while speech is paused.
 *
 * 3. The keypad menu, on a staffed call. Columns: item list; action menu; quantity entry.
 *    1. the hash key opens the keypad menu at the first item, with the opened lead
 *    2. 2 gets the next item, with no lead
 *    3. 2 at the last item gets the first item, with the wrapped lead
 *    4. 1 on an item that left the bill gets the first item on it, with the gone lead
 *    5. 1 in the item list gets the action line
 *    6. 0 gets the same item again, with no lead
 *    7. <key> gets the readback of <draft>: one test each for 2 (the removal), 3 (a price review)
 *       and 4 (a discount review)
 *    8. 1 in the action menu gets the quantity prompt
 *    9. the hash key alone gets the quantity prompt again
 *   10. one hundred, then the hash key, gets the range prompt
 *   11. one, then the hash key, gets the readback of the new quantity
 *   12. 5 has no action and gets the prompt to leave the menu with 0
 *   13. 7 has no action and gets the prompt to go back with 0
 *   14. speech gets the menu's keys
 *   15. help by key; star: the pause message
 *   16. 7, or a spoken repeat
 *
 *   | Row | item list | action menu | quantity entry |
 *   |-----|-----------|-------------|----------------|
 *   | 1   | yes       | k           | k              |
 *   | 2   | yes       | k           | k              |
 *   | 3   | yes       | k           | k              |
 *   | 4   | yes       | k           | k              |
 *   | 5   | k         | yes         | k              |
 *   | 6   | k         | yes         | k              |
 *   | 7   | k         | yes         | k              |
 *   | 8   | k         | k           | yes            |
 *   | 9   | k         | k           | yes            |
 *   | 10  | k         | k           | yes            |
 *   | 11  | k         | k           | yes            |
 *   | 12  | yes       | l           | m              |
 *   | 13  | l         | yes         | m              |
 *   | 14  | yes       | yes         | yes            |
 *   | 15  | n         | n           | m              |
 *   | 16  | o         | o           | m              |
 *
 *   k. A line of another context of the menu: the same key does something else here.
 *   l. Each list has one prompt for every key with no action, from its own key table: it is pinned
 *      for 5 in the item list (row 12) and for 7 in the action menu (row 13).
 *   m. In the quantity entry every digit belongs to the entry, the hash key ends it and star
 *      clears it without a word: no key is without an action, none gives help, and 7 is a digit.
 *   n. No key gives help in the menu: 0 goes back. Star has no action there (rows 12 and 13), so
 *      speech cannot be paused from the menu.
 *   o. 7 has no action in the menu (rows 12 and 13), and speech there is never interpreted: it
 *      gets row 14.
 *   The menu opened while speech is paused is not a context of this table: its key lines take no
 *   pause state, and speech there is dropped, as in table 2.
 *
 * 4. A request waiting for its key, on a staffed call. Columns: draft, reading; draft, armed;
 *    draft, stopped; offer, reading; offer, armed; offer, stopped.
 *    1. the third interruption of its reading gets the stopped line
 *    2. spoken help says what the caller can say, with no key, and the question is read again
 *    3. a spoken repeat says no line of its own, and the question is read again, as for a 7
 *    4. the recovery prompt names no key, and the question is read again
 *    5. the line after two questions back names no key, and the question is read again with its keys
 *    6. the refusal of <reason> names no key, and the question is read again; one test for each: an
 *       unsupported request, words that are no request, an item not on the bill, a quantity out of
 *       range, the quantity already on the bill, and a question while the bill cannot be checked
 *    7. the open-request line in place of a question back names no key, and the question is read
 *       again
 *    8. star gets the pause message, and the confirmation ends
 *    9. 7 is answered as the gate takes it
 *   10. <digit> is answered as the gate takes it: one test for each digit but 2 and 7, and while
 *       armed, but 1 too
 *   11. the hash key is answered as the gate takes it
 *   12. 7 while the bill cannot be checked
 *   13. 1 after words the call dropped gets that nothing was sent or withdrawn yet, and the question
 *       is read again
 *   14. help by key; 6 and its answer; 8 and 9; the prompt for a key with no action
 *   15. the welcome's lines; anything said for speech while paused
 *
 *   | Row | draft, reading | draft, armed | draft, stopped | offer, reading | offer, armed | offer, stopped |
 *   |-----|----------------|--------------|----------------|----------------|--------------|----------------|
 *   | 1   | yes            | p            | p              | yes            | p            | p              |
 *   | 2   | yes            | yes          | yes            | yes            | yes          | yes            |
 *   | 3   | yes            | yes          | yes            | yes            | yes          | yes            |
 *   | 4   | yes            | yes          | yes            | yes            | yes          | yes            |
 *   | 5   | yes            | yes          | yes            | yes            | yes          | yes            |
 *   | 6   | yes            | yes          | yes            | yes            | yes          | yes            |
 *   | 7   | q              | q            | q              | yes            | yes          | yes            |
 *   | 8   | yes            | yes          | yes            | yes            | yes          | yes            |
 *   | 9   | yes            | yes          | yes            | yes            | yes          | yes            |
 *   | 10  | yes            | yes          | yes            | yes            | yes          | yes            |
 *   | 11  | yes            | yes          | yes            | yes            | yes          | yes            |
 *   | 12  | r              | yes          | yes            | r              | yes          | yes            |
 *   | 13  | s              | yes          | s              | s              | yes          | s              |
 *   | 14  | t              | t            | t              | t              | t            | t              |
 *   | 15  | u              | u            | u              | u              | u            | u              |
 *
 *   Rows 2 and 3 are for words that the resolver reads as help or as a repeat. The words on the
 *   call's closed list, such as "Which keys?" and "Say that again.", have the question read again
 *   (spoken-answer.test.ts). In row 3, words that cut a reading off have it read again once, after
 *   the gate's wait for quiet, as a 7 pressed into a reading does.
 *   Rows 9 to 12: while it is being read, 7, the hash key and each digit the gate takes get the
 *   line that the key came too early; armed, 7 has it read again, and the hash key and those
 *   digits get nothing of their own: the caller hears "Please say yes or no." once nothing has been
 *   said for a while; stopped, 7 has it read again, those digits get the line for a key after
 *   the replays stopped, and the hash key ends it and opens the keypad menu, whose item line
 *   follows. While the bill cannot be checked, 7 gets the words said in place of a draft's
 *   readback, and the offer, which names only the item, is read again. The reading itself is
 *   pinned in table 3, row 7, for a draft, and in table 2, row 19, for an offer.
 *   p. Said once, by the third interruption of a reading. Armed or stopped, nothing is being read,
 *      so there is nothing to interrupt.
 *   q. A draft cannot wait while a request is open: no change is drafted then, and a request opens
 *      only when its draft is sent.
 *   r. While it is being read, 7 asks for no reading (row 9), so nothing is read or withheld.
 *   s. Only an armed confirmation holds a 1 after the caller spoke. While it is being read, or
 *      once the replays have stopped, a 1 is answered as each digit the gate takes (row 10).
 *   t. While a request waits for its key, the gate takes every digit first (row 10): 0 gives no
 *      help, 6 no status, 8 and 9 nothing, and no key is left without an action.
 *   u. The welcome's lines are said only before a mode is chosen, and speech is dropped while
 *      paused.
 */

/* ------------------------------------------------------------------------------------------ *
 * Calls, and what the caller says
 * ------------------------------------------------------------------------------------------ */

const MODES: readonly CallMode[] = ['solo', 'staffed'];

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  readonly mode: CallMode;
}

/** A new call once the welcome has been sent: unpaired, or with facades linked to a lane. */
async function newCall(start: 'unpaired' | 'linked' = 'unpaired'): Promise<ConversationHarness> {
  const h = conversationHarness({ start });
  await h.settle();
  expect(h.fresh(), 'the welcome').toEqual([welcome()]);
  return h;
}

/** The linked call of a solo demo (1 at the welcome) or of a staffed checkout (2 at the welcome). */
async function linkedCall(mode: CallMode): Promise<Call> {
  const resolver = wordsResolver();
  const h =
    mode === 'solo'
      ? await soloCall({ parts: (real) => ({ ...real, resolver }) })
      : await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h, resolver, mode };
}

/** The same call, with speech paused by star. */
async function pausedCall(mode: CallMode): Promise<Call> {
  const c = await linkedCall(mode);
  expect(await pressKey(c.h, '*'), 'the pause message').toEqual([SPEECH_PAUSED]);
  expect(c.h.callSession.paused(), 'speech is paused').toBe(true);
  return c;
}

/** The first line of the linked call: the solo start line, or "Connected.". */
function firstLine(mode: CallMode): string {
  return mode === 'solo' ? SOLO_STARTED : CONNECTED;
}

/** Help in the linked call. */
function linkedHelp(mode: CallMode, paused = false): string {
  return helpWords(keypad.table('linked', mode), paused);
}

const HELP: Resolution = Object.freeze({ kind: 'help' });
const REPEAT: Resolution = Object.freeze({ kind: 'repeat' });
const TIMED_OUT: Resolution = Object.freeze({ kind: 'recover', reason: 'timeout' });
const TWO_QUESTIONS_BACK: Resolution = Object.freeze({
  kind: 'recover',
  reason: 'clarificationLimit',
});
const UNSUPPORTED: Resolution = Object.freeze({
  kind: 'refuse',
  reason: 'unsupported',
  item: null,
});
/** Words the resolver drops: the turn is not worked out, so a confirmation it holds stays held. */
const DROPPED: Resolution = Object.freeze({ kind: 'abandoned' });

/** A refusal the resolver words itself, for an item or for none. */
function refused(reason: ResolveRefusal, item: SpokenItem | null): Resolution {
  return { kind: 'refuse', reason, item };
}

/** "How many should remain?": a question back that belongs to a change. */
function howManyRemain(item: SpokenItem): Resolution {
  return { kind: 'clarify', question: { kind: 'howManyRemain', item } };
}

/** The caller says something that the resolver answers with `resolution`: every line sent for it. */
function speak(
  c: Call,
  resolution: Resolution,
  words = 'Can you help me with this?',
): Promise<string[]> {
  c.resolver.next = resolution;
  return sayWords(c.h, words);
}

/** With a request open, the caller asks for a change with no count: the open-request line. */
function askBackWithRequestOpen(c: Call): Promise<string[]> {
  c.resolver.marksQuestions = true;
  return speak(c, howManyRemain(lineOf(c.h, COFFEE).item));
}

/** The sent request is received: on the cashier's screen, or in a solo demo by the simulated cashier. */
async function receiveRequest(c: Call): Promise<string[]> {
  const open = c.h.fakes.request.open();
  if (open === null) throw new Error('expected the request open');
  c.h.fakes.requests.update(open.requestId, { status: 'DELIVERED' });
  return saidWithin(c.h, 0);
}

/**
 * The status of the latest request as 6 says it, then the offer to withdraw it, with how to answer in
 * words after its question, or the keys alone while speech is paused.
 */
function statusThenOffer(c: Call): string[] {
  const ending = endingNow(c.h, ANSWER_TO_WITHDRAW);
  return [statusForSix(c.h), withdrawOffer(lineOf(c.h, COFFEE).item, ending)];
}

/* ------------------------------------------------------------------------------------------ *
 * The welcome, before a mode is chosen
 * ------------------------------------------------------------------------------------------ */

it('[F01] welcome: the first line of the call is the welcome itself', async () => {
  const h = conversationHarness();
  await h.settle();
  expect(h.fresh()).toEqual([welcome()]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F01] welcome: 0 gets the choices', async () => {
  const h = await newCall();
  expect(await pressKey(h, '0')).toEqual([welcomeChoices()]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[T01][F01] welcome: with no input, the choices are said again after the silence', async () => {
  const h = await newCall();
  const silence = estimatedSpeakingMs(welcome()) + WELCOME_SILENCE_MS;
  expect(await saidWithin(h, silence - 1)).toEqual([]);
  expect(await saidWithin(h, 1)).toEqual([welcomeChoices()]);
});

it('[F01] welcome: 2 on a new call gets the prompt for the six-digit code', async () => {
  const h = await newCall();
  expect(await pressKey(h, '2')).toEqual([codePrompt()]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F01] welcome: 1 where no solo demo can start gets that it could not start, then the choices', async () => {
  const h = await newCall('linked');
  expect(await pressKey(h, '1')).toEqual([SOLO_NOT_STARTED, welcomeChoices()]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F01] welcome: speech that chooses nothing gets the two words to choose from', async () => {
  const h = await newCall();
  expect(await sayWords(h, 'What is my total?')).toEqual([notUnderstoodAtWelcome()]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

for (const key of ['3', '4', '5', '6', '7', '8', '9', '*', '#'] as const) {
  it(`[T01][T12][F01] welcome: ${keyName(key)} has no action and gets the prompt for a key with no action`, async () => {
    const h = await newCall();
    expect(await pressKey(h, key)).toEqual([noActionWords(keypad.table('welcome', null))]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });
}

it('[F01] welcome: 1 gets the solo start line', async () => {
  const h = await newCall();
  expect(await pressKey(h, '1')).toEqual([SOLO_STARTED]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F01] welcome: 2 on a call already linked to its lane gets "Connected."', async () => {
  const h = await newCall('linked');
  expect(await pressKey(h, '2')).toEqual([CONNECTED]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * The linked call, speech on
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const at = `${mode} call`;

  it(`[T12][F03] ${at}: 1 has no action and gets the prompt for a key with no action`, async () => {
    const { h } = await linkedCall(mode);
    expect(await pressKey(h, '1')).toEqual([noActionWords(keypad.table('linked', mode))]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: 0 gets help`, async () => {
    const { h } = await linkedCall(mode);
    expect(await pressKey(h, '0')).toEqual([linkedHelp(mode)]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: words that ask for the keys get help`, async () => {
    const c = await linkedCall(mode);
    expect(await speak(c, HELP, 'What can I press?')).toEqual([linkedHelp(mode)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: spoken help says what the caller can say, and names no key`, async () => {
    const c = await linkedCall(mode);
    const words = mode === 'solo' ? SPOKEN_HELP.solo : SPOKEN_HELP.staffed;
    expect(await speak(c, HELP, HELP_IN_OTHER_WORDS)).toEqual([words]);
    expect(words).not.toMatch(/\bpress\b/iu);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: 7 after help says the help again`, async () => {
    const { h } = await linkedCall(mode);
    expect(await pressKey(h, '0')).toEqual([linkedHelp(mode)]);
    expect(await pressKey(h, '7')).toEqual([linkedHelp(mode)]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: a spoken repeat after help says the help again`, async () => {
    const c = await linkedCall(mode);
    expect(await pressKey(c.h, '0')).toEqual([linkedHelp(mode)]);
    expect(await speak(c, REPEAT, 'Say that again.')).toEqual([linkedHelp(mode)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: 7 right after the first line says it again`, async () => {
    const { h } = await linkedCall(mode);
    expect(await pressKey(h, '7')).toEqual([firstLine(mode)]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: a spoken repeat right after the first line says it again`, async () => {
    const c = await linkedCall(mode);
    expect(await speak(c, REPEAT, 'Say that again.')).toEqual([firstLine(mode)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: 7 after the prompt for a key with no action says it again`, async () => {
    const { h } = await linkedCall(mode);
    const prompt = noActionWords(keypad.table('linked', mode));
    expect(await pressKey(h, '1')).toEqual([prompt]);
    expect(await pressKey(h, '7')).toEqual([prompt]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: star gets the pause message`, async () => {
    const { h } = await linkedCall(mode);
    expect(await pressKey(h, '*')).toEqual([SPEECH_PAUSED]);
    expect(h.callSession.paused()).toBe(true);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F04] ${at}: the recovery prompt, the first time in a row, asks for the words again and names no key`, async () => {
    const c = await linkedCall(mode);
    expect(await speak(c, TIMED_OUT)).toEqual([recoveryText('timeout', 'first')]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F04] ${at}: 7 after the recovery prompt says it again`, async () => {
    const c = await linkedCall(mode);
    expect(await speak(c, TIMED_OUT)).toEqual([recoveryText('timeout', 'first')]);
    // Said again, the line keeps the words its place in the row of failures gave it.
    expect(await pressKey(c.h, '7')).toEqual([recoveryText('timeout', 'first')]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F04] ${at}: the line after two questions back names the hash key and 0`, async () => {
    const c = await linkedCall(mode);
    expect(await speak(c, TWO_QUESTIONS_BACK)).toEqual([recoveryText('clarificationLimit')]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[F04] ${at}: the refusal of an unsupported request, the first time in a row, says how to ask for help and names no key`, async () => {
    const c = await linkedCall(mode);
    const refusal = refusalText(c.h.fakes.query.view(), 'unsupported', null, 'first');
    expect(await speak(c, UNSUPPORTED)).toEqual([refusal]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F04] ${at}: 7 after the refusal of an unsupported request says it again`, async () => {
    const c = await linkedCall(mode);
    const refusal = refusalText(c.h.fakes.query.view(), 'unsupported', null, 'first');
    expect(await speak(c, UNSUPPORTED)).toEqual([refusal]);
    // Said again, the line keeps the words its place in the row of failures gave it.
    expect(await pressKey(c.h, '7')).toEqual([refusal]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[F05] ${at}: with a request open, a question back about a change gets the open-request line, which says in words how to get the status`, async () => {
    const c = await linkedCall(mode);
    await sendRemoval(c.h);
    const line = draftRefusalText(c.h.fakes.query.view(), 'requestOpen', null);
    expect(await askBackWithRequestOpen(c)).toEqual([statusSentence(line, 'words')]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F05] ${at}: 7 after the open-request line says it again, with the key for the status`, async () => {
    const c = await linkedCall(mode);
    await sendRemoval(c.h);
    const line = draftRefusalText(c.h.fakes.query.view(), 'requestOpen', null);
    expect(await askBackWithRequestOpen(c)).toEqual([statusSentence(line, 'words')]);
    // What asks for the line again decides: a key gets the key.
    expect(await pressKey(c.h, '7')).toEqual([statusSentence(line, 'key')]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[F06] ${at}: with a request open, 6 gets its status, then the offer to withdraw it`, async () => {
    const c = await linkedCall(mode);
    await sendRemoval(c.h);
    const expected = statusThenOffer(c);
    expect(await pressKey(c.h, '6')).toEqual(expected);
    expect(pendingOf(c.h).subject.kind).toBe('withdrawal');
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[F06] ${at}: the receipt of the request is said, and names no key`, async () => {
    const c = await linkedCall(mode);
    await sendRemoval(c.h);
    const said = await receiveRequest(c);
    expect(said).toEqual([requestStatusAnswer(c.h.fakes.request.latest(), c.h.fakes.query.view())]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[F06] ${at}: 6 with the request received gets its status, then the offer to withdraw it`, async () => {
    const c = await linkedCall(mode);
    await sendRemoval(c.h);
    expect(await receiveRequest(c)).toHaveLength(1);
    const expected = statusThenOffer(c);
    expect(await pressKey(c.h, '6')).toEqual(expected);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

it('[F06] solo call: with a request open, 8 gets that the review total waits', async () => {
  const { h } = await linkedCall('solo');
  await sendRemoval(h);
  expect(await pressKey(h, '8')).toEqual([REVIEW_TOTAL_WAITS]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[T12][F06] solo call: 7 after the review total waits says it again', async () => {
  const { h } = await linkedCall('solo');
  await sendRemoval(h);
  expect(await pressKey(h, '8')).toEqual([REVIEW_TOTAL_WAITS]);
  expect(await pressKey(h, '7')).toEqual([REVIEW_TOTAL_WAITS]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * The linked call, speech paused
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const at = `${mode} call, paused`;

  it(`[T12][F03] ${at}: 1 has no action and gets the prompt for a key with no action`, async () => {
    const { h } = await pausedCall(mode);
    expect(await pressKey(h, '1')).toEqual([noActionWords(keypad.table('linked', mode))]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: 0 gets help`, async () => {
    const { h } = await pausedCall(mode);
    expect(await pressKey(h, '0')).toEqual([linkedHelp(mode, true)]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: 7 right after the pause message says it again`, async () => {
    const { h } = await pausedCall(mode);
    expect(await pressKey(h, '7')).toEqual([SPEECH_PAUSED]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: 7 after help says the help again`, async () => {
    const { h } = await pausedCall(mode);
    expect(await pressKey(h, '0')).toEqual([linkedHelp(mode, true)]);
    expect(await pressKey(h, '7')).toEqual([linkedHelp(mode, true)]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: 7 after the prompt for a key with no action says it again`, async () => {
    const { h } = await pausedCall(mode);
    const prompt = noActionWords(keypad.table('linked', mode));
    expect(await pressKey(h, '1')).toEqual([prompt]);
    expect(await pressKey(h, '7')).toEqual([prompt]);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[T12][F03] ${at}: star resumes speech, with a line that names no key`, async () => {
    const { h } = await pausedCall(mode);
    expect(await pressKey(h, '*')).toEqual([SPEECH_RESUMED]);
    expect(h.callSession.paused()).toBe(false);
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });

  it(`[F06] ${at}: with a request open, 6 gets its status, then the offer to withdraw it`, async () => {
    const c = await linkedCall(mode);
    await sendRemoval(c.h);
    expect(await pressKey(c.h, '*')).toEqual([SPEECH_PAUSED]);
    const expected = statusThenOffer(c);
    expect(await pressKey(c.h, '6')).toEqual(expected);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[F06] ${at}: the receipt of the request is said, and names no key`, async () => {
    const c = await linkedCall(mode);
    await sendRemoval(c.h);
    expect(await pressKey(c.h, '*')).toEqual([SPEECH_PAUSED]);
    const said = await receiveRequest(c);
    expect(said).toEqual([requestStatusAnswer(c.h.fakes.request.latest(), c.h.fakes.query.view())]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`[F06] ${at}: 6 with the request received gets its status, then the offer to withdraw it`, async () => {
    const c = await linkedCall(mode);
    await sendRemoval(c.h);
    expect(await receiveRequest(c)).toHaveLength(1);
    expect(await pressKey(c.h, '*')).toEqual([SPEECH_PAUSED]);
    const expected = statusThenOffer(c);
    expect(await pressKey(c.h, '6')).toEqual(expected);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

it('[F06] solo call, paused: with a request open, 8 gets that the review total waits', async () => {
  const { h } = await linkedCall('solo');
  await sendRemoval(h);
  expect(await pressKey(h, '*')).toEqual([SPEECH_PAUSED]);
  expect(await pressKey(h, '8')).toEqual([REVIEW_TOTAL_WAITS]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[T12][F06] solo call, paused: 7 after the review total waits says it again', async () => {
  const { h } = await linkedCall('solo');
  await sendRemoval(h);
  expect(await pressKey(h, '*')).toEqual([SPEECH_PAUSED]);
  expect(await pressKey(h, '8')).toEqual([REVIEW_TOTAL_WAITS]);
  expect(await pressKey(h, '7')).toEqual([REVIEW_TOTAL_WAITS]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * The keypad menu, on a staffed call
 * ------------------------------------------------------------------------------------------ */

it('[F04] item list: the hash key opens the keypad menu at the first item, with the opened lead', async () => {
  const { h } = await linkedCall('staffed');
  expect(await pressKey(h, '#')).toEqual([itemLineOf(h, 'opened', COFFEE)]);
  expect(h.inputMode()).toBe('menu');
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F04] item list: 2 gets the next item, with no lead', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  expect(await pressKey(h, '2')).toEqual([itemLineOf(h, 'plain', RICE)]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F04] item list: 2 at the last item gets the first item, with the wrapped lead', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  expect(await pressKey(h, '2')).toEqual([itemLineOf(h, 'plain', RICE)]);
  expect(await pressKey(h, '2')).toEqual([itemLineOf(h, 'plain', BREAD)]);
  expect(await pressKey(h, '2')).toEqual([itemLineOf(h, 'plain', TEA)]);
  expect(await pressKey(h, '2')).toEqual([itemLineOf(h, 'wrapped', COFFEE)]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F04] item list: 1 on an item that left the bill gets the first item on it, with the gone lead', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  h.fakes.register.setQuantity(COFFEE, 0);
  await saidWithin(h, AFTER_MS);
  expect(await pressKey(h, '1')).toEqual([itemLineOf(h, 'gone', RICE)]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[T12][F04] item list: 5 has no action and gets the prompt to leave the menu with 0', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  expect(await pressKey(h, '5')).toEqual([noActionWords(keypad.table('guidedItems', 'staffed'))]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it("[F04] item list: speech gets the menu's keys", async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  const expected = keypadMenuSpeech(keypad.table('guidedItems', 'staffed'), false);
  expect(await sayWords(h, 'Remove the coffee.')).toEqual([expected]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F04] action menu: 1 in the item list gets the action line', async () => {
  const { h } = await linkedCall('staffed');
  await openMenu(h);
  expect(await pressKey(h, '1')).toEqual([actionLine(lineOf(h, COFFEE).item)]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F04] action menu: 0 gets the same item again, with no lead', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  expect(await pressKey(h, '0')).toEqual([itemLineOf(h, 'plain', COFFEE)]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[T12][F04] action menu: 7 has no action and gets the prompt to go back with 0', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  expect(await pressKey(h, '7')).toEqual([noActionWords(keypad.table('guidedAction', 'staffed'))]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it("[F04] action menu: speech gets the menu's keys", async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  const expected = keypadMenuSpeech(keypad.table('guidedAction', 'staffed'), false);
  expect(await sayWords(h, 'Remove it.')).toEqual([expected]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

/** The readback of the draft the call holds now, which the input just gave. */
function readbackNow(h: ConversationHarness): string {
  const facts = h.fakes.draft.current();
  if (facts === null) throw new Error('expected a draft');
  return draftReadback(facts);
}

const ACTION_DRAFTS = [
  { key: '2', what: 'the removal' },
  { key: '3', what: 'a price review' },
  { key: '4', what: 'a discount review' },
] as const;

for (const { key, what } of ACTION_DRAFTS) {
  it(`[F05] action menu: ${key} gets the readback of ${what}`, async () => {
    const { h } = await linkedCall('staffed');
    await chooseCoffee(h);
    const said = await pressKey(h, key);
    expect(said).toEqual([readbackNow(h)]);
    expect(stageOf(h)).toBe('reading');
    expect(await saidWithin(h, AFTER_MS)).toEqual([]);
  });
}

it('[F04] quantity entry: 1 in the action menu gets the quantity prompt', async () => {
  const { h } = await linkedCall('staffed');
  await chooseCoffee(h);
  expect(await pressKey(h, '1')).toEqual([quantityPrompt(lineOf(h, COFFEE).item)]);
  expect(h.inputMode()).toBe('quantityDigits');
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[T12][F04] quantity entry: the hash key alone gets the quantity prompt again', async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  expect(await pressKey(h, '#')).toEqual([quantityPrompt(lineOf(h, COFFEE).item)]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[T12][F04] quantity entry: one hundred, then the hash key, gets the range prompt', async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  for (const digit of ['1', '0', '0'] as const) {
    expect(await pressKey(h, digit), `what is said for the digit ${digit}`).toEqual([]);
  }
  expect(await pressKey(h, '#')).toEqual([quantityRangePrompt(lineOf(h, COFFEE).item)]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it('[F05] quantity entry: one, then the hash key, gets the readback of the new quantity', async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  expect(await pressKey(h, '1'), 'what is said for the digit').toEqual([]);
  const said = await pressKey(h, '#');
  expect(said).toEqual([readbackNow(h)]);
  expect(stageOf(h)).toBe('reading');
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

it("[F04] quantity entry: speech gets the menu's keys", async () => {
  const { h } = await linkedCall('staffed');
  await askQuantity(h);
  const expected = keypadMenuSpeech(keypad.table('guidedQuantity', 'staffed'), false);
  expect(await sayWords(h, 'Make it one.')).toEqual([expected]);
  expect(await saidWithin(h, AFTER_MS)).toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * A request waiting for its key, on a staffed call
 * ------------------------------------------------------------------------------------------ */

/** A staffed call with a draft or a withdraw offer pending, in one state. */
interface Waiting {
  readonly c: Call;
  readonly subject: WaitingSubject;
  readonly stage: WaitingStage;
  /** Instant coffee, the item the request is for. */
  readonly item: SpokenItem;
  /** What the gate reads for it: the readback, or the offer. */
  readonly reading: () => string;
  /** The same with its keys. */
  readonly withKeys: () => string;
  /** The pending confirmation once the state was reached. */
  readonly id: string;
}

async function waitingCall(subject: WaitingSubject, stage: WaitingStage): Promise<Waiting> {
  const c = await linkedCall('staffed');
  const { h } = c;
  const item = lineOf(h, COFFEE).item;
  let reading: () => string;
  let withKeys: () => string;
  if (subject === 'draft') {
    const facts = await draftRemoval(h);
    reading = () => draftReadback(facts);
    withKeys = () => draftReadback(facts, ANSWER_KEYS);
  } else {
    await sendRemoval(h);
    await offerWithdrawal(h);
    reading = () => withdrawOffer(item);
    withKeys = () => withdrawOffer(item, ANSWER_KEYS);
  }
  if (stage === 'armed') await hearToTheEnd(h);
  if (stage === 'stopped') await stopReplays(h, reading);
  expect(stageOf(h), 'the state reached').toBe(stage);
  return { c, subject, stage, item, reading, withKeys, id: pendingOf(h).id };
}

/** Still pending, the same confirmation, in the state given. */
function stillPending(w: Waiting, stage: WaitingStage): void {
  expect(pendingOf(w.c.h).id, 'the same confirmation is pending').toBe(w.id);
  expect(stageOf(w.c.h), 'its state').toBe(stage);
}

/**
 * What follows by itself after a key that the gate took without acting on it: armed, the question
 * was heard and still waits for its answer, so the call says once what it waits for; otherwise
 * nothing.
 */
function afterKey(stage: WaitingStage): string[] {
  return stage === 'armed' ? [yesOrNoLine()] : [];
}

/** What one key is answered with once its coalescing window has passed. */
async function keyAnswer(w: Waiting, key: DtmfKey): Promise<string[]> {
  const atOnce = await pressKey(w.c.h, key);
  const later = await saidWithin(w.c.h, coalesceMs(w.c.h));
  return [...atOnce, ...later];
}

interface Asked {
  /** As the test names say it. */
  readonly kind: string;
  readonly ids: string;
  /** Only for a withdraw offer: a draft cannot wait while a request is open. */
  readonly offerOnly?: boolean;
  ask(w: Waiting): Promise<string[]>;
  /** The line said before the question is read again; null when the reading is all there is. */
  words(w: Waiting): string | null;
  /** Whether the question comes with its keys in the reading after that line. */
  readonly withKeys?: boolean;
}

/**
 * Every reason the resolver refuses with. Without a confirmation waiting, only the first names a
 * key, and is pinned for the linked call above. While one waits, none names a key, and the question
 * is read again after each.
 */
const REFUSALS: readonly {
  readonly reason: ResolveRefusal;
  readonly what: string;
  /** Whether the refusal names instant coffee, the item the request is for, or no item. */
  readonly forItem: boolean;
}[] = [
  { reason: 'unsupported', what: 'an unsupported request', forItem: false },
  { reason: 'notARequest', what: 'words that are no request', forItem: false },
  { reason: 'notOnBill', what: 'an item not on the bill', forItem: true },
  { reason: 'quantityOutOfRange', what: 'a quantity out of range', forItem: true },
  { reason: 'noChange', what: 'the quantity already on the bill', forItem: true },
  { reason: 'unavailable', what: 'a question while the bill cannot be checked', forItem: false },
];

const ASKED: readonly Asked[] = [
  {
    kind: 'spoken help says what the caller can say, with no key, and the question is read again',
    ids: '[T06][T12][F03]',
    ask: (w) => speak(w.c, HELP, HELP_IN_OTHER_WORDS),
    words: () => WAITING_HELP,
  },
  {
    kind: 'a spoken repeat says no line of its own, and the question is read again, as for a 7',
    ids: '[T06][T12][F03]',
    ask: (w) => speak(w.c, REPEAT, REPEAT_IN_OTHER_WORDS),
    words: () => null,
  },
  {
    kind: 'the recovery prompt names no key, and the question is read again',
    ids: '[T06][T12][F04]',
    ask: (w) => speak(w.c, TIMED_OUT),
    words: () => recoveryText('timeout', 'waiting'),
  },
  {
    kind: 'the line after two questions back names no key, and the question is read again with its keys',
    ids: '[T06][T12][F04]',
    ask: (w) => speak(w.c, TWO_QUESTIONS_BACK),
    words: () => recoveryText('clarificationLimit', 'waiting'),
    // It counts as the second failure in a row, whatever came before it.
    withKeys: true,
  },
  ...REFUSALS.map(({ reason, what, forItem }): Asked => ({
    kind: `the refusal of ${what} names no key, and the question is read again`,
    ids: '[T06][F04]',
    ask: (w) => speak(w.c, refused(reason, forItem ? w.item : null)),
    words: (w) => refusalText(w.c.h.fakes.query.view(), reason, forItem ? w.item : null, 'waiting'),
  })),
  {
    kind: 'the open-request line in place of a question back names no key, and the question is read again',
    ids: '[T06][F05]',
    offerOnly: true,
    ask: (w) => askBackWithRequestOpen(w.c),
    words: (w) =>
      statusSentence(draftRefusalText(w.c.h.fakes.query.view(), 'requestOpen', null), 'words'),
  },
];

/**
 * The digits the gate takes without acting on them, in each state: every digit but 2 and 7, and
 * while armed, but 1 too. None of them is a hotkey while a request waits for its key.
 */
const GATE_TAKES: Readonly<Record<WaitingStage, readonly DtmfKey[]>> = {
  reading: ['0', '1', '3', '4', '5', '6', '8', '9'],
  armed: ['0', '3', '4', '5', '6', '8', '9'],
  stopped: ['0', '1', '3', '4', '5', '6', '8', '9'],
};

const SUBJECTS: readonly WaitingSubject[] = ['draft', 'withdrawal'];
const STAGES: readonly WaitingStage[] = ['reading', 'armed', 'stopped'];

for (const subject of SUBJECTS) {
  const what = subject === 'draft' ? 'draft' : 'offer';

  it(`[T06][F05] ${what}, reading: the third interruption of its reading gets the stopped line`, async () => {
    const w = await waitingCall(subject, 'reading');
    expect(await cutIn(w.c.h)).toEqual([w.reading()]);
    expect(await cutIn(w.c.h)).toEqual([w.reading()]);
    expect(await cutIn(w.c.h)).toEqual([stoppedLine(w.c.h)]);
    expect(await saidWithin(w.c.h, AFTER_MS)).toEqual([]);
    stillPending(w, 'stopped');
  });

  for (const stage of STAGES) {
    const at = `${what}, ${stage}`;

    for (const asked of ASKED) {
      if (asked.offerOnly === true && subject === 'draft') continue;
      it(`${asked.ids} ${at}: ${asked.kind}`, async () => {
        const w = await waitingCall(subject, stage);
        const expected = asked.words(w);
        if (expected === null) {
          // As for a 7: the question at once, or, where the words cut a reading off, once the
          // gate's wait for quiet after them has passed.
          const atOnce = await asked.ask(w);
          expect(atOnce).toEqual(stage === 'reading' ? [] : [w.reading()]);
          const later = await saidWithin(w.c.h, AFTER_MS);
          expect([...atOnce, ...later], 'the question, once').toEqual([w.reading()]);
          stillPending(w, 'reading');
          return;
        }
        const question = asked.withKeys === true ? w.withKeys() : w.reading();
        expect(await asked.ask(w)).toEqual([expected, question]);
        expect(await saidWithin(w.c.h, AFTER_MS)).toEqual([]);
        stillPending(w, 'reading');
      });
    }

    it(`[T06][T12][F03] ${at}: star gets the pause message, and the confirmation ends`, async () => {
      const w = await waitingCall(subject, stage);
      const ended = subject === 'draft' ? [] : [withdrawalEndedText('paused', true)];
      expect(await pressKey(w.c.h, '*')).toEqual([SPEECH_PAUSED, ...ended]);
      expect(w.c.h.callSession.gate.pending()).toBeNull();
      expect(w.c.h.callSession.paused()).toBe(true);
      expect(await saidWithin(w.c.h, AFTER_MS)).toEqual([]);
    });

    it(`[T06][F05] ${at}: 7 is answered as the gate takes it`, async () => {
      const w = await waitingCall(subject, stage);
      if (stage === 'reading') {
        expect(await keyAnswer(w, '7')).toEqual([keyResultText('early', subject)]);
        stillPending(w, 'reading');
      } else {
        expect(await keyAnswer(w, '7')).toEqual([w.reading()]);
        stillPending(w, 'reading');
      }
      expect(await saidWithin(w.c.h, AFTER_MS)).toEqual([]);
    });

    for (const key of GATE_TAKES[stage]) {
      it(`[T06] ${at}: ${key} is answered as the gate takes it`, async () => {
        const w = await waitingCall(subject, stage);
        const expected: Record<WaitingStage, string[]> = {
          reading: [keyResultText('early', subject)],
          armed: [],
          stopped: [keyResultText('stopped', subject)],
        };
        expect(await keyAnswer(w, key)).toEqual(expected[stage]);
        stillPending(w, stage);
        expect(await saidWithin(w.c.h, AFTER_MS)).toEqual(afterKey(stage));
        stillPending(w, stage);
      });
    }

    it(`[T06][F04] ${at}: the hash key is answered as the gate takes it`, async () => {
      const w = await waitingCall(subject, stage);
      if (stage === 'stopped') {
        const ended =
          subject === 'draft'
            ? draftEndedText('cancelled', w.item)
            : withdrawalEndedText('cancelled', true);
        expect(await keyAnswer(w, '#')).toEqual([ended, itemLineOf(w.c.h, 'opened', COFFEE)]);
        expect(w.c.h.callSession.gate.pending()).toBeNull();
        expect(w.c.h.inputMode()).toBe('menu');
      } else {
        const expected = stage === 'reading' ? [keyResultText('early', subject)] : [];
        expect(await keyAnswer(w, '#')).toEqual(expected);
        stillPending(w, stage);
      }
      expect(await saidWithin(w.c.h, AFTER_MS)).toEqual(afterKey(stage));
    });
  }

  for (const stage of ['armed', 'stopped'] as const) {
    it(`[T06][F05] ${what}, ${stage}: 7 while the bill cannot be checked`, async () => {
      const w = await waitingCall(subject, stage);
      w.c.h.fakes.register.setAvailability('stale');
      expect(await saidWithin(w.c.h, 0), 'what is said as the bill becomes unreadable').toEqual([
        feedLossLine(),
      ]);
      // A readback states facts of the bill, so it is not read; the offer names only the item. No
      // answer has failed and no key was asked for, so the line in its place names no key.
      const expected = subject === 'draft' ? READBACK_WITHHELD_WORDS : w.reading();
      expect(await keyAnswer(w, '7')).toEqual([expected]);
      expect(pendingOf(w.c.h).id, 'the same confirmation is pending').toBe(w.id);
      expect(await saidWithin(w.c.h, AFTER_MS)).toEqual([]);
    });
  }

  it(`[T06][F05] ${what}, armed: 1 after words the call dropped gets that nothing was ${subject === 'draft' ? 'sent' : 'withdrawn'} yet, and the question is read again`, async () => {
    const w = await waitingCall(subject, 'armed');
    expect(await speak(w.c, DROPPED, 'Hmm.')).toEqual([]);
    const open = w.c.h.fakes.request.open();
    expect(await keyAnswer(w, '1')).toEqual([
      sessionPrompts.answerNotCounted(subject),
      w.reading(),
    ]);
    expect(w.c.h.fakes.request.open(), 'nothing was sent or withdrawn').toEqual(open);
    stillPending(w, 'reading');
    expect(await saidWithin(w.c.h, AFTER_MS)).toEqual([]);
  });
}
