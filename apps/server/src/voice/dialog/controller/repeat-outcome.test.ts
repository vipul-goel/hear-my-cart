import { CommandIdSchema, type Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { RequestFacade } from '../../../services/facade.js';
import { onRegister } from '../../templates/alerts/index.js';
import { withdrawOffer } from '../../templates/readback/index.js';
import { draftEndedText } from '../draft/spoken.js';
import { MENU_LEFT } from '../guided/index.js';
import type { OutcomeAnnouncement } from '../outcomes/index.js';
import { SPEECH_PAUSED } from '../pause/words.js';
import type { CallMode, DialogDeps, Resolution } from '../types.js';
import { conversationParts, createConversationFlow } from './index.js';
import {
  AFTER_MS,
  BREAD,
  COFFEE,
  RICE,
  hearToTheEnd,
  itemLineOf,
  lineOf,
  offerWithdrawal,
  openMenu,
  pressKey,
  pressKeys,
  saidWithin,
  sayWords,
  wordsResolver,
} from './key-lines-support.js';
import {
  REVIEW_KEY_SENTENCE,
  SOLO_RECEIVED_ALONE,
  STATUS_QUESTION,
  coffeeRemoval,
  openNow,
  says,
} from './key-sentence-support.js';
import {
  BY_SEVEN,
  MODES,
  REMOVAL,
  REPEATS,
  TOTAL,
  afterClosed,
  allHeardOut,
  askAgainAtOnce,
  breadAlert,
  cashierDeclines,
  failingMenu,
  firstLine,
  isReadback,
  lastLinesHeard,
  outcomeCutAndKept,
  queueLosing,
  readyRefused,
  repeatAlertsOn,
  riceRemoval,
  sendFromMenu,
  sendHeard,
  statusNow,
  totalNow,
  type Call,
  type Fault,
  type QueueFault,
  type RepeatAsked,
} from './menu-repeat-support.js';
import type { NoticeListener } from './notice-listeners.js';
import {
  QUIET_MS,
  conversationHarness,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * What 7 and a repeat asked for in speech say after the outcome of a request (docs/FEATURES.md, F03,
 * F06, F08 and section 7.4).
 *
 * - An outcome of a request is a line said for its new status, for a receipt still awaited after
 *   five seconds, or for an approval the register has not confirmed after two. While one is the
 *   last thing the call said, 7 and a spoken repeat say that request's status as it stands then:
 *   the line key 6 gives (in a solo demo the receipt also names 9, which 6 leaves out), without 6's
 *   offer to withdraw and with no other words. So after the notice
 *   that a receipt is awaited they say "Sending your request.", the request's status.
 * - Once said, the status is the last answer: the next repeat says it again, worded as the request
 *   stands then.
 * - An answer, the refusal of a change, an alert, a safety line, a refused Ready, a review total or
 *   an earlier review total withdrawn, said after the outcome, makes a repeat say the last answer,
 *   as on a call with no request, unless that answer said that nothing was sent and a request was
 *   sent after it (repeat-after-send.test.ts). An alert that is queued and not yet said changes
 *   nothing, and neither does a line of the keypad menu once the menu has closed.
 * - When the bill makes false what the call may still be saying, the call corrects it by itself a
 *   moment later, with a line like an alert. It is checked where it comes; a test in which it would
 *   come between the line said last and the repeat has the caller hear everything out before the
 *   bill changes (`allHeardOut`), and then nothing is corrected.
 * - While the request cannot be read, a repeat says the last answer too. When it can be read as the
 *   repeat comes and not as its line is sent, nothing is said. The call never says then that no
 *   request was sent.
 * - An outcome the caller cut into is kept and said first by the same repeat; the status does not
 *   follow it in the same words, nor the receipt of a solo demo said without its sentence that names
 *   9. A kept outcome that no longer holds is not said.
 * - While an answer queued before the repeat is still waiting, the repeat gets no line of its own.
 * - 6, or the status asked for in speech, that comes before the status is sent gives it once.
 * - "Press 9 to have them review it." is left out once the call has moved out of the place it was
 *   queued in. 6 never says it in its own line, as its offer to withdraw follows.
 * - The status said again makes no offer, opens no confirmation and takes no step of a request.
 *
 * The last part covers the review total announced while the keypad menu is open: an answer from
 * outside the menu, said there without "Press 7 to hear it again.", which a repeat says whole once
 * the menu has closed without a line of its own, or with the line that the menu was left, which a
 * repeat passes over.
 *
 * Each call is on the sample basket (two packets of instant coffee; rice, bread and tea, one each),
 * with a test resolver for speech and no model. The request is the removal of instant coffee, or a
 * review of the discount on rice, sent by a spoken change unless the test says the keypad menu.
 * Every line sent is checked, in order; the words of a status are written out, then checked against
 * the status template and against what 6 says first.
 */

const ID = '[T12][F08]';

const SENDING = 'Sending your request.';
const ON_SCREEN = 'Your request is on the cashier’s screen.';
const SOLO_RECEIVED = `${SOLO_RECEIVED_ALONE} ${REVIEW_KEY_SENTENCE}`;
const RECEIPT_AWAITED =
  'The register has not yet confirmed that your request is on the cashier’s screen.';
const DISCUSS = 'The cashier would like to check the item with you.';
const APPROVED_WAITING = 'Approved. I’m waiting for the register.';
const UNCERTAIN = 'I can’t confirm the change yet. Please check with the cashier.';
const COFFEE_GONE =
  'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.';
const COFFEE_AGAIN =
  'Instant coffee was removed and added again. One packet is on the register. Your current total is nine hundred rupees.';
const COFFEE_AGAIN_TWO =
  'Instant coffee was removed and added again. Two packets are on the register. Your current total is one thousand one hundred forty rupees.';
const DECLINED =
  'The cashier declined your request for instant coffee. Two packets are on the register.';
const REVIEWED = 'The cashier reviewed the rice offer. No discount was added.';
const STALE =
  'Your request for instant coffee was closed, because the item changed on the bill. You can make a new request.';
const EXPIRED =
  'Your request for instant coffee expired before the cashier acted on it. You can make a new request.';
const FAILED = 'The register rejected the change to instant coffee. You can make a new request.';
const WITHDRAWN = 'You withdrew your request for instant coffee. Two packets are on the register.';

/** The review total of the sample basket, with and without its sentence that names 7. */
const READY_1140_ALONE =
  'Your basket is marked ready for checkout. Your current total is one thousand one hundred forty rupees.';
const READY_1140 = `${READY_1140_ALONE} Press 7 to hear it again.`;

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

/** A spoken change, read back, heard to the end and sent by 1; its status said and heard. */
async function sendSpoken(c: HarnessCall, change: Resolution): Promise<void> {
  c.resolver.next = change;
  isReadback(c.h, await sayWords(c.h, 'Please change my bill.'));
  await sendHeard(c.h);
}

/**
 * A linked call whose last answer is the total, said for 3, and whose request was sent by a spoken
 * change: its status, "Sending your request.", was the last thing said.
 */
async function sentCall(
  mode: CallMode,
  asked: (h: ConversationHarness) => Resolution = coffeeRemoval,
): Promise<HarnessCall> {
  const c = await linkedCall(mode);
  await TOTAL.give(c);
  await sendSpoken(c, asked(c.h));
  return c;
}

/** The discount review of rice, as the resolver hands it back. */
function riceDiscountReview(h: ConversationHarness): Resolution {
  return {
    kind: 'change',
    change: { lineId: lineOf(h, RICE).lineId, proposal: { kind: 'discountReview' } },
  };
}

/* ------------------------------------------------------------------------------------------ *
 * What happens to the request
 * ------------------------------------------------------------------------------------------ */

function announce(h: ConversationHarness, announcement: OutcomeAnnouncement): void {
  h.fakes.pairing.deliver({ kind: 'announcement', announcement });
}

/** What a request takes on when the cashier approves it. */
function approval(h: ConversationHarness, request: Request): Partial<Request> {
  const now = h.scheduler.now();
  return {
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
  };
}

/** The cashier approves the open request, which alone is not said. The request now. */
function approveUnsaid(h: ConversationHarness): Request {
  const request = openNow(h);
  return h.fakes.requests.update(request.requestId, {
    status: 'APPROVED_PENDING',
    ...approval(h, request),
  });
}

/** The register takes the coffee off the bill as the request asked, and the request is verified. */
function verifyOnTheWrite(h: ConversationHarness): void {
  const request = approveUnsaid(h);
  h.fakes.register.setQuantity(COFFEE, 0);
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill to be readable');
  const removed = view.removed.find((line) => line.lineId === request.lineId);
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
}

/**
 * Lines sent within `ms`, which must be `words`, then `after`, heard to the end. `after` is given for
 * a request that closed (`afterClosed`).
 */
async function outcomeSaid(
  h: ConversationHarness,
  words: string,
  ms = 0,
  after: readonly string[] = [],
): Promise<void> {
  expect(await saidWithin(h, ms), 'the outcome').toEqual([words, ...after]);
  lastLinesHeard(h, 1 + after.length);
}

/** An outcome said last on a call whose last answer is the total. */
interface Outcome {
  /** As the test names say it, with the status the request then has. */
  readonly name: string;
  readonly modes: readonly CallMode[];
  /** What the request asks for. Default: the removal of instant coffee. */
  readonly asked?: (h: ConversationHarness) => Resolution;
  /** From the request sent, its status heard, to the outcome said and heard. */
  reach(c: HarnessCall): Promise<void>;
  /** The request's status then, word for word. */
  status(mode: CallMode): string;
  /** Whether 6 then offers to withdraw the request. */
  readonly offered: boolean;
  /**
   * The corrected total, which the call says by itself a moment after the outcome when the bill
   * changed while the total may still have been being said, and the outcome did not tell the new one.
   * Default: nothing.
   */
  readonly corrected?: readonly string[];
}

/** An outcome that a change of the request alone brings about. */
function changed(
  name: string,
  changes: Partial<Request>,
  words: string,
  offered: boolean,
): Outcome {
  return {
    name,
    modes: ['staffed'],
    reach: async ({ h }) => {
      h.fakes.requests.update(openNow(h).requestId, changes);
      await outcomeSaid(h, words);
    },
    status: () => words,
    offered,
  };
}

const OUTCOMES: readonly Outcome[] = [
  {
    name: 'requestStatus, the request sent',
    modes: MODES,
    reach: () => Promise.resolve(),
    status: () => SENDING,
    offered: true,
  },
  {
    name: 'requestStatus, the request received',
    modes: MODES,
    reach: async ({ h, mode }) => {
      h.fakes.requests.update(openNow(h).requestId, { status: 'DELIVERED' });
      await outcomeSaid(h, mode === 'solo' ? SOLO_RECEIVED : ON_SCREEN);
    },
    status: (mode) => (mode === 'solo' ? SOLO_RECEIVED : ON_SCREEN),
    offered: true,
  },
  changed('requestStatus, the request under discussion', { status: 'DISCUSS' }, DISCUSS, true),
  {
    name: 'receiptOutstanding, the request sent and its receipt awaited',
    modes: ['staffed'],
    reach: async ({ h }) => {
      announce(h, { kind: 'receiptOutstanding', requestId: openNow(h).requestId });
      await outcomeSaid(h, RECEIPT_AWAITED);
    },
    // The status 6 gives, not the notice: the request is still being sent.
    status: () => SENDING,
    offered: true,
  },
  {
    name: 'approvedWaiting, the request approved and waiting for the register',
    modes: MODES,
    reach: async ({ h }) => {
      const { requestId } = approveUnsaid(h);
      expect(await saidWithin(h, 0), 'what is said for the approval alone').toEqual([]);
      announce(h, { kind: 'approvedWaiting', requestId });
      await outcomeSaid(h, APPROVED_WAITING);
    },
    status: () => APPROVED_WAITING,
    offered: false,
  },
  {
    name: 'requestStatus, the request uncertain',
    modes: ['staffed'],
    reach: async ({ h }) => {
      const { requestId } = approveUnsaid(h);
      h.fakes.requests.update(requestId, { status: 'UNCERTAIN' });
      await outcomeSaid(h, UNCERTAIN);
    },
    status: () => UNCERTAIN,
    offered: false,
  },
  {
    name: 'requestStatus, the request verified',
    modes: MODES,
    reach: async ({ h, mode }) => {
      verifyOnTheWrite(h);
      await outcomeSaid(h, COFFEE_GONE, WRITE_HOLD_MS, afterClosed(mode));
    },
    status: () => COFFEE_GONE,
    offered: false,
  },
  changed(
    'requestStatus, the request declined',
    { status: 'DECLINED', decision: 'declined' },
    DECLINED,
    false,
  ),
  {
    name: 'requestStatus, the request reviewed with no change',
    modes: MODES,
    asked: riceDiscountReview,
    reach: async ({ h, mode }) => {
      h.fakes.requests.update(openNow(h).requestId, { status: 'REVIEWED_NO_CHANGE' });
      await outcomeSaid(h, REVIEWED, 0, afterClosed(mode));
    },
    status: () => REVIEWED,
    offered: false,
  },
  {
    name: 'requestStatus, the request closed as the item changed on the bill',
    modes: ['staffed'],
    reach: async ({ h }) => {
      h.fakes.register.setQuantity(COFFEE, 1);
      h.fakes.requests.update(openNow(h).requestId, { status: 'STALE' });
      await outcomeSaid(h, STALE, WRITE_HOLD_MS);
    },
    status: () => STALE,
    offered: false,
    corrected: ['Your current total is nine hundred rupees.'],
  },
  changed(
    'requestStatus, the request expired',
    { status: 'EXPIRED', expiredReason: 'timeout' },
    EXPIRED,
    false,
  ),
  changed(
    'requestStatus, the request failed at the register',
    { status: 'FAILED', failedReason: 'registerRejected' },
    FAILED,
    false,
  ),
  {
    name: 'requestStatus, the request withdrawn by the caller',
    modes: MODES,
    reach: async ({ h, mode }) => {
      await offerWithdrawal(h);
      await hearToTheEnd(h);
      h.press('1');
      await outcomeSaid(h, WITHDRAWN, 0, afterClosed(mode));
    },
    status: () => WITHDRAWN,
    offered: false,
  },
];

const [, RECEIVED] = OUTCOMES;

/** As the test names say it: the correction that follows the outcome and the repeat, if any. */
const correctedAfter = ({ corrected }: Outcome): string =>
  corrected === undefined ? '' : ', and the corrected total follows by itself';

/* ------------------------------------------------------------------------------------------ *
 * A repeat, and what it must not do
 * ------------------------------------------------------------------------------------------ */

/**
 * The repeat says `words` and nothing more; the call then says `follows` by itself, nothing unless
 * the test says so. The repeat opens no confirmation and asks the facades nothing: nothing is
 * drafted, sent or withdrawn, and no step of a solo demo is taken.
 */
async function repeatSays(
  c: HarnessCall,
  repeat: RepeatAsked,
  words: readonly string[],
  follows: readonly string[] = [],
): Promise<void> {
  const made = c.h.fakes.calls.length;
  const traced = c.h.trace.length;
  expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual(words);
  expect(await saidWithin(c.h, AFTER_MS), `what is said after ${repeat.by}`).toEqual(follows);
  expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
  expect(c.h.fakes.calls.slice(made), 'what the facades were asked').toEqual([]);
  expect(
    c.h.trace.slice(traced).filter((entry) => entry.startsWith('facade ')),
    'the request and solo steps taken',
  ).toEqual([]);
}

/** Asks for the repeat, which is acted on; no timer runs, so nothing queued for it has been sent. */
async function askAtOnce(c: HarnessCall, repeat: RepeatAsked): Promise<void> {
  if (repeat === BY_SEVEN) c.h.press('7');
  else await askAgainAtOnce(c);
}

/** Why End was refused while the request is open, said and heard to the end, on a ready basket. */
async function endRefused(h: ConversationHarness): Promise<void> {
  announce(h, { kind: 'closeBlocked', requestId: openNow(h).requestId, action: 'end' });
  await outcomeSaid(
    h,
    'The checkout cannot be finished yet, because your request for instant coffee is still open. Press 6 for its status.',
  );
}

/* ------------------------------------------------------------------------------------------ *
 * Each outcome, as the last thing said
 * ------------------------------------------------------------------------------------------ */

/** What a repeat says, as the test names say it, for every status but the receipt in a solo demo. */
const THE_STATUS = 'the status that 6 gives, word for word';

describe(`${ID} a repeat after a request's outcome says the request's status`, () => {
  for (const outcome of OUTCOMES) {
    for (const mode of outcome.modes) {
      // 6 gives the receipt in a solo demo without its sentence that names 9, which a repeat says.
      const receipt = outcome.status(mode) === SOLO_RECEIVED;
      const asSix = receipt ? 'the receipt whole, which 6 gives without naming 9' : THE_STATUS;
      for (const repeat of REPEATS) {
        it(`${ID} ${mode} call, ${outcome.name}, as the last thing said: ${repeat.by} says ${asSix}, with no offer to withdraw, and not the total, the last answer${correctedAfter(outcome)}; a second one says it again`, async () => {
          const c = await sentCall(mode, outcome.asked);
          await outcome.reach(c);
          const status = outcome.status(mode);
          expect(statusNow(c.h), 'the status of the request').toBe(status);
          await repeatSays(c, repeat, [status], outcome.corrected);
          await repeatSays(c, repeat, [status]);

          const bySix = receipt ? SOLO_RECEIVED_ALONE : status;
          expect(await pressKey(c.h, '6'), 'what 6 says').toEqual(
            outcome.offered ? [bySix, withdrawOffer(lineOf(c.h, COFFEE).item)] : [bySix],
          );
        });
      }
    }
  }
});

for (const mode of MODES) {
  for (const repeat of REPEATS) {
    it(`${ID} ${mode} call, a removal sent from the keypad menu, then received: after each of the two outcomes ${repeat.by} says the status as it stands, not the total and not a line of the menu`, async () => {
      const c = await linkedCall(mode);
      await TOTAL.give(c);
      await sendFromMenu(c, REMOVAL);
      await repeatSays(c, repeat, [SENDING]);
      const received = mode === 'solo' ? SOLO_RECEIVED : ON_SCREEN;
      c.h.fakes.requests.update(openNow(c.h).requestId, { status: 'DELIVERED' });
      await outcomeSaid(c.h, received);
      await repeatSays(c, repeat, [received]);
    });
  }
}

it(`${ID} staffed call, a request received, then 7 for its status: 1 pressed after it withdraws nothing, as nothing was offered`, async () => {
  const c = await sentCall('staffed');
  c.h.fakes.requests.update(openNow(c.h).requestId, { status: 'DELIVERED' });
  await outcomeSaid(c.h, ON_SCREEN);
  await repeatSays(c, BY_SEVEN, [ON_SCREEN]);
  c.h.tracker.finish();
  const made = c.h.fakes.calls.length;
  c.h.press('1');
  await saidWithin(c.h, AFTER_MS);
  expect(c.h.fakes.calls.slice(made), 'what the facades were asked').toEqual([]);
  expect(openNow(c.h).status, 'the request').toBe('DELIVERED');
});

/* ------------------------------------------------------------------------------------------ *
 * The request or the bill moved on with no line
 * ------------------------------------------------------------------------------------------ */

for (const repeat of REPEATS) {
  it(`${ID} staffed call, a request received, then approved, which is not said: ${repeat.by} says that it is approved and waiting, not that it is on the cashier's screen`, async () => {
    const c = await sentCall('staffed');
    await RECEIVED?.reach(c);
    approveUnsaid(c.h);
    expect(await saidWithin(c.h, 0), 'what is said for the approval').toEqual([]);
    await repeatSays(c, repeat, [APPROVED_WAITING]);
  });

  it(`${ID} staffed call, a request received, ${repeat.by}, then the request approved, which is not said: a second one says that it is approved and waiting, as the status is now the last answer and is worded as the request stands`, async () => {
    const c = await sentCall('staffed');
    await RECEIVED?.reach(c);
    await repeatSays(c, repeat, [ON_SCREEN]);
    approveUnsaid(c.h);
    expect(await saidWithin(c.h, 0), 'what is said for the approval').toEqual([]);
    await repeatSays(c, repeat, [APPROVED_WAITING]);
  });

  it(`${ID} staffed call, a request verified, which is heard out, then rice changed on the bill: ${repeat.by} says the verified status with the total as it is now`, async () => {
    const c = await sentCall('staffed');
    verifyOnTheWrite(c.h);
    await outcomeSaid(c.h, COFFEE_GONE, WRITE_HOLD_MS);
    // Heard out, its total is not corrected as rice changes, so the outcome stays said last.
    await allHeardOut(c.h);
    c.h.fakes.register.setQuantity(RICE, 2);
    expect(await saidWithin(c.h, AFTER_MS), 'what is said for the rice').toEqual([]);
    const status = statusNow(c.h);
    expect(status, 'the status once the total moved').not.toBe(COFFEE_GONE);
    expect(status, 'the status once the total moved').toBe(
      `Instant coffee is no longer on your bill. ${totalNow(c.h)}`,
    );
    await repeatSays(c, repeat, [status]);
  });
}

/**
 * A call whose removal of instant coffee was verified and said, and the coffee then scanned again.
 * The caller hears the outcome out before the scan, so what it told is not corrected, and it stays
 * the line said last.
 */
async function coffeeScannedAgain(mode: CallMode): Promise<HarnessCall> {
  const c = await sentCall(mode);
  const { lineId } = openNow(c.h);
  verifyOnTheWrite(c.h);
  await outcomeSaid(c.h, COFFEE_GONE, WRITE_HOLD_MS, afterClosed(mode));
  await allHeardOut(c.h);
  expect(c.h.fakes.register.scan(COFFEE).lineId, 'the new line').not.toBe(lineId);
  expect(await saidWithin(c.h, AFTER_MS), 'what is said for the scan').toEqual([]);
  return c;
}

for (const mode of MODES) {
  for (const repeat of REPEATS) {
    it(`[T09]${ID} ${mode} call, a removal of instant coffee verified, which is heard out, then instant coffee scanned again: ${repeat.by} says that it was removed and added again, with its quantity and the total, and not that it is gone; scanned once more while that may still be being said, so that the call corrects it, a second one gives the quantity as it is then, and 6 says the same`, async () => {
      const c = await coffeeScannedAgain(mode);
      await repeatSays(c, repeat, [COFFEE_AGAIN]);
      c.h.fakes.register.scan(COFFEE);
      // The call may still have been saying the status as the scan made it false: it is corrected.
      expect(await saidWithin(c.h, AFTER_MS), 'what is said for the second scan').toEqual([
        COFFEE_AGAIN_TWO,
      ]);
      await repeatSays(c, repeat, [COFFEE_AGAIN_TWO]);
      expect(await pressKey(c.h, '6'), 'what 6 says').toEqual([COFFEE_AGAIN_TWO]);
    });
  }

  it(`[T09][F07] ${mode} call, a removal of instant coffee verified, which is heard out, then instant coffee scanned again: 6 says that it was removed and added again, with its quantity and the total, offers nothing and sends nothing`, async () => {
    const c = await coffeeScannedAgain(mode);
    const made = c.h.fakes.calls.length;
    expect(await pressKey(c.h, '6'), 'what 6 says').toEqual([COFFEE_AGAIN]);
    expect(await saidWithin(c.h, AFTER_MS), 'what is said after it').toEqual([]);
    expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
    expect(c.h.fakes.calls.slice(made), 'what the facades were asked').toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * An outcome cut into and kept
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  for (const repeat of REPEATS) {
    it(`${ID} ${mode} call, the receipt cut into and kept as the last thing said: ${repeat.by} says it once, not again as the status, and not the total; a second one says the status`, async () => {
      const c = await sentCall(mode);
      const outcome = await outcomeCutAndKept(c.h);
      expect(outcome, 'the receipt').toBe(mode === 'solo' ? SOLO_RECEIVED : ON_SCREEN);
      await repeatSays(c, repeat, [outcome]);
      await repeatSays(c, repeat, [outcome]);
    });
  }
}

for (const repeat of REPEATS) {
  it(`${ID} staffed call, the receipt cut into and kept, then the request approved, which is not said: ${repeat.by} says only that it is approved and waiting, not the receipt`, async () => {
    const c = await sentCall('staffed');
    await outcomeCutAndKept(c.h);
    approveUnsaid(c.h);
    expect(await saidWithin(c.h, 0), 'what is said for the approval').toEqual([]);
    await repeatSays(c, repeat, [APPROVED_WAITING]);
  });

  it(`${ID} solo call, the receipt cut into and kept, then the request approved, which is not said: ${repeat.by} says the receipt's fact, which stays true, without its sentence that names 9, then that it is approved and waiting; a second one says only the status`, async () => {
    const c = await sentCall('solo');
    await outcomeCutAndKept(c.h);
    approveUnsaid(c.h);
    expect(await saidWithin(c.h, 0), 'what is said for the approval').toEqual([]);
    await repeatSays(c, repeat, [SOLO_RECEIVED_ALONE, APPROVED_WAITING]);
    await repeatSays(c, repeat, [APPROVED_WAITING]);
  });

  it(`${ID} staffed call, the receipt cut into and kept, then the request declined, which is said: ${repeat.by} says only the decline, not the receipt`, async () => {
    const c = await sentCall('staffed');
    await outcomeCutAndKept(c.h);
    await cashierDeclines(c.h);
    await repeatSays(c, repeat, [DECLINED]);
  });

  it(`${ID} staffed call, the notice that the receipt is awaited cut into and kept: ${repeat.by} says the notice again, then the status, whose words are other ones`, async () => {
    const c = await sentCall('staffed');
    announce(c.h, { kind: 'receiptOutstanding', requestId: openNow(c.h).requestId });
    expect(await saidWithin(c.h, 0), 'the notice').toEqual([RECEIPT_AWAITED]);
    c.h.interrupt();
    expect(await saidWithin(c.h, 0), 'what is said for the cut').toEqual([]);
    await repeatSays(c, repeat, [RECEIPT_AWAITED, SENDING]);
    await repeatSays(c, repeat, [SENDING]);
  });

  it(`${ID} staffed call, the receipt cut into and kept, then the total asked for with 3: ${repeat.by} says the receipt, then the total, the last answer, as an answer came after the outcome`, async () => {
    const c = await sentCall('staffed');
    const outcome = await outcomeCutAndKept(c.h);
    expect(await pressKey(c.h, '3'), 'the total').toEqual([totalNow(c.h)]);
    c.h.tracker.finish();
    await repeatSays(c, repeat, [outcome, totalNow(c.h)]);
  });

  it(`${ID} staffed call, the decline of a request cut into with a spoken change, so it is kept and the removal of rice is read back; 2 cancels that removal, and at the pause the decline is said again, last: ${repeat.by} says the status once, not the line that the removal was cancelled, the last answer; a second one says the status again`, async () => {
    const c = await sentCall('staffed');
    c.h.fakes.requests.update(openNow(c.h).requestId, { status: 'DECLINED', decision: 'declined' });
    expect(await saidWithin(c.h, 0), 'the decline').toEqual([DECLINED]);
    c.h.interrupt();
    c.resolver.next = riceRemoval(c.h);
    isReadback(c.h, await sayWords(c.h, 'Remove the rice.'));
    const cancelled = draftEndedText('cancelled', lineOf(c.h, RICE).item);
    expect(await pressKey(c.h, '2'), 'what 2 says').toEqual([cancelled]);
    expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
    c.h.tracker.finish();
    expect(await saidWithin(c.h, QUIET_MS), 'what is said at the pause').toEqual([DECLINED]);
    c.h.tracker.finish();
    await repeatSays(c, repeat, [DECLINED]);
    await repeatSays(c, repeat, [DECLINED]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * Another line after the outcome
 * ------------------------------------------------------------------------------------------ */

/** A line said after a request's outcome, after which a repeat is as on a call with no request. */
interface LineAfter {
  /** As the test names say it. */
  readonly name: string;
  /** Before the request is sent, for a line that needs it. */
  before?(c: HarnessCall): Promise<void>;
  /** Brings the line about, checks it and has it heard. */
  say(c: HarnessCall): Promise<void>;
  /** What a repeat then says: the last answer, worded as the bill is then. */
  again(c: HarnessCall): string;
}

const SAFETY_LINE = 'The bill cannot be checked right now.';

/** A staffed call with a listener that says a safety line when the bill can no longer be checked. */
async function callWithSafetyLine(): Promise<HarnessCall> {
  const resolver = wordsResolver();
  const listener: NoticeListener = {
    noticed(notice, session) {
      if (notice.kind !== 'availability' || notice.view.available) return;
      session.speech.say({ priority: 'safety', render: () => SAFETY_LINE });
    },
  };
  const h = await staffedCall({
    parts: (real) => ({ ...real, resolver, noticeListeners: [listener] }),
  });
  return { h, resolver, mode: 'staffed' };
}

const ALREADY_OPEN = 'A request is already open. Press 6 for its status.';

const BREAD_READY_WITHDRAWN =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is one thousand two hundred forty rupees.';

const LINES_AFTER: readonly LineAfter[] = [
  {
    name: 'help, the answer to 0',
    say: async (c) => {
      const said = await pressKey(c.h, '0');
      expect(said, 'help').toHaveLength(1);
      expect(said, 'help').not.toEqual([statusNow(c.h)]);
      c.h.tracker.finish();
    },
    again: (c) => c.h.said().at(-1) ?? '',
  },
  {
    name: 'the total, the answer to 3',
    say: async (c) => {
      await TOTAL.give(c);
      c.h.tracker.finish();
    },
    again: (c) => totalNow(c.h),
  },
  {
    name: 'a repeat alert for bread, scanned once everything before was heard out',
    before: (c) => repeatAlertsOn(c),
    say: async (c) => {
      // Heard out, the total said for 3 is not corrected for the scan, so the alert is said last.
      await allHeardOut(c.h);
      await breadAlert(c.h);
    },
    again: (c) => totalNow(c.h),
  },
  {
    name: "why the cashier's Ready was refused (closeBlocked)",
    say: async (c) => {
      await readyRefused(c.h);
    },
    again: (c) => totalNow(c.h),
  },
  {
    name: 'that the earlier review total no longer stands (reviewWithdrawn)',
    before: async ({ h }) => {
      h.fakes.register.setState('READY');
      announce(h, { kind: 'basketReady' });
      expect(await saidWithin(h, 0), 'the review total').toHaveLength(1);
      h.tracker.finish();
    },
    say: async ({ h }) => {
      h.fakes.register.scan(BREAD);
      h.fakes.register.setState('SCANNING');
      announce(h, { kind: 'reviewWithdrawn' });
      await outcomeSaid(h, BREAD_READY_WITHDRAWN);
    },
    again: (c) => totalNow(c.h),
  },
  {
    name: 'the refusal of a change of rice, as a request is already open',
    say: async (c) => {
      c.resolver.next = riceRemoval(c.h);
      expect(await sayWords(c.h, 'Remove the rice.'), 'the refusal').toEqual([ALREADY_OPEN]);
      c.h.tracker.finish();
    },
    again: () => ALREADY_OPEN,
  },
];

for (const line of LINES_AFTER) {
  for (const repeat of REPEATS) {
    it(`${ID} staffed call, a request received, then ${line.name}, said last: ${repeat.by} says the last answer again, not the status`, async () => {
      const c = await linkedCall('staffed');
      await line.before?.(c);
      await TOTAL.give(c);
      await sendSpoken(c, coffeeRemoval(c.h));
      await RECEIVED?.reach(c);
      await line.say(c);
      const again = line.again(c);
      expect(again, 'the last answer').not.toBe(ON_SCREEN);
      await repeatSays(c, repeat, [again]);
    });
  }
}

for (const repeat of REPEATS) {
  it(`${ID} staffed call, a request declined, then Ready, whose review total is an answer: ${repeat.by} says the review total again, not the decline`, async () => {
    const c = await sentCall('staffed');
    await cashierDeclines(c.h);
    c.h.fakes.register.setState('READY');
    announce(c.h, { kind: 'basketReady' });
    await outcomeSaid(c.h, READY_1140);
    await repeatSays(c, repeat, [READY_1140]);
  });

  it(`${ID} staffed call, a request declined, then a change of instant coffee to the quantity the bill already shows, which is refused and drafts nothing: ${repeat.by} says the refusal again, not the decline`, async () => {
    const c = await sentCall('staffed');
    await cashierDeclines(c.h);
    c.resolver.next = {
      kind: 'change',
      change: {
        lineId: lineOf(c.h, COFFEE).lineId,
        proposal: { kind: 'setQuantity', quantity: lineOf(c.h, COFFEE).quantity },
      },
    };
    const refusal = 'Nothing was sent. The bill shows two packets of instant coffee.';
    expect(await sayWords(c.h, 'Make the coffee two.'), 'the refusal').toEqual([refusal]);
    expect(c.h.fakes.draft.current(), 'a draft').toBeNull();
    c.h.tracker.finish();
    await repeatSays(c, repeat, [refusal]);
  });

  it(`${ID} staffed call, a request received, then a safety line, while the bill could not be checked for a moment: ${repeat.by} says the total, the last answer, not the status and not the safety line`, async () => {
    const c = await callWithSafetyLine();
    await TOTAL.give(c);
    await sendSpoken(c, coffeeRemoval(c.h));
    await RECEIVED?.reach(c);
    c.h.fakes.register.setAvailability('gap');
    expect(await saidWithin(c.h, 0), 'the safety line').toEqual([SAFETY_LINE]);
    c.h.tracker.finish();
    c.h.fakes.register.setAvailability(null);
    expect(await saidWithin(c.h, 0), 'what is said once the bill can be checked').toEqual([]);
    await repeatSays(c, repeat, [totalNow(c.h)]);
  });

  it(`${ID} staffed call with repeat alerts on, a request received, then bread scanned again, whose alert is queued and still held: ${repeat.by} says the status, as the outcome is still the last thing said; the alert follows, then the total corrected for the scan, and a second one says the status again, the last answer now`, async () => {
    const c = await linkedCall('staffed');
    await repeatAlertsOn(c);
    await TOTAL.give(c);
    await sendSpoken(c, coffeeRemoval(c.h));
    await RECEIVED?.reach(c);
    const queued = c.h.queued.length;
    c.h.fakes.register.scan(BREAD);
    expect(await saidWithin(c.h, 0), 'what is said while the alert is held').toEqual([]);
    expect(
      c.h.queued.slice(queued).map((utterance) => utterance.priority),
      'the lines queued for the scan',
    ).toEqual(['alert']);
    expect(await repeat.ask(c), `what ${repeat.by} says`).toEqual([ON_SCREEN]);
    expect(await saidWithin(c.h, AFTER_MS), 'the alert, then the corrected total').toEqual([
      onRegister(lineOf(c.h, BREAD)),
      totalNow(c.h),
    ]);
    c.h.tracker.finish();
    await repeatSays(c, repeat, [ON_SCREEN]);
  });

  it(`${ID} staffed call with repeat alerts on, a request received and ${repeat.by} for its status, then an alert for bread and the total corrected for the scan: a second one says the status again, the last answer now, worded as the request stands`, async () => {
    const c = await linkedCall('staffed');
    await repeatAlertsOn(c);
    await TOTAL.give(c);
    await sendSpoken(c, coffeeRemoval(c.h));
    await RECEIVED?.reach(c);
    await repeatSays(c, repeat, [ON_SCREEN]);
    c.h.tracker.finish();
    await breadAlert(c.h, { totalCorrected: true });
    approveUnsaid(c.h);
    expect(await saidWithin(c.h, 0), 'what is said for the approval').toEqual([]);
    await repeatSays(c, repeat, [APPROVED_WAITING]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * No outcome said
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  for (const repeat of REPEATS) {
    it(`${ID} ${mode} call with no request sent: ${repeat.by} says the first line of the call, the last answer, and no status`, async () => {
      const c = await linkedCall(mode);
      await repeatSays(c, repeat, [firstLine(mode)]);
    });
  }
}

/**
 * A staffed call that has said no answer: the speech queue does not take the welcome, nor the first
 * line of the linked call. The caller then has the removal of instant coffee read back and sends
 * it, so its status is the first line of the call that is neither the consent gate's nor an alert.
 */
async function sentWithNoAnswer(): Promise<HarnessCall> {
  const queue: QueueFault = { next: { taken: false, throws: false } };
  const resolver = wordsResolver();
  const h = conversationHarness({
    start: 'linked',
    flow: (deps) =>
      queueLosing(createConversationFlow(deps, { ...conversationParts(deps), resolver }), queue),
  });
  expect(await saidWithin(h, 0), 'what is said as the call starts').toEqual([]);
  queue.next = { taken: false, throws: false };
  expect(await pressKey(h, '2'), 'what is said as the call is linked').toEqual([]);
  expect(queue.next, 'the fault was met').toBeNull();
  const c: HarnessCall = { h, resolver, mode: 'staffed' };
  await sendSpoken(c, coffeeRemoval(h));
  return c;
}

for (const repeat of REPEATS) {
  it(`${ID} staffed call that has said no answer, its first lines lost by the speech queue, a request sent: ${repeat.by} says the status, not that there is nothing to repeat`, async () => {
    const c = await sentWithNoAnswer();
    await repeatSays(c, repeat, [SENDING]);
    await repeatSays(c, repeat, [SENDING]);
  });

  it(`${ID} staffed call that has said no answer, its first lines lost by the speech queue, a request sent and then the cashier's Ready refused: ${repeat.by} says that there is nothing to repeat yet`, async () => {
    const c = await sentWithNoAnswer();
    await readyRefused(c.h);
    await repeatSays(c, repeat, ['There is nothing to repeat yet.']);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * A request that cannot be read
 * ------------------------------------------------------------------------------------------ */

/** What the words for no request say: never true on a call that has sent one. */
const NONE_SENT = 'You have not sent a request on this call.';

interface UnreadableCall extends HarnessCall {
  /** While `failing`, every read of the call's requests throws. */
  readonly requests: { failing: boolean };
}

/** A linked call whose requests can be read until the test says. */
async function callWithRequests(mode: CallMode): Promise<UnreadableCall> {
  const requests = { failing: false };
  const resolver = wordsResolver();
  const options: Parameters<typeof soloCall>[0] = {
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
      return createConversationFlow(read, { ...conversationParts(read), resolver });
    },
  };
  const h = mode === 'solo' ? await soloCall(options) : await staffedCall(options);
  return { h, resolver, mode, requests };
}

for (const mode of MODES) {
  const received = mode === 'solo' ? SOLO_RECEIVED : ON_SCREEN;
  for (const repeat of REPEATS) {
    it(`${ID} ${mode} call, a request received, whose state cannot be read as ${repeat.by} comes: the total, the last answer, and never that no request was sent; once it can be read, the total is still the last thing said`, async () => {
      const c = await callWithRequests(mode);
      await TOTAL.give(c);
      await sendSpoken(c, coffeeRemoval(c.h));
      await RECEIVED?.reach(c);
      c.requests.failing = true;
      await repeatSays(c, repeat, [totalNow(c.h)]);
      c.requests.failing = false;
      await repeatSays(c, repeat, [totalNow(c.h)]);
      expect(c.h.said(), 'every line of the call').not.toContain(NONE_SENT);
    });

    it(`${ID} ${mode} call, a removal sent from the keypad menu, whose state cannot be read as ${repeat.by} comes: the total, the last answer before the menu, not a line of the menu, and never that no request was sent`, async () => {
      const c = await callWithRequests(mode);
      await TOTAL.give(c);
      await sendFromMenu(c, REMOVAL);
      c.requests.failing = true;
      await repeatSays(c, repeat, [totalNow(c.h)]);
      expect(c.h.said(), 'every line of the call').not.toContain(NONE_SENT);
    });

    it(`${ID} ${mode} call, a request received, whose state can be read as ${repeat.by} comes and not as its line is sent: nothing is said, and never that no request was sent; once it can be read, a second one says the status`, async () => {
      const c = await callWithRequests(mode);
      await TOTAL.give(c);
      await sendSpoken(c, coffeeRemoval(c.h));
      await RECEIVED?.reach(c);
      await askAtOnce(c, repeat);
      c.requests.failing = true;
      expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual([]);
      c.requests.failing = false;
      await repeatSays(c, repeat, [received]);
      expect(c.h.said(), 'every line of the call').not.toContain(NONE_SENT);
    });
  }
}

/* ------------------------------------------------------------------------------------------ *
 * 6 before the status is sent
 * ------------------------------------------------------------------------------------------ */

for (const outcome of OUTCOMES.filter(({ offered }) => !offered)) {
  for (const mode of outcome.modes) {
    for (const repeat of REPEATS) {
      it(`${ID} ${mode} call, ${outcome.name}: ${repeat.by}, then 6 before the status is sent, get the status once, with no offer to withdraw${correctedAfter(outcome)}; a second one says it again`, async () => {
        const c = await sentCall(mode, outcome.asked);
        await outcome.reach(c);
        await askAtOnce(c, repeat);
        c.h.press('6');
        expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([outcome.status(mode)]);
        expect(await saidWithin(c.h, AFTER_MS), 'what is said after it').toEqual(
          outcome.corrected ?? [],
        );
        expect(c.h.callSession.gate.pending(), 'what waits for its key').toBeNull();
        await repeatSays(c, repeat, [outcome.status(mode)]);
      });
    }
  }
}

for (const repeat of REPEATS) {
  it(`${ID} staffed call, a request declined: ${repeat.by}, then the status asked for in speech before the first is sent, get the status once`, async () => {
    const c = await sentCall('staffed');
    await cashierDeclines(c.h);
    await askAtOnce(c, repeat);
    await says(c, STATUS_QUESTION, 'What is the status of my request?');
    expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual([DECLINED]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * An answer still waiting
 * ------------------------------------------------------------------------------------------ */

for (const mode of MODES) {
  it(`${ID} ${mode} call, a request received: 3 and 7 at once get only the total, with no status for the 7; then 7 says the total again`, async () => {
    const c = await sentCall(mode);
    await RECEIVED?.reach(c);
    expect(await pressKeys(c.h, '37'), 'the lines sent').toEqual([totalNow(c.h)]);
    await repeatSays(c, BY_SEVEN, [totalNow(c.h)]);
  });

  it(`${ID} ${mode} call, a request received: 3, then a spoken repeat before the total is sent, get only the total, with no status for the repeat`, async () => {
    const c = await sentCall(mode);
    await RECEIVED?.reach(c);
    c.h.press('3');
    await askAgainAtOnce(c);
    expect(await saidWithin(c.h, 0), 'the lines sent').toEqual([totalNow(c.h)]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });

  it(`${ID} ${mode} call, a request sent: 7, then the receipt before anything is sent: the receipt once, and not again as the status; then 7 says the status`, async () => {
    const c = await sentCall(mode);
    const received = mode === 'solo' ? SOLO_RECEIVED : ON_SCREEN;
    c.h.press('7');
    c.h.fakes.requests.update(openNow(c.h).requestId, { status: 'DELIVERED' });
    expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual([received]);
    await repeatSays(c, BY_SEVEN, [received]);
  });

  it(`${ID} ${mode} call, a request received: 7 twice at once gets its status once`, async () => {
    const c = await sentCall(mode);
    await RECEIVED?.reach(c);
    expect(await pressKeys(c.h, '77'), 'the lines sent').toEqual([
      mode === 'solo' ? SOLO_RECEIVED : ON_SCREEN,
    ]);
    expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * "Press 9 to have them review it.", by place
 * ------------------------------------------------------------------------------------------ */

it(`${ID} solo call, paused, a request received: 7 says the receipt whole, as 9 works while speech is paused, and not the pause message`, async () => {
  const c = await sentCall('solo');
  expect(await pressKey(c.h, '*'), 'the pause message').toEqual([SPEECH_PAUSED]);
  c.h.fakes.requests.update(openNow(c.h).requestId, { status: 'DELIVERED' });
  await outcomeSaid(c.h, SOLO_RECEIVED);
  await repeatSays(c, BY_SEVEN, [SOLO_RECEIVED]);
});

it(`${ID} solo call, a request received: 7 and star at once: the receipt whole, then the pause message`, async () => {
  const c = await sentCall('solo');
  await RECEIVED?.reach(c);
  expect(await pressKeys(c.h, '7*'), 'the lines sent').toEqual([SOLO_RECEIVED, SPEECH_PAUSED]);
  expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
});

it(`${ID} solo call, a request received: 7, then the hash key before the status is sent: only the item line, as the status said again holds for the call outside the menu`, async () => {
  const c = await sentCall('solo');
  await RECEIVED?.reach(c);
  expect(await pressKeys(c.h, '7#'), 'the lines sent').toEqual([itemLineOf(c.h, 'opened', COFFEE)]);
  expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
});

it(`${ID} solo call, the receipt cut into and kept: 7, then the hash key before anything is sent: the receipt without its sentence that names 9, as 9 has no action in the menu, then the item line, and no status`, async () => {
  const c = await sentCall('solo');
  expect(await outcomeCutAndKept(c.h), 'the receipt').toBe(SOLO_RECEIVED);
  expect(await pressKeys(c.h, '7#'), 'the lines sent').toEqual([
    SOLO_RECEIVED_ALONE,
    itemLineOf(c.h, 'opened', COFFEE),
  ]);
  expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
});

/* ------------------------------------------------------------------------------------------ *
 * A menu that closes without a line of its own
 * ------------------------------------------------------------------------------------------ */

/** A linked call whose keypad menu is the real one, with a step that fails once armed. */
async function callWithFailingMenu(
  mode: CallMode,
): Promise<HarnessCall & { readonly fault: Fault }> {
  const fault: Fault = { armed: false };
  const resolver = wordsResolver();
  const options: Parameters<typeof soloCall>[0] = {
    parts: (real) => ({ ...real, resolver, guided: failingMenu(real.guided, fault) }),
  };
  const h = mode === 'solo' ? await soloCall(options) : await staffedCall(options);
  return { h, resolver, mode, fault };
}

/** A key whose step of the menu fails: the menu closes, and nothing is said. */
async function menuFails(c: HarnessCall & { readonly fault: Fault }, key: string): Promise<void> {
  c.fault.armed = true;
  c.h.press(key);
  expect(await saidWithin(c.h, 0), 'what is said as the step fails').toEqual([]);
  expect(c.fault.armed, 'the step failed').toBe(false);
  expect(c.h.inputMode(), 'the input mode once the menu closed').toBe('conversation');
}

it(`${ID} solo call, the receipt cut into and kept: 7, then the hash key before anything is sent, whose step of the menu fails: the receipt is sent once, whole, and nothing else`, async () => {
  const c = await callWithFailingMenu('solo');
  await TOTAL.give(c);
  await sendSpoken(c, coffeeRemoval(c.h));
  expect(await outcomeCutAndKept(c.h), 'the receipt').toBe(SOLO_RECEIVED);
  c.fault.armed = true;
  expect(await pressKeys(c.h, '7#'), 'the lines sent').toEqual([SOLO_RECEIVED]);
  expect(c.fault.armed, 'the step failed').toBe(false);
  expect(await saidWithin(c.h, AFTER_MS)).toEqual([]);
});

for (const repeat of REPEATS) {
  it(`${ID} solo call, a request sent, its status said last; then, before anything more is sent, the hash key, the receipt, 1 for the item, whose step of the menu fails and closes it, and ${repeat.by}: only the receipt, without its sentence that names 9, and not again as the status, whose words have that sentence; a second one says the status whole`, async () => {
    const c = await callWithFailingMenu('solo');
    await TOTAL.give(c);
    await sendSpoken(c, coffeeRemoval(c.h));
    expect(statusNow(c.h), 'the status said last').toBe(SENDING);
    c.h.press('#');
    expect(c.h.inputMode(), 'the input mode once the menu opened').toBe('menu');
    c.h.fakes.requests.update(openNow(c.h).requestId, { status: 'DELIVERED' });
    c.fault.armed = true;
    c.h.press('1');
    expect(c.fault.armed, 'the step failed').toBe(false);
    expect(c.h.inputMode(), 'the input mode once the menu closed').toBe('conversation');
    await askAtOnce(c, repeat);
    expect(statusNow(c.h), 'the status, in other words than the receipt said').toBe(SOLO_RECEIVED);
    expect(await saidWithin(c.h, AFTER_MS), 'the lines sent').toEqual([SOLO_RECEIVED_ALONE]);
    await repeatSays(c, repeat, [SOLO_RECEIVED]);
  });

  it(`${ID} solo call, the receipt cut into and kept, then the hash key, whose step of the menu fails, so nothing is said and the call is in the linked call again: ${repeat.by} says the receipt once, whole, and not again as the status; a second one says the status`, async () => {
    const c = await callWithFailingMenu('solo');
    await TOTAL.give(c);
    await sendSpoken(c, coffeeRemoval(c.h));
    expect(await outcomeCutAndKept(c.h), 'the receipt').toBe(SOLO_RECEIVED);
    await menuFails(c, '#');
    await repeatSays(c, repeat, [SOLO_RECEIVED]);
    await repeatSays(c, repeat, [SOLO_RECEIVED]);
  });

  it(`${ID} solo call, the receipt said while the keypad menu is open, cut into and kept; a step that fails then closes the menu with no line: ${repeat.by} says the receipt once, whole, as 9 works again, and not again as the status; a second one says the status`, async () => {
    const c = await callWithFailingMenu('solo');
    await TOTAL.give(c);
    await sendSpoken(c, coffeeRemoval(c.h));
    await openMenu(c.h);
    expect(await outcomeCutAndKept(c.h), 'the receipt').toBe(SOLO_RECEIVED);
    await menuFails(c, '1');
    await repeatSays(c, repeat, [SOLO_RECEIVED]);
    await repeatSays(c, repeat, [SOLO_RECEIVED]);
  });

  it(`${ID} staffed call, a request received, then the keypad menu opened, whose item line is said, and closed by a step that fails: ${repeat.by} says the request's status, as the item line, a line of the menu, does not count as said since the outcome, not the total, the last answer before the menu`, async () => {
    const c = await callWithFailingMenu('staffed');
    await TOTAL.give(c);
    await sendSpoken(c, coffeeRemoval(c.h));
    await RECEIVED?.reach(c);
    await openMenu(c.h);
    await menuFails(c, '1');
    await repeatSays(c, repeat, [ON_SCREEN]);
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The review total, announced while the keypad menu is open
 * ------------------------------------------------------------------------------------------ */

/** The cashier marks the basket ready while the menu is open: the total, with no key named. */
async function readyInTheMenu(h: ConversationHarness): Promise<void> {
  h.fakes.register.setState('READY');
  announce(h, { kind: 'basketReady' });
  await outcomeSaid(h, READY_1140_ALONE);
}

for (const repeat of REPEATS) {
  it(`${ID} staffed call, the total said for 3, then Ready while the keypad menu is open, whose review total is said without "Press 7 to hear it again."; a step that fails then closes the menu with no line: ${repeat.by} says the review total again, whole, not the earlier total; a second one says it again`, async () => {
    const c = await callWithFailingMenu('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    await readyInTheMenu(c.h);
    await menuFails(c, '1');
    await repeatSays(c, repeat, [READY_1140]);
    await repeatSays(c, repeat, [READY_1140]);
  });

  it(`${ID} staffed call, Ready while the keypad menu is open, then the next item's line, the menu's last; a step that fails then closes the menu with no line: ${repeat.by} skips the menu's line and says the review total again, whole`, async () => {
    const c = await callWithFailingMenu('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    await readyInTheMenu(c.h);
    expect(await pressKey(c.h, '2'), "the next item's line").toEqual([
      itemLineOf(c.h, 'plain', RICE),
    ]);
    await menuFails(c, '1');
    await repeatSays(c, repeat, [READY_1140]);
  });

  it(`${ID} staffed call, Ready while the keypad menu is open, then a removal chosen in the menu and sent, and End refused as it is open: ${repeat.by} skips the menu's lines and says the review total again, whole; before End is refused, it says the status of the request`, async () => {
    const sent = async (): Promise<HarnessCall> => {
      const c = await linkedCall('staffed');
      await TOTAL.give(c);
      await openMenu(c.h);
      await readyInTheMenu(c.h);
      expect(await pressKey(c.h, '1'), 'instant coffee is chosen').toHaveLength(1);
      isReadback(c.h, await pressKey(c.h, '2'));
      await sendHeard(c.h);
      return c;
    };
    const outcomeLast = await sent();
    await repeatSays(outcomeLast, repeat, [SENDING]);

    const c = await sent();
    await endRefused(c.h);
    await repeatSays(c, repeat, [READY_1140]);
  });

  it(`${ID} staffed call, Ready while the keypad menu is open, then 0, which closes it with the line that the menu was left: ${repeat.by} passes over that line and says the review total again, whole, not the earlier total; a second one says it again`, async () => {
    const c = await linkedCall('staffed');
    await TOTAL.give(c);
    await openMenu(c.h);
    await readyInTheMenu(c.h);
    expect(await pressKey(c.h, '0'), 'the line that the menu was left').toEqual([MENU_LEFT]);
    await repeatSays(c, repeat, [READY_1140]);
    await repeatSays(c, repeat, [READY_1140]);
  });
}
