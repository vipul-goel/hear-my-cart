import { afterEach, describe, expect, it } from 'vitest';

import type { FlowSession } from '../../session/types.js';
import { welcome } from '../../templates/welcome.js';
import type { PairingDialog, PairingStep } from '../pairing/types.js';
import type { DialogDeps } from '../types.js';
import { conversationHarness, type ConversationHarness } from './test-support.js';

/*
 * A partial pairing code left without a digit (docs/FEATURES.md, F01 behaviour and acceptance
 * criteria 3 and 16, section 6.2 "Pairing code", section 6.3 "Input modes", section 7.5
 * "Code-entry clear", section 8 "Pairing codes"; docs/EDGE_CASES.md, EC-PAIR-04 to EC-PAIR-07 and
 * EC-PAIR-34). What the documents say, and so what these tests expect:
 * - a partial code entry is cleared 10 seconds after its last digit and the prompt is said again;
 *   this is not an attempt, so no code is looked up for the cleared digits;
 * - the 10 seconds are configurable;
 * - a code is looked up only on its sixth digit, and `*` clears the entry; the documents give `*` no
 *   prompt, and it counts no attempt either;
 * - `#` is no digit: it is not part of the six-digit code, the digits typed before it stay, and it
 *   does not hold off the clear, which counts from the last digit;
 * - the key map gives `#` no action in the pairing code: it gets one short
 *   fixed prompt, at most once in 10 seconds (the paragraph after the key map), and counts no
 *   attempt. 0 is a digit of the code, so the prompt points to no key;
 * - speech during the code entry gets a fixed prompt, never reaches the language model, and the code
 *   entry goes on; speech is no digit, so it does not hold off the clear;
 * - nothing about a basket is said before pairing completes.
 *
 * The call is the real one: a call session over a fake relay socket, the conversation and the
 * welcome menu, over the fake facades of a call that has not paired, with time on the fake
 * scheduler. The pairing dialog is a test double that keeps the contract in pairing/types.ts and the
 * documents: 2 at the welcome leads into the code entry, with a prompt for the code; a cleared entry
 * gets the prompt again and the call stays where it is; each full code is one attempt, looked up
 * through the session facade; a call has three attempts, so the third refused code leads back to
 * the welcome with the reason that pairing is unavailable on this call, and from then on 2 leads
 * straight back there, with no code entry and no lookup. The fake facades of these calls accept no
 * code.
 */

/** The code entry's idle time, as the documents give it: 10 seconds without a digit. */
const CODE_IDLE_MS = 10_000;

/** The fixed prompt for a key with no action where 0 does nothing but add a digit. */
const NO_ACTION = 'That key does nothing here.';
/** The time the prompt for a key with no action is said at most once in, as the documents give it. */
const NO_ACTION_EVERY_MS = 10_000;

/** The double's prompt for the code. */
const CODE_PROMPT = 'Please enter the six-digit code from the cashier.';
/** The double's line for a refused code while attempts are left. */
const CODE_REFUSED = 'That code was not accepted. Please enter the six-digit code again.';
/** The double's fixed line for speech on the staffed path. */
const SPEECH_ON_PATH = 'Please use the keypad to enter the code.';
/** The reason the double gives once the call has used its attempts. */
const PAIRING_UNAVAILABLE = 'Pairing is unavailable on this call.';

/** The attempts a call has. */
const ATTEMPTS = 3;

/** Words that would tell the caller something about a basket: an item, a unit, a lane or an amount. */
const BASKET_WORDS =
  /\b(?:coffees?|instant|filter|rice|bread|tea|packets?|loaf|loaves|bags?|box(?:es)?|rupees?|paise|total|lane)\b/i;

const STAY: PairingStep = Object.freeze({ kind: 'stay' });
const CODE_ENTRY: PairingStep = Object.freeze({ kind: 'code' });
const UNAVAILABLE: PairingStep = Object.freeze({ kind: 'welcome', reason: PAIRING_UNAVAILABLE });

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
        // Never here: the fake facades of these calls accept no code.
        steps.push('accepted');
        return STAY;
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
    act() {
      steps.push('act');
      return STAY;
    },
    speech,
    spokenCode: (_reply, session) => speech(session),
    spokenAnswer: (_reply, session) => speech(session),
    callerActive: () => undefined,
    lineSent: () => undefined,
    heard() {
      steps.push('heard');
      return STAY;
    },
    stop() {
      steps.push('stop');
    },
  };
}

interface PathCall {
  readonly h: ConversationHarness;
  readonly pairing: PairingDouble;
}

const callsOfThisTest: ConversationHarness[] = [];

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    expect(
      h.said().filter((line) => BASKET_WORDS.test(line)),
      'lines before pairing that tell something about a basket',
    ).toEqual([]);
    expect(h.intents.calls, 'requests to the language model').toBe(0);
  }
});

/** A new call that has not paired, with the pairing double, once the welcome has been sent. */
async function newCall(env: Record<string, string> = {}): Promise<PathCall> {
  const built: PairingDouble[] = [];
  const h = conversationHarness({
    env,
    parts: (real, deps) => {
      const pairing = pairingDouble(deps);
      built.push(pairing);
      return { ...real, pairing };
    },
  });
  const [pairing] = built;
  if (pairing === undefined) throw new Error('The pairing double was not built.');
  callsOfThisTest.push(h);
  await h.settle();
  expect(h.fresh(), 'the welcome').toEqual([welcome()]);
  return { h, pairing };
}

/** A new call, then 2 at the welcome: the code entry, with the prompt for the code said. */
async function intoCodeEntry(env: Record<string, string> = {}): Promise<PathCall> {
  const call = await newCall(env);
  call.h.press('2');
  expect(await heard(call.h), 'what 2 at the welcome says').toEqual([CODE_PROMPT]);
  expect(call.h.inputMode(), 'the input in the code entry').toBe('codeDigits');
  expect(call.pairing.steps, 'the steps of the pairing dialog').toEqual(['start']);
  return call;
}

/** Moves time on by `ms` and gives the lines sent since the last look. */
async function heard(h: ConversationHarness, ms = 0): Promise<string[]> {
  await h.settle(ms);
  return h.fresh();
}

/** The codes looked up through the session facade, in order, as the fake facades recorded them. */
function lookups(h: ConversationHarness): string[] {
  return h.fakes.calls.flatMap((call) => (call.method === 'session.enterCode' ? [call.code] : []));
}

/** How many times the conversation's facades were asked to look up a code. */
function lookupsAsked(h: ConversationHarness): number {
  return h.trace.filter((entry) => entry === 'facade session.enterCode').length;
}

/** The failed attempts the call's pairing counts now, or null once it is no longer unpaired. */
function failedAttempts(h: ConversationHarness): number | null {
  const standing = h.fakes.session.standing();
  return standing.state === 'unpaired' ? standing.failedAttempts : null;
}

function count(steps: readonly string[], step: string): number {
  return steps.filter((entry) => entry === step).length;
}

describe('[T01] a partial code left without a digit', () => {
  it('[T01] three digits, then no key: nothing at 9 999 ms after the last digit; at 10 000 ms the entry is cleared and the prompt is said once; no code is looked up and no attempt is counted; six digits typed after the clear are handed over whole as one code', async () => {
    const { h, pairing } = await intoCodeEntry();
    expect(h.config.timing.codeEntryIdleMs, 'the idle time configured by default').toBe(
      CODE_IDLE_MS,
    );
    h.press('139');
    expect(await heard(h, CODE_IDLE_MS - 1), 'said by 9 999 ms after the last digit').toEqual([]);
    expect(count(pairing.steps, 'cleared'), 'clears by 9 999 ms').toBe(0);
    expect(h.inputMode(), 'the input by 9 999 ms').toBe('codeDigits');

    expect(await heard(h, 1), 'said at 10 000 ms').toEqual([CODE_PROMPT]);
    expect(pairing.steps, 'the steps of the pairing dialog').toEqual(['start', 'cleared']);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual([]);
    expect(lookups(h), 'codes looked up').toEqual([]);
    expect(lookupsAsked(h), 'lookups asked of the session facade').toBe(0);
    expect(failedAttempts(h), 'failed attempts').toBe(0);
    expect(h.inputMode(), 'the input after the clear').toBe('codeDigits');

    // With no digit held there is nothing to clear: no prompt again, however long the wait.
    expect(await heard(h, 3 * CODE_IDLE_MS), 'said in the 30 seconds after the clear').toEqual([]);
    expect(count(pairing.steps, 'cleared'), 'clears after 30 seconds more').toBe(1);

    // The cleared digits are gone: the next six digits are one code, those six alone.
    h.press('246802');
    expect(await heard(h), 'said for the code').toEqual([CODE_REFUSED]);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual(['246802']);
    expect(lookups(h), 'codes looked up').toEqual(['246802']);
    expect(lookupsAsked(h), 'lookups asked of the session facade').toBe(1);
    expect(failedAttempts(h), 'failed attempts').toBe(1);

    expect(h.said(), 'every line of the call').toEqual([
      welcome(),
      CODE_PROMPT,
      CODE_PROMPT,
      CODE_REFUSED,
    ]);
  });

  it('[T01] the entry starts again after a clear: the next partial code is cleared 10 seconds after its own last digit, again with no attempt', async () => {
    const { h, pairing } = await intoCodeEntry();
    h.press('12');
    expect(await heard(h, CODE_IDLE_MS), 'the first clear').toEqual([CODE_PROMPT]);
    expect(await heard(h, 2_000)).toEqual([]);
    h.press('3');
    expect(await heard(h, 4_000), 'said in the 4 seconds after the next digit').toEqual([]);
    h.press('45');
    expect(await heard(h, CODE_IDLE_MS - 1), 'said by 9 999 ms after its last digit').toEqual([]);
    expect(await heard(h, 1), 'said at 10 000 ms after its last digit').toEqual([CODE_PROMPT]);
    expect(count(pairing.steps, 'cleared'), 'clears').toBe(2);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual([]);
    expect(lookups(h), 'codes looked up').toEqual([]);
    expect(failedAttempts(h), 'failed attempts').toBe(0);
  });

  it('[T01] digits that keep coming less than 10 seconds apart are never cleared: six digits 9 999 ms apart are handed over as one code, the 3 among them taken as a digit', async () => {
    const { h, pairing } = await intoCodeEntry();
    const code = '135791';
    for (const digit of code.slice(0, -1)) {
      h.press(digit);
      expect(await heard(h, CODE_IDLE_MS - 1), `said in the 9 999 ms after ${digit}`).toEqual([]);
    }
    h.press(code.slice(-1));
    expect(await heard(h), 'said for the code').toEqual([CODE_REFUSED]);
    expect(count(pairing.steps, 'cleared'), 'clears').toBe(0);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual([code]);
    expect(lookups(h), 'codes looked up').toEqual([code]);
    expect(failedAttempts(h), 'failed attempts').toBe(1);
  });
});

describe('[T01] star in the code entry', () => {
  it('[T01] star after four digits clears them without a word and counts no attempt; nothing is cleared or said later; no code is looked up until a sixth digit follows it', async () => {
    const { h, pairing } = await intoCodeEntry();
    h.press('1234');
    expect(await heard(h), 'said for four digits').toEqual([]);
    h.press('*');
    expect(await heard(h), 'said for star').toEqual([]);
    expect(lookups(h), 'codes looked up for star').toEqual([]);
    expect(failedAttempts(h), 'failed attempts after star').toBe(0);

    // Star left no digit: there is nothing to clear 10 seconds on, or later, and nothing is said.
    expect(await heard(h, CODE_IDLE_MS), 'said in the 10 seconds after star').toEqual([]);
    expect(await heard(h, 3 * CODE_IDLE_MS), 'said in the 30 seconds after that').toEqual([]);
    expect(count(pairing.steps, 'cleared'), 'clears').toBe(0);

    h.press('97531');
    expect(await heard(h), 'said for five digits after star').toEqual([]);
    expect(lookups(h), 'codes looked up before a sixth digit after star').toEqual([]);
    h.press('8');
    expect(await heard(h), 'said for the sixth digit').toEqual([CODE_REFUSED]);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual(['975318']);
    expect(lookups(h), 'codes looked up').toEqual(['975318']);
    expect(failedAttempts(h), 'failed attempts').toBe(1);
  });
});

describe('[T01] hash in the code entry', () => {
  it('[T01] hash 5 seconds after three digits does not move the clear: it gets the prompt for a key with no action, and nothing more is said by 9 999 ms after the last digit; at 10 000 ms the entry is cleared and the prompt for the code is said once; no code is handed over and no attempt is counted', async () => {
    const { h, pairing } = await intoCodeEntry();
    h.press('139');
    expect(await heard(h, 5_000), 'said in the 5 seconds after the last digit').toEqual([]);
    // Hash is no digit, and the key map gives it no action in the pairing code.
    h.press('#');
    expect(await heard(h), 'said for hash').toEqual([NO_ACTION]);
    expect(h.inputMode(), 'the input after hash').toBe('codeDigits');
    expect(
      await heard(h, CODE_IDLE_MS - 5_000 - 1),
      'said after that by 9 999 ms after the last digit',
    ).toEqual([]);
    expect(count(pairing.steps, 'cleared'), 'clears by 9 999 ms').toBe(0);

    expect(await heard(h, 1), 'said at 10 000 ms after the last digit').toEqual([CODE_PROMPT]);
    expect(pairing.steps, 'the steps of the pairing dialog').toEqual(['start', 'cleared']);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual([]);
    expect(lookups(h), 'codes looked up').toEqual([]);
    expect(lookupsAsked(h), 'lookups asked of the session facade').toBe(0);
    expect(failedAttempts(h), 'failed attempts').toBe(0);

    // Hash is no digit and held off nothing, so there is no second clear 10 seconds after it.
    expect(await heard(h, CODE_IDLE_MS), 'said in the 10 seconds after the clear').toEqual([]);
    expect(count(pairing.steps, 'cleared'), 'clears 10 seconds later').toBe(1);
  });

  it('[T01] hash is no digit of the code: three digits, hash, which gets the prompt for a key with no action, then three more are handed over as one code of those six digits', async () => {
    const { h, pairing } = await intoCodeEntry();
    h.press('139#');
    expect(await heard(h), 'said for three digits and hash').toEqual([NO_ACTION]);
    expect(lookups(h), 'codes looked up before a sixth digit').toEqual([]);
    h.press('246');
    expect(await heard(h), 'said for the code').toEqual([CODE_REFUSED]);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual(['139246']);
    expect(lookups(h), 'codes looked up').toEqual(['139246']);
    expect(failedAttempts(h), 'failed attempts').toBe(1);
  });

  it.each([1, 2, 3, 4, 5])(
    '[T01] hash with %i digits held says the prompt for a key with no action once and counts no attempt; the digits stay, and the rest of the six hand over the whole code',
    async (held) => {
      const { h, pairing } = await intoCodeEntry();
      const code = '480257';
      h.press(code.slice(0, held));
      expect(await heard(h), 'said for the digits').toEqual([]);
      h.press('#');
      expect(await heard(h), 'said for hash').toEqual([NO_ACTION]);
      expect(h.inputMode(), 'the input after hash').toBe('codeDigits');
      expect(pairing.steps, 'the steps of the pairing dialog after hash').toEqual(['start']);
      expect(lookupsAsked(h), 'lookups asked of the session facade after hash').toBe(0);
      expect(failedAttempts(h), 'failed attempts after hash').toBe(0);

      h.press(code.slice(held));
      expect(await heard(h), 'said for the code').toEqual([CODE_REFUSED]);
      expect(pairing.steps, 'the steps of the pairing dialog').toEqual(['start', 'code']);
      expect(pairing.codes, 'codes handed to the pairing dialog').toEqual([code]);
      expect(lookups(h), 'codes looked up').toEqual([code]);
      expect(failedAttempts(h), 'failed attempts').toBe(1);
    },
  );

  it('[T12] hash in the code entry gets the prompt for a key with no action at most once in 10 seconds: a second hash 9 999 ms after the first says nothing, one at 10 000 ms says it again, and the digits typed around them are one code', async () => {
    const { h, pairing } = await intoCodeEntry();
    h.press('13#');
    expect(await heard(h), 'said for the first hash').toEqual([NO_ACTION]);
    expect(await heard(h, 5_000)).toEqual([]);
    h.press('9');
    expect(
      await heard(h, NO_ACTION_EVERY_MS - 5_000 - 1),
      'said by 9 999 ms after the first hash',
    ).toEqual([]);
    h.press('#');
    expect(await heard(h), 'said for a hash at 9 999 ms').toEqual([]);
    // The silent hash does not start the 10 seconds again: they count from the prompt said.
    expect(await heard(h, 1)).toEqual([]);
    h.press('#');
    expect(await heard(h), 'said for a hash at 10 000 ms').toEqual([NO_ACTION]);
    h.press('#');
    expect(await heard(h), 'said for a hash right after it').toEqual([]);

    h.press('246');
    expect(await heard(h), 'said for the code').toEqual([CODE_REFUSED]);
    expect(pairing.steps, 'the steps of the pairing dialog').toEqual(['start', 'code']);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual(['139246']);
    expect(lookups(h), 'codes looked up').toEqual(['139246']);
    expect(failedAttempts(h), 'failed attempts').toBe(1);
  });

  it('[T01] a hash 1 second, 4 seconds and 9 999 ms after the last digit moves nothing: the entry is cleared at exactly 10 000 ms after that digit, with the prompt for the code, and no attempt is counted; the next six digits are the whole code', async () => {
    const { h, pairing } = await intoCodeEntry();
    h.press('139');
    expect(await heard(h, 1_000)).toEqual([]);
    h.press('#');
    expect(await heard(h), 'said for the hash at 1 second').toEqual([NO_ACTION]);
    expect(await heard(h, 3_000)).toEqual([]);
    h.press('#');
    expect(await heard(h), 'said for the hash at 4 seconds').toEqual([]);
    expect(await heard(h, CODE_IDLE_MS - 4_000 - 1)).toEqual([]);
    h.press('#');
    expect(await heard(h), 'said for the hash at 9 999 ms').toEqual([]);
    expect(count(pairing.steps, 'cleared'), 'clears by 9 999 ms').toBe(0);

    expect(await heard(h, 1), 'said at 10 000 ms after the last digit').toEqual([CODE_PROMPT]);
    expect(pairing.steps, 'the steps of the pairing dialog').toEqual(['start', 'cleared']);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual([]);
    expect(lookupsAsked(h), 'lookups asked of the session facade').toBe(0);
    expect(failedAttempts(h), 'failed attempts').toBe(0);
    expect(h.inputMode(), 'the input after the clear').toBe('codeDigits');

    h.press('246802');
    expect(await heard(h), 'said for the code').toEqual([CODE_REFUSED]);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual(['246802']);
    expect(lookups(h), 'codes looked up').toEqual(['246802']);
    expect(failedAttempts(h), 'failed attempts').toBe(1);
  });

  it('[T01] hash before the first digit says the prompt for a key with no action and starts no idle time: nothing is cleared or said after it, no attempt is counted, and the six digits typed later are handed over as one code', async () => {
    const { h, pairing } = await intoCodeEntry();
    h.press('#');
    expect(await heard(h), 'said for hash').toEqual([NO_ACTION]);
    expect(h.inputMode(), 'the input after hash').toBe('codeDigits');
    expect(await heard(h, 3 * CODE_IDLE_MS), 'said in the 30 seconds after hash').toEqual([]);
    expect(pairing.steps, 'the steps of the pairing dialog').toEqual(['start']);
    expect(lookupsAsked(h), 'lookups asked of the session facade').toBe(0);
    expect(failedAttempts(h), 'failed attempts').toBe(0);

    h.press('805316');
    expect(await heard(h), 'said for the code').toEqual([CODE_REFUSED]);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual(['805316']);
    expect(lookups(h), 'codes looked up').toEqual(['805316']);
    expect(failedAttempts(h), 'failed attempts').toBe(1);
  });
});

describe('[T01] speech in the code entry', () => {
  it('[T01] speech gets the fixed line and never reaches the model, and the code entry goes on with the digits typed before it', async () => {
    const { h, pairing } = await intoCodeEntry();
    h.press('12');
    expect(await heard(h, 3_000)).toEqual([]);
    h.speak('It is lane four.');
    expect(await heard(h), 'said for the speech').toEqual([SPEECH_ON_PATH]);
    expect(h.intents.calls, 'requests to the language model').toBe(0);
    h.press('3456');
    expect(await heard(h), 'said for the code').toEqual([CODE_REFUSED]);
    expect(pairing.codes, 'codes handed to the pairing dialog').toEqual(['123456']);
    expect(lookups(h), 'codes looked up').toEqual(['123456']);
  });

  it('[T01] speech is no digit: a partial code is still cleared 10 seconds after its last digit when the caller spoke in between', async () => {
    const { h, pairing } = await intoCodeEntry();
    h.press('789');
    expect(await heard(h, 5_000)).toEqual([]);
    h.speak('Is anyone there?');
    expect(await heard(h), 'said for the speech').toEqual([SPEECH_ON_PATH]);
    expect(
      await heard(h, CODE_IDLE_MS - 5_000 - 1),
      'said by 9 999 ms after the last digit',
    ).toEqual([]);
    expect(await heard(h, 1), 'said at 10 000 ms after the last digit').toEqual([CODE_PROMPT]);
    expect(count(pairing.steps, 'cleared'), 'clears').toBe(1);
    expect(lookups(h), 'codes looked up').toEqual([]);
    expect(failedAttempts(h), 'failed attempts').toBe(0);
  });
});

describe('[T01] the idle time is configurable', () => {
  it('[T01] set to 4 seconds: nothing at 3 999 ms after the last digit, the prompt at 4 000 ms, and no attempt', async () => {
    const { h, pairing } = await intoCodeEntry({ CODE_ENTRY_IDLE_MS: '4000' });
    expect(h.config.timing.codeEntryIdleMs, 'the idle time configured').toBe(4_000);
    h.press('123');
    expect(await heard(h, 3_999), 'said by 3 999 ms').toEqual([]);
    expect(await heard(h, 1), 'said at 4 000 ms').toEqual([CODE_PROMPT]);
    expect(count(pairing.steps, 'cleared'), 'clears').toBe(1);
    expect(await heard(h, CODE_IDLE_MS), 'said by 14 000 ms').toEqual([]);
    expect(lookups(h), 'codes looked up').toEqual([]);
    expect(failedAttempts(h), 'failed attempts').toBe(0);
  });

  it('[T01] set to 15 seconds: nothing at 10 000 ms or at 14 999 ms after the last digit, the prompt at 15 000 ms, and no attempt', async () => {
    const { h, pairing } = await intoCodeEntry({ CODE_ENTRY_IDLE_MS: '15000' });
    expect(h.config.timing.codeEntryIdleMs, 'the idle time configured').toBe(15_000);
    h.press('123');
    expect(await heard(h, CODE_IDLE_MS), 'said by 10 000 ms').toEqual([]);
    expect(await heard(h, 4_999), 'said by 14 999 ms').toEqual([]);
    expect(count(pairing.steps, 'cleared'), 'clears by 14 999 ms').toBe(0);
    expect(await heard(h, 1), 'said at 15 000 ms').toEqual([CODE_PROMPT]);
    expect(count(pairing.steps, 'cleared'), 'clears').toBe(1);
    expect(lookups(h), 'codes looked up').toEqual([]);
    expect(failedAttempts(h), 'failed attempts').toBe(0);
  });
});
