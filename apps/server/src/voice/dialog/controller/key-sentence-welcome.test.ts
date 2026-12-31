import { afterEach, expect, it } from 'vitest';

import { codePrompt } from '../../templates/pairing/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import { draftReadback } from '../../templates/readback/index.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import { keyResultText } from '../draft/spoken.js';
import { MENU_LEFT, actionLine } from '../guided/index.js';
import { helpWords } from '../help/words.js';
import { keypad } from '../keypad/index.js';
import { SPEECH_PAUSED } from '../pause/words.js';
import type { CallMode } from '../types.js';
import { notUnderstoodAtWelcome } from '../welcome/index.js';
import {
  COFFEE,
  itemLineOf,
  lineOf,
  pressKey,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import {
  DISCLOSURE_SENTENCES,
  SOLO_DISCLOSURE,
  TOTAL_QUESTION,
  WELCOME_DISCLOSURE,
  coffeeRemoval,
  expectDisclosed,
  expectTodaysWords,
  firstLineAlone,
  firstLineWhole,
  heard,
  says,
} from './key-sentence-support.js';
import {
  BY_SEVEN,
  MODES,
  REPEATS,
  isReadback,
  keyAndItsLine,
  readyRefused,
  sendHeard,
  statusNow,
} from './menu-repeat-support.js';
import { conversationHarness, type ConversationHarness } from './test-support.js';
import { CONNECTED, SOLO_NOT_STARTED, SOLO_STARTED, noActionWords } from './words.js';

/*
 * The welcome, the solo start line and "Connected." when keys or speech come before they are sent
 * (docs/FEATURES.md, F01 and sections 3.1, 3.2, 6.1 and 6.2). Two of these lines end with what
 * holds only in their place: the welcome with its two sentences of choices, and "Connected." with
 * "Ask about your bill, for example, what is my total.". The solo start line is one sentence, the
 * same in every place: the bill is still empty, so it does not say what to ask.
 *
 * - The welcome is said with its choices only while the welcome still waits for a choice when it
 *   is sent. Once 1 has started a solo demo, 2 has connected a call already linked to its lane, or
 *   2 has opened the code entry on a new call, it is said without them. A 1 or a 2 that cannot
 *   take up its mode, 0, speech and a key with no action leave the welcome waiting, and the
 *   welcome is said whole.
 * - "Connected." is said with its sentence that says what to ask only while the call is still in
 *   the linked call when it is sent, with speech on. The hash key into the keypad menu and a spoken
 *   change that opens a readback leave it; a call that leaves and comes back before the line is
 *   sent says it without that sentence too, and so does one whose speech star has paused by then.
 *   0, 7, a spoken question and a key with no action leave the call in the linked call, and the
 *   line is said whole. The tests give a solo call the same inputs: its line is said each time.
 * - The disclosure is always said: the welcome's first three sentences, and the solo start line,
 *   that the cashier is simulated.
 * - Said again by 7 or by a repeat asked for in speech, the first line of the call is worded as
 *   the call stands then: whole in the linked call, also when it was said without its sentence
 *   before and is said again in place of a line of the keypad menu after a request was sent from
 *   the menu and a line of another kind, here why the cashier's Ready was refused, came after that
 *   request's status. While the status is the last thing said, the repeat says the status again.
 * - The input that queued a line does not count as moving the call away from it: a single input
 *   gets today's words (key-lines-today.test.ts).
 *
 * Each burst gives its inputs with nothing run between them, so no line queued for the first has
 * been sent when the next arrives, then checks every line sent, in order, word for word, and then
 * what each key the lines sent name does at that moment. The calls are those of the conversation
 * tests: instant coffee (two packets), rice, bread and tea (one each) on the bill.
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

/** How each mode is taken up at the welcome: 1 on a new call, or 2 on a call linked to its lane. */
const CHOICE: Readonly<Record<CallMode, '1' | '2'>> = Object.freeze({ solo: '1', staffed: '2' });

/** How the call's facades start, so that the choice of the mode takes it up. */
function startOf(mode: CallMode): 'unpaired' | 'linked' {
  return mode === 'solo' ? 'unpaired' : 'linked';
}

/**
 * A new call whose speech goes to a test resolver, with nothing sent yet: the welcome waits to be.
 * `mode` is the mode its choice will take up. Words that come before its first line is sent are used.
 */
function newCall(mode: CallMode, start = startOf(mode)): Call {
  const resolver = wordsResolver();
  const h = conversationHarness({
    start,
    parts: (real) => ({ ...real, resolver }),
    spokenOnBasket: true,
  });
  callsOfThisTest.push(h);
  return { h, resolver, mode };
}

/** The same call once the welcome has been sent, whole. */
async function welcomeSent(mode: CallMode): Promise<Call> {
  const c = newCall(mode);
  expect(await heard(c.h), 'the welcome').toEqual([welcome()]);
  return c;
}

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

/** Help in the linked call. */
function linkedHelp(mode: CallMode, paused = false): string {
  return helpWords(keypad.table('linked', mode), paused);
}

/** The menu at its first item, as the hash key opens it. */
function opened(h: ConversationHarness): string {
  return itemLineOf(h, 'opened', COFFEE);
}

/** The readback of the draft the call holds now. */
function readbackNow(h: ConversationHarness): string {
  const facts = h.fakes.draft.current();
  if (facts === null) throw new Error('expected a draft');
  return draftReadback(facts);
}

/** The disclosure sentences the first line of a mode says: the solo start line's one sentence. */
function firstLineDisclosure(mode: CallMode): readonly string[] {
  return mode === 'solo' ? [SOLO_DISCLOSURE] : [];
}

/** The name of the first line of a mode, as the test names say it. */
function firstLineName(mode: CallMode): string {
  return mode === 'solo' ? 'the solo start line' : '"Connected."';
}

/* ------------------------------------------------------------------------------------------ *
 * The words
 * ------------------------------------------------------------------------------------------ */

it('[F01] the welcome, the solo start line and "Connected." are today\'s sentences: those always said, then the sentence of its place', () => {
  expectTodaysWords();
});

/* ------------------------------------------------------------------------------------------ *
 * The welcome: a mode taken up before it is sent
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const choice = CHOICE[mode];
  const at = mode === 'solo' ? 'a new call' : 'a new call linked to its lane';

  it(`[F01] ${at}: ${choice} before the welcome is sent takes up the mode: the welcome without its two sentences of choices, then ${firstLineName(mode)} whole; the disclosure is said; 0 then gives help, as that line says`, async () => {
    const c = newCall(mode);
    c.h.press(choice);
    const said = await heard(c.h);
    expectDisclosed(said, [...DISCLOSURE_SENTENCES, ...firstLineDisclosure(mode)]);
    expect(said, 'the lines sent').toEqual([WELCOME_DISCLOSURE, firstLineWhole(mode)]);
    expect(c.h.callSession.gate.pending(), 'what waits for a key').toBeNull();
    expect(await pressKey(c.h, '0'), '0, as the first line of the call says').toEqual([
      linkedHelp(mode),
    ]);
  });
}

it('[F01] a new call: 2 before the welcome is sent opens the code entry: the welcome without its two sentences of choices, then the prompt for the code; the disclosure is said; 1 then is a digit of the code and says nothing', async () => {
  const c = newCall('solo', 'unpaired');
  c.h.press('2');
  const said = await heard(c.h);
  expectDisclosed(said, DISCLOSURE_SENTENCES);
  expect(said, 'the lines sent').toEqual([WELCOME_DISCLOSURE, codePrompt()]);
  expect(await pressKey(c.h, '1'), '1, a digit of the code').toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * The welcome: inputs before it is sent that leave it waiting for a choice
 * ------------------------------------------------------------------------------------------ */

interface WelcomeWaits {
  /** As the test names say it. */
  readonly what: string;
  /** How the call's facades start. */
  readonly start: 'unpaired' | 'linked';
  /** The input, given before the welcome is sent. */
  give(c: Call): void;
  /** The lines said for the input, after the welcome. */
  readonly after: readonly string[];
  /** A key the welcome names, and what it gets once every line was sent. */
  readonly probe: { readonly key: '1' | '2'; readonly gets: string };
}

const WELCOME_WAITS: readonly WelcomeWaits[] = [
  {
    what: '1 on a call linked to its lane, where no solo demo can start',
    start: 'linked',
    give: (c) => {
      c.h.press('1');
    },
    after: [SOLO_NOT_STARTED, welcomeChoices()],
    probe: { key: '2', gets: CONNECTED },
  },
  {
    what: '0',
    start: 'unpaired',
    give: (c) => {
      c.h.press('0');
    },
    after: [welcomeChoices()],
    probe: { key: '1', gets: SOLO_STARTED },
  },
  {
    what: '3, a key with no action',
    start: 'unpaired',
    give: (c) => {
      c.h.press('3');
    },
    after: [noActionWords(keypad.table('welcome', null))],
    probe: { key: '1', gets: SOLO_STARTED },
  },
  {
    what: 'speech',
    start: 'unpaired',
    give: (c) => {
      c.h.speak('What is my total?');
    },
    after: [notUnderstoodAtWelcome()],
    probe: { key: '1', gets: SOLO_STARTED },
  },
];

for (const waits of WELCOME_WAITS) {
  it(`[F01] a new call: ${waits.what} before the welcome is sent leaves the welcome waiting: the welcome whole, with its choices, then the line for the input; the disclosure is said; ${waits.probe.key} then does what the choices say`, async () => {
    const c = newCall('solo', waits.start);
    waits.give(c);
    const said = await heard(c.h);
    expectDisclosed(said, DISCLOSURE_SENTENCES);
    expect(said, 'the lines sent').toEqual([welcome(), ...waits.after]);
    expect(await pressKey(c.h, waits.probe.key), `${waits.probe.key}, as the choices say`).toEqual([
      waits.probe.gets,
    ]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The first line of the call: the call leaves the linked call before it is sent
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const choice = CHOICE[mode];
  const first = firstLineName(mode);
  const at = mode === 'solo' ? 'welcome sent' : 'welcome of a call linked to its lane, sent';

  it(`[F01][F04] ${at}: ${choice} and the hash key at once: ${first} without a sentence that says what to ask, then the item line; 0 in the item list leaves the menu`, async () => {
    const c = await welcomeSent(mode);
    c.h.press(`${choice}#`);
    const said = await heard(c.h);
    expectDisclosed(said, firstLineDisclosure(mode));
    expect(said, 'the lines sent').toEqual([firstLineAlone(mode), opened(c.h)]);
    expect(c.h.inputMode(), 'the input mode').toBe('menu');
    expect(await pressKey(c.h, '0'), '0 in the item list').toEqual([MENU_LEFT]);
  });

  it(`[F01][F05] ${at}: ${choice}, then a spoken change before ${first} is sent: ${first} without a sentence that says what to ask, then the readback; 0 while it is read does not give help`, async () => {
    const c = await welcomeSent(mode);
    c.h.press(choice);
    await says(c, coffeeRemoval(c.h), 'Remove the coffee.');
    const said = await heard(c.h);
    expectDisclosed(said, firstLineDisclosure(mode));
    expect(said, 'the lines sent').toEqual([firstLineAlone(mode), readbackNow(c.h)]);
    expect(c.h.callSession.gate.pending()?.subject.kind, 'what waits for a key').toBe('draft');
    expect(await keyAndItsLine(c.h, '0'), '0 while the readback is read').toEqual([
      keyResultText('early', 'draft'),
    ]);
  });

  it(`[F01][F04] ${at}: ${choice}, the hash key and 0 at once: the call left the linked call and came back before ${first} was sent, so it is said without a sentence that says what to ask, then the line that the menu was left; 0 then gives help`, async () => {
    const c = await welcomeSent(mode);
    c.h.press(`${choice}#0`);
    const said = await heard(c.h);
    expectDisclosed(said, firstLineDisclosure(mode));
    expect(said, 'the lines sent').toEqual([firstLineAlone(mode), MENU_LEFT]);
    expect(await pressKey(c.h, '0'), '0 in the linked call').toEqual([linkedHelp(mode)]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The first line of the call: inputs that leave the call in the linked call
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const choice = CHOICE[mode];
  const first = firstLineName(mode);
  const at = mode === 'solo' ? 'welcome sent' : 'welcome of a call linked to its lane, sent';

  it(`[T12][F01][F03] ${at}: ${choice} and star at once: ${first} without a sentence that says what to ask, as speech is paused when it is sent and nothing said would be taken up, then the pause message; 0 then gives help, worded as speech is paused`, async () => {
    const c = await welcomeSent(mode);
    c.h.press(`${choice}*`);
    const said = await heard(c.h);
    expectDisclosed(said, firstLineDisclosure(mode));
    expect(said, 'the lines sent').toEqual([firstLineAlone(mode), SPEECH_PAUSED]);
    expect(await pressKey(c.h, '0'), '0 in the linked call').toEqual([linkedHelp(mode, true)]);
  });

  it(`[T12][F01][F03] ${at}: ${choice} and 0 at once: ${first} whole, then help`, async () => {
    const c = await welcomeSent(mode);
    c.h.press(`${choice}0`);
    const said = await heard(c.h);
    expectDisclosed(said, firstLineDisclosure(mode));
    expect(said, 'the lines sent').toEqual([firstLineWhole(mode), linkedHelp(mode)]);
  });

  it(`[T12][F01][F03] ${at}: ${choice} and 1, a key with no action there, at once: ${first} whole, then the prompt for a key with no action; 0 then gives help`, async () => {
    const c = await welcomeSent(mode);
    c.h.press(`${choice}1`);
    const said = await heard(c.h);
    expectDisclosed(said, firstLineDisclosure(mode));
    expect(said, 'the lines sent').toEqual([
      firstLineWhole(mode),
      noActionWords(keypad.table('linked', mode)),
    ]);
    expect(await pressKey(c.h, '0'), '0 in the linked call').toEqual([linkedHelp(mode)]);
  });

  it(`[F01][F03] ${at}: ${choice}, then a spoken question before ${first} is sent: ${first} whole, then the answer; 0 then gives help`, async () => {
    const c = await welcomeSent(mode);
    c.h.press(choice);
    await says(c, TOTAL_QUESTION, 'What is my total?');
    const said = await heard(c.h);
    expectDisclosed(said, firstLineDisclosure(mode));
    expect(said, 'the lines sent').toEqual([
      firstLineWhole(mode),
      queryAnswer(c.h.fakes.query.view(), { field: 'total' }),
    ]);
    expect(await pressKey(c.h, '0'), '0 in the linked call').toEqual([linkedHelp(mode)]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The first line of the call said again, once it was said without a sentence that says what to ask
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const choice = CHOICE[mode];
  const first = firstLineName(mode);
  const at = mode === 'solo' ? 'welcome sent' : 'welcome of a call linked to its lane, sent';

  for (const repeat of REPEATS) {
    const ids = repeat === BY_SEVEN ? '[T12][F01][F03]' : '[F01][F03]';

    const sent = `${at}: ${choice} and the hash key at once say ${first} without a sentence that says what to ask; then a removal sent from the keypad menu`;

    /** The call up to the status of the removal sent, every line checked on the way. */
    const removalSent = async (): Promise<Call> => {
      const c = await welcomeSent(mode);
      c.h.press(`${choice}#`);
      expect(await heard(c.h), 'the lines sent for the keys').toEqual([
        firstLineAlone(mode),
        opened(c.h),
      ]);
      expect(await pressKey(c.h, '1'), 'instant coffee is chosen').toEqual([
        actionLine(lineOf(c.h, COFFEE).item),
      ]);
      isReadback(c.h, await pressKey(c.h, '2'));
      await sendHeard(c.h);
      return c;
    };

    it(`${ids} ${sent}, whose status is said last: ${repeat.by} says that status again, not ${first} and not the menu's line; 0 then gives help`, async () => {
      const c = await removalSent();
      expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([statusNow(c.h)]);
      expect(await pressKey(c.h, '0'), '0 in the linked call').toEqual([linkedHelp(mode)]);
    });

    it(`${ids} ${sent}, and the cashier's Ready refused as that request is open: ${repeat.by} says ${first} again in place of the menu's line, whole, as the call is in the linked call; 0 then gives help`, async () => {
      const c = await removalSent();
      await readyRefused(c.h);
      const said = await repeat.ask(c);
      expectDisclosed(said, firstLineDisclosure(mode));
      expect(said, `what ${repeat.by} says`).toEqual([firstLineWhole(mode)]);
      expect(await pressKey(c.h, '0'), '0 in the linked call').toEqual([linkedHelp(mode)]);
    });
  }
}
