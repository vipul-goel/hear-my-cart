import { CommandIdSchema, type LineRequest, type Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { lineChange } from '../../../services/requests/test-support.js';
import { welcome } from '../../templates/welcome.js';
import { relayMessages } from '../../twilio/messages/index.js';
import {
  COFFEE,
  hearToTheEnd,
  itemLineOf,
  offerWithdrawal,
  openMenu,
} from '../controller/key-lines-support.js';
import {
  scriptedResolver,
  sendRemovalOfFirstItem,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from '../controller/test-support.js';
import { MENU_LEFT } from '../guided/index.js';
import type { OutcomeAnnouncement } from './index.js';

/*
 * The words of the outcomes dialog as a call says them (docs/FEATURES.md, F06, F08 and sections
 * 7.4 and 7.5; docs/EDGE_CASES.md, EC-DELIV, EC-APPR, EC-READY and EC-CALL; docs/TEST_PLAN.md, T07
 * to T14): over the conversation's harness, with the fake facades of a staffed call or a solo demo
 * on the sample basket (instant coffee, two packets; rice, bread and tea, one each).
 *
 * Each test checks every line said once its call is set up, in order, and, where the call ends,
 * that the end is the last message sent. The setup's own lines are not checked here: the welcome
 * and the linked call's first line (`staffedCall`, `soloCall`), and, for a call that starts with a
 * request open, the removal of instant coffee sent through the keypad menu, with its readback and
 * its first status (`callWithRequest`; `readyCallWithRequest`, which checks the review total said
 * for Ready before that request is sent).
 *
 * The fake pairing's `endLink` announces the lane's end and then ends the link, as pairing does; it
 * does not expire an open request. Where the request open as the lane ends is one that the lane's
 * end expires (QUEUED, DELIVERED or DISCUSS), a test delivers the domain's order itself: the
 * announcement, the request's EXPIRED status, then the end of the link.
 */

const RESET_ENDS =
  'The cashier reset this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.';
const CANCELLED_ENDS =
  'The cashier cancelled this checkout, so this call will end now. To carry on, call again and ask the cashier for a new code.';
const SESSION_ENDS =
  'The checkout session has ended, so this call will end now. To carry on, call again and ask the cashier for a new code.';
const UNRESOLVED_COFFEE =
  'Your request for instant coffee was approved, but the register has not confirmed the change. Please check with the cashier.';
const CANCELLED_BY_RESET = 'Your request was cancelled, because the checkout was reset.';
const CLOSING =
  'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.';
const READY_1140 =
  'Your basket is marked ready for checkout. Your current total is one thousand one hundred forty rupees. Say repeat to hear it again.';
const WITHDRAWN_1240 =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is one thousand two hundred forty rupees.';
const NO_LONGER_READY_1240 =
  'Your basket is no longer marked ready. Your current total is one thousand two hundred forty rupees. Say repeat to hear it again.';
const READY_660 =
  'Your basket is marked ready for checkout. Your current total is six hundred sixty rupees. Say repeat to hear it again.';
const WITHDRAWN_760 =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands. Your current total is seven hundred sixty rupees.';
const READY_760 =
  'Your basket is marked ready for checkout. Your current total is seven hundred sixty rupees. Say repeat to hear it again.';
const READY_BLOCKED_COFFEE =
  'Your basket cannot be marked ready yet, because your request for instant coffee is still open. You can ask for its status.';
const READY_BLOCKED_COFFEE_UNKEYED =
  'Your basket cannot be marked ready yet, because your request for instant coffee is still open.';
const END_BLOCKED_COFFEE =
  'The checkout cannot be finished yet, because your request for instant coffee is still open. You can ask for its status.';
const END_BLOCKED_COFFEE_UNKEYED =
  'The checkout cannot be finished yet, because your request for instant coffee is still open.';
const READY_NO_BILL_UNKEYED =
  'Your basket was marked ready for checkout. The total is unavailable right now, because this call is not connected to a bill.';
const CONFIRMED_NO_BILL =
  'The register confirmed your request. Current bill details are unavailable right now.';
const RECEIPT_OUTSTANDING =
  'The register has not yet confirmed that your request is on the cashier’s screen.';
const ON_SCREEN = 'Your request is on the cashier’s screen.';
const UNCERTAIN = 'I can’t confirm the change yet. Please check with the cashier.';
const APPROVED_WAITING = 'Approved. I’m waiting for the register.';
const COFFEE_GONE =
  'Instant coffee is no longer on your bill. Your current total is six hundred sixty rupees.';
const COFFEE_AGAIN =
  'Instant coffee was removed and added again. One packet is on the register. Your current total is nine hundred rupees.';
const TOTAL_660 = 'Your current total is six hundred sixty rupees.';
const COFFEE_DECLINED =
  'The cashier declined your request for instant coffee. Two packets are on the register.';
const DECLINED_NO_BILL = 'The cashier declined your request.';
const REMOVAL_READBACK =
  'Instant coffee, 200 g packet. The bill shows two packets. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const WATCHING_COFFEE = 'I am now following instant coffee. I will tell you when it changes.';

type LaneEndReason = Extract<OutcomeAnnouncement, { readonly kind: 'laneEnded' }>['reason'];

const LANE_ENDS: readonly { readonly reason: LaneEndReason; readonly words: string }[] = [
  { reason: 'laneReset', words: RESET_ENDS },
  { reason: 'laneCancelled', words: CANCELLED_ENDS },
  { reason: 'sessionEnded', words: SESSION_ENDS },
];

/** Declares every utterance sent so far heard to the end. */
function heardAll(h: ConversationHarness): void {
  for (const sent of h.tracker.sent()) h.tracker.finish(sent.id);
}

/** A staffed call that has sent the removal of instant coffee, with every line heard. */
async function callWithRequest(
  options: Parameters<typeof staffedCall>[0] = {},
): Promise<ConversationHarness> {
  const h = await staffedCall(options);
  await sendRemovalOfFirstItem(h);
  heardAll(h);
  h.fresh();
  h.freshCalls();
  return h;
}

/**
 * A staffed call whose basket the cashier marked ready, its review total said; the caller then sent
 * the removal of instant coffee, as a request may be sent while the basket is ready. Every line
 * heard.
 */
async function readyCallWithRequest(): Promise<ConversationHarness> {
  const h = await staffedCall();
  h.fakes.register.setState('READY');
  announce(h, { kind: 'basketReady' });
  await h.settle();
  expect(h.fresh(), 'Ready').toEqual([READY_1140]);
  heardAll(h);
  await sendRemovalOfFirstItem(h);
  heardAll(h);
  h.fresh();
  h.freshCalls();
  return h;
}

/** The request the call sent, which changes or reviews a line, as it stands now. */
function sentRequest(h: ConversationHarness): LineRequest {
  const [sent] = h.fakes.requests.sent();
  if (sent === undefined) throw new Error('expected a request');
  return lineChange(sent);
}

/** What a request takes on when the cashier approves it. */
function approval(h: ConversationHarness, request: Request): Partial<LineRequest> {
  const now = h.scheduler.now();
  return {
    decision: 'approved',
    commandId: CommandIdSchema.parse('fake-approved-command'),
    timestamps: { ...request.timestamps, approvedAt: now, updatedAt: now },
  };
}

/** The register removes the coffee as the request asked, and the request is verified on it. */
function verifiedOnTheWrite(h: ConversationHarness, request: LineRequest): void {
  h.fakes.register.setQuantity('COF-I', 0);
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill');
  const removed = view.removed.find((line) => line.lineId === request.lineId);
  if (removed === undefined) throw new Error('expected the removed line');
  h.fakes.requests.update(request.requestId, {
    status: 'VERIFIED',
    origin: 'COMMAND',
    observed: {
      revision: view.revision,
      lineVersion: removed.version,
      quantity: 0,
      discountPaise: 0,
    },
    ...approval(h, request),
  });
}

function announce(h: ConversationHarness, announcement: OutcomeAnnouncement): void {
  h.fakes.pairing.deliver({ kind: 'announcement', announcement });
}

/** The lane's end as the domain delivers it with a request open: the request expires with it. */
function laneResetWithRequestOpen(h: ConversationHarness, request: Request): void {
  announce(h, { kind: 'laneEnded', reason: 'laneReset' });
  h.fakes.requests.update(request.requestId, { status: 'EXPIRED', expiredReason: 'laneReset' });
  h.fakes.pairing.deliver({ kind: 'link', link: null });
}

/** Fails unless the call was ended once, and the end is the last message sent. */
function endedOnce(h: ConversationHarness): void {
  expect(
    h.types().filter((type) => type === 'end'),
    'the end of the call',
  ).toHaveLength(1);
  expect(h.types().at(-1), 'the last message').toBe('end');
}

/* ------------------------------------------------------------------------------------------ *
 * The end of the lane
 * ------------------------------------------------------------------------------------------ */

describe('[T14][F08] the end of the lane, as the call says it', () => {
  it.each(LANE_ENDS)(
    '[T14][F08] staffed call with no request open, the lane ends ($reason): the words to pair again, then the end of the call, and nothing after it; alerts stop and the resolver forgets',
    async ({ reason, words }) => {
      const h = await staffedCall();
      h.fakes.pairing.endLink(reason);
      await h.settle(5_000);
      expect(h.fresh()).toEqual([words]);
      endedOnce(h);
      expect(h.freshCalls()).toEqual([
        'alerts.stop',
        'resolver.reset',
        'alerts.stop',
        'resolver.reset',
      ]);
    },
  );

  it.each(['APPROVED_PENDING', 'UNCERTAIN'] as const)(
    '[T14][F08] staffed call with the request %s, then the lane is reset: that the request for instant coffee was approved and the register has not confirmed the change, then the words to pair again, then the end',
    async (status) => {
      const h = await callWithRequest();
      const request = sentRequest(h);
      h.fakes.requests.update(request.requestId, { status, ...approval(h, request) });
      await h.settle();
      expect(h.fresh(), 'the status').toEqual(status === 'UNCERTAIN' ? [UNCERTAIN] : []);
      heardAll(h);
      h.fakes.pairing.endLink('laneReset');
      await h.settle(5_000);
      expect(h.fresh()).toEqual([UNRESOLVED_COFFEE, RESET_ENDS]);
      endedOnce(h);
    },
  );

  it('[T14][F08] staffed call with the request delivered, then the lane is reset in the domain’s order: that the request was cancelled because the checkout was reset, with no item and no offer, then the words to pair again, then the end', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, { status: 'DELIVERED' });
    await h.settle();
    expect(h.fresh(), 'the status').toEqual([ON_SCREEN]);
    heardAll(h);
    laneResetWithRequestOpen(h, request);
    await h.settle(5_000);
    expect(h.fresh()).toEqual([CANCELLED_BY_RESET, RESET_ENDS]);
    endedOnce(h);
  });

  it('[T12][T14] the delivered line cut into and kept, then the lane is reset in the domain’s order: the kept line is not said, only that the request was cancelled, then the words to pair again, then the end', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, { status: 'DELIVERED' });
    await h.settle();
    expect(h.fresh(), 'the status').toEqual([ON_SCREEN]);
    h.interrupt();
    await h.settle();
    expect(h.fresh(), 'what is said once the line is cut into').toEqual([]);
    laneResetWithRequestOpen(h, request);
    await h.settle(5_000);
    expect(h.fresh()).toEqual([CANCELLED_BY_RESET, RESET_ENDS]);
    endedOnce(h);
  });

  it('[T12][T14][F08] staffed call, the request declined and that line cut into, so it is kept; the lane is reset before the next pause: the kept line is said again first, worded as for a call with no bill, with no item and no quantity, then the words to pair again, then the end of the call, with nothing after it', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, { status: 'DELIVERED' });
    await h.settle();
    expect(h.fresh(), 'the receipt').toEqual([ON_SCREEN]);
    heardAll(h);
    h.fakes.requests.update(request.requestId, { status: 'DECLINED', decision: 'declined' });
    await h.settle();
    expect(h.fresh(), 'the decline').toEqual([COFFEE_DECLINED]);
    h.interrupt();
    await h.settle();
    expect(h.fresh(), 'what is said once the line is cut into').toEqual([]);
    // Within the quiet after the cut, so the kept line still waits as the lane ends.
    h.fakes.pairing.endLink('laneReset');
    await h.settle(5_000);
    expect(h.fresh(), 'what is said as the lane ends').toEqual([DECLINED_NO_BILL, RESET_ENDS]);
    endedOnce(h);
    await h.settle(5_000);
    expect(h.fresh(), 'what is said after the end').toEqual([]);
    endedOnce(h);
  });

  it.each(LANE_ENDS)(
    '[T14][F08] staffed call with a readback heard to the end, then the lane ends ($reason): after the words to pair again and the end, 1 and spoken words get nothing said, reach no model, send nothing and open no confirmation',
    async ({ reason, words }) => {
      const h = await staffedCall();
      h.press('#12');
      await h.settle();
      await h.armReadback();
      expect(h.callSession.gate.pending()?.state, 'the readback was heard to the end').toBe(
        'armed',
      );
      // Keys at once: the menu's lines for the hash key and 1 are not said once the menu has
      // moved on, so the removal's readback is the one line.
      expect(h.fresh(), 'the hash key, 1 and 2').toEqual([REMOVAL_READBACK]);
      h.fakes.pairing.endLink(reason);
      await h.settle(5_000);
      expect(h.fresh(), 'what is said as the lane ends').toEqual([words]);
      endedOnce(h);
      expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
      const modelCalls = h.intents.calls;

      h.press('1');
      await h.settle(5_000);
      expect(h.fresh(), 'what 1 says').toEqual([]);
      h.speak('Remove the coffee.');
      await h.settle(5_000);
      expect(h.fresh(), 'what the words get').toEqual([]);
      expect(h.intents.calls, 'the model calls').toBe(modelCalls);
      expect(h.fakes.requests.sent(), 'the requests sent').toEqual([]);
      expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
      endedOnce(h);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * Ready, End and the review total
 * ------------------------------------------------------------------------------------------ */

/**
 * The refusals the lane announces for the removal open on a call: Ready while the basket is
 * scanning, and End while it is ready, which needs the request sent after Ready. Each as said
 * without its last sentence, "You can ask for its status.".
 */
const REFUSALS = [
  {
    action: 'ready',
    basket: 'scanning',
    call: (): Promise<ConversationHarness> => callWithRequest(),
    unkeyed: READY_BLOCKED_COFFEE_UNKEYED,
  },
  {
    action: 'end',
    basket: 'ready',
    call: readyCallWithRequest,
    unkeyed: END_BLOCKED_COFFEE_UNKEYED,
  },
] as const;

describe('[T11][F06] Ready, End and the review total, as the call says them', () => {
  it('[T11][F06] staffed call: Ready says the review total, and 7 says it again; after an edit, the earlier total no longer stands and the new total is said, and 7 then says the basket is no longer ready, with the new total and never the earlier one', async () => {
    const h = await staffedCall();
    h.fakes.register.setState('READY');
    announce(h, { kind: 'basketReady' });
    await h.settle();
    expect(h.fresh(), 'Ready').toEqual([READY_1140]);
    heardAll(h);
    h.press('7');
    await h.settle();
    expect(h.fresh(), '7 after Ready').toEqual([READY_1140]);
    heardAll(h);

    h.fakes.register.scan('BRD');
    h.fakes.register.setState('SCANNING');
    announce(h, { kind: 'reviewWithdrawn' });
    await h.settle();
    expect(h.fresh(), 'the edit after Ready').toEqual([WITHDRAWN_1240]);
    heardAll(h);
    h.press('7');
    await h.settle();
    expect(h.fresh(), '7 after the edit').toEqual([NO_LONGER_READY_1240]);
  });

  it('[T11][F06] solo demo: 8 with no request open gets the review total, and 7 says it again', async () => {
    const h = await soloCall();
    h.press('8');
    await h.settle();
    expect(h.fresh(), '8').toEqual([READY_1140]);
    heardAll(h);
    h.press('7');
    await h.settle();
    expect(h.fresh(), '7').toEqual([READY_1140]);
  });

  it('[T11][F06] staffed call with a request open: Ready refused says why and names the request’s item, with "You can ask for its status." in the linked call; with the keypad menu opened before it is sent, without that sentence, then the menu’s line for its first item; once the request has closed in the same step, it is not said', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    announce(h, { kind: 'closeBlocked', requestId: request.requestId, action: 'ready' });
    await h.settle();
    expect(h.fresh(), 'Ready refused').toEqual([READY_BLOCKED_COFFEE]);

    const menu = await callWithRequest();
    announce(menu, {
      kind: 'closeBlocked',
      requestId: sentRequest(menu).requestId,
      action: 'ready',
    });
    menu.press('#');
    await menu.settle();
    expect(menu.fresh(), 'Ready refused, as the menu opens').toEqual([
      READY_BLOCKED_COFFEE_UNKEYED,
      itemLineOf(menu, 'opened', COFFEE),
    ]);

    const closed = await callWithRequest();
    const closing = sentRequest(closed);
    announce(closed, { kind: 'closeBlocked', requestId: closing.requestId, action: 'ready' });
    closed.fakes.requests.update(closing.requestId, { status: 'DECLINED', decision: 'declined' });
    await closed.settle();
    expect(closed.fresh(), 'Ready refused as the request closes').toEqual([COFFEE_DECLINED]);
  });

  it('[T11][F06] staffed call, the basket marked ready, then a request sent, which leaves it ready: the second Ready, refused for the open request on a ready basket, is said as "The checkout cannot be finished yet, …", naming the request’s item, with "You can ask for its status." in the linked call; then nothing more is said within five seconds, and the call stays', async () => {
    const h = await readyCallWithRequest();
    const request = sentRequest(h);
    expect(request.status, 'the request sent').toBe('QUEUED');
    expect(h.fakes.query.view(), 'the basket once the request is sent').toMatchObject({
      available: true,
      state: 'READY',
    });
    announce(h, { kind: 'closeBlocked', requestId: request.requestId, action: 'ready' });
    await h.settle();
    expect(h.fresh(), 'Ready again').toEqual([END_BLOCKED_COFFEE]);
    heardAll(h);

    // The lane announces a refusal once for an open request, so End or Ready refused again for it
    // announces nothing (packages/domain/test/spec/lane/ready-end.test.ts pins that). The fakes
    // have no lane, so nothing is pressed here: the test checks only that nothing more is said in
    // the five seconds after, and that the call stays.
    await h.settle(5_000);
    expect(h.fresh(), 'what is said in the five seconds after').toEqual([]);
    expect(h.types(), 'the messages sent').not.toContain('end');
  });

  it.each(REFUSALS)(
    '[T11][F06] staffed call with a request open, the basket $basket: 6 gives the status and the offer to withdraw, which is heard to the end; $action refused while that offer waits for its key is said without "You can ask for its status.", as 6 gives no status there',
    async ({ action, call, unkeyed }) => {
      const h = await call();
      const request = sentRequest(h);
      await offerWithdrawal(h);
      await hearToTheEnd(h);
      announce(h, { kind: 'closeBlocked', requestId: request.requestId, action });
      await h.settle();
      expect(h.fresh(), `${action} refused while the offer waits`).toEqual([unkeyed]);
    },
  );

  it.each(REFUSALS)(
    '[T11][F06] staffed call with a request open, the basket $basket: the hash key opens the keypad menu; $action refused while the menu is open is said without "You can ask for its status.", as 6 has no action there',
    async ({ action, call, unkeyed }) => {
      const h = await call();
      const request = sentRequest(h);
      await openMenu(h);
      announce(h, { kind: 'closeBlocked', requestId: request.requestId, action });
      await h.settle();
      expect(h.fresh(), `${action} refused in the keypad menu`).toEqual([unkeyed]);
    },
  );

  it('[T11][T14][F06] staffed call: the request verified on the register’s write, then Ready, then a Reset, all within the hold for that write, so the review total still waits behind the verified outcome as the lane ends: the outcome, worded as for a call with no bill, then the review total, which has no bill to give a total from, without "Say repeat to hear it again.", as 7 does nothing once the call ends, then the words to pair again, then the end', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, {
      status: 'APPROVED_PENDING',
      ...approval(h, request),
    });
    await h.settle();
    expect(h.fresh(), 'the approval').toEqual([]);
    verifiedOnTheWrite(h, request);
    await h.settle();
    expect(h.fresh(), 'while the outcome is held').toEqual([]);
    h.fakes.register.setState('READY');
    announce(h, { kind: 'basketReady' });
    await h.settle();
    expect(h.fresh(), 'Ready, behind the held outcome').toEqual([]);
    h.fakes.pairing.endLink('laneReset');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([CONFIRMED_NO_BILL, READY_NO_BILL_UNKEYED, RESET_ENDS]);
    endedOnce(h);
  });

  it('[T11][F06] staffed call, End from READY: the closing words, then the end; an alert still waiting in the quiet after the caller spoke is not said, and a key pressed after the end gets nothing', async () => {
    const resolver = scriptedResolver();
    const h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
    const coffee = h.fakes.register.line('COF-I');
    if (coffee === null) throw new Error('expected the coffee');
    resolver.next = { kind: 'watch', lineId: coffee.lineId };
    h.speak('watch it');
    await h.settle();
    expect(h.fresh(), 'the watch').toEqual([WATCHING_COFFEE]);
    heardAll(h);
    // A write to the watched line in the quiet after the caller spoke: its alert waits.
    h.fakes.register.setQuantity('COF-I', 1);
    expect(h.queued.at(-1)?.priority, 'the line queued for the write').toBe('alert');

    h.fakes.register.setState('READY');
    h.fakes.register.setState('CLOSED');
    announce(h, { kind: 'checkoutCompleted' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([CLOSING]);
    endedOnce(h);
    h.press('3');
    await h.settle(5_000);
    expect(h.fresh(), 'what 3 says after the end').toEqual([]);
    endedOnce(h);
  });

  it('[T11][F06] staffed call, End from READY, with the link not yet ended: after the closing words and the end, while the socket is still open, a key gets nothing said and nothing can be drafted, sent or withdrawn; spoken words still reach the model, whose answer is not said', async () => {
    const h = await staffedCall();
    h.fakes.register.setState('READY');
    h.fakes.register.setState('CLOSED');
    announce(h, { kind: 'checkoutCompleted' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([CLOSING]);
    endedOnce(h);
    expect(h.fakes.query.view(), 'the bill, still linked').toMatchObject({
      available: true,
      state: 'CLOSED',
    });

    h.press('3');
    await h.settle(5_000);
    expect(h.fresh(), 'what 3 says').toEqual([]);

    const modelCalls = h.intents.calls;
    h.speak('What is my total?');
    await h.settle(10_000);
    expect(h.fresh(), 'what the words get').toEqual([]);
    // As built: speech after the end still goes to the model while the call has its basket.
    expect(h.intents.calls, 'the model calls for the words').toBe(modelCalls + 1);

    h.press('#12');
    await h.settle(5_000);
    expect(h.fresh(), 'what the hash key, 1 and 2 say').toEqual([]);
    expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
    h.press('1');
    h.press('6');
    await h.settle(5_000);
    expect(h.fresh(), 'what 1 and 6 say').toEqual([]);
    expect(h.fakes.requests.sent(), 'the requests sent').toEqual([]);
    expect(h.callSession.gate.pending(), 'a confirmation pending').toBeNull();
    endedOnce(h);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Notices and statuses in one step
 * ------------------------------------------------------------------------------------------ */

describe('[T07][T08][F06] notices overtaken in the same step', () => {
  it('[T07][F06] staffed call, the request queued: the receipt notice says the register has not yet confirmed it is on the cashier’s screen; with the receipt in the same step, only that it is on the cashier’s screen', async () => {
    const h = await callWithRequest();
    announce(h, { kind: 'receiptOutstanding', requestId: sentRequest(h).requestId });
    await h.settle();
    expect(h.fresh(), 'the receipt notice').toEqual([RECEIPT_OUTSTANDING]);

    const received = await callWithRequest();
    const request = sentRequest(received);
    announce(received, { kind: 'receiptOutstanding', requestId: request.requestId });
    received.fakes.requests.update(request.requestId, { status: 'DELIVERED' });
    await received.settle();
    expect(received.fresh(), 'the notice and the receipt').toEqual([ON_SCREEN]);
  });

  it('[T08][F07] staffed call, the request approved: the approval notice and the verified outcome in the same step say only the verified outcome, after the hold for its write', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, {
      status: 'APPROVED_PENDING',
      ...approval(h, request),
    });
    await h.settle();
    expect(h.fresh(), 'the approval').toEqual([]);
    announce(h, { kind: 'approvedWaiting', requestId: request.requestId });
    verifiedOnTheWrite(h, request);
    await h.settle();
    expect(h.fresh(), 'while the outcome is held').toEqual([]);
    await h.settle(1_000);
    expect(h.fresh(), 'the notice and the outcome').toEqual([COFFEE_GONE]);
  });

  it('[T08][F07] staffed call, the request approved: uncertain, then verified in the same step: both are said, the uncertain line first', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, {
      status: 'APPROVED_PENDING',
      ...approval(h, request),
    });
    await h.settle();
    expect(h.fresh(), 'the approval').toEqual([]);
    h.fakes.requests.update(request.requestId, { status: 'UNCERTAIN' });
    verifiedOnTheWrite(h, request);
    await h.settle(1_000);
    expect(h.fresh()).toEqual([UNCERTAIN, COFFEE_GONE]);
  });

  it('[T09][F07] staffed call, the removal of instant coffee verified on its write, then instant coffee scanned again while the outcome is held: the outcome says that it was removed and added again, with its quantity and the total, and not that it is gone; 6, and then 7, say the same', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, {
      status: 'APPROVED_PENDING',
      ...approval(h, request),
    });
    await h.settle();
    expect(h.fresh(), 'the approval').toEqual([]);
    verifiedOnTheWrite(h, request);
    await h.settle();
    expect(h.fresh(), 'while the outcome is held').toEqual([]);
    expect(h.fakes.register.scan('COF-I').lineId, 'the new line').not.toBe(request.lineId);
    await h.settle(5_000);
    expect(h.fresh(), 'the outcome').toEqual([COFFEE_AGAIN]);
    heardAll(h);
    for (const key of ['6', '7']) {
      h.press(key);
      await h.settle();
      expect(h.fresh(), key).toEqual([COFFEE_AGAIN]);
      heardAll(h);
    }
  });

  it('[T08][F07] the approval notice is said while the request is still approved and waiting', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, {
      status: 'APPROVED_PENDING',
      ...approval(h, request),
    });
    await h.settle();
    announce(h, { kind: 'approvedWaiting', requestId: request.requestId });
    await h.settle();
    expect(h.fresh()).toEqual([APPROVED_WAITING]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * An outcome cut into and kept, said again
 * ------------------------------------------------------------------------------------------ */

/** What says a kept outcome again, as the test names say it, and how a test brings it about. */
interface SaidAgain {
  readonly by: string;
  readonly ask: (h: ConversationHarness) => Promise<void>;
}

/**
 * 7, before the quiet after the cut has run out: the kept outcome, then the last answer; only the
 * request's status as it stands now when an outcome of the request was the last thing said and the
 * request has left the state the kept one was about.
 */
const BY_SEVEN: SaidAgain = {
  by: '7',
  ask: async (h) => {
    h.press('7');
    await h.settle();
  },
};

/** The next pause: the quiet after the cut runs out, with no input. */
const AT_THE_PAUSE: SaidAgain = {
  by: 'the next pause',
  ask: (h) => h.settle(5_000),
};

describe('[T12][F08] an outcome cut into and kept, then said again', () => {
  it.each([
    { ...BY_SEVEN, said: [COFFEE_GONE] },
    { ...AT_THE_PAUSE, said: [] },
  ])(
    '[T08][T12][F08] staffed call, the request approved, then uncertain: the caller cuts into the uncertain line, so it is kept; the write then verifies the request, whose outcome is said after the hold for that write; $by then does not say the uncertain line again, as the request has left that state, and 7 says the verified status again, as its outcome was said last, not the last answer before the keypad menu',
    async ({ ask, said }) => {
      const h = await callWithRequest();
      const request = sentRequest(h);
      h.fakes.requests.update(request.requestId, {
        status: 'APPROVED_PENDING',
        ...approval(h, request),
      });
      await h.settle();
      expect(h.fresh(), 'the approval').toEqual([]);
      h.fakes.requests.update(request.requestId, { status: 'UNCERTAIN' });
      await h.settle();
      expect(h.fresh(), 'the uncertain change').toEqual([UNCERTAIN]);
      h.interrupt();
      await h.settle();
      expect(h.fresh(), 'what is said once the line is cut into').toEqual([]);
      verifiedOnTheWrite(h, request);
      // The hold for the write, within the quiet after the cut.
      await h.settle(1_000);
      expect(h.fresh(), 'the verified outcome').toEqual([COFFEE_GONE]);

      await ask(h);
      // 7 says only the status of the request as it stands now, in the words of the verified
      // outcome; the pause says nothing.
      expect(h.fresh(), 'what is said').toEqual(said);
      await h.settle(5_000);
      expect(h.fresh(), 'what is said after it').toEqual([]);
      h.press('7');
      await h.settle();
      expect(h.fresh(), '7 at the end').toEqual([COFFEE_GONE]);
    },
  );

  it('[T08][T12][F08] staffed call, the uncertain line cut into and kept, then the request verified on the write and its outcome said; the total asked for with 3 then comes last: 7 says the total again, and neither the uncertain line nor the verified status', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, {
      status: 'APPROVED_PENDING',
      ...approval(h, request),
    });
    await h.settle();
    expect(h.fresh(), 'the approval').toEqual([]);
    h.fakes.requests.update(request.requestId, { status: 'UNCERTAIN' });
    await h.settle();
    expect(h.fresh(), 'the uncertain change').toEqual([UNCERTAIN]);
    h.interrupt();
    await h.settle();
    expect(h.fresh(), 'what is said once the line is cut into').toEqual([]);
    verifiedOnTheWrite(h, request);
    // The hold for the write, within the quiet after the cut.
    await h.settle(1_000);
    expect(h.fresh(), 'the verified outcome').toEqual([COFFEE_GONE]);
    h.press('3');
    await h.settle();
    expect(h.fresh(), 'what 3 says').toEqual([TOTAL_660]);
    h.press('7');
    await h.settle();
    expect(h.fresh(), 'what 7 says').toEqual([TOTAL_660]);
    await h.settle(5_000);
    expect(h.fresh(), 'what is said after it').toEqual([]);
  });

  it.each([
    {
      ...BY_SEVEN,
      after: [
        READY_BLOCKED_COFFEE,
        'Connected. Ask about your bill, for example, what is my total.',
      ],
    },
    { ...AT_THE_PAUSE, after: [READY_BLOCKED_COFFEE] },
  ])(
    '[T11][T12][F06] staffed call with a request open: Ready refused while the keypad menu is open is said without "You can ask for its status.", and the caller cuts into it, so it is kept; 0 leaves the menu; $by then says it again, with that sentence, as the call is back in the linked call',
    async ({ ask, after }) => {
      const h = await callWithRequest();
      const request = sentRequest(h);
      await openMenu(h);
      announce(h, { kind: 'closeBlocked', requestId: request.requestId, action: 'ready' });
      await h.settle();
      expect(h.fresh(), 'Ready refused in the keypad menu').toEqual([READY_BLOCKED_COFFEE_UNKEYED]);
      h.interrupt();
      await h.settle();
      expect(h.fresh(), 'what is said once the line is cut into').toEqual([]);
      h.press('0');
      await h.settle();
      expect(h.fresh(), '0 in the item list').toEqual([MENU_LEFT]);

      await ask(h);
      // After the kept line, 7 also says the last answer before the menu: it passes over the line
      // that the menu was left.
      expect(h.fresh(), 'what is said').toEqual(after);
      await h.settle(5_000);
      expect(h.fresh(), 'what is said after it').toEqual([]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The uncertain line, copied after a platform error
 * ------------------------------------------------------------------------------------------ */

/** How many records of `event` the call logged. */
function loggedCount(h: ConversationHarness, event: string): number {
  return h.capture.records().filter((record) => record.event === event).length;
}

/**
 * The platform reports an error, delivered to the call session as the relay delivers it. The
 * speech queue queues a copy of the line sent last; nothing is sent until the call's timers run.
 */
function platformError(h: ConversationHarness): void {
  const before = loggedCount(h, 'speechQueuedAgain');
  const message = relayMessages.parseInbound(JSON.stringify({ type: 'error' }));
  if (message.type === 'setup') throw new Error('not a call message');
  h.callSession.onMessage(message);
  expect(loggedCount(h, 'speechQueuedAgain'), 'copies queued for the error').toBe(before + 1);
}

/**
 * A staffed call whose request the cashier approved and which then became uncertain: the uncertain
 * line is the line sent last, and it is not known to have finished.
 */
async function uncertainSentLast(): Promise<{ h: ConversationHarness; request: LineRequest }> {
  const h = await callWithRequest();
  const request = sentRequest(h);
  h.fakes.requests.update(request.requestId, {
    status: 'APPROVED_PENDING',
    ...approval(h, request),
  });
  await h.settle();
  expect(h.fresh(), 'the approval').toEqual([]);
  h.fakes.requests.update(request.requestId, { status: 'UNCERTAIN' });
  await h.settle();
  expect(h.fresh(), 'the uncertain change').toEqual([UNCERTAIN]);
  return { h, request };
}

describe('[T08][T12][F08] the uncertain line, copied after a platform error', () => {
  it('[T08][T12][F07][F08] staffed call, the request approved, then uncertain, that line sent last and not heard to the end, then a platform error, which queues a copy of it: with the request verified on the write before the copy is sent, the copy says nothing, as the request has left that state, and only the verified outcome is said, after the hold for its write; with the request still uncertain, the copy says the uncertain line again', async () => {
    const { h: settled, request } = await uncertainSentLast();
    const emptyBefore = loggedCount(settled, 'speechRenderEmpty');
    platformError(settled);
    verifiedOnTheWrite(settled, request);
    expect(settled.fresh(), 'what is sent before the timers run').toEqual([]);
    await settled.settle(1_000);
    expect(settled.fresh(), 'the copy, then the verified outcome').toEqual([COFFEE_GONE]);
    expect(
      loggedCount(settled, 'speechRenderEmpty') - emptyBefore,
      'lines rendered with no words: the copy',
    ).toBe(1);
    await settled.settle(5_000);
    expect(settled.fresh(), 'what is said after it').toEqual([]);

    const { h: standing } = await uncertainSentLast();
    platformError(standing);
    expect(standing.fresh(), 'what is sent before the timers run').toEqual([]);
    await standing.settle();
    expect(standing.fresh(), 'the copy').toEqual([UNCERTAIN]);
    await standing.settle(5_000);
    expect(standing.fresh(), 'what is said after it').toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * A request applied on a ready basket: the total, said once
 * ------------------------------------------------------------------------------------------ */

const WITHDRAWN_ALONE =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';
const WITHDRAWN_660 = `${WITHDRAWN_ALONE} ${TOTAL_660}`;
const WITHDRAWN_STALE = `${WITHDRAWN_ALONE} The total is unavailable right now, because the register has stopped sending updates.`;
const WITHDRAWN_NO_BILL = `${WITHDRAWN_ALONE} The total is unavailable right now, because this call is not connected to a bill.`;
const COFFEE_REMOVED_BY_HAND = 'Instant coffee was already removed from your bill.';
const COFFEE_GONE_760 =
  'Instant coffee is no longer on your bill. Your current total is seven hundred sixty rupees.';
const NO_LONGER_READY_660 =
  'Your basket is no longer marked ready. Your current total is six hundred sixty rupees. Say repeat to hear it again.';
const CONFIRMED = 'The register confirmed your request.';
const FEED_LOSS = 'There is a connection problem. I cannot give current bill details right now.';
const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const PAUSED =
  'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused. Press star to resume.';

/** Long enough for every wait of the call, and for anything it might still say by itself. */
const LONG_AFTER_MS = 60_000;

/** What the register writes to the coffee of a request, and the request as that write meets it. */
interface Write {
  readonly write: (h: ConversationHarness) => void;
  readonly met: (h: ConversationHarness, request: Request) => Partial<LineRequest>;
}

/** The coffee removed, as the request asked, by the approved command. */
const REMOVED: Write = {
  write: (h) => h.fakes.register.setQuantity('COF-I', 0),
  met: (h, request) => ({ origin: 'COMMAND', ...approval(h, request) }),
};

/** The coffee removed by hand, which meets the request. */
const REMOVED_BY_HAND: Write = { write: REMOVED.write, met: () => ({ origin: 'MANUAL' }) };

/** An offer of forty rupees applied to the coffee, by the approved command of a discount review. */
const DISCOUNTED: Write = {
  write: (h) => h.fakes.register.setDiscount('COF-I', 4_000),
  met: (h, request) => ({
    kind: 'discountReview',
    proposedQuantity: null,
    origin: 'COMMAND',
    ...approval(h, request),
  }),
};

/**
 * The write that closes the request of a ready basket, all in one step and in the domain's order:
 * the line and the basket change, that the earlier review total no longer stands, then the request
 * verified. Nothing is sent until the call's timers run.
 */
function appliedOnReady(h: ConversationHarness, { write, met }: Write = REMOVED): void {
  const request = sentRequest(h);
  write(h);
  h.fakes.register.setState('SCANNING');
  announce(h, { kind: 'reviewWithdrawn' });
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill');
  const line = [...view.lines, ...view.removed].find(({ lineId }) => lineId === request.lineId);
  if (line === undefined) throw new Error('expected the line of the request');
  h.fakes.requests.update(request.requestId, {
    status: 'VERIFIED',
    observed: {
      revision: view.revision,
      lineVersion: line.version,
      quantity: line.quantity,
      discountPaise: line.discountPaise,
    },
    ...met(h, request),
  });
}

/**
 * The same, with the first line sent, which leaves its total to the outcome still held. Every line
 * before it has long been said, so the call has no earlier total to correct.
 */
async function firstLineSent(write: Write = REMOVED): Promise<ConversationHarness> {
  const h = await readyCallWithRequest();
  expect(await byItself(h), 'what is said before the write').toEqual([]);
  appliedOnReady(h, write);
  await h.settle();
  expect(h.fresh(), 'the first line').toEqual([WITHDRAWN_ALONE]);
  return h;
}

/** Lets the hold for the write run out, and gives what is said. */
async function afterTheHold(h: ConversationHarness): Promise<string[]> {
  await h.settle(h.config.timing.coalesceMs);
  return h.fresh();
}

/** Everything the call says by itself from now on, with nothing more done. */
async function byItself(h: ConversationHarness): Promise<string[]> {
  await h.settle(LONG_AFTER_MS);
  return h.fresh();
}

describe('[T11][F06] a request applied on a ready basket: the total is said once, at the end', () => {
  it('[T11][F06] the request approved and applied: that the earlier review total no longer stands, without the total, then, after the hold for the write, the outcome with the total, and nothing more', async () => {
    const h = await firstLineSent();
    expect(await afterTheHold(h)).toEqual([COFFEE_GONE]);
    heardAll(h);
    expect(await byItself(h)).toEqual([]);
  });

  it('[T11][F06] the request met by hand: the first line has the total, as the outcome gives none', async () => {
    const h = await readyCallWithRequest();
    appliedOnReady(h, REMOVED_BY_HAND);
    await h.settle();
    expect(h.fresh()).toEqual([WITHDRAWN_660]);
    expect(await afterTheHold(h)).toEqual([COFFEE_REMOVED_BY_HAND]);
    heardAll(h);
    expect(await byItself(h)).toEqual([]);
  });

  it('[T11][F06] the bill not available as the first line is sent: the line says why there is no total', async () => {
    const h = await readyCallWithRequest();
    appliedOnReady(h);
    h.fakes.register.setAvailability('stale');
    await h.settle();
    expect(h.fresh()).toEqual([FEED_LOSS, WITHDRAWN_STALE]);
    expect(await afterTheHold(h)).toEqual([CONFIRMED_NO_BILL]);
  });

  it('[T11][T14][F06] the lane ended in the same step: the first line says why there is no total, then the outcome with no bill, then the words to pair again and the end', async () => {
    const h = await readyCallWithRequest();
    appliedOnReady(h);
    h.fakes.pairing.endLink('laneCancelled');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([WITHDRAWN_NO_BILL, CONFIRMED_NO_BILL, CANCELLED_ENDS]);
    endedOnce(h);
  });

  it('[T13][F06] the total asked for with 3 and still being said as the request is applied: the two lines, the total in the outcome alone, and no correction of the earlier total', async () => {
    const h = await readyCallWithRequest();
    h.press('3');
    await h.settle();
    expect(h.fresh(), '3').toEqual([TOTAL_1140]);
    appliedOnReady(h);
    await h.settle();
    expect(h.fresh()).toEqual([WITHDRAWN_ALONE]);
    expect(await afterTheHold(h)).toEqual([COFFEE_GONE]);
    expect(await byItself(h), 'a correction').toEqual([]);
  });
});

describe('[T11][F06] between the two lines of a request applied on a ready basket', () => {
  it.each([
    {
      named: 'another item is scanned',
      act: (h: ConversationHarness) => {
        h.fakes.register.scan('BRD');
      },
      said: [COFFEE_GONE_760],
    },
    {
      named: 'the item of the request is scanned again',
      act: (h: ConversationHarness) => {
        h.fakes.register.scan('COF-I');
      },
      said: [COFFEE_AGAIN],
    },
    {
      named: 'the caller presses 6',
      act: (h: ConversationHarness) => {
        h.press('6');
      },
      said: [COFFEE_GONE, COFFEE_GONE],
    },
    {
      named: 'the caller presses 7',
      act: (h: ConversationHarness) => {
        h.press('7');
      },
      said: [COFFEE_GONE, NO_LONGER_READY_660],
    },
    {
      named: 'the caller pauses speech',
      act: (h: ConversationHarness) => {
        h.press('*');
      },
      said: [COFFEE_GONE, PAUSED],
    },
    {
      named: 'the caller starts to speak',
      act: (h: ConversationHarness) => {
        h.speak('what is', false);
      },
      said: [COFFEE_GONE],
    },
  ])(
    '[T11][F06] $named: the outcome still follows, with the total as it is then',
    async ({ act, said }) => {
      const h = await firstLineSent();
      act(h);
      expect(await afterTheHold(h)).toEqual(said);
      heardAll(h);
      expect(await byItself(h)).toEqual([]);
    },
  );

  it('[T13][F06] the bill can no longer be read: the outcome has no total. Once the bill is back the total is not said by itself; 3 gives it', async () => {
    const h = await firstLineSent();
    h.fakes.register.setAvailability('stale');
    expect(await afterTheHold(h)).toEqual([FEED_LOSS, CONFIRMED_NO_BILL]);
    heardAll(h);
    h.fakes.register.setAvailability(null);
    expect(await byItself(h), 'once the bill is back').toEqual([]);
    h.press('3');
    await h.settle();
    expect(h.fresh(), '3').toEqual([TOTAL_660]);
  });

  it('[T13][F06] the bill can no longer be read, and the earlier total was still being said as the request was applied: once the bill is back, the total is said by itself, as the correction of the earlier one', async () => {
    const h = await readyCallWithRequest();
    h.press('3');
    await h.settle();
    expect(h.fresh(), '3').toEqual([TOTAL_1140]);
    appliedOnReady(h);
    await h.settle();
    expect(h.fresh(), 'the first line').toEqual([WITHDRAWN_ALONE]);
    h.fakes.register.setAvailability('stale');
    expect(await afterTheHold(h)).toEqual([FEED_LOSS, CONFIRMED_NO_BILL]);
    heardAll(h);
    h.fakes.register.setAvailability(null);
    expect(await byItself(h), 'once the bill is back').toEqual([TOTAL_660]);
  });

  it('[T13][F06] the prices become incomplete: the outcome names the change, then why there is no total. Once the prices are back the total is not said by itself; 3 gives it', async () => {
    const h = await firstLineSent();
    h.fakes.register.setCompleteness({ prices: false, discounts: true });
    expect(await afterTheHold(h)).toEqual([
      'Instant coffee is no longer on your bill. The total is unavailable, because the price information is incomplete.',
    ]);
    heardAll(h);
    h.fakes.register.setCompleteness({ prices: true, discounts: true });
    expect(await byItself(h), 'once the prices are back').toEqual([]);
    h.press('3');
    await h.settle();
    expect(h.fresh(), '3').toEqual([TOTAL_660]);
  });

  it('[T11][F06] the discount that was applied is taken off again: the outcome is that the register confirmed the request, then the total now. Nothing more is said by itself; 3 gives the total again', async () => {
    const h = await firstLineSent(DISCOUNTED);
    h.fakes.register.setDiscount('COF-I', 0);
    expect(await afterTheHold(h)).toEqual([`${CONFIRMED} ${TOTAL_1140}`]);
    heardAll(h);
    expect(await byItself(h)).toEqual([]);
    h.press('3');
    await h.settle();
    expect(h.fresh(), '3').toEqual([TOTAL_1140]);
  });

  it('[T11][T14][F06] the lane ends: the outcome with no bill, then the words to pair again and the end, with no total', async () => {
    const h = await firstLineSent();
    h.fakes.pairing.endLink('laneReset');
    expect(await byItself(h)).toEqual([CONFIRMED_NO_BILL, RESET_ENDS]);
    endedOnce(h);
  });
});

describe('[T12][F08] the two lines of a request applied on a ready basket, cut into or copied', () => {
  it('[T12][F08] the first line cut into before the outcome is sent: the outcome with the total, then at the next pause the first line again, now with the total', async () => {
    const h = await firstLineSent();
    h.interrupt();
    expect(await afterTheHold(h)).toEqual([COFFEE_GONE]);
    heardAll(h);
    expect(await byItself(h)).toEqual([WITHDRAWN_660]);
  });

  it('[T12][F08] the first line heard and the outcome cut into: at the next pause the outcome again, with the total', async () => {
    const h = await firstLineSent();
    heardAll(h);
    expect(await afterTheHold(h)).toEqual([COFFEE_GONE]);
    h.interrupt();
    expect(await byItself(h)).toEqual([COFFEE_GONE]);
  });

  it('[T12][F08] both cut into: at the next pause both again, each with the total', async () => {
    const h = await firstLineSent();
    expect(await afterTheHold(h)).toEqual([COFFEE_GONE]);
    h.interrupt();
    expect(await byItself(h)).toEqual([WITHDRAWN_660, COFFEE_GONE]);
  });

  it('[T12][F08] the first line heard and the outcome cut into each time it is said: after three repeats it is let go, and the total is not said by itself any more; 6 gives it', async () => {
    const h = await firstLineSent();
    heardAll(h);
    expect(await afterTheHold(h)).toEqual([COFFEE_GONE]);
    for (const time of ['first', 'second', 'third']) {
      h.interrupt();
      expect(await byItself(h), `the ${time} repeat`).toEqual([COFFEE_GONE]);
    }
    h.interrupt();
    expect(await byItself(h), 'after the last repeat was cut into').toEqual([]);
    h.press('6');
    await h.settle();
    expect(h.fresh(), '6').toEqual([COFFEE_GONE]);
  });

  it('[T12][F08] a platform error after the first line: the outcome with the total, then the copy of the first line, with the total', async () => {
    const h = await firstLineSent();
    platformError(h);
    expect(await byItself(h)).toEqual([COFFEE_GONE, WITHDRAWN_660]);
  });

  it('[T12][F08] a platform error after the outcome: the outcome again, with the total', async () => {
    const h = await firstLineSent();
    expect(await afterTheHold(h)).toEqual([COFFEE_GONE]);
    platformError(h);
    expect(await byItself(h)).toEqual([COFFEE_GONE]);
  });
});

const SENDING = 'Sending your request.';
const TOTAL_1240 = 'Your current total is one thousand two hundred forty rupees.';
const COFFEE_OFFER = 'Your bill now shows a discount of forty rupees on instant coffee.';
const PRICES_WHY = 'The total is unavailable, because the price information is incomplete.';
const DISCOUNTS_WHY = 'The total is unavailable, because the discount information is incomplete.';

/** The offer applied on a ready basket, the first line said, and the offer taken off again. */
async function offerTakenOff(): Promise<ConversationHarness> {
  const h = await firstLineSent(DISCOUNTED);
  h.fakes.register.setDiscount('COF-I', 0);
  return h;
}

describe('[T11][F06] the total left out of the first line, and the bill changes before the outcome', () => {
  it('[T11][F06] the discount is taken off again: the outcome ends with the total now, and nothing more is said', async () => {
    const h = await offerTakenOff();
    expect(await afterTheHold(h)).toEqual([`${CONFIRMED} ${TOTAL_1140}`]);
    heardAll(h);
    expect(await byItself(h)).toEqual([]);
  });

  it('[T11][F06] the discounted item is removed: the outcome ends with the total now, and nothing more is said', async () => {
    const h = await firstLineSent(DISCOUNTED);
    h.fakes.register.setQuantity('COF-I', 0);
    expect(await afterTheHold(h)).toEqual([`${CONFIRMED} ${TOTAL_660}`]);
    heardAll(h);
    expect(await byItself(h)).toEqual([]);
  });

  it.each([
    {
      named: 'the prices become incomplete after a removal',
      write: REMOVED,
      complete: { prices: false, discounts: true },
      said: `Instant coffee is no longer on your bill. ${PRICES_WHY}`,
    },
    {
      named: 'the discounts become incomplete after a removal',
      write: REMOVED,
      complete: { prices: true, discounts: false },
      said: `Instant coffee is no longer on your bill. ${DISCOUNTS_WHY}`,
    },
    {
      named: 'the prices become incomplete after the offer was applied',
      write: DISCOUNTED,
      complete: { prices: false, discounts: true },
      said: `${COFFEE_OFFER} ${PRICES_WHY}`,
    },
    {
      named: 'the discounts become incomplete after the offer was applied',
      write: DISCOUNTED,
      complete: { prices: true, discounts: false },
      said: `${CONFIRMED} ${DISCOUNTS_WHY}`,
    },
  ])(
    '[T11][F06] $named: the outcome ends with why there is no total, once; it states no total, so none is said by itself once the information is complete again',
    async ({ write, complete, said }) => {
      const h = await firstLineSent(write);
      h.fakes.register.setCompleteness(complete);
      expect(await afterTheHold(h)).toEqual([said]);
      h.fakes.register.setCompleteness({ prices: true, discounts: true });
      expect(await byItself(h), 'once it is complete again').toEqual([]);
    },
  );

  it.each([
    { reason: 'stale', said: [FEED_LOSS, CONFIRMED_NO_BILL] },
    // Updates that were missed have no notice of their own.
    { reason: 'gap', said: [CONFIRMED_NO_BILL] },
  ] as const)(
    '[T11][T13][F06] the discount is taken off again and the bill can no longer be read ($reason): nothing is added to the outcome, which says that bill details are unavailable',
    async ({ reason, said }) => {
      const h = await offerTakenOff();
      h.fakes.register.setAvailability(reason);
      expect(await afterTheHold(h)).toEqual(said);
      heardAll(h);
      expect(await byItself(h)).toEqual([]);
    },
  );

  it('[T11][T14][F06] the discount is taken off again and the lane ends: nothing is added to the outcome, then the words to pair again and the end, with no amount', async () => {
    const h = await offerTakenOff();
    h.fakes.pairing.endLink('laneReset');
    expect(await byItself(h)).toEqual([CONFIRMED_NO_BILL, RESET_ENDS]);
    endedOnce(h);
  });

  it('[T11][F06] the discount is taken off again, then Ready and End: nothing is added to the outcome, then the closing words and the end, with no amount', async () => {
    const h = await offerTakenOff();
    h.fakes.register.setState('READY');
    h.fakes.register.setState('CLOSED');
    announce(h, { kind: 'checkoutCompleted' });
    expect(await byItself(h)).toEqual([CONFIRMED_NO_BILL, CLOSING]);
    endedOnce(h);
  });

  it('[T11][F06] bread is scanned while an outcome whose own words give the total is still being said: that total is corrected by itself', async () => {
    const h = await firstLineSent();
    expect(await afterTheHold(h)).toEqual([COFFEE_GONE]);
    h.fakes.register.scan('BRD');
    expect(await byItself(h)).toEqual(['Your current total is seven hundred sixty rupees.']);
  });

  it('[T11][F06] the discount is taken off again, and bread is scanned while the outcome is still being said: its total is corrected by itself, as any total still being said', async () => {
    const h = await offerTakenOff();
    expect(await afterTheHold(h)).toEqual([`${CONFIRMED} ${TOTAL_1140}`]);
    h.fakes.register.scan('BRD');
    expect(await byItself(h)).toEqual([TOTAL_1240]);
  });

  it('[T11][F06] a second request later on the same call, met by hand: its outcome is worded as ever, with nothing added', async () => {
    const h = await firstLineSent();
    expect(await afterTheHold(h)).toEqual([COFFEE_GONE]);
    heardAll(h);
    expect(await byItself(h)).toEqual([]);

    await sendRemovalOfFirstItem(h);
    heardAll(h);
    h.fresh();
    const second = h.fakes.requests.sent().at(-1);
    if (second === undefined || second.requestId === sentRequest(h).requestId) {
      throw new Error('expected a second request');
    }
    const removed = h.fakes.register.setQuantity('RIC', 0);
    expect(removed.lineId, 'the line of the second request').toBe(lineChange(second).lineId);
    h.fakes.requests.update(second.requestId, {
      status: 'VERIFIED',
      origin: 'MANUAL',
      observed: { revision: 1, lineVersion: removed.version, quantity: 0, discountPaise: 0 },
    });
    expect(await byItself(h)).toEqual(['Rice was already removed from your bill.']);
  });
});

describe('[T12][F08] the outcome that gives the total left out of the first line, cut into', () => {
  /** The offer applied and taken off again; the outcome said and cut into, the first line heard. */
  async function outcomeCutInto(): Promise<ConversationHarness> {
    const h = await offerTakenOff();
    heardAll(h);
    expect(await afterTheHold(h), 'the outcome').toEqual([`${CONFIRMED} ${TOTAL_1140}`]);
    h.interrupt();
    return h;
  }

  it('[T12][F08] at the next pause the outcome again, with the total', async () => {
    const h = await outcomeCutInto();
    expect(await byItself(h)).toEqual([`${CONFIRMED} ${TOTAL_1140}`]);
  });

  it('[T12][F08] the prices become incomplete before the next pause: the outcome again, with why there is no total', async () => {
    const h = await outcomeCutInto();
    h.fakes.register.setCompleteness({ prices: false, discounts: true });
    expect(await byItself(h)).toEqual([`${CONFIRMED} ${PRICES_WHY}`]);
  });

  it('[T12][F08] the outcome said with its own total and cut into, then the discount taken off before the next pause: the outcome again, which ends with the total now', async () => {
    const h = await firstLineSent(DISCOUNTED);
    heardAll(h);
    expect(await afterTheHold(h), 'the outcome').toEqual([
      `${COFFEE_OFFER} Your current total is one thousand one hundred rupees.`,
    ]);
    h.interrupt();
    h.fakes.register.setDiscount('COF-I', 0);
    const said = await byItself(h);
    expect(said[0], 'the outcome again').toBe(`${CONFIRMED} ${TOTAL_1140}`);
    // The discount told before the cut may still be corrected after it; the total is said once.
    expect(
      said.filter((line) => line.includes('total')),
      'lines that give the total',
    ).toHaveLength(1);
  });

  it('[T12][F08] an outcome whose own words give the total cut into, then bread scanned before the next pause: the outcome again, with the total as it is then, said once', async () => {
    const h = await firstLineSent();
    heardAll(h);
    expect(await afterTheHold(h), 'the outcome').toEqual([COFFEE_GONE]);
    h.interrupt();
    h.fakes.register.scan('BRD');
    expect(await byItself(h)).toEqual([COFFEE_GONE_760]);
  });

  it('[T12][F08] the discount applied again before the next pause: the outcome again, whose own words give the total, said once', async () => {
    const h = await outcomeCutInto();
    h.fakes.register.setDiscount('COF-I', 4_000);
    expect(await byItself(h)).toEqual([
      `${COFFEE_OFFER} Your current total is one thousand one hundred rupees.`,
    ]);
  });
});

/** A repeat asked for in speech, before the quiet after the caller's words has run out. */
const BY_SPEECH: SaidAgain = {
  by: 'a spoken repeat',
  ask: async (h) => {
    h.intents.script('Say that again.', { kind: 'intent', intent: { kind: 'repeat' } });
    h.speak('Say that again.');
    await h.settle();
  },
};

describe.each([BY_SEVEN, BY_SPEECH])(
  '[T12][F03][F08] the outcome of a request applied on a ready basket, then $by',
  ({ by, ask }) => {
    /** The outcome, which must be these words, said and cut into, with the first line heard. */
    async function cutInto(h: ConversationHarness, outcome: string): Promise<void> {
      heardAll(h);
      expect(await afterTheHold(h), 'the outcome').toEqual([outcome]);
      h.interrupt();
      await h.settle();
      expect(h.fresh(), 'what is said for the cut').toEqual([]);
    }

    /** Asks for the repeat: these lines alone are said for it, and nothing after them. */
    async function repeatSays(h: ConversationHarness, lines: readonly string[]): Promise<void> {
      await ask(h);
      expect(h.fresh(), `what ${by} says`).toEqual(lines);
      expect(await byItself(h), 'what is said after it').toEqual([]);
    }

    it(`[T12][F03][F08] the outcome ended with the total left out of the first line and was cut into: ${by} says it once, whole, and not its own words again`, async () => {
      const h = await offerTakenOff();
      await cutInto(h, `${CONFIRMED} ${TOTAL_1140}`);
      await repeatSays(h, [`${CONFIRMED} ${TOTAL_1140}`]);
    });

    it(`[T12][F03][F08] the same, with bread scanned after the cut: ${by} says the outcome once, with the total as it is then`, async () => {
      const h = await offerTakenOff();
      await cutInto(h, `${CONFIRMED} ${TOTAL_1140}`);
      h.fakes.register.scan('BRD');
      await repeatSays(h, [`${CONFIRMED} ${TOTAL_1240}`]);
    });

    it.each([
      {
        named: 'the coffee removed',
        write: REMOVED,
        own: 'Instant coffee is no longer on your bill.',
      },
      { named: 'the offer applied', write: DISCOUNTED, own: COFFEE_OFFER },
    ])(
      `[T12][F03][F08] $named, and the outcome ended with why there is no total, as the prices are incomplete, and was cut into: ${by} says it once, whole, and not its own words again`,
      async ({ write, own }) => {
        const h = await firstLineSent(write);
        h.fakes.register.setCompleteness({ prices: false, discounts: true });
        await cutInto(h, `${own} ${PRICES_WHY}`);
        await repeatSays(h, [`${own} ${PRICES_WHY}`]);
      },
    );

    it(`[T12][F03][F08] the request met by hand, so the first line had the total and the outcome has its own words alone, and was cut into: ${by} says it once`, async () => {
      const h = await readyCallWithRequest();
      expect(await byItself(h), 'what is said before the write').toEqual([]);
      appliedOnReady(h, REMOVED_BY_HAND);
      await h.settle();
      expect(h.fresh(), 'the first line').toEqual([WITHDRAWN_660]);
      await cutInto(h, COFFEE_REMOVED_BY_HAND);
      await repeatSays(h, [COFFEE_REMOVED_BY_HAND]);
    });

    it(`[T12][F03][F08] the outcome's own words gave the total, and it was cut into: ${by} says it once`, async () => {
      const h = await firstLineSent();
      await cutInto(h, COFFEE_GONE);
      await repeatSays(h, [COFFEE_GONE]);
    });

    it(`[T12][F03][F08] the outcome ended with the total left out of the first line and was heard to the end: ${by} says the status of the request, in one line`, async () => {
      const h = await offerTakenOff();
      heardAll(h);
      expect(await afterTheHold(h), 'the outcome').toEqual([`${CONFIRMED} ${TOTAL_1140}`]);
      heardAll(h);
      expect(await byItself(h), 'what is said before the repeat').toEqual([]);
      await ask(h);
      // Whether the total follows the status here is not checked.
      expect(h.fresh(), `what ${by} says`).toEqual([expect.stringMatching(`^${CONFIRMED}`)]);
      expect(await byItself(h), 'what is said after it').toEqual([]);
    });

    it(`[T12][F03][F08] the outcome ended with the total left out of the first line and was cut into, then another request sent before the next pause: ${by} says the kept outcome once, then the status of the new request`, async () => {
      const h = await offerTakenOff();
      await cutInto(h, `${CONFIRMED} ${TOTAL_1140}`);
      await sendRemovalOfFirstItem(h);
      expect(h.fakes.requests.sent(), 'the requests sent').toHaveLength(2);
      expect(h.fresh().at(-1), 'the last line said').toBe(SENDING);
      await repeatSays(h, [`${CONFIRMED} ${TOTAL_1140}`, SENDING]);
    });
  },
);

/* ------------------------------------------------------------------------------------------ *
 * What no line says
 * ------------------------------------------------------------------------------------------ */

/** The words no line may say (docs/FEATURES.md, F06 and "What is never said"). */
const PAID = /\bpaid\b|\bpayment verified\b/i;
/** No line after the welcome says any of these. */
const PAYMENT = /\bpa(id|y|yment)\b/i;

/**
 * Fails if a line sent says paid or payment verified, or if a line after the welcome says paid, pay
 * or payment. The welcome asks the caller not to say payment details, as it must.
 */
function expectNoPayment(h: ConversationHarness): void {
  const said = h.said();
  expect(said[0], 'the first line sent').toBe(welcome());
  expect(
    said.filter((line) => PAID.test(line)),
    'lines that say paid or payment verified',
  ).toEqual([]);
  expect(
    said.slice(1).filter((line) => PAYMENT.test(line)),
    'lines after the welcome that say paid, pay or payment',
  ).toEqual([]);
}

describe('[T11] what no line says, over whole calls', () => {
  it('[T11] a staffed call with a request verified, Ready, an edit, Ready again and End, and one ended by a reset with a request open: no line says paid or payment verified, and no line after the welcome, which asks the caller not to say payment details, says paid, pay or payment', async () => {
    const h = await callWithRequest();
    const request = sentRequest(h);
    h.fakes.requests.update(request.requestId, { status: 'DELIVERED' });
    await h.settle();
    expect(h.fresh(), 'the receipt').toEqual([ON_SCREEN]);
    verifiedOnTheWrite(h, request);
    await h.settle(1_000);
    expect(h.fresh(), 'the verified outcome').toEqual([COFFEE_GONE]);
    heardAll(h);
    h.fakes.register.setState('READY');
    announce(h, { kind: 'basketReady' });
    await h.settle();
    expect(h.fresh(), 'Ready').toEqual([READY_660]);
    heardAll(h);
    h.fakes.register.scan('BRD');
    h.fakes.register.setState('SCANNING');
    announce(h, { kind: 'reviewWithdrawn' });
    await h.settle();
    expect(h.fresh(), 'the edit after Ready').toEqual([WITHDRAWN_760]);
    heardAll(h);
    h.fakes.register.setState('READY');
    announce(h, { kind: 'basketReady' });
    await h.settle();
    expect(h.fresh(), 'Ready again').toEqual([READY_760]);
    heardAll(h);
    h.fakes.register.setState('CLOSED');
    announce(h, { kind: 'checkoutCompleted' });
    await h.settle(5_000);
    expect(h.fresh(), 'End').toEqual([CLOSING]);
    endedOnce(h);
    expectNoPayment(h);

    const reset = await callWithRequest();
    const open = sentRequest(reset);
    reset.fakes.requests.update(open.requestId, { status: 'DELIVERED' });
    await reset.settle();
    expect(reset.fresh(), 'the receipt').toEqual([ON_SCREEN]);
    laneResetWithRequestOpen(reset, open);
    await reset.settle(5_000);
    expect(reset.fresh(), 'the reset').toEqual([CANCELLED_BY_RESET, RESET_ENDS]);
    endedOnce(reset);
    expectNoPayment(reset);
  });
});
