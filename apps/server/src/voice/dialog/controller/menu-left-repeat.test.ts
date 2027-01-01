import { expect, it } from 'vitest';

import type { Question } from '../../../services/facade.js';
import { queryAnswer } from '../../templates/query/index.js';
import { BILL_UNAVAILABLE, MENU_LEFT, NO_ITEMS, actionLine } from '../guided/index.js';
import type { CallMode } from '../types.js';
import { createConversationFlow } from './index.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  RICE,
  TEA,
  feedLossLine,
  itemLineOf,
  lineOf,
  openMenu,
  pressKey,
  pressKeys,
  saidWithin,
  sayWords,
  wordsResolver,
} from './key-lines-support.js';
import {
  BY_SEVEN,
  BY_SPEECH,
  MODES,
  REMOVAL,
  REPEATS,
  TOTAL,
  allHeardOut,
  askAgainAtOnce,
  cashierDeclines,
  firstLine,
  menuKeys,
  noActionIn,
  queueLosing,
  sendFromMenu,
  statusNow,
  totalNow,
  type Call,
  type QueueFault,
  type RepeatAsked,
} from './menu-repeat-support.js';
import {
  conversationHarness,
  partsWithoutReading,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * What 7 and a repeat asked for in speech say once 0 in the item list has left the keypad menu
 * (docs/FEATURES.md, F03 and sections 6.2 and 6.4): 0 says "You have left the keypad menu.", and a
 * repeat passes over that line, as it passes over every line of the menu, and says the last answer
 * sent from outside the menu before it, worded from the bill as it is now, or the status of a
 * request whose outcome was the last thing said before the menu.
 *
 * - That answer is whatever the call answered last outside the menu: the first line of the call,
 *   the total, the review total, or the answer to a spoken question. The review total announced
 *   while the menu is open is tested in repeat-outcome.test.ts. A second repeat says the same.
 * - The line itself is said as ever, also when keys come at once. A repeat that comes before it is
 *   sent gets no line of its own, and the next one says the earlier answer.
 * - A request's outcome is no answer. Said last before the menu opened, it is still the last thing
 *   said once the menu has been left, as the lines of the menu and the line that it was left do not
 *   count as said since, so a repeat says the request's status, as 6 does, and not the last answer.
 *   More of this is in repeat-after-send.test.ts.
 * - A call that has said no answer before the line says that there is nothing to repeat yet. Only a
 *   speech queue that loses the first lines of the call brings that about here.
 * - The two other lines that close the menu without a request, that the bill cannot be checked and
 *   that it has no items, are answers like any other: a repeat says them again, whether they came
 *   for a key in the menu or for the hash key that did not open it.
 *
 * The calls are those of the conversation tests: instant coffee (two packets), rice, bread and tea
 * (one each) on the bill, with a test resolver for speech. Every line sent is checked.
 */

interface HarnessCall extends Call {
  readonly h: ConversationHarness;
}

/** The linked call of a solo demo or of a staffed checkout, with a resolver the test drives. */
async function linkedCall(mode: CallMode): Promise<HarnessCall> {
  const resolver = wordsResolver();
  const h =
    mode === 'solo'
      ? await soloCall({ parts: (real) => ({ ...real, resolver }) })
      : await staffedCall({ parts: (real) => ({ ...real, resolver }) });
  return { h, resolver, mode };
}

/** 0 in the item list: the line that the menu was left, and open conversation again. */
async function leaveMenu(c: HarnessCall): Promise<void> {
  expect(await pressKey(c.h, '0'), 'the line that the menu was left').toEqual([MENU_LEFT]);
  expect(c.h.inputMode(), 'the input mode once the menu is left').toBe('conversation');
}

/** The repeat, asked for twice, says `words` each time, and the call says nothing after it. */
async function twiceSays(
  c: HarnessCall,
  repeat: RepeatAsked,
  words: readonly string[],
): Promise<void> {
  expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual(words);
  expect(await repeat.ask(c), `what ${repeat.by} says the second time`).toEqual(words);
  expect(await saidWithin(c.h, AFTER_MS), 'what is said after it').toEqual([]);
}

/* ------------------------------------------------------------------------------------------ *
 * The answer before the menu
 * ------------------------------------------------------------------------------------------ */

/** The review total is the call's own line: it says what to say, also when 7 says it again. */
const READY_1140 =
  'Your basket is marked ready for checkout. Your current total is one thousand one hundred forty rupees. Say repeat to hear it again.';

for (const repeat of REPEATS) {
  for (const mode of MODES) {
    it(`${repeat.ids} ${mode} call with nothing asked, the keypad menu opened and left with 0: ${repeat.by} says the first line of the call again, and a second one says the same`, async () => {
      const c = await linkedCall(mode);
      await openMenu(c.h);
      await leaveMenu(c);
      await twiceSays(c, repeat, [firstLine(mode)]);
    });
  }

  it(`${repeat.ids} staffed call, the total said for 3, the keypad menu opened and left with 0, all of it heard out, then rice changed on the bill: ${repeat.by} says the total as it is now, and a second one says the same`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    const before = totalNow(c.h);
    await openMenu(c.h);
    await leaveMenu(c);
    // Heard out, the total is not corrected by itself as rice changes.
    await allHeardOut(c.h);
    c.h.fakes.register.setQuantity(RICE, 3);
    expect(await saidWithin(c.h, AFTER_MS), 'what is said as rice changes').toEqual([]);
    expect(totalNow(c.h), 'the total once rice changed').not.toBe(before);
    await twiceSays(c, repeat, [totalNow(c.h)]);
  });

  it(`${repeat.ids}[T11] staffed call, the basket marked ready and its review total said, then the keypad menu opened and left with 0: ${repeat.by} says the review total again, whole, and a second one says the same`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    c.h.fakes.register.setState('READY');
    c.h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
    expect(await saidWithin(c.h, 0), 'the review total').toEqual([READY_1140]);
    await openMenu(c.h);
    await leaveMenu(c);
    await twiceSays(c, repeat, [READY_1140]);
  });

  it(`${repeat.ids} staffed call, the total said for 3, then a spoken question about rice answered, then the keypad menu opened and left with 0: ${repeat.by} says the answer about rice again, not the total, and a second one says the same`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    const question: Question = { field: 'quantity', lineId: lineOf(c.h, RICE).lineId };
    const answer = queryAnswer(c.h.fakes.query.view(), question);
    c.resolver.next = { kind: 'query', question };
    expect(await sayWords(c.h, 'How much rice is there?'), 'the answer').toEqual([answer]);
    await openMenu(c.h);
    await leaveMenu(c);
    await twiceSays(c, repeat, [answer]);
  });

  it(`${repeat.ids} staffed call, the total said for 3, then several lines of the keypad menu, the next item, its actions, the item again, the prompt for a key with no action and the menu's keys for speech, and 0: ${repeat.by} passes over all of them and says the total, and a second one says the same`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    const rice = itemLineOf(c.h, 'plain', RICE);
    expect(await pressKey(c.h, '2'), 'the next item').toEqual([rice]);
    expect(await pressKey(c.h, '1'), 'its actions').toEqual([actionLine(lineOf(c.h, RICE).item)]);
    expect(await pressKey(c.h, '0'), 'the item again').toEqual([rice]);
    expect(await pressKey(c.h, '5'), 'a key with no action').toEqual([
      noActionIn('guidedItems', c.mode),
    ]);
    expect(await sayWords(c.h, 'What is my total?'), 'speech in the menu').toEqual([
      menuKeys('guidedItems', c.mode),
    ]);
    await leaveMenu(c);
    await twiceSays(c, repeat, [totalNow(c.h)]);
  });

  it(`${repeat.ids} staffed call, the total said for 3, then the keypad menu opened and left with 0 twice over: ${repeat.by} says the total, not the line that either menu was left`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    await leaveMenu(c);
    await openMenu(c.h);
    await leaveMenu(c);
    await twiceSays(c, repeat, [totalNow(c.h)]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * Keys and speech at once
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  it(`${repeat.ids} staffed call, the total said for 3, then the hash key and 0 at once, which say only that the menu was left: ${repeat.by} says the total, and a second one says the same`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    expect(await pressKeys(c.h, '#0'), 'the lines sent').toEqual([MENU_LEFT]);
    await twiceSays(c, repeat, [totalNow(c.h)]);
  });

  it(`${repeat.ids} staffed call, 3, the hash key and 0 at once, which say the total and that the menu was left: ${repeat.by} says the total, the answer queued before the menu opened`, async () => {
    const c = await linkedCall('staffed');
    expect(await pressKeys(c.h, '3#0'), 'the lines sent').toEqual([totalNow(c.h), MENU_LEFT]);
    await twiceSays(c, repeat, [totalNow(c.h)]);
  });
}

it(`${BY_SEVEN.ids} staffed call, the total said for 3, then the hash key, 0 and 7 at once: only the line that the menu was left, with no line of its own for the 7; a later 7 says the total, and a second one says the same`, async () => {
  const c = await linkedCall('staffed');
  await TOTAL.give(c);
  expect(await pressKeys(c.h, '#07'), 'the lines sent').toEqual([MENU_LEFT]);
  expect(await saidWithin(c.h, AFTER_MS), 'what is said after it').toEqual([]);
  await twiceSays(c, BY_SEVEN, [totalNow(c.h)]);
});

it(`${BY_SPEECH.ids} staffed call, the total said for 3, then the hash key and 0, and a spoken repeat before anything is sent: only the line that the menu was left, with no line of its own for the repeat; a later spoken repeat says the total, and a second one says the same`, async () => {
  const c = await linkedCall('staffed');
  await TOTAL.give(c);
  c.h.press('#0');
  await askAgainAtOnce(c);
  expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual([MENU_LEFT]);
  await twiceSays(c, BY_SPEECH, [totalNow(c.h)]);
});

/* ------------------------------------------------------------------------------------------ *
 * A request's outcome before the menu
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  for (const repeat of REPEATS) {
    it(`${repeat.ids}[F08] ${mode} call, the total said for 3, then a request sent and declined, which is said, then the keypad menu opened and left with 0: ${repeat.by} says the request's status, as its outcome is still the last thing said but for the lines of the menu, and not the total, the last answer; a second one says the same, and so does 6`, async () => {
      const c = await linkedCall(mode);
      await TOTAL.give(c);
      await sendFromMenu(c, REMOVAL);
      await cashierDeclines(c.h);
      await openMenu(c.h);
      await leaveMenu(c);
      await twiceSays(c, repeat, [statusNow(c.h)]);
      expect(await pressKey(c.h, '6'), 'what 6 says').toEqual([statusNow(c.h)]);
    });
  }
}

/* ------------------------------------------------------------------------------------------ *
 * No answer before the menu
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  it(`${repeat.ids} staffed call that has said no answer, its first lines lost by the speech queue, then the keypad menu opened and left with 0: ${repeat.by} says that there is nothing to repeat yet, not that the menu was left`, async () => {
    const queue: QueueFault = { next: { taken: false, throws: false } };
    const resolver = wordsResolver();
    const h = conversationHarness({
      start: 'linked',
      flow: (deps) =>
        queueLosing(
          createConversationFlow(deps, { ...partsWithoutReading(deps), resolver }),
          queue,
        ),
    });
    expect(await saidWithin(h, 0), 'what is said as the call starts').toEqual([]);
    queue.next = { taken: false, throws: false };
    expect(await pressKey(h, '2'), 'what is said as the call is linked').toEqual([]);
    expect(queue.next, 'the fault was met').toBeNull();
    const c: HarnessCall = { h, resolver, mode: 'staffed' };
    await openMenu(h);
    await leaveMenu(c);
    await twiceSays(c, repeat, ['There is nothing to repeat yet.']);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The other lines that close the menu
 * ------------------------------------------------------------------------------------------ */

/** Every item is taken off the bill, once everything said so far was heard out. */
async function emptyTheBill(h: ConversationHarness): Promise<void> {
  await allHeardOut(h);
  for (const sku of [COFFEE, RICE, BREAD, TEA]) h.fakes.register.setQuantity(sku, 0);
  expect(await saidWithin(h, AFTER_MS), 'what is said as the bill is emptied').toEqual([]);
}

/** The source of the bill turns stale, which the call says by itself. */
async function loseTheBill(h: ConversationHarness): Promise<void> {
  h.fakes.register.setAvailability('stale');
  expect(await saidWithin(h, 0), 'what is said as the bill becomes unreadable').toEqual([
    feedLossLine(),
  ]);
}

const OTHER_CLOSINGS = [
  { what: 'that the bill cannot be checked', words: BILL_UNAVAILABLE, reach: loseTheBill },
  { what: 'that no items are on the bill', words: NO_ITEMS, reach: emptyTheBill },
] as const;

for (const closing of OTHER_CLOSINGS) {
  for (const repeat of REPEATS) {
    it(`${repeat.ids} staffed call, the total said for 3, then the keypad menu opened, and closed by 1 in the item list with the line ${closing.what}: ${repeat.by} says that line again, not the total, and a second one says the same`, async () => {
      const c = await linkedCall('staffed');
      await TOTAL.give(c);
      await openMenu(c.h);
      await closing.reach(c.h);
      expect(await pressKey(c.h, '1'), 'the line that closes the menu').toEqual([closing.words]);
      expect(c.h.inputMode(), 'the input mode once the menu closed').toBe('conversation');
      await twiceSays(c, repeat, [closing.words]);
    });

    it(`${repeat.ids} staffed call, the total said for 3, then the hash key, which does not open the keypad menu and gets the line ${closing.what}: ${repeat.by} says that line again, not the total, and a second one says the same`, async () => {
      const c = await linkedCall('staffed');
      await TOTAL.give(c);
      await closing.reach(c.h);
      expect(await pressKey(c.h, '#'), 'the line for the hash key').toEqual([closing.words]);
      expect(c.h.inputMode(), 'the input mode').toBe('conversation');
      await twiceSays(c, repeat, [closing.words]);
    });
  }
}
