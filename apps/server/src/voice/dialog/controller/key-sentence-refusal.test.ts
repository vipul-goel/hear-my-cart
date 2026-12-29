import { afterEach, expect, it } from 'vitest';

import { draftReadback, withdrawOffer } from '../../templates/readback/index.js';
import { createDraftDialog } from '../draft/index.js';
import { keyResultText, statusSentence, withdrawRefusalText } from '../draft/spoken.js';
import { MENU_LEFT, actionLine } from '../guided/index.js';
import type { CallMode, KeypadContext } from '../types.js';
import {
  COFFEE,
  answerArrives,
  hearToTheEnd,
  itemLineOf,
  lineOf,
  offerWithdrawal,
  pressKey,
  sendRemoval,
  wordsResolver,
  type WordsResolver,
} from './key-lines-support.js';
import {
  STATUS_CHANGED_ENDED,
  STATUS_KEY_SENTENCE,
  coffeeRemoval,
  decline,
  heard,
  openNow,
  says,
  statusOf,
} from './key-sentence-support.js';
import {
  BY_SEVEN,
  REPEATS,
  isReadback,
  keyAndItsLine,
  noActionIn,
  readyRefused,
  sendHeard,
  statusNow,
} from './menu-repeat-support.js';
import { staffedCall, type ConversationHarness } from './test-support.js';

/*
 * The draft dialog's refusals of a withdrawal, when keys or speech come before they are sent
 * (docs/FEATURES.md, F05 and F08). A 1 pressed while the offer to withdraw the open request waits
 * armed asks for the withdrawal, and the refusal is said when the answer arrives, after that 1:
 * "The status of your request changed, so it was not withdrawn. Press 6 for its status." when the
 * request moved on while the withdrawal was on its way, and "Your request was not withdrawn. Press 6
 * for its status." when the withdrawal failed with no reason.
 *
 * - The refusal belongs to the 1 that asked for the withdrawal. The end of the offer, which that 1
 *   makes, leaves the call in the linked call, where 6 gives the status: a single 1 gets the
 *   refusal whole.
 * - An input after that 1 that takes the call out of the linked call before the refusal is sent
 *   takes "Press 6 for its status." out of it, also when it is handled before the answer arrives
 *   (the hash key at once with the 1): the hash key into the keypad menu, where 6 has no action, or
 *   a spoken change that opens a readback once the request has closed. So does leaving and coming
 *   back. The other sentence is always said.
 * - While the request is still open, 7 or a repeat asked for in speech says the refusal again in the
 *   linked call, also in place of a line of the keypad menu, and it is said whole. Once the request
 *   has closed or a later one was sent, they say the status of the latest request in its place, also
 *   once a line of another kind came after that status (here why the cashier's Ready was refused).
 * - A version that moved on before the 1 is found by the consent gate at that 1: the offer ends,
 *   nothing is asked of the request book, and the line that the status changed, so the request was
 *   not withdrawn, which names 6 too, is said for the 1; whole for that 1 alone, and without
 *   "Press 6 for its status." when the hash key comes at once with it.
 *
 * The request moves on with no word to the call: the fake request book raises its version and
 * keeps its status, and announces nothing. For the first refusal the draft dialog's request facade
 * has the book do so as the withdrawal reaches it, after the consent gate took the 1, and the book
 * then refuses the withdrawal for the version it was given; for the second, the facade fails the
 * withdrawal. Everything else is the call's own: the conversation, the draft dialog, the session,
 * the speech queue and the consent gate. The calls are those of the conversation tests: instant
 * coffee (two packets), rice, bread and tea (one each) on the bill; the request is the removal of
 * instant coffee.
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

/** How the draft dialog's request facade answers a withdrawal. */
type WithdrawAnswer = 'asked' | 'versionMovedOn' | 'failed';

/** The fake request book raises the open request's version, keeps its status and announces nothing. */
function versionMovesOn(h: ConversationHarness): void {
  const open = openNow(h);
  h.fakes.requests.update(open.requestId, { version: open.version + 1 });
}

/**
 * A staffed call with the removal of instant coffee sent and the offer to withdraw it heard to the
 * end, armed. Its draft dialog's request facade asks the fake request book for each withdrawal as
 * it comes (`asked`), moves the request's version on first (`versionMovedOn`), or fails it
 * (`failed`).
 */
async function offerArmed(answer: WithdrawAnswer): Promise<Call> {
  const resolver = wordsResolver();
  const holder: { h: ConversationHarness | null } = { h: null };
  const h = await staffedCall({
    parts: (real, deps) => {
      const { request } = deps.facades;
      const withdraw: typeof request.withdraw = (consent) => {
        if (answer === 'failed') return Promise.reject(new Error('The request facade failed.'));
        if (answer === 'versionMovedOn' && holder.h !== null) versionMovesOn(holder.h);
        return request.withdraw(consent);
      };
      const facades = { ...deps.facades, request: { ...request, withdraw } };
      return { ...real, resolver, draft: createDraftDialog({ ...deps, facades }) };
    },
  });
  holder.h = h;
  callsOfThisTest.push(h);
  await sendRemoval(h);
  await offerWithdrawal(h);
  await hearToTheEnd(h);
  return { h, resolver, mode: 'staffed' };
}

/* ------------------------------------------------------------------------------------------ *
 * Words
 * ------------------------------------------------------------------------------------------ */

/** The refusal for a request that moved on: the sentence always said. */
const STATUS_CHANGED_REFUSED = 'The status of your request changed, so it was not withdrawn.';

/** The refusal for a withdrawal that failed with no reason: the sentence always said. */
const NOT_WITHDRAWN_REFUSED = 'Your request was not withdrawn.';

/** The line that the status changed, so the request was not withdrawn, whole. */
const STATUS_CHANGED_WHOLE = `${STATUS_CHANGED_ENDED} ${STATUS_KEY_SENTENCE}`;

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

/** The status of the latest request, then the offer to withdraw it. */
function statusThenOffer(h: ConversationHarness): string[] {
  return [statusOf(h, h.fakes.request.latest()), withdrawOffer(lineOf(h, COFFEE).item)];
}

/** What the fake request book answered to each withdrawal asked of it, oldest first. */
function withdrawals(h: ConversationHarness): string[] {
  return h.fakes.calls.flatMap((call) =>
    call.method === 'request.withdraw' ? [call.result.ok ? 'withdrawn' : call.result.error] : [],
  );
}

/** The steps the draft dialog logged as failed, oldest first. */
function draftStepsFailed(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter((record) => record.event === 'draftDialogFailed')
    .map((record) => record.step);
}

/** 6 in a context of the keypad menu: a key with no action, which gets the prompt for it. */
async function sixHasNoAction(h: ConversationHarness, context: KeypadContext): Promise<void> {
  expect(await pressKey(h, '6'), '6 in the keypad menu').toEqual([noActionIn(context, 'staffed')]);
}

/* ------------------------------------------------------------------------------------------ *
 * The refusals
 * ------------------------------------------------------------------------------------------ */

interface Refusal {
  /** As the test names say it. */
  readonly what: string;
  /** The features each test of this refusal checks, besides F05. */
  readonly f: readonly string[];
  /** The refusal, whole, as the call says it today. */
  readonly whole: string;
  /** The refusal without "Press 6 for its status.". */
  readonly alone: string;
  readonly answer: WithdrawAnswer;
  /** Fails unless the withdrawal the 1 asked for was refused as this refusal says. */
  refused(h: ConversationHarness): void;
}

const REFUSALS: readonly Refusal[] = [
  {
    what: 'whose withdrawal the request book refuses, as the request moved on while it was on its way',
    f: [],
    whole: withdrawRefusalText('staleVersion'),
    alone: STATUS_CHANGED_REFUSED,
    answer: 'versionMovedOn',
    refused: (h) => {
      expect(withdrawals(h), 'what the request book answered').toEqual(['staleVersion']);
    },
  },
  {
    what: 'whose withdrawal fails with no reason',
    f: ['F08'],
    whole: withdrawRefusalText(null),
    alone: NOT_WITHDRAWN_REFUSED,
    answer: 'failed',
    refused: (h) => {
      expect(withdrawals(h), 'what the request book answered').toEqual([]);
      expect(draftStepsFailed(h), 'the steps logged as failed').toEqual(['withdraw']);
    },
  },
];

/** The IDs of a test of `refusal` that also checks the T items `t` and the features `f`. */
function ids(refusal: Refusal, t: readonly string[], f: readonly string[]): string {
  const features = [...new Set([...refusal.f, ...f, 'F05'])].sort();
  return [...t, ...features].map((id) => `[${id}]`).join('');
}

/**
 * 1, then the cashier declines the request and a spoken change opens a readback, before anything
 * is sent: the decline, the refusal without "Press 6 for its status.", then the readback.
 */
async function refusedThenReadback(c: Call, refusal: Refusal): Promise<void> {
  c.h.press('1');
  const declined = decline(c.h);
  await says(c, coffeeRemoval(c.h), 'Remove the coffee.');
  const said = await heard(c.h);
  refusal.refused(c.h);
  expect(said, 'the lines sent').toEqual([
    statusOf(c.h, declined),
    refusal.alone,
    readbackNow(c.h),
  ]);
  expect(c.h.callSession.gate.pending()?.subject.kind, 'what waits for a key').toBe('draft');
}

/**
 * 1, the answer to the withdrawal arrives, then the hash key before the refusal is sent: the
 * refusal without "Press 6 for its status.", then the item line.
 */
async function refusedThenMenu(c: Call, refusal: Refusal): Promise<void> {
  c.h.press('1');
  await answerArrives();
  expect(c.h.fresh(), 'what is sent before the hash key').toEqual([]);
  c.h.press('#');
  const said = await heard(c.h);
  refusal.refused(c.h);
  expect(said, 'the lines sent').toEqual([refusal.alone, opened(c.h)]);
  expect(c.h.inputMode(), 'the input mode').toBe('menu');
}

it("[F05][F08] the refusals of a withdrawal are today's sentences: the sentence always said, then the sentence that names 6", () => {
  expect(withdrawRefusalText('staleVersion'), 'the request moved on').toBe(
    `${STATUS_CHANGED_REFUSED} ${STATUS_KEY_SENTENCE}`,
  );
  expect(withdrawRefusalText('notAllowed'), 'the request is past withdrawing').toBe(
    `${STATUS_CHANGED_REFUSED} ${STATUS_KEY_SENTENCE}`,
  );
  expect(withdrawRefusalText(null), 'the withdrawal failed').toBe(
    `${NOT_WITHDRAWN_REFUSED} ${STATUS_KEY_SENTENCE}`,
  );
});

for (const refusal of REFUSALS) {
  it(`${ids(refusal, [], [])} staffed call, the offer to withdraw armed: 1, ${refusal.what}: the refusal whole, as the end of the offer is the 1's own move; the request stays open; 6 then gives the status`, async () => {
    const { h } = await offerArmed(refusal.answer);
    h.press('1');
    const said = await heard(h);
    refusal.refused(h);
    expect(said, 'the lines sent').toEqual([refusal.whole]);
    expect(h.fakes.request.open()?.status, 'the request').toBe('QUEUED');
    expect(h.callSession.gate.pending(), 'what waits for a key').toBeNull();
    expect(await pressKey(h, '6'), '6 in the linked call').toEqual(statusThenOffer(h));
  });

  it(`${ids(refusal, [], ['F04'])} staffed call, the offer to withdraw armed: 1, ${refusal.what}, and the hash key at once: the hash key opens the keypad menu before the answer arrives, so the refusal, said after the item line, is said without "Press 6 for its status."; 6 in the item list has no action`, async () => {
    const { h } = await offerArmed(refusal.answer);
    h.press('1#');
    const said = await heard(h);
    refusal.refused(h);
    expect(said, 'the lines sent').toEqual([opened(h), refusal.alone]);
    await sixHasNoAction(h, 'guidedItems');
  });

  it(`${ids(refusal, [], ['F04'])} staffed call, the offer to withdraw armed: 1, ${refusal.what}; the answer arrives, then the hash key before the refusal is sent: the refusal without "Press 6 for its status.", then the item line; 6 in the item list has no action`, async () => {
    const c = await offerArmed(refusal.answer);
    await refusedThenMenu(c, refusal);
    await sixHasNoAction(c.h, 'guidedItems');
  });

  it(`${ids(refusal, [], ['F04'])} staffed call, the offer to withdraw armed: 1, ${refusal.what}, the hash key and 0 at once: the call left the linked call and came back before the refusal was sent, so it is said without "Press 6 for its status.", after the line that the menu was left; 6 then gives the status`, async () => {
    const { h } = await offerArmed(refusal.answer);
    h.press('1#0');
    const said = await heard(h);
    refusal.refused(h);
    expect(said, 'the lines sent').toEqual([MENU_LEFT, refusal.alone]);
    expect(await pressKey(h, '6'), '6 in the linked call').toEqual(statusThenOffer(h));
  });

  it(`${ids(refusal, [], [])} staffed call, the offer to withdraw armed: 1, ${refusal.what}; then the cashier declines the request and a spoken change opens a readback before anything is sent: the decline, the refusal without "Press 6 for its status.", then the readback; 6 while it is read is taken by the confirmation`, async () => {
    const c = await offerArmed(refusal.answer);
    await refusedThenReadback(c, refusal);
    expect(await keyAndItsLine(c.h, '6'), '6 while the readback is read').toEqual([
      keyResultText('early', 'draft'),
    ]);
  });

  for (const repeat of REPEATS) {
    const t = repeat === BY_SEVEN ? ['T12'] : [];
    /**
     * The refusal said again, whole: what asks for it again decides how its last sentence is said,
     * with the key for 7 and in words for a repeat asked for in speech.
     */
    const wholeAgain = repeat === BY_SEVEN ? refusal.whole : statusSentence(refusal.whole, 'words');

    const spokenAgain = `staffed call, the offer to withdraw armed: 1, ${refusal.what}; the cashier declines the request and a spoken change opens a readback before anything is sent, so the refusal is said without "Press 6 for its status."; the new request is sent`;
    const menuAgain = `staffed call, the offer to withdraw armed: 1, ${refusal.what}; the answer arrives, then the hash key, so the refusal is said without "Press 6 for its status."; the cashier declines the request, and a removal is sent from the keypad menu`;

    /** The call up to the status of the request sent after the refusal, by a spoken change. */
    const sentBySpeech = async (): Promise<Call> => {
      const c = await offerArmed(refusal.answer);
      await refusedThenReadback(c, refusal);
      await sendHeard(c.h);
      return c;
    };

    /** The call up to the status of the request sent after the refusal, from the keypad menu. */
    const sentByMenu = async (): Promise<Call> => {
      const c = await offerArmed(refusal.answer);
      await refusedThenMenu(c, refusal);
      const declined = decline(c.h);
      expect(await heard(c.h), 'the decline').toEqual([statusOf(c.h, declined)]);
      expect(await pressKey(c.h, '1'), 'instant coffee is chosen').toEqual([
        actionLine(lineOf(c.h, COFFEE).item),
      ]);
      isReadback(c.h, await pressKey(c.h, '2'));
      await sendHeard(c.h);
      return c;
    };

    it(`${ids(refusal, t, [])} ${spokenAgain}, and its status is said last: ${repeat.by} says that status again, not the refusal; 6 then gives the status and the offer to withdraw`, async () => {
      const c = await sentBySpeech();
      expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([statusNow(c.h)]);
      expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
    });

    it(`${ids(refusal, t, [])} ${spokenAgain}, and the cashier's Ready refused as it is open: ${repeat.by} says the status of the new request, not the refusal, whose request is closed; 6 then gives the status`, async () => {
      const c = await sentBySpeech();
      await readyRefused(c.h);
      expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([statusNow(c.h)]);
      expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
    });

    it(`${ids(refusal, t, [])} ${menuAgain}, and its status is said last: ${repeat.by} says that status again, not the refusal and not the menu's line; 6 then gives the status and the offer to withdraw`, async () => {
      const c = await sentByMenu();
      expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([statusNow(c.h)]);
      expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
    });

    it(`${ids(refusal, t, [])} ${menuAgain}, and the cashier's Ready refused as it is open: ${repeat.by} says the status of the new request in place of the menu's line, not the refusal, whose request is closed; 6 then gives the status`, async () => {
      const c = await sentByMenu();
      await readyRefused(c.h);
      expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([statusNow(c.h)]);
      expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
    });

    it(`${ids(refusal, t, ['F04'])} staffed call, the offer to withdraw armed: 1, ${refusal.what}; the answer arrives, then the hash key, so the refusal is said without "Press 6 for its status."; 0 leaves the menu: ${repeat.by} says the refusal again in place of the menu's lines, whole, as the call is in the linked call and that request is still open; 6 then gives the status`, async () => {
      const c = await offerArmed(refusal.answer);
      await refusedThenMenu(c, refusal);
      expect(await pressKey(c.h, '0'), '0 leaves the menu').toEqual([MENU_LEFT]);
      expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([wholeAgain]);
      expect(await pressKey(c.h, '6'), '6 in the linked call').toEqual(statusThenOffer(c.h));
    });
  }
}

/* ------------------------------------------------------------------------------------------ *
 * A version that moved on before the 1
 * ------------------------------------------------------------------------------------------ */

it("[T06][F05] staffed call, the offer to withdraw armed: the request's version moves on with no word to the call, then 1: the consent gate finds the request no longer as offered and ends the offer, nothing is asked of the request book, and the line that the status changed, so it was not withdrawn, is said whole, as the end of the offer is the 1's own move; 6 then gives the status", async () => {
  const { h } = await offerArmed('asked');
  versionMovesOn(h);
  h.press('1');
  const said = await heard(h);
  expect(withdrawals(h), 'withdrawals asked of the request book').toEqual([]);
  expect(said, 'the lines sent').toEqual([STATUS_CHANGED_WHOLE]);
  expect(h.fakes.request.open()?.status, 'the request').toBe('QUEUED');
  expect(h.callSession.gate.pending(), 'what waits for a key').toBeNull();
  expect(await pressKey(h, '6'), '6 in the linked call').toEqual(statusThenOffer(h));
});

it('[T06][F04][F05] staffed call, the offer to withdraw armed: the request\'s version moves on with no word to the call, then 1 and the hash key at once: the 1 ends the offer, and the hash key opens the keypad menu before its line is sent, so the line that the status changed, so it was not withdrawn, is said without "Press 6 for its status.", then the item line; 6 in the item list has no action', async () => {
  const { h } = await offerArmed('asked');
  versionMovesOn(h);
  h.press('1#');
  const said = await heard(h);
  expect(withdrawals(h), 'withdrawals asked of the request book').toEqual([]);
  expect(said, 'the lines sent').toEqual([STATUS_CHANGED_ENDED, opened(h)]);
  await sixHasNoAction(h, 'guidedItems');
});
