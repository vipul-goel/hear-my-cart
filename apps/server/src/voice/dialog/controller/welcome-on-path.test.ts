import { afterEach, describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import type { FlowSession } from '../../session/types.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import type { PairingDialog, PairingStep } from '../pairing/types.js';
import type { DialogDeps } from '../types.js';
import { WELCOME_GOODBYE, estimatedSpeakingMs } from '../welcome/index.js';
import { conversationParts, createConversationFlow } from './index.js';
import { conversationHarness, type ConversationHarness } from './test-support.js';
import { SOLO_STARTED } from './words.js';

/*
 * The welcome menu while the call is on the staffed path, and after the path leads back to it
 * (docs/FEATURES.md, F01 behaviour and acceptance criteria 5, 14 and 15, section 6.1 "Each menu says
 * its relevant keys aloud", section 7.5 "Welcome repeat", section 8 "Pairing codes"; docs/TRD.md,
 * section 6.7; docs/EDGE_CASES.md, EC-PAIR-11, EC-PAIR-15, EC-PAIR-32 and EC-PAIR-33). What the
 * documents and the welcome menu's contract (welcome/index.ts, `staffedPathEntered` and
 * `offerAgain`) say, and so what these tests expect:
 * - once the call enters the code entry, the welcome's lines that offer the choice (the choices, the
 *   line for speech) and are still waiting are never sent, and a welcome still waiting is sent
 *   without its choices: its first three sentences, word for word;
 * - no repeat of the choices and no goodbye come while the call is on the path;
 * - a call has three attempts: after three failed attempts the call says that pairing is unavailable
 *   on this call and returns to the welcome menu, and no fourth code is looked up on that call;
 * - when the path leads back to the welcome, the menu says the reason, then the choices, and waits
 *   for a choice again: with no choice, the choices are said again after 8 seconds of silence, and
 *   after two unanswered repeats the call says goodbye and ends; 1 and 2 are choices again, and a
 *   mode that cannot be taken up gets its reason and the choices again; the menu withdraws no line
 *   but those that offer the choice, and those only as the call takes up a mode or enters the path;
 * - the caller hears that pairing did not complete when the cashier does not accept in time;
 * - nothing about a basket is said before pairing completes, and speech there never reaches the
 *   language model.
 *
 * The silence is counted from the welcome menu's own estimate of when its speech ends
 * (`estimatedSpeakingMs`): each line it queues takes the estimate of its words, from the moment it
 * is queued or from the estimated end of the line it queued before, if that is later. The lines of
 * the staffed path are not the menu's, and here each has ended long before the path leads back.
 *
 * The call is the real one: a call session over a fake relay socket, the conversation and the
 * welcome menu, over the fake facades of a call that has not paired, with time on the fake
 * scheduler. The pairing dialog is a test double that keeps the contract in pairing/types.ts and the
 * documents: 2 at the welcome leads into the code entry, with a prompt for the code; a cleared entry
 * gets the prompt again and the call stays where it is; each full code is one attempt, looked up
 * through the session facade; a code that matches gets a readback, and 1 there connects through the
 * session facade and waits for the cashier; the third refused code leads back to the welcome with
 * the reason that pairing is unavailable on this call. The documents say no more of 2 at the
 * welcome after that than that pairing is unavailable on the call: the double then leads straight
 * back to the welcome with the same reason, with no code entry and no lookup. When the call hears
 * that pairing did not complete, the double leads back to the welcome with that as its reason, so
 * that 2 can enter the path again. Most calls here are built over fake facades that accept no code;
 * the calls that reach the wait for the cashier are built over fake facades that accept one, and
 * their fakes say when pairing did not complete.
 */

/** The silence before the welcome menu is said again, as the documents give it. */
const SILENCE_MS = 8_000;

/** The double's prompt for the code. */
const CODE_PROMPT = 'Please enter the six-digit code from the cashier.';
/** The double's line for a refused code while attempts are left. */
const CODE_REFUSED = 'That code was not accepted. Please enter the six-digit code again.';
/** The double's readback for a code that matched, with its keys. */
const READBACK = 'The code matched a checkout. Press 1 to connect, or 2 to reject.';
/** The double's line once the shopper connected, while the cashier has not accepted. */
const WAITING = 'Please wait for the cashier to accept the call.';
/** The double's fixed line for speech on the staffed path. */
const SPEECH_ON_PATH = 'Please use the keypad to enter the code.';
/** The reason the double gives once the call has used its attempts. */
const PAIRING_UNAVAILABLE = 'Pairing is unavailable on this call.';
/** The reason the double gives when pairing did not complete after the shopper connected. */
const PAIRING_NOT_COMPLETED = 'Pairing did not complete.';

/** The attempts a call has. */
const ATTEMPTS = 3;

/** The code that the fake facades of a call that can pair accept, and the lane it reserves. */
const ACCEPTED_CODE = '507381';
const LANE = 'Lane A';

/** Three codes that the fake facades of most calls here refuse. */
const THREE_CODES: readonly string[] = ['111111', '232323', '454545'];

/** The sentences of a line, each with its full stop. */
function sentences(text: string): string[] {
  return text.split(/(?<=\.)\s+/u);
}

/** The welcome's first three sentences, word for word: the disclosure, without the choices. */
const DISCLOSURE = sentences(welcome()).slice(0, 3).join(' ');

/** The welcome menu's estimates of its lines. */
const WELCOME_MS = estimatedSpeakingMs(welcome());
const CHOICES_MS = estimatedSpeakingMs(welcomeChoices());
const LAST_CHOICES_MS = estimatedSpeakingMs(welcomeChoices(true));
const REASON_MS = estimatedSpeakingMs(PAIRING_UNAVAILABLE);

/**
 * From the welcome being queued to the goodbye, for a menu that waits with no input from the start:
 * the welcome and the silence, then twice the choices and the silence, the second time with 1 and 2
 * named.
 */
const UNANSWERED_TO_GOODBYE_MS = WELCOME_MS + CHOICES_MS + LAST_CHOICES_MS + 3 * SILENCE_MS;

/** Words that would tell the caller something about a basket: an item, a unit, a lane or an amount. */
const BASKET_WORDS =
  /\b(?:coffees?|instant|filter|rice|bread|tea|packets?|loaf|loaves|bags?|box(?:es)?|rupees?|paise|total|lane)\b/i;

const STAY: PairingStep = Object.freeze({ kind: 'stay' });
const CODE_ENTRY: PairingStep = Object.freeze({ kind: 'code' });
const READBACK_STEP: PairingStep = Object.freeze({ kind: 'readback' });
const WAIT_STEP: PairingStep = Object.freeze({ kind: 'wait' });
const LINKED_STEP: PairingStep = Object.freeze({ kind: 'linked' });
const UNAVAILABLE: PairingStep = Object.freeze({ kind: 'welcome', reason: PAIRING_UNAVAILABLE });
const NOT_COMPLETED: PairingStep = Object.freeze({
  kind: 'welcome',
  reason: PAIRING_NOT_COMPLETED,
});

/** The pairing double, with what the conversation asked of it. */
interface PairingDouble extends PairingDialog {
  /** The steps asked for, in order. */
  readonly steps: string[];
  /** Every full code handed over, in order. */
  readonly codes: string[];
}

function pairingDouble(deps: DialogDeps): PairingDouble {
  const steps: string[] = [];
  const codes: string[] = [];
  let refused = 0;
  const say = (session: FlowSession, line: string): void => {
    session.speech.say({ priority: 'answer', render: () => line });
  };
  const speech = (session: FlowSession): PairingStep => {
    steps.push('speech');
    say(session, SPEECH_ON_PATH);
    return STAY;
  };
  return {
    steps,
    codes,
    start(session) {
      steps.push('start');
      // Once the call has used its attempts, pairing is unavailable on it: no code entry.
      if (refused >= ATTEMPTS) return UNAVAILABLE;
      say(session, CODE_PROMPT);
      return CODE_ENTRY;
    },
    code(digits, session) {
      steps.push('code');
      codes.push(digits);
      // No fourth code is looked up on a call.
      if (refused >= ATTEMPTS) return UNAVAILABLE;
      // One attempt: the code is looked up through the session facade.
      if (deps.facades.session.enterCode(digits).ok) {
        say(session, READBACK);
        return READBACK_STEP;
      }
      refused += 1;
      if (refused >= ATTEMPTS) return UNAVAILABLE;
      say(session, CODE_REFUSED);
      return STAY;
    },
    cleared(session) {
      steps.push('cleared');
      say(session, CODE_PROMPT);
      return STAY;
    },
    restarted: () => STAY,
    act(action, session) {
      steps.push('act');
      // 1 connects through the session facade; 2, which no test here presses, changes nothing.
      if (action.kind !== 'connect' || !deps.facades.session.confirmLane().ok) return STAY;
      say(session, WAITING);
      return WAIT_STEP;
    },
    speech,
    spokenCode: (_reply, session) => speech(session),
    spokenAnswer: (_reply, session) => speech(session),
    callerActive: () => undefined,
    lineSent: () => undefined,
    heard(announcement) {
      steps.push('heard');
      return announcement.kind === 'pairingNotCompleted' ? NOT_COMPLETED : LINKED_STEP;
    },
    stop() {
      steps.push('stop');
    },
  };
}

interface PathCall {
  readonly h: ConversationHarness;
  readonly pairing: PairingDouble;
  /** The fake facades the call's conversation was built over. */
  readonly fakes: FakeFacades;
}

const callsOfThisTest: ConversationHarness[] = [];

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    // Up to the solo start line, if the caller chose a solo demo in the end.
    const said = h.said();
    const solo = said.indexOf(SOLO_STARTED);
    const beforeABasket = solo === -1 ? said : said.slice(0, solo);
    expect(
      beforeABasket.filter((line) => BASKET_WORDS.test(line)),
      'lines before a basket that tell something about one',
    ).toEqual([]);
    expect(h.intents.calls, 'requests to the language model').toBe(0);
  }
});

/**
 * A new call that has not paired, with the pairing double, over the harness's fake facades, which
 * accept no code. Nothing has been sent yet.
 */
function newCall(): PathCall {
  const built: PairingDouble[] = [];
  const h = conversationHarness({
    parts: (real, deps) => {
      const pairing = pairingDouble(deps);
      built.push(pairing);
      return { ...real, pairing };
    },
  });
  const [pairing] = built;
  if (pairing === undefined) throw new Error('The pairing double was not built.');
  callsOfThisTest.push(h);
  return { h, pairing, fakes: h.fakes };
}

/**
 * A new call that has not paired, with the pairing double, over fake facades of its own that accept
 * `ACCEPTED_CODE`. Nothing has been sent yet.
 */
function newCallThatCanPair(): PathCall {
  const built: { readonly pairing: PairingDouble; readonly fakes: FakeFacades }[] = [];
  const h = conversationHarness({
    flow: (deps) => {
      const fakes = createFakeFacades({
        clock: deps.clock,
        call: deps.call,
        start: 'unpaired',
        pairing: { code: ACCEPTED_CODE, lane: LANE },
      });
      const own: DialogDeps = { ...deps, facades: fakes };
      const pairing = pairingDouble(own);
      built.push({ pairing, fakes });
      return createConversationFlow(own, { ...conversationParts(own), pairing });
    },
  });
  const [made] = built;
  if (made === undefined) throw new Error('The call was not built.');
  callsOfThisTest.push(h);
  return { h, pairing: made.pairing, fakes: made.fakes };
}

/** A new call once the welcome has been sent, whole, at the start of the call. */
async function welcomeSent(build: () => PathCall = newCall): Promise<PathCall> {
  const call = build();
  expect(await heard(call.h), 'the welcome').toEqual([welcome()]);
  return call;
}

/** Moves time on by `ms` and gives the lines sent since the last look. */
async function heard(h: ConversationHarness, ms = 0): Promise<string[]> {
  await h.settle(ms);
  return h.fresh();
}

/** The texts of every line queued so far, as they would be worded now. */
function queuedTexts(h: ConversationHarness): string[] {
  return h.queued.map((utterance) => utterance.render());
}

/** The codes looked up through the session facade, in order, as the fake facades recorded them. */
function lookups(fakes: FakeFacades): string[] {
  return fakes.calls.flatMap((call) => (call.method === 'session.enterCode' ? [call.code] : []));
}

/** The failed attempts the call's pairing counts now, or null once it is no longer unpaired. */
function failedAttempts(fakes: FakeFacades): number | null {
  const standing = fakes.session.standing();
  return standing.state === 'unpaired' ? standing.failedAttempts : null;
}

function count(entries: readonly string[], entry: string): number {
  return entries.filter((each) => each === entry).length;
}

/**
 * From the welcome sent at the start of the call: 2 at 25 seconds, after the welcome's estimated
 * end and before the first repeat would come. The code entry, with the prompt for the code said.
 */
async function intoCodeEntry(call: PathCall): Promise<void> {
  const { h } = call;
  expect(25_000, 'the 2 comes after the welcome is estimated to end').toBeGreaterThan(WELCOME_MS);
  expect(25_000, 'and before the first repeat').toBeLessThan(WELCOME_MS + SILENCE_MS);
  expect(await heard(h, 25_000), 'said before the 2').toEqual([]);
  h.press('2');
  expect(await heard(h), 'said for 2').toEqual([CODE_PROMPT]);
  expect(h.inputMode(), 'the input in the code entry').toBe('codeDigits');
}

/** Then two codes, 5 and 15 seconds after the 2, each refused; 10 seconds pass after the second. */
async function twoCodesRefused(call: PathCall): Promise<void> {
  const { h } = call;
  await intoCodeEntry(call);
  expect(await heard(h, 5_000)).toEqual([]);
  h.press('111111');
  expect(await heard(h), 'said for the first code').toEqual([CODE_REFUSED]);
  expect(await heard(h, 10_000)).toEqual([]);
  h.press('232323');
  expect(await heard(h), 'said for the second code').toEqual([CODE_REFUSED]);
  expect(await heard(h, 10_000)).toEqual([]);
}

/**
 * Then the third code, 25 seconds after the 2, refused too: the call has used its attempts and is
 * back at the welcome, with the reason, then the choices, and the menu takes keys again. By then each
 * line of the path has long ended by any estimate.
 */
async function backAtTheWelcome(call: PathCall): Promise<void> {
  const { h, pairing, fakes } = call;
  await twoCodesRefused(call);
  h.press('454545');
  expect(await heard(h), 'said for the third code').toEqual([
    PAIRING_UNAVAILABLE,
    welcomeChoices(),
  ]);
  expect(h.inputMode(), 'the input back at the welcome').toBe('menu');
  expect(pairing.codes, 'codes handed to the pairing dialog').toEqual(THREE_CODES);
  expect(lookups(fakes), 'codes looked up').toEqual(THREE_CODES);
  expect(failedAttempts(fakes), 'failed attempts').toBe(3);
}

/**
 * On a call that can pair: the code entry, the code 5 seconds later and its readback, 1 to connect,
 * then 30 seconds in the wait for the cashier, with nothing said there.
 */
async function intoTheWait(call: PathCall): Promise<void> {
  const { h, fakes } = call;
  await intoCodeEntry(call);
  expect(await heard(h, 5_000)).toEqual([]);
  h.press(ACCEPTED_CODE);
  expect(await heard(h), 'said for the code').toEqual([READBACK]);
  expect(h.inputMode(), 'the input at the readback').toBe('menu');
  h.press('1');
  expect(await heard(h), 'said for 1').toEqual([WAITING]);
  expect(fakes.session.standing().state, 'where the pairing stands').toBe('confirmed');
  expect(await heard(h, 30_000), 'said in 30 seconds of waiting').toEqual([]);
  expect(h.types(), 'messages sent').not.toContain('end');
}

describe('[T01] the welcome as the call enters the staffed path', () => {
  it('[T01] the welcome template is the disclosure in three sentences, then the choices in two', () => {
    const all = sentences(welcome());
    expect(all, 'the sentences of the welcome').toHaveLength(5);
    expect(all.slice(3).join(' '), 'its last two sentences').toBe(welcomeChoices());
    expect(DISCLOSURE).toBe(
      'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. Please do not say personal or payment details on this call.',
    );
  });

  it('[T01] 0, then 2, while the welcome is still waiting to be sent: the welcome is sent without its choices, its first three sentences word for word, and the choices queued for the 0 are never sent', async () => {
    const { h, pairing } = newCall();
    h.press('02');
    expect(count(queuedTexts(h), welcomeChoices()), 'the choices queued for the 0').toBe(1);
    expect(await heard(h), 'the lines sent').toEqual([DISCLOSURE, CODE_PROMPT]);
    expect(h.inputMode(), 'the input').toBe('codeDigits');
    expect(pairing.steps, 'the steps of the pairing dialog').toEqual(['start']);
  });

  it('[T01] speech, then 2, while the welcome is still waiting: the line for speech, which offers the choice, is never sent, and the speech never reaches the model', async () => {
    const { h } = newCall();
    h.speak('How many coffees are on my bill?');
    h.press('2');
    expect(await heard(h), 'the lines sent').toEqual([DISCLOSURE, CODE_PROMPT]);
    expect(h.inputMode(), 'the input').toBe('codeDigits');
    expect(h.intents.calls, 'requests to the language model').toBe(0);
  });

  it('[T01] 2 as the silence brings the choices again, before they are sent: the choices are never sent', async () => {
    const { h } = await welcomeSent();
    let pressed = false;
    // Scheduled after the menu's own timer for the same moment, so it runs right after it.
    h.scheduler.schedule(WELCOME_MS + SILENCE_MS, () => {
      pressed = true;
      h.press('2');
    });
    expect(await heard(h, WELCOME_MS + SILENCE_MS), 'the lines sent').toEqual([CODE_PROMPT]);
    expect(pressed, '2 was pressed as the silence ran out').toBe(true);
    expect(count(queuedTexts(h), welcomeChoices()), 'the choices queued by the silence').toBe(1);
    expect(h.inputMode(), 'the input').toBe('codeDigits');
  });

  it('[T01] 60 seconds on the staffed path bring no repeat and no goodbye, though a menu still waiting would have said both by then; speech there gets the fixed line and no model', async () => {
    const { h, pairing } = await welcomeSent();
    expect(await heard(h, 20_000), 'said before the 2').toEqual([]);
    h.press('2');
    expect(await heard(h), 'said for 2').toEqual([CODE_PROMPT]);
    expect(20_000 + 60_000, 'a waiting menu would have said goodbye by the end').toBeGreaterThan(
      UNANSWERED_TO_GOODBYE_MS,
    );
    expect(await heard(h, 30_000), 'said in the first 30 seconds on the path').toEqual([]);
    h.speak('Is this lane four?');
    expect(await heard(h), 'said for the speech').toEqual([SPEECH_ON_PATH]);
    expect(await heard(h, 30_000), 'said in the next 30 seconds').toEqual([]);
    expect(h.types(), 'messages sent').not.toContain('end');
    expect(h.callSession.ended, 'the call is over').toBe(false);
    expect(h.inputMode(), 'the input').toBe('codeDigits');
    expect(pairing.steps, 'the steps of the pairing dialog').toEqual(['start', 'speech']);
    expect(h.intents.calls, 'requests to the language model').toBe(0);
  });
});

describe('[T01] back at the welcome after three refused codes', () => {
  it('[T01] the reason, then the choices; the choices again 8 seconds after the estimated end of those lines, and again 8 seconds after the estimated end of that repeat; then goodbye, and the call ends', async () => {
    const call = await welcomeSent();
    const { h } = call;
    await backAtTheWelcome(call);

    const firstRepeat = REASON_MS + CHOICES_MS + SILENCE_MS;
    expect(await heard(h, firstRepeat - 1), 'said just before the first repeat').toEqual([]);
    expect(await heard(h, 1), 'the first repeat').toEqual([welcomeChoices()]);

    const nextRepeat = CHOICES_MS + SILENCE_MS;
    expect(await heard(h, nextRepeat - 1), 'said just before the second repeat').toEqual([]);
    expect(await heard(h, 1), 'the second repeat').toEqual([welcomeChoices(true)]);
    expect(h.types().at(-1), 'the last message after the second repeat').toBe('text');

    const goodbye = LAST_CHOICES_MS + SILENCE_MS;
    expect(await heard(h, goodbye - 1), 'said just before the goodbye').toEqual([]);
    expect(await heard(h, 1), 'the goodbye').toEqual([WELCOME_GOODBYE]);
    expect(h.types().at(-1), 'the last message').toBe('end');
    expect(count(h.types(), 'end'), 'end messages').toBe(1);
  });

  it('[T01] 1 then chooses the solo demo, and the menu no longer says the choices or goodbye', async () => {
    const call = await welcomeSent();
    const { h } = call;
    await backAtTheWelcome(call);
    h.press('1');
    expect(await heard(h), 'said for 1').toEqual([SOLO_STARTED]);
    expect(h.inputMode(), 'the input').toBe('conversation');
    expect(h.trace, 'what the facades were asked').toContain('facade session.startSolo');
    const later = await heard(h, 2 * UNANSWERED_TO_GOODBYE_MS);
    expect(later, 'said later').not.toContain(welcomeChoices());
    expect(later, 'said later').not.toContain(WELCOME_GOODBYE);
  });

  it('[T01] 2 then still chooses the staffed checkout, which is unavailable on this call: the reason and the choices again, with no code entry and no fourth code looked up; the choices again 8 seconds after the estimated end of those lines', async () => {
    const call = await welcomeSent();
    const { h, pairing, fakes } = call;
    await backAtTheWelcome(call);
    // After the reason and the choices are estimated to have been said, before the first repeat.
    expect(15_000, 'the 2 comes after those lines').toBeGreaterThan(REASON_MS + CHOICES_MS);
    expect(15_000, 'and before the first repeat').toBeLessThan(REASON_MS + CHOICES_MS + SILENCE_MS);
    expect(await heard(h, 15_000), 'said before the 2').toEqual([]);
    h.press('2');
    expect(await heard(h), 'said for 2').toEqual([PAIRING_UNAVAILABLE, welcomeChoices()]);
    expect(h.inputMode(), 'the input').toBe('menu');
    expect(count(pairing.steps, 'start'), 'starts of the staffed path').toBe(2);
    expect(count(pairing.steps, 'code'), 'codes handed to the pairing dialog').toBe(3);
    expect(lookups(fakes), 'codes looked up').toEqual(THREE_CODES);
    expect(failedAttempts(fakes), 'failed attempts').toBe(3);

    const repeat = REASON_MS + CHOICES_MS + SILENCE_MS;
    expect(await heard(h, repeat - 1), 'said just before the repeat').toEqual([]);
    expect(await heard(h, 1), 'the repeat').toEqual([welcomeChoices()]);
    expect(h.types(), 'messages sent').not.toContain('end');
  });

  it('[T01] the third refused code, then 2 before anything is sent: the staffed checkout cannot be taken up, which withdraws no line, so the reason and the choices are said, then the reason and the choices again, with no code entry and no fourth code looked up; the choices again 8 seconds after the estimated end of all four lines', async () => {
    const call = await welcomeSent();
    const { h, pairing, fakes } = call;
    await twoCodesRefused(call);
    h.press('4545452');
    expect(await heard(h), 'the lines sent').toEqual([
      PAIRING_UNAVAILABLE,
      welcomeChoices(),
      PAIRING_UNAVAILABLE,
      welcomeChoices(),
    ]);
    expect(h.inputMode(), 'the input').toBe('menu');
    expect(count(pairing.steps, 'start'), 'starts of the staffed path').toBe(2);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual(THREE_CODES);
    expect(lookups(fakes), 'codes looked up').toEqual(THREE_CODES);
    expect(failedAttempts(fakes), 'failed attempts').toBe(3);

    // The second reason counts from the estimated end of the first choices.
    const repeat = 2 * (REASON_MS + CHOICES_MS) + SILENCE_MS;
    expect(await heard(h, repeat - 1), 'said just before the repeat').toEqual([]);
    expect(await heard(h, 1), 'the repeat').toEqual([welcomeChoices()]);
    expect(h.types(), 'messages sent').not.toContain('end');
  });
});

describe('[T01] back at the welcome because pairing did not complete', () => {
  it('[T01] the reason, then the choices; 2 then enters the staffed path again, where again no repeat and no goodbye come', async () => {
    const call = await welcomeSent(newCallThatCanPair);
    const { h, pairing, fakes } = call;
    await intoTheWait(call);
    fakes.pairing.notCompleted();
    expect(await heard(h), 'said as pairing did not complete').toEqual([
      PAIRING_NOT_COMPLETED,
      welcomeChoices(),
    ]);
    expect(h.inputMode(), 'the input back at the welcome').toBe('menu');
    expect(await heard(h, 5_000), 'said in the 5 seconds after').toEqual([]);
    h.press('2');
    expect(await heard(h), 'said for 2').toEqual([CODE_PROMPT]);
    expect(h.inputMode(), 'the input').toBe('codeDigits');
    expect(count(pairing.steps, 'start'), 'starts of the staffed path').toBe(2);
    expect(await heard(h, 60_000), 'said in 60 seconds on the path').toEqual([]);
    expect(h.types(), 'messages sent').not.toContain('end');
    expect(lookups(fakes), 'codes looked up').toEqual([ACCEPTED_CODE]);
  });

  it('[T01] then 2 before anything is sent: the reason is said, the choices are not, and the call is in the code entry again', async () => {
    const call = await welcomeSent(newCallThatCanPair);
    const { h, pairing, fakes } = call;
    await intoTheWait(call);
    fakes.pairing.notCompleted();
    h.press('2');
    expect(
      count(queuedTexts(h), welcomeChoices()),
      'the choices queued as pairing did not complete',
    ).toBe(1);
    expect(await heard(h), 'the lines sent').toEqual([PAIRING_NOT_COMPLETED, CODE_PROMPT]);
    expect(h.inputMode(), 'the input').toBe('codeDigits');
    expect(count(pairing.steps, 'start'), 'starts of the staffed path').toBe(2);
  });
});
