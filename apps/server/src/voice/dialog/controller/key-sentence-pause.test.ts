import { afterEach, expect, it } from 'vitest';

import { queryAnswer } from '../../templates/query/index.js';
import { withdrawalEndedText } from '../draft/spoken.js';
import { MENU_LEFT, actionLine } from '../guided/index.js';
import { helpWords } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import type { CallMode } from '../types.js';
import {
  COFFEE,
  draftRemoval,
  itemLineOf,
  lineOf,
  offerWithdrawal,
  pressKey,
  sendRemoval,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import {
  PAUSE_KEY_SENTENCE,
  PAUSE_NOTICE,
  TOTAL_QUESTION,
  heard,
  says,
} from './key-sentence-support.js';
import {
  MODES,
  isReadback,
  noActionIn,
  readyRefused,
  sendHeard,
  statusNow,
} from './menu-repeat-support.js';
import { soloCall, staffedCall, type ConversationHarness } from './test-support.js';
import { noActionWords } from './words.js';

/*
 * The pause message when keys come before it is sent (docs/FEATURES.md, F03 and sections 6.2 and
 * 6.7). The message says that speech is paused, that the microphone may still send audio to the
 * speech providers, that keys still work and that alerts cannot be changed while speech is paused;
 * its last sentence, "Press star to resume.", is true only while speech is paused and the call is
 * outside the keypad menu, where star resumes speech.
 *
 * - Sent while speech is still paused and the call is outside the keypad menu, the message is said
 *   whole. A second star, which turns speech on again, and the hash key into the keypad menu,
 *   where star has no action, leave that place; a call that leaves it and comes back before the
 *   message is sent (star three times, or the hash key and 0) says it without its last sentence
 *   too. Star in a confirmation ends the confirmation and leaves the call in the linked call, where
 *   star resumes speech. 0, 7, 3 and speech leave the call where it is.
 * - The first four sentences are always said.
 * - Said again by 7, the message is worded as the call stands then: whole while speech is paused
 *   and the call is outside the keypad menu, also when it was said without its last sentence
 *   before and is said again in place of a line of the keypad menu after a request was sent from
 *   the menu; without its last sentence when star has turned speech on before it is sent. While
 *   the status of that request is the last thing said, 7 says that status instead; the message is
 *   the answer 7 says again once a line of another kind came after it, here why the cashier's Ready
 *   was refused.
 * - Star alone gets the message whole (key-lines-today.test.ts).
 *
 * Each burst gives its keys with nothing run between them, then checks every line sent, in order,
 * word for word, and what star does at that moment. The calls are those of the conversation tests:
 * instant coffee (two packets), rice, bread and tea (one each) on the bill.
 */

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

const callsOfThisTest: ConversationHarness[] = [];

afterEach(() => {
  for (const h of callsOfThisTest.splice(0)) {
    const records = h.capture.records();
    const empty = records.filter((record) => record.event === 'speechRenderEmpty');
    expect(empty, 'lines dropped as empty').toEqual([]);
    const logged = records.filter((record) => record.event === 'speechSent');
    expect(logged.length, 'lines logged as sent, one for each line sent').toBe(h.said().length);
  }
});

interface Call {
  readonly h: ConversationHarness;
  readonly resolver: WordsResolver;
  readonly mode: CallMode;
}

/** The linked call of a solo demo (1 at the welcome) or of a staffed checkout (2 at the welcome). */
async function linkedCall(mode: CallMode): Promise<Call> {
  const resolver = wordsResolver();
  const h =
    mode === 'solo'
      ? await soloCall({ parts: (real) => ({ ...real, resolver }) })
      : await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  callsOfThisTest.push(h);
  return { h, resolver, mode };
}

/** The same call once star alone has paused speech: the pause message, whole. */
async function pausedCall(mode: CallMode): Promise<Call> {
  const c = await linkedCall(mode);
  expect(await pressKey(c.h, '*'), 'the pause message').toEqual([SPEECH_PAUSED]);
  expect(c.h.callSession.paused(), 'speech is paused').toBe(true);
  return c;
}

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

/** Help in the linked call. */
function linkedHelp(mode: CallMode, paused: boolean): string {
  return helpWords(keypad.table('linked', mode), paused);
}

/** The menu at its first item, as the hash key opens it. */
function opened(h: ConversationHarness): string {
  return itemLineOf(h, 'opened', COFFEE);
}

/** Star, then what it does: every line sent for it, and whether speech is paused afterwards. */
async function star(h: ConversationHarness): Promise<{ said: string[]; paused: boolean }> {
  const said = await pressKey(h, '*');
  return { said, paused: h.callSession.paused() };
}

/* ------------------------------------------------------------------------------------------ *
 * The words
 * ------------------------------------------------------------------------------------------ */

it("[T12][F03] the pause message is today's sentences: the pause notice, then the sentence that names star", () => {
  expect(SPEECH_PAUSED).toBe(`${PAUSE_NOTICE} ${PAUSE_KEY_SENTENCE}`);
});

/* ------------------------------------------------------------------------------------------ *
 * The call leaves the place before the message is sent
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const at = `${mode} call`;

  it(`[T12][F03] ${at}: star twice at once: the pause message without "Press star to resume.", then that speech is on again; star then pauses speech`, async () => {
    const { h } = await linkedCall(mode);
    h.press('**');
    expect(await heard(h), 'the lines sent').toEqual([PAUSE_NOTICE, SPEECH_RESUMED]);
    expect(h.callSession.paused(), 'speech is paused').toBe(false);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_PAUSED], paused: true });
  });

  it(`[T12][F03][F04] ${at}: star and the hash key at once: the pause message without "Press star to resume.", then the item line; star in the item list has no action`, async () => {
    const { h } = await linkedCall(mode);
    h.press('*#');
    expect(await heard(h), 'the lines sent').toEqual([PAUSE_NOTICE, opened(h)]);
    expect(h.inputMode(), 'the input mode').toBe('menu');
    expect(await star(h), 'star in the item list').toEqual({
      said: [noActionIn('guidedItems', mode)],
      paused: true,
    });
  });

  it(`[T12][F03][F04] ${at}: star, the hash key and 0 at once: the call left the place and came back before the pause message was sent, so it is said without "Press star to resume.", then the line that the menu was left; star then resumes speech`, async () => {
    const { h } = await linkedCall(mode);
    h.press('*#0');
    expect(await heard(h), 'the lines sent').toEqual([PAUSE_NOTICE, MENU_LEFT]);
    expect(h.callSession.paused(), 'speech is paused').toBe(true);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T12][F03] ${at}: star three times at once: speech went on and was paused again before the first pause message was sent, so it is said without "Press star to resume.", then that speech is on again, then the pause message of the third star, whole; star then resumes speech`, async () => {
    const { h } = await linkedCall(mode);
    h.press('***');
    expect(await heard(h), 'the lines sent').toEqual([PAUSE_NOTICE, SPEECH_RESUMED, SPEECH_PAUSED]);
    expect(h.callSession.paused(), 'speech is paused').toBe(true);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T06][T12][F03][F04] ${at}, the readback of a removal being read: star and the hash key at once: star ends the confirmation, then the hash key opens the keypad menu, so the pause message is said without "Press star to resume.", then the item line; star in the item list has no action`, async () => {
    const { h } = await linkedCall(mode);
    await draftRemoval(h);
    h.press('*#');
    expect(await heard(h), 'the lines sent').toEqual([PAUSE_NOTICE, opened(h)]);
    expect(h.callSession.gate.pending(), 'what waits for a key').toBeNull();
    expect(h.fakes.request.open(), 'the request sent').toBeNull();
    expect(await star(h), 'star in the item list').toEqual({
      said: [noActionIn('guidedItems', mode)],
      paused: true,
    });
  });

  it(`[T06][T12][F03][F05] ${at}, with a request open, the offer to withdraw it being read: star and the hash key at once: the pause message without "Press star to resume.", that the request was not withdrawn, then the item line; star in the item list has no action`, async () => {
    const { h } = await linkedCall(mode);
    await sendRemoval(h);
    await offerWithdrawal(h);
    h.press('*#');
    expect(await heard(h), 'the lines sent').toEqual([
      PAUSE_NOTICE,
      withdrawalEndedText('paused', true),
      opened(h),
    ]);
    expect(h.fakes.request.open()?.status, 'the request').toBe('QUEUED');
    expect(await star(h), 'star in the item list').toEqual({
      said: [noActionIn('guidedItems', mode)],
      paused: true,
    });
  });
}

/* ------------------------------------------------------------------------------------------ *
 * Inputs that leave the call in the place
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const at = `${mode} call`;

  it(`[T06][T12][F03] ${at}, the readback of a removal being read: star and 0 at once: star ends the confirmation and leaves the call in the linked call, so the pause message is said whole, then help, worded as speech is paused; star then resumes speech`, async () => {
    const { h } = await linkedCall(mode);
    await draftRemoval(h);
    h.press('*0');
    expect(await heard(h), 'the lines sent').toEqual([SPEECH_PAUSED, linkedHelp(mode, true)]);
    expect(h.callSession.gate.pending(), 'what waits for a key').toBeNull();
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T12][F03] ${at}: star and 0 at once: the pause message whole, then help, worded as speech is paused; star then resumes speech`, async () => {
    const { h } = await linkedCall(mode);
    h.press('*0');
    expect(await heard(h), 'the lines sent').toEqual([SPEECH_PAUSED, linkedHelp(mode, true)]);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T12][F03] ${at}: star and 7 at once: the pause message whole, and no line for the 7 while it waits; star then resumes speech`, async () => {
    const { h } = await linkedCall(mode);
    h.press('*7');
    expect(await heard(h), 'the lines sent').toEqual([SPEECH_PAUSED]);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T12][F03] ${at}: star and 3 at once: the pause message whole, then the total, as keys still work; star then resumes speech`, async () => {
    const { h } = await linkedCall(mode);
    h.press('*3');
    expect(await heard(h), 'the lines sent').toEqual([
      SPEECH_PAUSED,
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
    ]);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T12][F03] ${at}: star and 1, a key with no action there, at once: the pause message whole, then the prompt for a key with no action; star then resumes speech`, async () => {
    const { h } = await linkedCall(mode);
    h.press('*1');
    expect(await heard(h), 'the lines sent').toEqual([
      SPEECH_PAUSED,
      noActionWords(keypad.table('linked', mode)),
    ]);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T12][F03] ${at}: star, then speech before the pause message is sent: the speech is not acted on, and the pause message is said whole; star then resumes speech`, async () => {
    const c = await linkedCall(mode);
    c.h.press('*');
    await says(c, TOTAL_QUESTION, 'What is my total?');
    expect(await heard(c.h), 'the lines sent').toEqual([SPEECH_PAUSED]);
    expect(await star(c.h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The pause message said again
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const at = `${mode} call`;

  /** Star and the hash key at once, then a removal sent from the keypad menu, still paused. */
  const pausedThenSent = async (): Promise<ConversationHarness> => {
    const { h } = await linkedCall(mode);
    h.press('*#');
    expect(await heard(h), 'the lines sent for the keys').toEqual([PAUSE_NOTICE, opened(h)]);
    expect(await pressKey(h, '1'), 'instant coffee is chosen').toEqual([
      actionLine(lineOf(h, COFFEE).item),
    ]);
    isReadback(h, await pressKey(h, '2'));
    await sendHeard(h);
    expect(h.callSession.paused(), 'speech is paused').toBe(true);
    return h;
  };

  it(`[T12][F03][F04] ${at}: star and the hash key at once say the pause message without "Press star to resume."; then a removal sent from the keypad menu, still paused, whose status is said last: 7 says that status again, not the pause message; star then resumes speech`, async () => {
    const h = await pausedThenSent();
    expect(await pressKey(h, '7'), 'what 7 says').toEqual([statusNow(h)]);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T12][F03][F04] ${at}: star and the hash key at once say the pause message without "Press star to resume."; then a removal sent from the keypad menu, still paused, and the cashier's Ready refused as that request is open: 7 says the pause message again in place of the menu's line, whole, as speech is paused outside the menu; star then resumes speech`, async () => {
    const h = await pausedThenSent();
    await readyRefused(h);
    expect(h.callSession.paused(), 'speech is paused').toBe(true);
    expect(await pressKey(h, '7'), 'what 7 says').toEqual([SPEECH_PAUSED]);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_RESUMED], paused: false });
  });

  it(`[T12][F03] ${at}, paused: 7 and star at once: the pause message said again is sent once speech is on again, so it is said without "Press star to resume.", then that speech is on again`, async () => {
    const { h } = await pausedCall(mode);
    h.press('7*');
    expect(await heard(h), 'the lines sent').toEqual([PAUSE_NOTICE, SPEECH_RESUMED]);
    expect(h.callSession.paused(), 'speech is paused').toBe(false);
  });

  /** A call paused by star alone, then a removal sent from the keypad menu. */
  const sentWhilePaused = async (): Promise<ConversationHarness> => {
    const { h } = await pausedCall(mode);
    expect(await pressKey(h, '#'), 'the keypad menu opens').toEqual([opened(h)]);
    expect(await pressKey(h, '1'), 'instant coffee is chosen').toEqual([
      actionLine(lineOf(h, COFFEE).item),
    ]);
    isReadback(h, await pressKey(h, '2'));
    await sendHeard(h);
    return h;
  };

  it(`[T12][F03][F04] ${at}, paused, with a removal sent from the keypad menu, whose status is said last: 7 and star at once: that status again, then that speech is on again, with no pause message; star then pauses speech`, async () => {
    const h = await sentWhilePaused();
    h.press('7*');
    expect(await heard(h), 'the lines sent').toEqual([statusNow(h), SPEECH_RESUMED]);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_PAUSED], paused: true });
  });

  it(`[T12][F03][F04] ${at}, paused, with a removal sent from the keypad menu and the cashier's Ready refused as that request is open: 7 and star at once: 7 says the pause message again in place of the menu's line, and it is sent once speech is on again, so it is said without "Press star to resume.", then that speech is on again; star then pauses speech`, async () => {
    const h = await sentWhilePaused();
    await readyRefused(h);
    h.press('7*');
    expect(await heard(h), 'the lines sent').toEqual([PAUSE_NOTICE, SPEECH_RESUMED]);
    expect(await star(h), 'star').toEqual({ said: [SPEECH_PAUSED], paused: true });
  });
}
