import type { InputMode } from '@hear-my-cart/contracts';
import { expect, it } from 'vitest';

import type { SpokenItem } from '../../../services/facade.js';
import { draftReadback } from '../../templates/readback/index.js';
import { READBACK_WITHHELD, draftEndedText } from '../draft/spoken.js';
import { BILL_UNAVAILABLE, MENU_LEFT, actionLine, quantityRangePrompt } from '../guided/index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import { refusalText, type WaitingConfirmation } from '../resolve/spoken.js';
import { NO_ACTION_PROMPT_INTERVAL_MS, type CallMode, type KeypadContext } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import {
  AFTER_MS,
  COFFEE,
  RICE,
  askQuantity,
  chooseCoffee,
  draftRemoval,
  feedLossLine,
  hearToTheEnd,
  itemLineOf,
  lineOf,
  openMenu,
  pendingOf,
  pressKey,
  pressKeys,
  saidWithin,
  sayWords,
  stageOf,
  stopReplays,
  waitingHelp,
  wordsResolver,
  yesOrNoLine,
} from './key-lines-support.js';
import { WELCOME_DISCLOSURE, firstLineAlone } from './key-sentence-support.js';
import {
  BY_SEVEN,
  BY_SPEECH,
  EARLIER_ANSWERS,
  MENU_FAULTS,
  MODES,
  NEW_QUANTITY,
  QUANTITY_AFTER_RANGE,
  REMOVAL,
  REMOVAL_AFTER_SPEECH,
  REPEATS,
  TOTAL,
  allHeardOut,
  askAgain,
  askAgainAtOnce,
  breadAlert,
  cashierDeclines,
  catalogItem,
  coffeeRemovalWaits,
  failedSteps,
  failingMenu,
  firstLine,
  gateReadAs,
  isReadback,
  keyAndItsLine,
  menuKeys,
  noActionIn,
  outcomeCutAndKept,
  promptForSeven,
  readyRefused,
  repeatAlertsOn,
  riceRemoval,
  riceRemovalArmedUnread,
  sendFromMenu,
  sendHeard,
  statusNow,
  totalNow,
  unreportedRepeat,
  workedOut,
  type Call,
  type Fault,
  type GateAccess,
} from './menu-repeat-support.js';
import {
  conversationHarness,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * What 7 and a repeat asked for in speech say around the keypad menu (docs/FEATURES.md, F03 and
 * sections 6.4 and 6.6). The keypad menu's lines (an item, the action menu, the quantity prompt, the
 * range prompt, the menu's keys said in answer to speech, and the prompt for a key with no action
 * queued in the item list or the action menu) name keys that do what they say only in the menu.
 * Once the menu has closed, none of them is said again by 7 or by a repeat asked for in speech,
 * except after a call to the speech queue throws or a send fails, which no test here makes.
 *
 * - While the menu is open, 7 and speech are answered there as in every other place of the menu:
 *   in the item list and the action menu 7 has no action and gets the prompt for such a key, which
 *   is said at most once in 10 seconds, so that 7 right after the prompt said for 5 gets nothing,
 *   and gets the prompt again once 10 seconds have passed; in the quantity entry, after its prompt
 *   or after the range prompt, 7 is a digit of the entry; speech gets the menu's keys, also right
 *   after the prompt. None of them says an answer from before the menu.
 * - 0 in the item list says that the menu was left. A repeat passes over that line as over a line
 *   of the menu, and says the last answer sent before the menu opened. So it does when the prompt
 *   for a key with no action was the last line sent before 0 left the menu (from the action menu, 0
 *   and 0 at once, so that the item line is not said). More of this is in menu-left-repeat.test.ts.
 * - When the menu closed with another line that names no key of the menu as the last answer sent, a
 *   repeat says that line again: the line that the bill cannot be read, the pause message (star
 *   while the readback opened from the menu was being read), and how that readback ended: cancelled
 *   with 2, timed out, or its item changed on the bill. So it does when the prompt for a key with no
 *   action was the last answer sent before the menu closed with a removal drafted in it whose
 *   readback was then cancelled with 2: the line that the request was cancelled came after the
 *   prompt.
 * - When the request prepared in the menu was sent, by a fresh 1 once its readback was heard to the
 *   end, the call says the request's status, which is an outcome and not an answer. While that is
 *   the last thing said, a repeat says the request's status again, as it stands then: not the last
 *   answer, and no line of the menu. A second repeat says the same.
 * - Once the call has said another line after that status that is no answer, such as why the
 *   cashier's Ready was refused while the request is open, or an alert, a repeat says the last
 *   answer sent before the menu opened, worded as it is now (the first line of the call and the
 *   total, from the bill as it is now), whichever line of the menu came last: the action line, the
 *   quantity prompt, the range prompt, the menu's keys, or the prompt for a key with no action,
 *   whose 0 no longer acts as it says once the menu has closed. The action menu's prompt is the
 *   last line of the menu when 2 drafts the removal right after it; the item list's, when 1 and 2
 *   come at once after it, so that the action line is not said. Each route from a send is therefore
 *   tested twice, with the status said last and with such a line after it.
 * - When that answer said that nothing was sent, and a request was sent after it, a repeat says the
 *   status of the latest request instead, and no line of the menu. Four tests below pin that, where
 *   the answer is the line that an earlier request was cancelled, and the one said for a 1 that did
 *   nothing while the bill could not be checked, which has no words once that request has been sent.
 *   More of this is in repeat-after-send.test.ts.
 * - The prompt for a key with no action can also stay the last answer sent once the menu has
 *   closed: when the step for 0 in the item list fails after it, and nothing is said. A repeat then
 *   says the last answer sent before the menu opened, the total. When a removal is
 *   drafted right after it and the lane then announces that it ended the call's link, the readback
 *   ends with the lane, the call says the words to pair again and ends, and a repeat after the end
 *   gets nothing said. The tests deliver that announcement alone, so the call keeps its link and
 *   the bill can be read; on a real call the link ends in the same step, after it.
 * - Which answer is from before the menu goes by the order the lines were queued. An answer queued
 *   before the hash key and sent counts, even when it was sent after the menu opened: keys pressed
 *   before the welcome is sent, and the line that a request was cancelled as the hash key ended its
 *   readback. No line of a menu counts, the lines of an earlier menu included, and neither does the
 *   line that an earlier menu was left. A step of the menu that fails closes it, and no line it
 *   queued is said. A second repeat says the same answer as the first.
 * - An outcome the caller cut into and that was kept to be said again is said first, as ever; when it
 *   was the last thing said, the request's status in the same words does not follow it.
 * - A repeat asked for while an answer queued before it has not been sent gets no line of its own;
 *   the line said again holds for the context it was asked for in, and is not said once the hash key
 *   has opened the menu again; said again in answer to words that the call did not report to the
 *   consent gate as worked out, while a new request waits heard to the end, it names no 1 for that
 *   request, and no key at all when it is the total. The readback of that new request came after the
 *   decline of the request before it, so the repeat says the earlier answer and not that request's
 *   status, with or without an alert said between the two.
 * - The call says two lines by itself here, each checked where it comes: the feed-loss notice as the
 *   source of the bill turns stale, and the correction of a total or a quantity that the bill makes
 *   false while it may still be being said. A repeat says neither of them again.
 *
 * Every step gives the call one input and lets its timers run, and checks every line sent for it,
 * built from the exported words and templates; a test that gives inputs at once says so. Each test
 * names how the repeat was asked for: 7, or speech, in words that a test resolver answers as a
 * repeat. The calls are those of the conversation tests: instant coffee (two packets), rice, bread
 * and tea (one each) on the bill.
 */

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

/** A linked call of the conversation harness, with a resolver the test drives. */
interface HarnessCall extends Call {
  readonly h: ConversationHarness;
}

/** The linked call of a solo demo (1 at the welcome) or of a staffed checkout (2 at the welcome). */
async function linkedCall(mode: CallMode): Promise<HarnessCall> {
  const resolver = wordsResolver();
  const h =
    mode === 'solo'
      ? await soloCall({ parts: (real) => ({ ...real, resolver }) })
      : await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h, resolver, mode };
}

/**
 * A staffed call whose consent gate the conversation can read until the test says otherwise
 * (`gateReadAs`). The gate, the speech queue and the call session are the call's own.
 */
async function callWithGateAccess(): Promise<HarnessCall & { readonly access: GateAccess }> {
  const access: GateAccess = { reading: 'readable', onOpen: null };
  const resolver = wordsResolver();
  const h = await staffedCall({
    flow: (deps) =>
      gateReadAs(createConversationFlow(deps, { ...conversationParts(deps), resolver }), access),
  });
  return { h, resolver, mode: 'staffed', access };
}

/** A staffed call whose keypad menu is the real one, with a step that fails once armed. */
async function callWithFailingMenu(): Promise<HarnessCall & { readonly fault: Fault }> {
  const fault: Fault = { armed: false };
  const resolver = wordsResolver();
  const h = await staffedCall({
    parts: (real) => ({ ...real, resolver, guided: failingMenu(real.guided, fault) }),
  });
  return { h, resolver, mode: 'staffed', fault };
}

/**
 * A new call whose keys arrive before the welcome is sent: 1 for a solo demo, or 2 on a call linked
 * to its lane, then the hash key, all at once. The call, and every line sent for the keys.
 */
async function keysBeforeTheWelcome(
  mode: CallMode,
): Promise<{ readonly c: HarnessCall; readonly said: string[] }> {
  const resolver = wordsResolver();
  const h = conversationHarness({
    start: mode === 'solo' ? 'unpaired' : 'linked',
    parts: (real) => ({ ...real, resolver }),
  });
  h.press(mode === 'solo' ? '1#' : '2#');
  const said = await saidWithin(h, 0);
  return { c: { h, resolver, mode }, said };
}

/** The line a draft dialog says as the readback of a draft ended without consent. */
function endedLine(reason: Parameters<typeof draftEndedText>[0], item: SpokenItem): string {
  const line = draftEndedText(reason, item);
  if (line === null) throw new Error('expected a line for how the readback ended');
  return line;
}

/**
 * 2 while the readback of the removal of instant coffee is being read: the line that the request
 * was cancelled, with nothing left waiting for a key and no request sent. That line.
 */
async function cancelledWhileRead(c: HarnessCall): Promise<string> {
  coffeeRemovalWaits(c.h);
  expect(stageOf(c.h), 'the readback is being read').toBe('reading');
  const cancelled = endedLine('cancelled', lineOf(c.h, COFFEE).item);
  expect(await pressKey(c.h, '2'), 'the line that the request was cancelled').toEqual([cancelled]);
  expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(c.h.fakes.request.open(), 'the request sent').toBeNull();
  return cancelled;
}

/**
 * The lane's announcement that it ended the call's link, delivered alone, as the bus would deliver
 * it. On a real call, pairing ends the link in the same step, after the announcement (the fake
 * pairing's `endLink` does both); here the link is kept, so the call keeps its basket and the bill
 * can be read. The call says the words to pair again and ends.
 */
function laneEnds(h: ConversationHarness): void {
  h.fakes.pairing.deliver({
    kind: 'announcement',
    announcement: { kind: 'laneEnded', reason: 'laneCancelled' },
  });
}

/* ------------------------------------------------------------------------------------------ *
 * While the keypad menu is open
 * ------------------------------------------------------------------------------------------ */

interface MenuPlace {
  /** As the test names say it. */
  readonly place: string;
  readonly context: KeypadContext;
  /** The input mode there. */
  readonly input: InputMode;
  /** Brings the linked call to the place, checking every line said on the way. */
  reach(c: HarnessCall): Promise<void>;
  /** What 7 gets there, as the test names say it, and its words. */
  readonly seven: string;
  sevenWords(c: HarnessCall): string[];
}

const PLACES: readonly MenuPlace[] = [
  {
    place: 'the item list',
    context: 'guidedItems',
    input: 'menu',
    reach: (c) => openMenu(c.h),
    seven: 'has no action and gets the prompt to leave the menu with 0',
    sevenWords: (c) => [noActionIn('guidedItems', c.mode)],
  },
  {
    place: 'the action menu',
    context: 'guidedAction',
    input: 'menu',
    reach: (c) => chooseCoffee(c.h),
    seven: 'has no action and gets the prompt to go back with 0',
    sevenWords: (c) => [noActionIn('guidedAction', c.mode)],
  },
  {
    place: 'the quantity entry, after its prompt',
    context: 'guidedQuantity',
    input: 'quantityDigits',
    reach: (c) => askQuantity(c.h),
    seven: 'is a digit of the entry, and nothing is said',
    sevenWords: () => [],
  },
  {
    place: 'the quantity entry, after the range prompt',
    context: 'guidedQuantity',
    input: 'quantityDigits',
    reach: async (c) => {
      await askQuantity(c.h);
      for (const digit of ['1', '0', '0'] as const) {
        expect(await pressKey(c.h, digit), `what is said for the digit ${digit}`).toEqual([]);
      }
      const item = lineOf(c.h, COFFEE).item;
      expect(await pressKey(c.h, '#'), 'the range prompt').toEqual([quantityRangePrompt(item)]);
    },
    seven: 'is a digit of the entry, and nothing is said',
    sevenWords: () => [],
  },
];

for (const at of PLACES) {
  const where = `staffed call, the total said for 3 before the keypad menu, the menu at ${at.place}`;

  it(`${BY_SEVEN.ids} ${where}: 7 ${at.seven}, not the total again`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await at.reach(c);
    expect(await BY_SEVEN.ask(c), 'what is said for 7').toEqual(at.sevenWords(c));
    expect(c.h.inputMode(), 'the input mode').toBe(at.input);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${BY_SPEECH.ids} ${where}: a spoken repeat gets the menu's keys there, not the total again`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await at.reach(c);
    expect(await BY_SPEECH.ask(c), 'what is said for the words').toEqual([
      menuKeys(at.context, c.mode),
    ]);
    expect(c.h.inputMode(), 'the input mode').toBe(at.input);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/* The places where a key can have no action: the quantity entry's digit entry takes every key. */
const NO_ACTION_PLACES = PLACES.filter(
  (at) => at.context === 'guidedItems' || at.context === 'guidedAction',
);

for (const at of NO_ACTION_PLACES) {
  const where = `staffed call, the total said for 3 before the keypad menu, the menu at ${at.place}, and 5, a key with no action there, whose prompt is sent`;

  it(`${BY_SEVEN.ids} ${where}: 7 right after it, itself a key with no action there, gets nothing, as that prompt is said at most once in 10 seconds, and once 10 seconds have passed since the prompt, 7 gets the prompt again; never the total`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await at.reach(c);
    const prompt = noActionIn(at.context, c.mode);
    expect(await pressKey(c.h, '5'), 'the prompt for 5').toEqual([prompt]);
    expect(await pressKey(c.h, '7'), 'what is said for 7 right after the prompt').toEqual([]);
    expect(
      await saidWithin(c.h, NO_ACTION_PROMPT_INTERVAL_MS),
      'what is said until 10 seconds have passed since the prompt',
    ).toEqual([]);
    expect(await pressKey(c.h, '7'), 'what is said for 7 then').toEqual([prompt]);
    expect(c.h.inputMode(), 'the input mode').toBe(at.input);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${BY_SPEECH.ids} ${where}: a spoken repeat right after it gets the menu's keys there, not that prompt again and not the total`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await at.reach(c);
    expect(await pressKey(c.h, '5'), 'the prompt for 5').toEqual([noActionIn(at.context, c.mode)]);
    expect(await BY_SPEECH.ask(c), 'what is said for the words').toEqual([
      menuKeys(at.context, c.mode),
    ]);
    expect(c.h.inputMode(), 'the input mode').toBe(at.input);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The menu closed with a line that names no key of the menu
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  it(`${repeat.ids} staffed call, the total said for 3 before the keypad menu, then the menu left with 0 in the item list: ${repeat.by} says the total again, not the line that the menu was left and not a line of the menu`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    expect(await pressKey(c.h, '0'), 'the line that the menu was left').toEqual([MENU_LEFT]);
    expect(c.h.inputMode(), 'the input mode once the menu is left').toBe('conversation');
    expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/** A closing whose line a repeat says again: every one but 0 in the item list, above. */
interface Closing {
  /** As the test names say it. */
  readonly how: string;
  /** From the linked call: opens the menu and closes it, checking every line said. The last line. */
  close(c: HarnessCall): Promise<string>;
  /** What the call says by itself after the repeat, and what that is, as the test names say it. */
  readonly follows?: { readonly what: string; readonly lines: readonly string[] };
}

const CLOSINGS: readonly Closing[] = [
  {
    how: 'the menu closed by 1 in the item list once the bill cannot be read',
    close: async (c) => {
      await openMenu(c.h);
      c.h.fakes.register.setAvailability('stale');
      expect(await saidWithin(c.h, 0), 'what is said as the bill becomes unreadable').toEqual([
        feedLossLine(),
      ]);
      expect(await pressKey(c.h, '1'), 'the line that the bill cannot be read').toEqual([
        BILL_UNAVAILABLE,
      ]);
      expect(c.h.inputMode(), 'the input mode once the menu closed').toBe('conversation');
      return BILL_UNAVAILABLE;
    },
  },
  {
    how: 'the readback of a removal chosen in the action menu cancelled with 2 while it is read',
    close: async (c) => {
      await draftRemoval(c.h);
      coffeeRemovalWaits(c.h);
      const ended = endedLine('cancelled', lineOf(c.h, COFFEE).item);
      expect(await pressKey(c.h, '2'), 'the line that the request was cancelled').toEqual([ended]);
      expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
      expect(c.h.fakes.request.open(), 'the request sent').toBeNull();
      return ended;
    },
  },
  {
    how: 'the readback of a removal chosen in the action menu, heard to the end, timed out',
    close: async (c) => {
      const facts = await draftRemoval(c.h);
      await hearToTheEnd(c.h);
      const ended = endedLine('expired', lineOf(c.h, COFFEE).item);
      const untilExpiry = facts.draft.expiresAt - c.h.scheduler.now();
      expect(
        await saidWithin(c.h, untilExpiry),
        'what the call says once in the silence, then the line that the request timed out',
      ).toEqual([yesOrNoLine(), ended]);
      expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
      expect(c.h.fakes.request.open(), 'the request sent').toBeNull();
      return ended;
    },
  },
  {
    how: 'the readback of a removal chosen in the action menu, heard to the end, ended as its item changed on the bill',
    close: async (c) => {
      await draftRemoval(c.h);
      await hearToTheEnd(c.h);
      c.h.fakes.register.setQuantity(COFFEE, 3);
      const ended = endedLine('targetChanged', lineOf(c.h, COFFEE).item);
      expect(await saidWithin(c.h, 0), 'the line that the item changed on the bill').toEqual([
        ended,
      ]);
      expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
      expect(c.h.fakes.request.open(), 'the request sent').toBeNull();
      return ended;
    },
    // The change came while the call may still have been saying the total, and then the item line of
    // the menu, "Instant coffee, two packets.", so the quantity and the total are corrected.
    follows: {
      what: 'the quantity and the total, corrected for that change,',
      lines: [
        'Instant coffee. Three packets are on the register. Your current total is one thousand three hundred eighty rupees.',
      ],
    },
  },
];

for (const closing of CLOSINGS) {
  for (const repeat of REPEATS) {
    const then =
      closing.follows === undefined ? '' : `; ${closing.follows.what} follow by themselves`;
    it(`${repeat.ids} staffed call, the total said for 3 before the keypad menu, then ${closing.how}: ${repeat.by} says that last line again, not the total and not a line of the menu${then}`, async () => {
      const c = await linkedCall('staffed');
      await TOTAL.give(c);
      const last = await closing.close(c);
      expect(await repeat.ask(c), 'what the repeat says').toEqual([last]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual(closing.follows?.lines ?? []);
    });
  }
}

/** The total said, then the readback of a removal chosen in the menu ended by star while read. */
async function pausedDuringReadback(): Promise<HarnessCall> {
  const c = await linkedCall('staffed');
  await TOTAL.give(c);
  await draftRemoval(c.h);
  expect(await pressKey(c.h, '*'), 'the pause message').toEqual([SPEECH_PAUSED]);
  expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(c.h.callSession.paused(), 'speech is paused').toBe(true);
  return c;
}

it(`${BY_SEVEN.ids} staffed call, the total said for 3 before the keypad menu, then the readback of a removal chosen in the action menu ended by star while it is read: 7 says the pause message again, not the total and not a line of the menu`, async () => {
  const c = await pausedDuringReadback();
  expect(await BY_SEVEN.ask(c), 'what the repeat says').toEqual([SPEECH_PAUSED]);
  expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
});

it(`${BY_SPEECH.ids} staffed call, the total said for 3 before the keypad menu, then the readback of a removal chosen in the action menu ended by star while it is read, and star again: a spoken repeat says the line that speech is on again, not the total and not a line of the menu`, async () => {
  const c = await pausedDuringReadback();
  expect(await pressKey(c.h, '*'), 'the line that speech is on again').toEqual([SPEECH_RESUMED]);
  expect(c.h.callSession.paused(), 'speech is paused').toBe(false);
  expect(await BY_SPEECH.ask(c), 'what the repeat says').toEqual([SPEECH_RESUMED]);
  expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * The menu closed by a send
 * ------------------------------------------------------------------------------------------ */

const SENT = 'sent by a fresh 1 once its readback was heard to the end, and its status said';

/* The first line of the call is the last answer of a call that asked nothing, as the tests below
 * that say it again take it to be. */
for (const mode of MODES) {
  for (const repeat of REPEATS) {
    it(`${repeat.ids} ${mode} call, with nothing asked and the keypad menu never opened: ${repeat.by} says the first line of the call again`, async () => {
      const c = await linkedCall(mode);
      expect(await repeat.ask(c), 'what the repeat says').toEqual([firstLine(mode)]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });
  }
}

/** A line after the status of the request sent that is neither an answer nor a request's outcome. */
const REFUSED =
  "the cashier's Ready then refused, as that request is open, which the call says after that status";

for (const mode of MODES) {
  for (const earlier of EARLIER_ANSWERS) {
    for (const repeat of REPEATS) {
      const sent = `${mode} call, ${earlier.name}, then ${REMOVAL.what}, ${SENT}`;

      it(`${repeat.ids} ${sent}: ${repeat.by} says the status of that request again, as its outcome was said last, not that answer and not a line of the menu`, async () => {
        const c = await linkedCall(mode);
        await earlier.give(c);
        await sendFromMenu(c, REMOVAL);
        expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
        expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
      });

      it(`${repeat.ids} ${sent}; ${REFUSED}: ${repeat.by} says that answer again, not a line of the menu`, async () => {
        const c = await linkedCall(mode);
        await earlier.give(c);
        await sendFromMenu(c, REMOVAL);
        await readyRefused(c.h);
        expect(await repeat.ask(c), 'what the repeat says').toEqual([earlier.words(c)]);
        expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
      });
    }
  }
}

for (const request of [NEW_QUANTITY, QUANTITY_AFTER_RANGE, REMOVAL_AFTER_SPEECH]) {
  for (const repeat of REPEATS) {
    const sent = `staffed call, ${TOTAL.name}, then ${request.what}, ${SENT}`;

    it(`${repeat.ids} ${sent}: ${repeat.by} says the status of that request again, not the total and not a line of the menu`, async () => {
      const c = await linkedCall('staffed');
      await TOTAL.give(c);
      await sendFromMenu(c, request);
      expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });

    it(`${repeat.ids} ${sent}; ${REFUSED}: ${repeat.by} says the total again, not a line of the menu`, async () => {
      const c = await linkedCall('staffed');
      await TOTAL.give(c);
      await sendFromMenu(c, request);
      await readyRefused(c.h);
      expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });
  }
}

for (const repeat of REPEATS) {
  const sent = `staffed call, ${TOTAL.name}, then ${REMOVAL.what}, ${SENT}`;

  it(`${repeat.ids} ${sent}; once all of it was heard out, rice changes on the bill, which moves the total: ${repeat.by} says the status of that request again, not the total`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    const before = totalNow(c.h);
    await sendFromMenu(c, REMOVAL);
    // Heard out, the total is not corrected as rice changes, so the outcome stays said last.
    await allHeardOut(c.h);
    c.h.fakes.register.setQuantity(RICE, 3);
    expect(await saidWithin(c.h, AFTER_MS), 'what is said as rice changes').toEqual([]);
    expect(totalNow(c.h), 'the total once rice changed').not.toBe(before);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} ${sent}; ${REFUSED}; rice then changes on the bill, which moves the total, so that the call corrects it: ${repeat.by} says the total as it is now`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    const before = totalNow(c.h);
    await sendFromMenu(c, REMOVAL);
    await readyRefused(c.h);
    c.h.fakes.register.setQuantity(RICE, 3);
    expect(await saidWithin(c.h, AFTER_MS), 'what is said as rice changes').toEqual([
      totalNow(c.h),
    ]);
    expect(totalNow(c.h), 'the total once rice changed').not.toBe(before);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * An outcome kept to be said again, after a send from the menu
 * ------------------------------------------------------------------------------------------ */

const KEPT =
  "the request reaches the cashier's screen, said as an outcome that the caller cuts into, so it is kept to be said again";

for (const earlier of EARLIER_ANSWERS) {
  for (const repeat of REPEATS) {
    const kept = `staffed call, ${earlier.name}, then ${REMOVAL.what}, ${SENT}; ${KEPT}`;

    it(`${repeat.ids} ${kept}: ${repeat.by} gets the outcome once, with no status after it in the same words, not that answer and not a line of the menu`, async () => {
      const c = await linkedCall('staffed');
      await earlier.give(c);
      await sendFromMenu(c, REMOVAL);
      const outcome = await outcomeCutAndKept(c.h);
      expect(statusNow(c.h), 'the status of the request, in the words of the outcome').toBe(
        outcome,
      );
      expect(await repeat.ask(c), 'what the repeat says').toEqual([outcome]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });

    it(`${repeat.ids} ${kept}; the cashier's Ready then refused, as that request is open, which the call says within the quiet after the cut: ${repeat.by} gets the outcome, then that answer again, not a line of the menu`, async () => {
      const c = await linkedCall('staffed');
      await earlier.give(c);
      await sendFromMenu(c, REMOVAL);
      const outcome = await outcomeCutAndKept(c.h);
      await readyRefused(c.h);
      expect(await repeat.ask(c), 'what the repeat says').toEqual([outcome, earlier.words(c)]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });
  }
}

it(`${BY_SEVEN.ids} staffed call, the first line of the call as the last answer before the menu, then ${REMOVAL.what}, ${SENT}; ${KEPT}: 3 and 7 at once get the outcome, then the total, and no line of their own for the 7`, async () => {
  const c = await linkedCall('staffed');
  await sendFromMenu(c, REMOVAL);
  const outcome = await outcomeCutAndKept(c.h);
  c.h.press('37');
  expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([outcome, totalNow(c.h)]);
  expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
});

it(`${BY_SPEECH.ids} staffed call, the first line of the call as the last answer before the menu, then ${REMOVAL.what}, ${SENT}; ${KEPT}: 3, then a spoken repeat before the total is sent, get the outcome, then the total, and no line of its own for the repeat`, async () => {
  const c = await linkedCall('staffed');
  await sendFromMenu(c, REMOVAL);
  const outcome = await outcomeCutAndKept(c.h);
  c.h.press('3');
  await askAgainAtOnce(c);
  expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([outcome, totalNow(c.h)]);
  expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * A repeat behind an answer still waiting, and a repeat the hash key overtakes, after a send
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const before = `the first line of the call as the last answer before the menu, then ${REMOVAL.what}, ${SENT}`;

  it(`${BY_SEVEN.ids} ${mode} call, ${before}: 3 and 7 at once get only the total, not the first line again and not a line of the menu`, async () => {
    const c = await linkedCall(mode);
    await sendFromMenu(c, REMOVAL);
    c.h.press('37');
    expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${BY_SPEECH.ids} ${mode} call, ${before}: 3, then a spoken repeat before the total is sent, get only the total, not the first line again and not a line of the menu`, async () => {
    const c = await linkedCall(mode);
    await sendFromMenu(c, REMOVAL);
    c.h.press('3');
    await askAgainAtOnce(c);
    expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${BY_SEVEN.ids} ${mode} call, ${before}: 7 and the hash key at once get only the item line, as the line said again holds for the call outside the menu`, async () => {
    const c = await linkedCall(mode);
    await sendFromMenu(c, REMOVAL);
    c.h.press('7#');
    expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([itemLineOf(c.h, 'opened', COFFEE)]);
    expect(c.h.inputMode(), 'the input mode').toBe('menu');
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${BY_SPEECH.ids} ${mode} call, ${before}: a spoken repeat, then the hash key before it is sent, get only the item line, as the line said again holds for the call outside the menu`, async () => {
    const c = await linkedCall(mode);
    await sendFromMenu(c, REMOVAL);
    await askAgainAtOnce(c);
    c.h.press('#');
    expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([itemLineOf(c.h, 'opened', COFFEE)]);
    expect(c.h.inputMode(), 'the input mode').toBe('menu');
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  /* The same four once a line that is no outcome of a request came last, so that the line the
   * repeat would say is the first line of the call, in place of the menu's line. */

  it(`${BY_SEVEN.ids} ${mode} call, ${before}; ${REFUSED}: 3 and 7 at once get only the total, not the first line again and not a line of the menu`, async () => {
    const c = await linkedCall(mode);
    await sendFromMenu(c, REMOVAL);
    await readyRefused(c.h);
    c.h.press('37');
    expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${BY_SPEECH.ids} ${mode} call, ${before}; ${REFUSED}: 3, then a spoken repeat before the total is sent, get only the total, not the first line again and not a line of the menu`, async () => {
    const c = await linkedCall(mode);
    await sendFromMenu(c, REMOVAL);
    await readyRefused(c.h);
    c.h.press('3');
    await askAgainAtOnce(c);
    expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${BY_SEVEN.ids} ${mode} call, ${before}; ${REFUSED}: 7 and the hash key at once get only the item line, as the first line said again holds for the call outside the menu`, async () => {
    const c = await linkedCall(mode);
    await sendFromMenu(c, REMOVAL);
    await readyRefused(c.h);
    c.h.press('7#');
    expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([itemLineOf(c.h, 'opened', COFFEE)]);
    expect(c.h.inputMode(), 'the input mode').toBe('menu');
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${BY_SPEECH.ids} ${mode} call, ${before}; ${REFUSED}: a spoken repeat, then the hash key before it is sent, get only the item line, as the first line said again holds for the call outside the menu`, async () => {
    const c = await linkedCall(mode);
    await sendFromMenu(c, REMOVAL);
    await readyRefused(c.h);
    await askAgainAtOnce(c);
    c.h.press('#');
    expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([itemLineOf(c.h, 'opened', COFFEE)]);
    expect(c.h.inputMode(), 'the input mode').toBe('menu');
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * A new request waiting for its key after a send from the menu
 * ------------------------------------------------------------------------------------------ */

const DECLINED = `${REMOVAL.what}, ${SENT}, and declined by the cashier`;

const RICE_UNREAD =
  'then "Remove the rice." drafted and heard to the end, with the consent gate unreadable from the moment the removal opened until the line for the repeat was sent, so the call stays outside the context of the removal and the repeat is not reported to the gate';

it(`${BY_SPEECH.ids} staffed call, ${TOTAL.name}, then ${DECLINED}; then "Remove the rice." drafted and heard to the end: a spoken repeat gets the words of help over the keys that act on the removal, 1, 2, 7 and star, never the action line`, async () => {
  const c = await linkedCall('staffed');
  await TOTAL.give(c);
  await sendFromMenu(c, REMOVAL);
  await cashierDeclines(c.h);
  c.resolver.next = riceRemoval(c.h);
  isReadback(c.h, await sayWords(c.h, 'Remove the rice.'));
  await hearToTheEnd(c.h);
  expect(await askAgain(c), 'what the repeat says').toEqual([
    waitingHelp('draft', 'armed', 'staffed'),
  ]);
  expect(pendingOf(c.h).state, 'the removal of rice still waits, armed').toBe('armed');
  expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
});

it(`${BY_SPEECH.ids} staffed call, ${TOTAL.name}, then ${DECLINED}; ${RICE_UNREAD}: the repeat says the total again, which names no key, never the action line`, async () => {
  const c = await callWithGateAccess();
  await TOTAL.give(c);
  await sendFromMenu(c, REMOVAL);
  await cashierDeclines(c.h);
  await riceRemovalArmedUnread(c);
  const { heard, failed } = await unreportedRepeat(c);
  expect(failed, 'the steps that failed for the repeat').toContain('gate');
  expect(workedOut(c.h), 'the turn of the repeat was reported as worked out').toBe(false);
  expect(pendingOf(c.h).state, 'the removal of rice still waits, armed').toBe('armed');
  expect(heard, 'what the repeat says').toEqual([totalNow(c.h)]);
});

it(`${BY_SPEECH.ids} staffed call with repeat alerts on, ${TOTAL.name}, then ${DECLINED}, then the alert for bread scanned again and the total corrected for it; ${RICE_UNREAD}: the repeat says the total again, which names no key, never the action line`, async () => {
  const c = await callWithGateAccess();
  await repeatAlertsOn(c);
  await TOTAL.give(c);
  await sendFromMenu(c, REMOVAL);
  await cashierDeclines(c.h);
  await breadAlert(c.h, { totalCorrected: true });
  await riceRemovalArmedUnread(c);
  const { heard, failed } = await unreportedRepeat(c);
  expect(failed, 'the steps that failed for the repeat').toContain('gate');
  expect(workedOut(c.h), 'the turn of the repeat was reported as worked out').toBe(false);
  expect(pendingOf(c.h).state, 'the removal of rice still waits, armed').toBe('armed');
  expect(heard, 'what the repeat says').toEqual([totalNow(c.h)]);
});

it(`${BY_SPEECH.ids} staffed call, the refusal of an item not on the bill, said with nothing waiting, as the last answer before the menu, then ${DECLINED}; ${RICE_UNREAD}: the repeat says the refusal again alone, with nothing about the removal that waits, so it names no 1, never the action line`, async () => {
  const c = await callWithGateAccess();
  const filter = catalogItem(c.h, 'COF-F');
  c.resolver.next = { kind: 'refuse', reason: 'notOnBill', item: filter };
  expect(await sayWords(c.h, 'Remove the filter coffee.'), 'the refusal').toEqual([
    refusalText(c.h.fakes.query.view(), 'notOnBill', filter),
  ]);
  expect(workedOut(c.h), 'the turn of the refusal was reported as worked out').toBe(true);
  await sendFromMenu(c, REMOVAL);
  await cashierDeclines(c.h);
  const rice = await riceRemovalArmedUnread(c);
  const { heard, failed } = await unreportedRepeat(c);
  expect(failed, 'the steps that failed for the repeat').toContain('gate');
  expect(workedOut(c.h), 'the turn of the repeat was reported as worked out').toBe(false);
  expect(pendingOf(c.h).state, 'the removal of rice still waits, armed').toBe('armed');
  const asBeingRead: WaitingConfirmation = { subject: 'draft', item: rice.item, stage: 'reading' };
  expect(heard, 'what the repeat says').toEqual([
    refusalText(c.h.fakes.query.view(), 'notOnBill', filter, asBeingRead),
  ]);
});

it(`${BY_SPEECH.ids} staffed call with repeat alerts on, the refusal of an item not on the bill, said with nothing waiting, as the last answer before the menu, then ${DECLINED}, then the alert for bread scanned again; ${RICE_UNREAD}: the repeat says the refusal again alone, with nothing about the removal that waits, so it names no 1, never the action line`, async () => {
  const c = await callWithGateAccess();
  await repeatAlertsOn(c);
  const filter = catalogItem(c.h, 'COF-F');
  c.resolver.next = { kind: 'refuse', reason: 'notOnBill', item: filter };
  expect(await sayWords(c.h, 'Remove the filter coffee.'), 'the refusal').toEqual([
    refusalText(c.h.fakes.query.view(), 'notOnBill', filter),
  ]);
  expect(workedOut(c.h), 'the turn of the refusal was reported as worked out').toBe(true);
  await sendFromMenu(c, REMOVAL);
  await cashierDeclines(c.h);
  await breadAlert(c.h);
  const rice = await riceRemovalArmedUnread(c);
  const { heard, failed } = await unreportedRepeat(c);
  expect(failed, 'the steps that failed for the repeat').toContain('gate');
  expect(workedOut(c.h), 'the turn of the repeat was reported as worked out').toBe(false);
  expect(pendingOf(c.h).state, 'the removal of rice still waits, armed').toBe('armed');
  const asBeingRead: WaitingConfirmation = { subject: 'draft', item: rice.item, stage: 'reading' };
  expect(heard, 'what the repeat says').toEqual([
    refusalText(c.h.fakes.query.view(), 'notOnBill', filter, asBeingRead),
  ]);
});

/* ------------------------------------------------------------------------------------------ *
 * Keys before the welcome is sent
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  const choice = mode === 'solo' ? '1' : '2';
  for (const repeat of REPEATS) {
    const sent = `new ${mode} call, ${choice} and the hash key at once before the welcome is sent, which queue the first line of the call and then the item line, all sent after the welcome; then a removal chosen in the action menu, ${SENT}`;

    /** The call up to the status of the removal sent, every line checked on the way. */
    const removalSent = async (): Promise<HarnessCall> => {
      const { c, said } = await keysBeforeTheWelcome(mode);
      expect(said, 'the lines sent for the keys').toEqual([
        WELCOME_DISCLOSURE,
        firstLineAlone(mode),
        itemLineOf(c.h, 'opened', COFFEE),
      ]);
      expect(c.h.inputMode(), 'the input mode').toBe('menu');
      expect(await pressKey(c.h, '1'), 'instant coffee is chosen').toEqual([
        actionLine(lineOf(c.h, COFFEE).item),
      ]);
      isReadback(c.h, await pressKey(c.h, '2'));
      await sendHeard(c.h);
      return c;
    };

    it(`${repeat.ids} ${sent}: ${repeat.by} says the status of that request again, never the first line of the call, never the welcome and never a line of the menu`, async () => {
      const c = await removalSent();
      expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });

    it(`${repeat.ids} ${sent}; ${REFUSED}: ${repeat.by} says the first line of the call again, the last answer queued before the hash key though sent after the menu opened, never the welcome and never a line of the menu`, async () => {
      const c = await removalSent();
      await readyRefused(c.h);
      expect(await repeat.ask(c), 'what the repeat says').toEqual([firstLine(mode)]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });
  }
}

/* ------------------------------------------------------------------------------------------ *
 * A step of the keypad menu that fails
 * ------------------------------------------------------------------------------------------ */

for (const fault of MENU_FAULTS) {
  for (const repeat of REPEATS) {
    it(`${repeat.ids} staffed call, ${TOTAL.name}; the keypad menu fails at ${fault.step}, with ${fault.before}: the menu closes and nothing is said; ${repeat.by} says the total again, never a line of the menu`, async () => {
      const c = await callWithFailingMenu();
      await TOTAL.give(c);
      await fault.reach(c);
      c.fault.armed = true;
      c.h.press(fault.keys);
      expect(await saidWithin(c.h, AFTER_MS), 'what is said as the step fails').toEqual([]);
      expect(c.fault.armed, 'the step failed').toBe(false);
      expect(failedSteps(c.h), 'the steps logged as failed').toEqual(['guided']);
      expect(c.h.inputMode(), 'the input mode once the menu closed').toBe('conversation');
      expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });
  }
}

/* ------------------------------------------------------------------------------------------ *
 * Two keypad menus
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  const twice = `staffed call, ${TOTAL.name}, then ${REMOVAL.what}, ${SENT}, and declined by the cashier; then the same again in a second keypad menu`;
  const leftFirst = `staffed call, ${TOTAL.name}; the keypad menu left with 0 in the item list, then opened again with the hash key, and ${REMOVAL.what}, ${SENT}`;

  it(`${repeat.ids} ${twice}: ${repeat.by} says the status of the second request again, not the decline of the first, not the total and never a line of either menu`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendFromMenu(c, REMOVAL);
    await cashierDeclines(c.h);
    await sendFromMenu(c, REMOVAL);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} ${twice}; ${REFUSED}: ${repeat.by} says the total again, never a line of either menu`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendFromMenu(c, REMOVAL);
    await cashierDeclines(c.h);
    await sendFromMenu(c, REMOVAL);
    await readyRefused(c.h);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} ${leftFirst}: ${repeat.by} says the status of that request again, not the line that the menu was left, not the total and never a line of the menu`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    expect(await pressKey(c.h, '0'), 'the line that the menu was left').toEqual([MENU_LEFT]);
    await sendFromMenu(c, REMOVAL);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} ${leftFirst}; ${REFUSED}: ${repeat.by} says the total again, the last answer before the earlier menu, not the line that the menu was left and never a line of the menu`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    expect(await pressKey(c.h, '0'), 'the line that the menu was left').toEqual([MENU_LEFT]);
    await sendFromMenu(c, REMOVAL);
    await readyRefused(c.h);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * A second repeat
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  const sent = `staffed call, ${TOTAL.name}, then ${REMOVAL.what}, ${SENT}`;

  it(`${repeat.ids} ${sent}: ${repeat.by}, and then ${repeat.by} again, each say the status of that request, never the total and never a line of the menu`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendFromMenu(c, REMOVAL);
    const first = await repeat.ask(c);
    const second = await repeat.ask(c);
    expect([first, second], 'what the two repeats say').toEqual([
      [statusNow(c.h)],
      [statusNow(c.h)],
    ]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} ${sent}; ${REFUSED}: ${repeat.by}, and then ${repeat.by} again, each say the total, never a line of the menu`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendFromMenu(c, REMOVAL);
    await readyRefused(c.h);
    const first = await repeat.ask(c);
    const second = await repeat.ask(c);
    expect([first, second], 'what the two repeats say').toEqual([[totalNow(c.h)], [totalNow(c.h)]]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * A readback ended by the hash key, which then opens the keypad menu
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  const sent = `staffed call, ${TOTAL.name}; ${REMOVAL.what}, whose readback the caller cuts into until its replays stop, then the hash key, which cancels it, queues the line that the request was cancelled, and then opens the keypad menu; then ${REMOVAL.what}, ${SENT}`;

  /** The call up to the status of the second removal sent, and the line the first was ended with. */
  const cancelledThenSent = async (): Promise<{
    readonly c: HarnessCall;
    readonly cancelled: string;
  }> => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    const facts = await draftRemoval(c.h);
    await stopReplays(c.h, () => draftReadback(facts));
    const cancelled = endedLine('cancelled', lineOf(c.h, COFFEE).item);
    expect(
      await pressKey(c.h, '#'),
      'the line that the request was cancelled, then the menu',
    ).toEqual([cancelled, itemLineOf(c.h, 'opened', COFFEE)]);
    expect(c.h.fakes.request.open(), 'the request sent').toBeNull();
    expect(await pressKey(c.h, '1'), 'instant coffee is chosen').toEqual([
      actionLine(lineOf(c.h, COFFEE).item),
    ]);
    isReadback(c.h, await pressKey(c.h, '2'));
    await sendHeard(c.h);
    return { c, cancelled };
  };

  it(`${repeat.ids} ${sent}: ${repeat.by} says the status of the request sent again, not the line that the first was cancelled, not the total and never a line of the menu`, async () => {
    const { c } = await cancelledThenSent();
    expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} ${sent}; ${REFUSED}: ${repeat.by} says the status of the request sent again, not the line that the first was cancelled, the last answer queued before the menu opened, as that line says nothing was sent and a request was sent after it, not the total and never a line of the menu`, async () => {
    const { c, cancelled } = await cancelledThenSent();
    await readyRefused(c.h);
    expect(cancelled, 'the last answer').toContain('Nothing was sent.');
    expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * An answer queued while the keypad menu is open
 * ------------------------------------------------------------------------------------------ */

/** A removal sent from the keypad menu with a prompt for a key with no action said in the menu. */
interface PromptThenSend {
  /** As the test names say it. */
  readonly how: string;
  /** From the linked call to the status of the removal sent, every line checked on the way. */
  send(c: HarnessCall): Promise<void>;
}

const PROMPTS_THEN_SENDS: readonly PromptThenSend[] = [
  {
    how: `the keypad menu opened with the hash key, and 7 in the item list, a key with no action there, whose prompt is sent while the menu is open; then 1 for instant coffee, and ${REMOVAL.what}, ${SENT}`,
    send: async (c) => {
      await openMenu(c.h);
      expect(await pressKey(c.h, '7'), 'the prompt for a key with no action there').toEqual([
        noActionIn('guidedItems', c.mode),
      ]);
      expect(c.h.inputMode(), 'the input mode once the prompt is sent').toBe('menu');
      expect(await pressKey(c.h, '1'), 'instant coffee is chosen').toEqual([
        actionLine(lineOf(c.h, COFFEE).item),
      ]);
      isReadback(c.h, await pressKey(c.h, '2'));
      await sendHeard(c.h);
    },
  },
  {
    how: `in the action menu for instant coffee, 7, a key with no action there, whose prompt is sent while the menu is open and is the last answer sent before 2 drafts the removal; the removal ${SENT}`,
    send: async (c) => {
      await chooseCoffee(c.h);
      const prompt = noActionIn('guidedAction', c.mode);
      expect(await pressKey(c.h, '7'), 'the prompt for a key with no action there').toEqual([
        prompt,
      ]);
      expect(c.h.inputMode(), 'the input mode once the prompt is sent').toBe('menu');
      isReadback(c.h, await pressKey(c.h, '2'));
      await sendHeard(c.h);
    },
  },
  {
    how: `the keypad menu opened with the hash key, and 7 in the item list, a key with no action there, whose prompt is sent while the menu is open; then 1 and 2 at once, which choose instant coffee and draft its removal before the action line is sent, so that prompt is the last answer sent before the menu closes; the removal ${SENT}`,
    send: async (c) => {
      await openMenu(c.h);
      await promptForSeven(c, 'guidedItems');
      isReadback(c.h, await pressKeys(c.h, '12'));
      coffeeRemovalWaits(c.h);
      await sendHeard(c.h);
    },
  },
];

for (const prompted of PROMPTS_THEN_SENDS) {
  for (const repeat of REPEATS) {
    it(`${repeat.ids} staffed call, ${TOTAL.name}; ${prompted.how}: ${repeat.by} says the status of that request again, never the total, never that prompt and never a line of the menu`, async () => {
      const c = await linkedCall('staffed');
      await TOTAL.give(c);
      await prompted.send(c);
      expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });

    it(`${repeat.ids} staffed call, ${TOTAL.name}; ${prompted.how}; ${REFUSED}: ${repeat.by} says the total again, never that prompt and never a line of the menu`, async () => {
      const c = await linkedCall('staffed');
      await TOTAL.give(c);
      await prompted.send(c);
      await readyRefused(c.h);
      expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
      expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
    });
  }
}

for (const repeat of REPEATS) {
  it(`${repeat.ids} staffed call, ${TOTAL.name}; the keypad menu opened with the hash key, and 7 in the item list, a key with no action there, whose prompt is sent while the menu is open and is the last line sent before 0 leaves the menu: ${repeat.by} says the total again, not the line that the menu was left, which 0 said after that prompt, and not that prompt`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    await promptForSeven(c, 'guidedItems');
    expect(await pressKey(c.h, '0'), 'the line that the menu was left').toEqual([MENU_LEFT]);
    expect(c.h.inputMode(), 'the input mode once the menu is left').toBe('conversation');
    expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} staffed call, ${TOTAL.name}; in the action menu for instant coffee, 7, a key with no action there, whose prompt is sent while the menu is open; then 0 and 0 at once, which go back to the item list and leave the menu before the item line is sent, so that prompt is the last line sent before the menu closes: ${repeat.by} says the total again, not the line that the menu was left, which the second 0 said after that prompt, and not that prompt`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await chooseCoffee(c.h);
    await promptForSeven(c, 'guidedAction');
    expect(await pressKeys(c.h, '00'), 'the line that the menu was left').toEqual([MENU_LEFT]);
    expect(c.h.inputMode(), 'the input mode once the menu is left').toBe('conversation');
    expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} staffed call, ${TOTAL.name}; the keypad menu opened with the hash key, and 7 in the item list, a key with no action there, whose prompt is sent while the menu is open; then 1 and 2 at once, which choose instant coffee and draft its removal before the action line is sent, so that prompt is the last answer sent before the menu closes; the readback cancelled with 2 while it is read: ${repeat.by} says the line that the request was cancelled again, which came after that prompt, not that prompt and not the total`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    await promptForSeven(c, 'guidedItems');
    isReadback(c.h, await pressKeys(c.h, '12'));
    const cancelled = await cancelledWhileRead(c);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([cancelled]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} staffed call, ${TOTAL.name}; in the action menu for instant coffee, 7, a key with no action there, whose prompt is sent while the menu is open and is the last answer sent before 2 drafts the removal; the readback cancelled with 2 while it is read: ${repeat.by} says the line that the request was cancelled again, which came after that prompt, not that prompt and not the total`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await chooseCoffee(c.h);
    await promptForSeven(c, 'guidedAction');
    isReadback(c.h, await pressKey(c.h, '2'));
    const cancelled = await cancelledWhileRead(c);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([cancelled]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} staffed call, ${TOTAL.name}; the keypad menu opened with the hash key, and 7 in the item list, a key with no action there, whose prompt is sent while the menu is open; then 0, whose step of the keypad menu fails once it has queued its line: the menu closes and nothing is said, so that prompt is still the last answer sent; ${repeat.by} says the total again, never that prompt and never a line of the menu`, async () => {
    const c = await callWithFailingMenu();
    await TOTAL.give(c);
    await openMenu(c.h);
    await promptForSeven(c, 'guidedItems');
    c.fault.armed = true;
    const queuedBefore = c.h.queued.length;
    c.h.press('0');
    expect(await saidWithin(c.h, AFTER_MS), 'what is said as the step fails').toEqual([]);
    expect(
      c.h.queued.slice(queuedBefore).map((line) => line.priority),
      'the lines queued for 0',
    ).toEqual(['answer']);
    expect(c.fault.armed, 'the step failed').toBe(false);
    expect(failedSteps(c.h), 'the steps logged as failed').toEqual(['guided']);
    expect(c.h.inputMode(), 'the input mode once the menu closed').toBe('conversation');
    expect(await repeat.ask(c), 'what the repeat says').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} staffed call, ${TOTAL.name}; in the action menu for instant coffee, 7, a key with no action there, whose prompt is sent while the menu is open and is the last answer sent before 2 drafts the removal; the lane then announces that it ended the call's link, which ends the readback and leaves the bill readable: the call says the words to pair again and ends, with nothing sent, and ${repeat.by} after the end gets nothing said`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await chooseCoffee(c.h);
    await promptForSeven(c, 'guidedAction');
    isReadback(c.h, await pressKey(c.h, '2'));
    coffeeRemovalWaits(c.h);
    laneEnds(c.h);
    expect(await saidWithin(c.h, 0), 'what is said as the lane ends').toEqual([
      'The cashier cancelled this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.',
    ]);
    expect(
      c.h.types().filter((type) => type === 'end'),
      'the end of the call',
    ).toHaveLength(1);
    expect(c.h.types().at(-1), 'the last message').toBe('end');
    expect(c.h.fakes.requests.sent(), 'the requests sent').toEqual([]);
    expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
    expect(c.h.fakes.request.open(), 'the request sent').toBeNull();
    expect(c.h.fakes.query.view().available, 'the bill can be read').toBe(true);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * An answer from before the menu that has no words any more
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  const sent = `staffed call; ${REMOVAL.what}, its readback heard to the end; the bill then cannot be checked, so 7 gets the words said in place of a reading, and 1, which does nothing then, gets those words as its answer; the bill can be checked again, 7 reads the request back, and it is heard to the end and sent, then declined by the cashier; then ${REMOVAL.what}, ${SENT}`;

  /** The call up to the status of the second removal sent, every line checked on the way. */
  const bothSent = async (): Promise<HarnessCall> => {
    const c = await linkedCall('staffed');
    const facts = await draftRemoval(c.h);
    await hearToTheEnd(c.h);
    c.h.fakes.register.setAvailability('stale');
    expect(await saidWithin(c.h, 0), 'what is said as the bill becomes unreadable').toEqual([
      feedLossLine(),
    ]);
    expect(await pressKey(c.h, '7'), 'what is said in place of the reading').toEqual([
      READBACK_WITHHELD,
    ]);
    expect(await keyAndItsLine(c.h, '1'), 'what is said for 1, which does nothing then').toEqual([
      READBACK_WITHHELD,
    ]);
    expect(c.h.fakes.request.open(), 'the request sent').toBeNull();
    c.h.fakes.register.setAvailability(null);
    expect(await saidWithin(c.h, 0), 'what is said as the bill can be checked again').toEqual([]);
    expect(await pressKey(c.h, '7'), 'the readback, read again').toEqual([draftReadback(facts)]);
    await sendHeard(c.h);
    await cashierDeclines(c.h);
    await sendFromMenu(c, REMOVAL);
    return c;
  };

  it(`${repeat.ids} ${sent}: ${repeat.by} says the status of the second request again, as its outcome was said last`, async () => {
    const c = await bothSent();
    expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${repeat.ids} ${sent}; ${REFUSED}: ${repeat.by} says the status of the second request again, as the last answer before that menu, the words said for that 1, says nothing was sent and has no words once its request was sent, and the line of the menu is not said either`, async () => {
    const c = await bothSent();
    await readyRefused(c.h);
    expect(await repeat.ask(c), 'what the repeat says').toEqual([statusNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}
