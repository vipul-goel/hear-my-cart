import { CommandIdSchema, type Request } from '@hear-my-cart/contracts';
import { expect, it } from 'vitest';

import type { RequestFacade } from '../../../services/facade.js';
import { lineChange } from '../../../services/requests/test-support.js';
import { draftReadback } from '../../templates/readback/index.js';
import { BILL_UNAVAILABLE, MENU_LEFT } from '../guided/index.js';
import type { CallMode, DialogDeps, Resolution } from '../types.js';
import { createConversationFlow } from './index.js';
import {
  AFTER_MS,
  COFFEE,
  RICE,
  draftRemoval,
  feedLossLine,
  hearToTheEnd,
  itemLineOf,
  lineOf,
  offerWithdrawal,
  openMenu,
  pressKey,
  pressKeys,
  saidWithin,
  sayWords,
  stopReplays,
  wordsResolver,
  yesOrNoLine,
} from './key-lines-support.js';
import { SOLO_RECEIVED, coffeeRemoval, openNow } from './key-sentence-support.js';
import {
  BY_SEVEN,
  MODES,
  REPEATS,
  TOTAL,
  afterClosed,
  allHeardOut,
  breadAlert,
  cashierDeclines,
  isReadback,
  keyAndItsLine,
  lastLinesHeard,
  menuKeys,
  noActionIn,
  outcomeCutAndKept,
  promptForSeven,
  queueLosing,
  readyRefused,
  repeatAlertsOn,
  riceRemoval,
  sendHeard,
  statusNow,
  totalNow,
  type Call,
  type QueueFault,
  type RepeatAsked,
} from './menu-repeat-support.js';
import {
  partsWithoutReading,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * What 7 and a repeat asked for in speech say once a request was sent after a line that says
 * "Nothing was sent." (docs/FEATURES.md, F03, F08 and sections 6.2 and 6.6).
 *
 * - A line that says nothing was sent, as it was said, is never said again once a request was sent
 *   after it: the repeat says the status of the latest request instead, as it stands then, in the
 *   words key 6 gives and without 6's offer to withdraw. So it is for a 1 that came before the
 *   readback finished, a 1 while the bill could not be checked, a request cancelled or timed out and
 *   a change refused, whatever the call said after the request's outcome: why Ready was refused, an
 *   alert, or nothing more. The line for an offer to withdraw turned down does not hold those words;
 *   it is not said again either, as the request it is about is no longer the open one.
 * - The line for a 1 right after the caller spoke, "Nothing was sent yet. Let me ask again.", comes
 *   from the consent gate, as the question that follows it does. It is no answer, and no repeat says
 *   it: the last answer is the one before it.
 * - The lines of the keypad menu, the line that it was left among them, do not count as said since a
 *   request's outcome. With the outcome said last but for them, a repeat outside the menu says the
 *   request's status. In the menu, 7 and speech are answered as ever.
 * - Every other answer is said again as ever, also when a request was sent since: the total asked
 *   for before the request is the last answer again once an alert has followed the outcome. So is a
 *   line that says nothing was sent when it came after the latest request was sent.
 * - A line said after the outcome that is no line of the menu, or the readback of a new request,
 *   comes after it: the menu opened and left since then changes nothing about that.
 *
 * Each call is on the sample basket (two packets of instant coffee; rice, bread and tea, one each),
 * with a test resolver for speech and no model. The request is the removal of instant coffee asked
 * for in speech, so that the only lines of the keypad menu are those a test asks for. Every line
 * sent is checked, in order, and the words of a status are written out.
 */

const EARLY = 'That key came too early, so it did not count. Nothing was sent.';
const NOT_SENT = 'Nothing was sent yet. Let me ask again.';
const WHICH_ITEM = 'Which item do you mean?';
const CANNOT_READ_BACK =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
/** The same for a key that did nothing meanwhile, with the keys. */
const CANNOT_READ_BACK_FOR_KEY =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
const TIMED_OUT =
  'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.';
const NO_CHANGE = 'Nothing was sent. The bill shows two packets of instant coffee.';
const OUT_OF_RANGE = 'A quantity must be from zero to ninety-nine. Nothing was sent.';
const NOT_WITHDRAWN = 'Your request was not withdrawn and is still open.';

const SENDING = 'Sending your request.';
const ON_SCREEN = 'Your request is on the cashier’s screen.';
const APPROVED_WAITING = 'Approved. I’m waiting for the register.';
const DECLINED =
  'The cashier declined your request for instant coffee. Two packets are on the register.';
const COFFEE_GONE =
  'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.';
/** What the words for no request say: never true on a call that has sent one. */
const NONE_SENT = 'You have not sent a request on this call.';

/** The hold of an outcome about a register write, with room for the line to be sent. */
const WRITE_HOLD_MS = 1_000;

/* ------------------------------------------------------------------------------------------ *
 * Calls
 * ------------------------------------------------------------------------------------------ */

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

/** A spoken change, read back: its readback is being read. */
async function readBack(c: HarnessCall, change: Resolution): Promise<void> {
  c.resolver.next = change;
  isReadback(c.h, await sayWords(c.h, 'Please change my bill.'));
}

/** The removal of instant coffee asked for in speech and sent; its status said and heard. */
async function sendCoffeeRemoval(c: HarnessCall): Promise<void> {
  await readBack(c, coffeeRemoval(c.h));
  await sendHeard(c.h);
}

/** The hash key and 0: the menu at the first item on the bill, then the line that it was left. */
async function menuOpenedAndLeft({ h }: HarnessCall): Promise<void> {
  const first = h.fakes.register.line(COFFEE) === null ? RICE : COFFEE;
  expect(await pressKey(h, '#'), 'the keypad menu opens').toEqual([itemLineOf(h, 'opened', first)]);
  await menuLeft(h);
}

/** 0 in the item list: the line that the menu was left, and open conversation again. */
async function menuLeft(h: ConversationHarness): Promise<void> {
  expect(await pressKey(h, '0'), 'the line that the menu was left').toEqual([MENU_LEFT]);
  expect(h.inputMode(), 'the input mode once the menu is left').toBe('conversation');
}

/**
 * The repeat, asked for twice, says `words` each time and nothing after it. It opens no
 * confirmation and asks the facades nothing.
 */
async function twiceSays(
  c: HarnessCall,
  repeat: RepeatAsked,
  words: readonly string[],
): Promise<void> {
  const made = c.h.fakes.calls.length;
  expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual(words);
  expect(await repeat.ask(c), `what ${repeat.by} says the second time`).toEqual(words);
  expect(await saidWithin(c.h, AFTER_MS), 'what is said after it').toEqual([]);
  expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(c.h.fakes.calls.slice(made), 'what the facades were asked').toEqual([]);
}

/** The repeat says the request's status, `words`, twice, and 6 then begins with the same words. */
async function twiceSaysStatus(c: HarnessCall, repeat: RepeatAsked, words: string): Promise<void> {
  expect(statusNow(c.h), 'the status of the request').toBe(words);
  await twiceSays(c, repeat, [words]);
  expect((await pressKey(c.h, '6'))[0], 'what 6 says first').toBe(words);
}

/* ------------------------------------------------------------------------------------------ *
 * A 1 that did not count during the readback of the request that is then sent
 * ------------------------------------------------------------------------------------------ */

/** A 1 that sends nothing, and the line for it, which says so. */
interface Uncounted {
  /** As the test names say it. */
  readonly name: string;
  /**
   * From the readback being read to the lines said for the 1. A fresh 1 can send once the readback
   * read by then has been heard.
   */
  press(c: HarnessCall): Promise<void>;
  /**
   * The last answer said by then, where it is not the line for the 1, but a question back that the
   * 1 came after: the gate's own line for the 1, and the readback, are no answers. As any other
   * answer it is said again once the call has said more than the request's outcome.
   */
  readonly answeredBefore?: string;
}

const UNCOUNTED: readonly Uncounted[] = [
  {
    name: 'a 1 before the readback finished',
    press: async ({ h }) => {
      expect(await keyAndItsLine(h, '1'), 'the line for the early 1').toEqual([EARLY]);
    },
  },
  {
    name: 'a 1 right after the caller spoke',
    press: async (c) => {
      const facts = c.h.fakes.draft.current();
      if (facts === null) throw new Error('expected the removal of instant coffee drafted');
      await hearToTheEnd(c.h);
      // A question back: its answer is still to come, so the first 1 after it does not count.
      c.resolver.next = { kind: 'clarify', question: { kind: 'whichItem', items: [] } };
      expect(await sayWords(c.h, 'Actually, wait.'), 'the answer to the words').toEqual([
        WHICH_ITEM,
      ]);
      expect(await keyAndItsLine(c.h, '1'), 'the line for the 1, and the question').toEqual([
        NOT_SENT,
        draftReadback(facts),
      ]);
    },
    answeredBefore: WHICH_ITEM,
  },
  {
    name: 'a 1 while the bill could not be checked',
    press: async ({ h, mode }) => {
      const facts = h.fakes.draft.current();
      if (facts === null) throw new Error('expected the removal of instant coffee drafted');
      await hearToTheEnd(h);
      h.fakes.register.setAvailability('stale');
      // A staffed call says by itself that it cannot give the bill; a solo demo says nothing.
      expect(await saidWithin(h, 0), 'what is said as the bill becomes unreadable').toEqual(
        mode === 'solo' ? [] : [feedLossLine()],
      );
      expect(await pressKey(h, '7'), 'what is said in place of the reading').toEqual([
        CANNOT_READ_BACK,
      ]);
      expect(await keyAndItsLine(h, '1'), 'the line for the 1').toEqual([CANNOT_READ_BACK_FOR_KEY]);
      h.fakes.register.setAvailability(null);
      expect(await saidWithin(h, 0), 'what is said as the bill can be checked again').toEqual([]);
      expect(await pressKey(h, '7'), 'the readback, read again').toEqual([draftReadback(facts)]);
    },
  },
];

const [EARLY_ONE] = UNCOUNTED;

/** The removal of instant coffee asked for, a 1 that did not count, then a fresh 1 that sends. */
async function sentAfter(c: HarnessCall, uncounted: Uncounted | undefined): Promise<void> {
  if (uncounted === undefined) throw new Error('expected a 1 that does not count');
  await readBack(c, coffeeRemoval(c.h));
  await uncounted.press(c);
  expect(c.h.fakes.requests.sent(), 'the requests sent so far').toEqual([]);
  await sendHeard(c.h);
  expect(c.h.fakes.requests.sent(), 'the requests sent').toHaveLength(1);
}

/* ------------------------------------------------------------------------------------------ *
 * What became of the request sent
 * ------------------------------------------------------------------------------------------ */

/** The cashier approves the open request, which alone is not said. The request now. */
async function approvedUnsaid(h: ConversationHarness): Promise<Request> {
  const request = openNow(h);
  const now = h.scheduler.now();
  const approved = h.fakes.requests.update(request.requestId, {
    status: 'APPROVED_PENDING',
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
  });
  expect(await saidWithin(h, 0), 'what is said for the approval').toEqual([]);
  return approved;
}

/** The register takes the coffee off the bill as asked, and the request is verified: not yet said. */
async function verifiedUnsaid(h: ConversationHarness): Promise<void> {
  const request = await approvedUnsaid(h);
  h.fakes.register.setQuantity(COFFEE, 0);
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill to be readable');
  const { lineId } = lineChange(request);
  const removed = view.removed.find((line) => line.lineId === lineId);
  if (removed === undefined) throw new Error('expected the coffee removed');
  h.fakes.requests.update(request.requestId, {
    status: 'VERIFIED',
    origin: 'COMMAND',
    observed: {
      revision: view.revision,
      lineVersion: removed.version,
      quantity: 0,
      discountPaise: 0,
    },
  });
  expect(await saidWithin(h, 0), 'what is said before the hold of the write has passed').toEqual(
    [],
  );
}

/** How the request stands as the repeat comes. */
interface Standing {
  /** As the test names say it. */
  readonly name: string;
  /** From the request sent, its status said and heard. */
  reach(c: HarnessCall): Promise<void>;
  /** The request's status then, word for word. */
  readonly status: string;
}

const SENT: Standing = {
  name: 'nothing decided yet',
  reach: () => Promise.resolve(),
  status: SENDING,
};

const DECLINED_SAID: Standing = {
  name: 'the request declined, which is said',
  reach: (c) => cashierDeclines(c.h),
  status: DECLINED,
};

const APPROVED_UNSAID: Standing = {
  name: 'the request approved, which is not said',
  reach: async (c) => {
    await approvedUnsaid(c.h);
  },
  status: APPROVED_WAITING,
};

const VERIFIED_SAID: Standing = {
  name: 'the request verified, which is said',
  reach: async ({ h, mode }) => {
    await verifiedUnsaid(h);
    const after = afterClosed(mode);
    expect(await saidWithin(h, WRITE_HOLD_MS), 'the outcome').toEqual([COFFEE_GONE, ...after]);
    lastLinesHeard(h, 1 + after.length);
  },
  status: COFFEE_GONE,
};

const STANDINGS: readonly Standing[] = [SENT, DECLINED_SAID, APPROVED_UNSAID, VERIFIED_SAID];

/* ------------------------------------------------------------------------------------------ *
 * The keypad menu opened and left after the outcome
 * ------------------------------------------------------------------------------------------ */

for (const uncounted of UNCOUNTED) {
  for (const standing of STANDINGS) {
    for (const mode of MODES) {
      for (const repeat of REPEATS) {
        it(`${repeat.ids}[F08] ${mode} call, ${uncounted.name}, then the request sent by a fresh 1 and its status said, ${standing.name}, then the keypad menu opened and left with 0: ${repeat.by} says the request's status as it stands, never the line for the 1 that did not count; a second one says the same`, async () => {
          const c = await linkedCall(mode);
          await sentAfter(c, uncounted);
          await standing.reach(c);
          await menuOpenedAndLeft(c);
          await twiceSaysStatus(c, repeat, standing.status);
        });
      }
    }
  }
}

for (const repeat of REPEATS) {
  it(`${repeat.ids}[F08] staffed call, a request sent and then declined while the keypad menu is open, which is said there, and the menu left with 0: ${repeat.by} says the decline, not the total, the last answer`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendCoffeeRemoval(c);
    await openMenu(c.h);
    await cashierDeclines(c.h);
    await menuLeft(c.h);
    await twiceSaysStatus(c, repeat, DECLINED);
  });

  it(`${repeat.ids}[F08] staffed call, a request sent, its receipt said while the keypad menu is open, cut into and kept, and the menu left with 0: ${repeat.by} says the receipt once, not again as the status and with no other line after it`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendCoffeeRemoval(c);
    await openMenu(c.h);
    expect(await outcomeCutAndKept(c.h), 'the receipt').toBe(ON_SCREEN);
    await menuLeft(c.h);
    await twiceSays(c, repeat, [ON_SCREEN]);
  });

  it(`${repeat.ids}[F08] staffed call, a request sent, then the keypad menu opened, a key with no action there, whose prompt is said, and the menu left with 0: ${repeat.by} says the request's status, as the prompt is a line of the menu too`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendCoffeeRemoval(c);
    await openMenu(c.h);
    await promptForSeven(c, 'guidedItems');
    await menuLeft(c.h);
    await twiceSaysStatus(c, repeat, SENDING);
  });

  it(`${repeat.ids}[F08] staffed call, a request sent, then the keypad menu opened and left with 0 twice over: ${repeat.by} says the request's status, not the total`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendCoffeeRemoval(c);
    await menuOpenedAndLeft(c);
    await menuOpenedAndLeft(c);
    await twiceSaysStatus(c, repeat, SENDING);
  });

  it(`${repeat.ids}[F08] staffed call, a request sent, then the hash key and 0 at once, which say only that the menu was left: ${repeat.by} says the request's status, not the total`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendCoffeeRemoval(c);
    expect(await pressKeys(c.h, '#0'), 'the lines sent').toEqual([MENU_LEFT]);
    await twiceSaysStatus(c, repeat, SENDING);
  });

  it(`${repeat.ids}[F08] solo call, a request received, then the keypad menu opened and left with 0: ${repeat.by} says the receipt, which names no key, in the words 6 then gives`, async () => {
    const c = await linkedCall('solo');
    await TOTAL.give(c);
    await sendCoffeeRemoval(c);
    c.h.fakes.requests.update(openNow(c.h).requestId, { status: 'DELIVERED' });
    expect(await saidWithin(c.h, 0), 'the receipt').toEqual([SOLO_RECEIVED]);
    c.h.tracker.finish();
    await menuOpenedAndLeft(c);
    await twiceSaysStatus(c, repeat, SOLO_RECEIVED);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * A line after the outcome that is no answer, with no menu
 * ------------------------------------------------------------------------------------------ */

/** What the call says after the request's status, up to the repeat: no answer among it. */
interface Since {
  /** As the test names say it. */
  readonly name: string;
  /** Before the request is asked for, for a line that needs it. */
  before?(c: HarnessCall): Promise<void>;
  /** From the request sent, its status said and heard. */
  say(c: HarnessCall): Promise<void>;
  /** The request's status then, word for word. */
  readonly status: string;
}

const READY_REFUSED: Since = {
  name: "the cashier's Ready refused, which is said",
  say: async (c) => {
    await readyRefused(c.h);
  },
  status: SENDING,
};

const ALERT: Since = {
  name: 'an alert the caller asked for',
  before: (c) => repeatAlertsOn(c),
  say: async (c) => {
    // Heard out, what was said before is not corrected for the scan, so the alert is said last.
    await allHeardOut(c.h);
    await breadAlert(c.h);
  },
  status: SENDING,
};

const SINCE: readonly Since[] = [
  READY_REFUSED,
  {
    name: "the cashier's Ready refused, which is said, and the request then approved, which is not",
    say: async (c) => {
      await READY_REFUSED.say(c);
      await approvedUnsaid(c.h);
    },
    status: APPROVED_WAITING,
  },
  ALERT,
  {
    name: 'the request declined, which is said, and an alert the caller asked for',
    before: (c) => repeatAlertsOn(c),
    say: async (c) => {
      await cashierDeclines(c.h);
      await ALERT.say(c);
    },
    status: DECLINED,
  },
];

for (const uncounted of UNCOUNTED) {
  for (const since of SINCE) {
    for (const mode of MODES) {
      for (const repeat of REPEATS) {
        const { answeredBefore } = uncounted;
        if (answeredBefore !== undefined) {
          it(`${repeat.ids}[F08] ${mode} call, ${uncounted.name} to answer a question back, then the request sent by a fresh 1 and its status said, then ${since.name}: ${repeat.by} says that question again, the last answer, never the line for the 1 that did not count; a second one says the same, and 6 says the request's status`, async () => {
            const c = await linkedCall(mode);
            await since.before?.(c);
            await sentAfter(c, uncounted);
            await since.say(c);
            await twiceSays(c, repeat, [answeredBefore]);
            expect((await pressKey(c.h, '6'))[0], 'what 6 says first').toBe(since.status);
          });
          continue;
        }
        it(`${repeat.ids}[F08] ${mode} call, ${uncounted.name}, then the request sent by a fresh 1 and its status said, then ${since.name}: ${repeat.by} says the request's status as it stands, never the line for the 1 that did not count; a second one says the same`, async () => {
          const c = await linkedCall(mode);
          await since.before?.(c);
          await sentAfter(c, uncounted);
          await since.say(c);
          await twiceSaysStatus(c, repeat, since.status);
        });
      }
    }
  }
}

for (const repeat of REPEATS) {
  it(`${repeat.ids}[F08] staffed call, a 1 before the readback finished, then the request sent and its status said, an alert the caller asked for, and the keypad menu opened and left with 0: ${repeat.by} says the request's status, never the line for the early 1`, async () => {
    const c = await linkedCall('staffed');
    await repeatAlertsOn(c);
    await sentAfter(c, EARLY_ONE);
    await ALERT.say(c);
    await menuOpenedAndLeft(c);
    await twiceSaysStatus(c, repeat, SENDING);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * Other lines that say nothing was sent, before and after the latest request
 * ------------------------------------------------------------------------------------------ */

/** A line that says nothing was sent, on a call with no confirmation waiting. */
interface NothingSent {
  /** As the test names say it. */
  readonly name: string;
  /** The line, word for word. */
  readonly words: string;
  /** True when it is said while a request is open, and leaves it open. */
  readonly whileOpen?: boolean;
  /** Brings the line about, checks it and has it heard. */
  say(c: HarnessCall): Promise<void>;
}

/** Words that get `words` as their answer, heard to the end, with nothing drafted for them. */
async function refused(c: HarnessCall, resolution: Resolution, words: string): Promise<void> {
  c.resolver.next = resolution;
  expect(await sayWords(c.h, 'Change the coffee.'), 'the refusal').toEqual([words]);
  expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  c.h.tracker.finish();
}

const NOTHING_SENT_LINES: readonly NothingSent[] = [
  {
    name: 'the line that a request for rice was cancelled with 2',
    words: CANCELLED,
    say: async (c) => {
      await readBack(c, riceRemoval(c.h));
      expect(await pressKey(c.h, '2'), 'what 2 says').toEqual([CANCELLED]);
      c.h.tracker.finish();
    },
  },
  {
    name: 'the line that a request for rice timed out',
    words: TIMED_OUT,
    say: async (c) => {
      await readBack(c, riceRemoval(c.h));
      await hearToTheEnd(c.h);
      const facts = c.h.fakes.draft.current();
      if (facts === null) throw new Error('expected the removal of rice drafted');
      const untilExpiry = facts.draft.expiresAt - c.h.scheduler.now();
      expect(
        await saidWithin(c.h, untilExpiry),
        'what is said once in the silence, then as it times out',
      ).toEqual([yesOrNoLine(), TIMED_OUT]);
      c.h.tracker.finish();
    },
  },
  {
    name: 'the refusal of a change to the quantity the bill already shows',
    words: NO_CHANGE,
    say: async (c) => {
      const { lineId, quantity } = lineOf(c.h, COFFEE);
      const change = { lineId, proposal: { kind: 'setQuantity', quantity } } as const;
      await refused(c, { kind: 'change', change }, NO_CHANGE);
    },
  },
  {
    name: 'the refusal of a quantity out of range',
    words: OUT_OF_RANGE,
    say: async (c) => {
      const { item } = lineOf(c.h, COFFEE);
      await refused(c, { kind: 'refuse', reason: 'quantityOutOfRange', item }, OUT_OF_RANGE);
    },
  },
  {
    name: 'the line that an offer to withdraw the open request was turned down with 2',
    words: NOT_WITHDRAWN,
    whileOpen: true,
    say: async (c) => {
      await offerWithdrawal(c.h);
      expect(await pressKey(c.h, '2'), 'what 2 says').toEqual([NOT_WITHDRAWN]);
      c.h.tracker.finish();
    },
  },
];

/** What comes between the status of the later request and the repeat. */
const BETWEEN: readonly Since[] = [
  READY_REFUSED,
  ALERT,
  {
    name: 'the keypad menu opened and left with 0',
    say: (c) => menuOpenedAndLeft(c),
    status: SENDING,
  },
];

for (const line of NOTHING_SENT_LINES) {
  for (const repeat of REPEATS) {
    for (const between of BETWEEN) {
      it(`${repeat.ids}[F08] staffed call, ${line.name}, then a later request sent and its status said, then ${between.name}: ${repeat.by} says the status of that later request, never the old line; a second one says the same`, async () => {
        const c = await linkedCall('staffed');
        await between.before?.(c);
        if (line.whileOpen === true) {
          await sendCoffeeRemoval(c);
          await line.say(c);
          await cashierDeclines(c.h);
        } else {
          await line.say(c);
        }
        await sendCoffeeRemoval(c);
        await between.say(c);
        await twiceSaysStatus(c, repeat, between.status);
      });
    }

    for (const between of [ALERT, BETWEEN[2]]) {
      if (between === undefined) throw new Error('expected what comes between');
      it(`${repeat.ids}[F08] staffed call, a request sent and its status said, then ${line.name}, with no request sent after that line, then ${between.name}: ${repeat.by} says that line again, not the request's status; a second one says the same`, async () => {
        const c = await linkedCall('staffed');
        await between.before?.(c);
        await sendCoffeeRemoval(c);
        if (line.whileOpen !== true) await cashierDeclines(c.h);
        await line.say(c);
        await between.say(c);
        await twiceSays(c, repeat, [line.words]);
      });
    }
  }
}

for (const repeat of REPEATS) {
  it(`${repeat.ids} staffed call, the total said for 3, then the readback of a removal cut into until its replays stop and the hash key, which says that the request was cancelled and opens the keypad menu, which 0 leaves: with no request sent, ${repeat.by} says the line that it was cancelled again, the last answer queued before the menu opened, not the total`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    const facts = await draftRemoval(c.h);
    await stopReplays(c.h, () => draftReadback(facts));
    expect(await pressKey(c.h, '#'), 'the cancelled line, then the menu').toEqual([
      CANCELLED,
      itemLineOf(c.h, 'opened', COFFEE),
    ]);
    await menuLeft(c.h);
    await twiceSays(c, repeat, [CANCELLED]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * Another last answer
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  for (const repeat of REPEATS) {
    for (const menu of [false, true]) {
      const then = menu ? ', and the keypad menu opened and left with 0' : '';
      it(`${repeat.ids}[F08] ${mode} call, a request cancelled, then the total said for 3, then a request sent and its status said, then an alert the caller asked for, which moves the total${then}: ${repeat.by} says the total as it is now, the last answer, not the status and not the line that the first was cancelled`, async () => {
        const c = await linkedCall(mode);
        await repeatAlertsOn(c);
        await readBack(c, riceRemoval(c.h));
        expect(await pressKey(c.h, '2'), 'what 2 says').toEqual([CANCELLED]);
        await TOTAL.give(c);
        const before = totalNow(c.h);
        await sendCoffeeRemoval(c);
        await ALERT.say(c);
        expect(totalNow(c.h), 'the total once bread was scanned').not.toBe(before);
        if (menu) await menuOpenedAndLeft(c);
        await twiceSays(c, repeat, [totalNow(c.h)]);
      });
    }
  }
}

/* ------------------------------------------------------------------------------------------ *
 * Something else after the outcome, then the menu opened and left
 * ------------------------------------------------------------------------------------------ */

/** The review total is the call's own line: it says what to say, also when 7 says it again. */
const READY_1140 =
  'Your basket is marked ready for checkout. Your current total is one thousand one hundred forty rupees. Say repeat to hear it again.';

for (const repeat of REPEATS) {
  for (const menu of [false, true]) {
    const then = menu ? ', then the keypad menu opened and left with 0' : '';
    it(`${repeat.ids}[F08] staffed call, the total said for 3, a request sent and declined, then a removal of rice read back and cancelled, whose line the speech queue loses, so nothing is said${then}: ${repeat.by} says the total, the last answer, not the decline, as a readback came after it`, async () => {
      const queue: QueueFault = { next: null };
      const resolver = wordsResolver();
      const h = await staffedCall({
        flow: (deps) =>
          queueLosing(
            createConversationFlow(deps, { ...partsWithoutReading(deps), resolver }),
            queue,
          ),
      });
      const c: HarnessCall = { h, resolver, mode: 'staffed' };
      await TOTAL.give(c);
      await sendCoffeeRemoval(c);
      await cashierDeclines(h);
      await readBack(c, riceRemoval(h));
      queue.next = { taken: false, throws: false };
      expect(await pressKey(h, '2'), 'what is said as the readback ends').toEqual([]);
      expect(queue.next, 'the fault was met').toBeNull();
      expect(h.callSession.gate.pending(), 'what waits for its key').toBeNull();
      if (menu) await menuOpenedAndLeft(c);
      await twiceSays(c, repeat, [totalNow(h)]);
    });
  }

  it(`${repeat.ids}[F08] staffed call, a request sent and declined, then Ready, whose review total is said, then the keypad menu opened and left with 0: ${repeat.by} says the review total, not the decline`, async () => {
    const c = await linkedCall('staffed');
    await sendCoffeeRemoval(c);
    await cashierDeclines(c.h);
    c.h.fakes.register.setState('READY');
    c.h.fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
    expect(await saidWithin(c.h, 0), 'the review total').toEqual([READY_1140]);
    c.h.tracker.finish();
    await menuOpenedAndLeft(c);
    await twiceSays(c, repeat, [READY_1140]);
  });

  it(`${repeat.ids}[F08] staffed call, the total said for 3, a request sent, then the line that bill details cannot be given, the bill readable again, and the keypad menu opened and left with 0: ${repeat.by} says the total, the last answer, not the status`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await sendCoffeeRemoval(c);
    c.h.fakes.register.setAvailability('stale');
    expect(await saidWithin(c.h, 0), 'what is said as the bill becomes unreadable').toEqual([
      feedLossLine(),
    ]);
    c.h.tracker.finish();
    c.h.fakes.register.setAvailability(null);
    expect(await saidWithin(c.h, 0), 'what is said as the bill can be checked again').toEqual([]);
    await menuOpenedAndLeft(c);
    await twiceSays(c, repeat, [totalNow(c.h)]);
  });

  it(`${repeat.ids}[F08] staffed call, a request sent, then the keypad menu opened, and closed by 1 with the line that the bill cannot be checked: ${repeat.by} says that line again, which is no line of the menu, not the status`, async () => {
    const c = await linkedCall('staffed');
    await sendCoffeeRemoval(c);
    await openMenu(c.h);
    c.h.fakes.register.setAvailability('stale');
    expect(await saidWithin(c.h, 0), 'what is said as the bill becomes unreadable').toEqual([
      feedLossLine(),
    ]);
    expect(await pressKey(c.h, '1'), 'the line that closes the menu').toEqual([BILL_UNAVAILABLE]);
    await twiceSays(c, repeat, [BILL_UNAVAILABLE]);
  });

  it(`${repeat.ids}[F08] staffed call, a 1 before the readback finished, then the request sent and its status said, and the keypad menu opened: in the menu ${repeat.by} is answered as ever, with the menu's keys, not the status and not the line for the early 1`, async () => {
    const c = await linkedCall('staffed');
    await sentAfter(c, EARLY_ONE);
    await openMenu(c.h);
    const words =
      repeat === BY_SEVEN ? noActionIn('guidedItems', c.mode) : menuKeys('guidedItems', c.mode);
    expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([words]);
    expect(c.h.inputMode(), 'the input mode').toBe('menu');
    expect(await saidWithin(c.h, AFTER_MS), 'what is said after it').toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * A request that cannot be read
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  it(`${repeat.ids}[F08] staffed call, a 1 before the readback finished, then the request sent and its status said, and the request then unreadable: ${repeat.by} never says the line for the early 1, and never that no request was sent`, async () => {
    const requests = { failing: false };
    const resolver = wordsResolver();
    const h = await staffedCall({
      flow: (deps) => {
        const real = deps.facades.request;
        const readable = (): void => {
          if (requests.failing) throw new Error('The request facade failed.');
        };
        const request: RequestFacade = {
          ...real,
          open: () => {
            readable();
            return real.open();
          },
          latest: () => {
            readable();
            return real.latest();
          },
        };
        const read: DialogDeps = { ...deps, facades: { ...deps.facades, request } };
        return createConversationFlow(read, { ...partsWithoutReading(read), resolver });
      },
    });
    const c: HarnessCall = { h, resolver, mode: 'staffed' };
    await sentAfter(c, EARLY_ONE);
    requests.failing = true;
    const said = [...(await repeat.ask(c)), ...(await saidWithin(h, AFTER_MS))];
    expect(said, `what ${repeat.by} says`).not.toContain(EARLY);
    expect(said, `what ${repeat.by} says`).not.toContain(NONE_SENT);
  });
}
