import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { FlowSession } from '../../session/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import { MENU_LEFT } from '../guided/index.js';
import {
  RICE,
  coalesceMs,
  hearToTheEnd,
  itemLineOf,
  offerWithdrawal,
  sendRemoval,
} from '../controller/key-lines-support.js';
import {
  sendRemovalOfFirstItem,
  soloCall,
  type ConversationHarness,
} from '../controller/test-support.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from '../pause/words.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import {
  COFFEE_GONE,
  FINISHED,
  GUIDANCE,
  GUIDANCE_PAUSED,
  HOUR,
  QUIET,
  READY_1140,
  READY_1140_PAUSED,
  announce,
  approve,
  ended,
  fromPlatform,
  heardAll,
  loggedAs,
  openRequest,
  verify,
} from './test-support.js';

/*
 * "Ask about another item, or say, I'm finished.", on a whole call in a solo demo with the solo
 * dialog that a call is built with (docs/FEATURES.md, F06, "Solo mode"; docs/EDGE_CASES.md,
 * EC-SOLO-07): after every request that closes, right after its outcome and once, and not where a
 * caller who is finished, by those words or by 8, would get no review total. While speech is paused
 * the line names star and 8 in place of the words, which would be dropped.
 */

const READY_660 =
  'Your basket is marked ready for checkout. Your current total is six hundred sixty rupees. Say repeat to hear it again.';

const EXPIRED =
  'Your request for instant coffee expired before the cashier acted on it. You can make a new request.';
const REVIEWED = 'The cashier reviewed your request and made no change.';
const DEMO_HELP =
  'Press 0 to hear these keys again, 3 for the total, 4 for the latest changes, 5 for discounts, 6 for your request status, 7 to repeat the last answer, 8 for a review total, 9 to have the simulated cashier review your request, star to pause speech, or the hash key for the keypad menu.';
const RICE_READBACK =
  'Rice, 5 kg bag. The bill shows one bag. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const CANCELLED = 'Request cancelled. Nothing was sent.';

/** A solo call with the removal of instant coffee sent, every line so far heard. */
async function sentCall(
  options: Parameters<typeof soloCall>[0] = {},
): Promise<ConversationHarness> {
  const h = await soloCall(options);
  await sendRemovalOfFirstItem(h);
  await h.settle(2_000);
  heardAll(h);
  h.fresh();
  return h;
}

/** A call whose request was just verified: its outcome waits out the coalescing window. */
async function verifiedCall(): Promise<ConversationHarness> {
  const h = await sentCall();
  approve(h);
  verify(h);
  return h;
}

/** The status of the latest request, as 6 gives it. */
const statusNow = (h: ConversationHarness): string =>
  requestStatusAnswer(h.fakes.request.latest(), h.fakes.query.view());

describe('[F06] after a resolved request', () => {
  it('[F06] approved and verified: the verified outcome, held for its write, then at once the line, and once', async () => {
    const h = await verifiedCall();
    await h.settle(coalesceMs(h) - 1);
    expect(h.fresh(), 'while the outcome is held').toEqual([]);
    await h.settle(1);
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE]);
    await h.settle(HOUR);
    expect(h.fresh()).toEqual([]);
    expect(ended(h), 'no countdown starts').toBe(false);
  });

  const CLOSED: readonly { readonly name: string; readonly changes: Partial<Request> }[] = [
    { name: 'REVIEWED_NO_CHANGE', changes: { status: 'REVIEWED_NO_CHANGE' } },
    { name: 'EXPIRED', changes: { status: 'EXPIRED', expiredReason: 'timeout' } },
    { name: 'FAILED', changes: { status: 'FAILED', failedReason: 'registerRejected' } },
    { name: 'STALE', changes: { status: 'STALE' } },
    { name: 'DECLINED', changes: { status: 'DECLINED', decision: 'declined' } },
  ];

  it.each(CLOSED)(
    '[F06] closed as $name: its outcome, then the line, once',
    async ({ changes }) => {
      const h = await sentCall();
      h.fakes.requests.update(openRequest(h).requestId, changes);
      await h.settle(5_000);
      const said = h.fresh();
      expect(said).toEqual([statusNow(h), GUIDANCE]);
      await h.settle(HOUR);
      expect(h.fresh()).toEqual([]);
    },
  );

  it('[F06] withdrawn with 6 and a fresh 1: that it was withdrawn, then the line, once', async () => {
    const h = await soloCall();
    await sendRemoval(h);
    await offerWithdrawal(h);
    await hearToTheEnd(h);
    h.press('1');
    await h.settle(5_000);
    expect(h.fakes.request.latest()?.status).toBe('WITHDRAWN');
    expect(h.fresh()).toEqual([statusNow(h), GUIDANCE]);
  });

  it('[F06] withdrawn on a checkout still marked ready: the line, which starts no closing quiet; 8 then gives the review total, and that one does', async () => {
    const h = await soloCall();
    await sendRemoval(h);
    // The harness's lane takes 8 only with no request open, so the checkout is marked ready by hand.
    h.fakes.register.setState('READY');
    announce(h, { kind: 'basketReady' });
    await h.settle(2_000);
    expect(h.fresh()).toEqual([READY_1140]);
    await offerWithdrawal(h);
    await hearToTheEnd(h);
    h.press('1');
    await h.settle(5_000);
    expect(h.fakes.request.latest()?.status).toBe('WITHDRAWN');
    expect(h.fakes.query.view()).toMatchObject({ state: 'READY' });
    expect(h.fresh()).toEqual([statusNow(h), GUIDANCE]);
    await h.settle(HOUR);
    expect(h.fresh()).toEqual([]);
    expect(ended(h), 'however long the silence').toBe(false);

    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
    const quiet = estimatedSpeakingMs(READY_1140) + QUIET;
    await h.settle(quiet - 1);
    expect(ended(h)).toBe(false);
    await h.settle(1);
    expect(h.fresh()).toEqual([FINISHED]);
    expect(ended(h)).toBe(true);
  });

  it('[F06] expired while an offer to withdraw it waits for its key: its outcome, the line, then that the status changed, so that it was not withdrawn; 6 then gives its status, and 8 the review total', async () => {
    const h = await soloCall();
    await sendRemoval(h);
    await offerWithdrawal(h);
    await hearToTheEnd(h);
    h.fakes.requests.update(openRequest(h).requestId, {
      status: 'EXPIRED',
      expiredReason: 'timeout',
    });
    await h.settle(5_000);
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.fresh()).toEqual([
      EXPIRED,
      GUIDANCE,
      'The status of your request changed, so it was not withdrawn. You can ask for its status.',
    ]);
    h.press('6');
    await h.settle(5_000);
    expect(h.fresh(), '6').toEqual([EXPIRED]);
    h.press('8');
    await h.settle();
    expect(h.fresh(), '8').toEqual([READY_1140]);
  });

  it('[F06] each of two requests gets its own', async () => {
    const h = await verifiedCall();
    await h.settle(5_000);
    heardAll(h);
    h.fresh();
    await sendRemovalOfFirstItem(h);
    heardAll(h);
    h.fresh();
    h.fakes.requests.update(openRequest(h).requestId, { status: 'REVIEWED_NO_CHANGE' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([statusNow(h), GUIDANCE]);
  });

  it('[F06] while the request is open, in each of its states, the line is not said', async () => {
    const h = await sentCall();
    h.fakes.requests.update(openRequest(h).requestId, { status: 'DELIVERED' });
    h.fakes.requests.update(openRequest(h).requestId, { status: 'DISCUSS' });
    approve(h);
    h.fakes.requests.update(openRequest(h).requestId, { status: 'UNCERTAIN' });
    await h.settle(HOUR);
    expect(h.fresh()).not.toContain(GUIDANCE);
  });

  it('[F06] a draft cancelled with 2 is no resolved request: the line is not said', async () => {
    const h = await soloCall();
    h.press('#12');
    await h.settle();
    h.press('2');
    await h.settle(5_000);
    expect(h.callSession.gate.pending()).toBeNull();
    expect(h.said()).not.toContain(GUIDANCE);
    expect(loggedAs(h, 'speechRenderEmpty'), 'nor queued').toEqual([]);
  });

  it('[F06][F08] 7 after it gives the request’s status, and not the line again', async () => {
    const h = await verifiedCall();
    await h.settle(5_000);
    heardAll(h);
    h.fresh();
    h.press('7');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE]);
  });

  it('[F06][F08] cut into while both may still be being said: both are said again, in their order', async () => {
    const h = await verifiedCall();
    await h.settle(coalesceMs(h));
    h.fresh();
    h.interrupt();
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE]);
  });

  it('[F06] a copy that is sent again after a platform error has the same words', async () => {
    const h = await verifiedCall();
    await h.settle(coalesceMs(h));
    h.fresh();
    fromPlatform(h, { type: 'error', description: 'a fault' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([GUIDANCE]);
  });
});

describe('[F06][T12] the line after a resolved request while speech is paused', () => {
  /** A call with a request sent and speech paused, every line so far heard. */
  async function pausedCall(
    options: Parameters<typeof soloCall>[0] = {},
  ): Promise<ConversationHarness> {
    const h = await sentCall(options);
    h.press('*');
    await h.settle(5_000);
    expect(h.callSession.paused()).toBe(true);
    expect(h.fresh()).toEqual([SPEECH_PAUSED]);
    heardAll(h);
    return h;
  }

  function closeUnchanged(h: ConversationHarness): void {
    h.fakes.requests.update(openRequest(h).requestId, { status: 'REVIEWED_NO_CHANGE' });
  }

  it('[F06][T12] paused before the request closes: the outcome, then the line that names star and 8, once; 8 gives the review total, with the key to hear it again', async () => {
    const h = await pausedCall();
    closeUnchanged(h);
    await h.settle(5_000);
    expect(h.fresh()).toEqual([REVIEWED, GUIDANCE_PAUSED]);
    await h.settle(HOUR);
    expect(h.fresh()).toEqual([]);
    h.press('8');
    await h.settle();
    expect(h.fresh(), '8').toEqual([READY_1140_PAUSED]);
  });

  it('[F06][T12] star resumes speech after that line, and "I\'m finished." then gives the review total', async () => {
    const h = await pausedCall();
    closeUnchanged(h);
    await h.settle(5_000);
    expect(h.fresh()).toEqual([REVIEWED, GUIDANCE_PAUSED]);
    heardAll(h);
    h.speak("I'm finished.");
    await h.settle(5_000);
    expect(h.fresh(), 'dropped while paused').toEqual([]);
    h.press('*');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([SPEECH_RESUMED]);
    h.speak("I'm finished.");
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
  });

  it('[F06][T12] paused while the outcome was held: the line is worded for the pause', async () => {
    const h = await verifiedCall();
    h.press('*');
    await h.settle(5_000);
    // An outcome goes out before an answer, such as the pause message.
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE_PAUSED, SPEECH_PAUSED]);
  });

  it('[F06][T12] paused, and resumed while the outcome was held: the line as it is with speech on', async () => {
    const h = await pausedCall();
    approve(h);
    verify(h);
    await h.settle(coalesceMs(h) - 1);
    expect(h.fresh(), 'while the outcome is held').toEqual([]);
    h.press('*');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE, SPEECH_RESUMED]);
  });

  it('[F06][T12] a copy that is sent again after a platform error is worded for the state it is sent in', async () => {
    const h = await verifiedCall();
    await h.settle(coalesceMs(h));
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE]);
    fromPlatform(h, { type: 'error', description: 'a fault' });
    h.press('*');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([GUIDANCE_PAUSED, SPEECH_PAUSED]);
  });

  it('[F06][T12] whether speech is paused cannot be read: the outcome in full, and no line', async () => {
    const h = await sentCall({
      parts: (real) => {
        const { solo } = real;
        if (solo === undefined) throw new Error('expected the solo dialog');
        return {
          ...real,
          solo: {
            ...solo,
            started(call) {
              const unreadable = {
                value: (): never => {
                  throw new Error('a fault whose words no log line may hold');
                },
              };
              const session = Object.create(call.session, { paused: unreadable }) as FlowSession;
              solo.started({ ...call, session });
            },
          },
        };
      },
    });
    closeUnchanged(h);
    await h.settle(5_000);
    expect(h.fresh()).toEqual([REVIEWED]);
    expect(loggedAs(h, 'speechRenderEmpty')).toHaveLength(1);
    await h.settle(HOUR);
    expect(h.fresh()).toEqual([]);
  });

  it('[F06][T12] the keypad menu is open as the request closes: the outcome in full, and no line then nor once the menu is left', async () => {
    const h = await pausedCall();
    h.press('#');
    await h.settle();
    h.fresh();
    closeUnchanged(h);
    await h.settle(5_000);
    expect(h.fresh()).toEqual([REVIEWED]);
    h.press('0');
    await h.settle(5_000);
    expect(h.fresh(), 'the menu is left').toEqual([MENU_LEFT]);
    expect(h.callSession.paused()).toBe(true);
    expect(loggedAs(h, 'speechRenderEmpty')).toHaveLength(1);
  });

  it('[F06][T12] a readback was opened while the outcome was held: the outcome in full, then the readback, and no line then nor once the draft is cancelled', async () => {
    const h = await pausedCall();
    approve(h);
    verify(h);
    h.press('#12');
    expect(h.callSession.gate.pending()?.subject.kind).toBe('draft');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([
      COFFEE_GONE,
      'Rice, 5 kg bag. The bill shows one bag. Ask the cashier to remove this item from the bill? Press 1 for yes, 2 for no.',
    ]);
    h.press('2');
    await h.settle(5_000);
    expect(h.fresh(), 'the draft is cancelled').toEqual([CANCELLED]);
    expect(h.callSession.paused()).toBe(true);
    expect(loggedAs(h, 'speechRenderEmpty')).toHaveLength(1);
  });
});

describe('[F06] whether the line after a resolved request is said is decided as it is sent: not where a caller who is finished would get no review total, or where 8 was pressed and its review total is still to come', () => {
  /** Fails unless one line was dropped with no words, logged as every such line is. */
  function droppedOne(h: ConversationHarness): void {
    expect(loggedAs(h, 'speechRenderEmpty')).toMatchObject([
      { priority: 'outcome', msg: 'speech rendered empty' },
    ]);
  }

  it('[F06] the keypad menu was opened while the outcome was held: the outcome in full, then the item, and the line not then nor once the menu is left', async () => {
    const h = await verifiedCall();
    const item = itemLineOf(h, 'opened', RICE);
    h.press('#');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE, item]);
    droppedOne(h);
    h.press('0');
    await h.settle(5_000);
    expect(h.fresh(), 'nor once the menu is left').toEqual([MENU_LEFT]);
  });

  it('[F06] the request closed while the keypad menu was open: the outcome in full, and the line not then nor once the menu is left; 0 then names 8, and 8 gives the review total', async () => {
    const h = await sentCall();
    h.press('#');
    await h.settle();
    h.fresh();
    h.fakes.requests.update(openRequest(h).requestId, { status: 'REVIEWED_NO_CHANGE' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([REVIEWED]);
    droppedOne(h);
    h.press('0');
    await h.settle(5_000);
    expect(h.fresh(), 'the menu is left').toEqual([MENU_LEFT]);
    h.press('0');
    await h.settle(5_000);
    expect(h.fresh(), '0 outside the menu').toEqual([DEMO_HELP]);
    h.press('8');
    await h.settle();
    expect(h.fresh(), '8').toEqual([READY_1140]);
    droppedOne(h);
  });

  it('[F06] a readback was opened while the outcome was held: the outcome in full, then the readback, and the line not then nor once the draft is cancelled', async () => {
    const h = await verifiedCall();
    h.press('#12');
    expect(h.callSession.gate.pending()?.subject.kind).toBe('draft');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE, RICE_READBACK]);
    droppedOne(h);
    h.press('2');
    await h.settle(5_000);
    expect(h.fresh(), 'the draft is cancelled').toEqual([CANCELLED]);
    droppedOne(h);
  });

  it('[F06] a readback was already open as the request closed: the outcome in full, and the line not then nor once the draft is cancelled', async () => {
    const h = await verifiedCall();
    await h.settle(5_000);
    heardAll(h);
    h.press('#12');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE, RICE_READBACK]);
    // No change can be drafted while a request is open, so the request book is moved by hand.
    const latest = h.fakes.request.latest();
    if (latest === null) throw new Error('expected a request');
    h.fakes.requests.update(latest.requestId, { status: 'EXPIRED', expiredReason: 'timeout' });
    expect(h.callSession.gate.pending()?.subject.kind).toBe('draft');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([EXPIRED]);
    droppedOne(h);
    h.press('2');
    await h.settle(5_000);
    expect(h.fresh(), 'the draft is cancelled').toEqual([CANCELLED]);
    droppedOne(h);
  });

  it('[F06] cut into, then the keypad menu: the outcome is said again in the menu, in full, and the line not then nor once the menu is left', async () => {
    const h = await cutCall();
    const item = itemLineOf(h, 'opened', RICE);
    h.press('#');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([item, COFFEE_GONE]);
    droppedOne(h);
    h.press('0');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([MENU_LEFT]);
    droppedOne(h);
  });

  it('[F06] 8 was pressed while the outcome was held: the outcome, then the review total', async () => {
    const h = await verifiedCall();
    h.press('8');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE, READY_660]);
    droppedOne(h);
  });

  it('[F06] a request is open again as it is sent', async () => {
    const h = await verifiedCall();
    // No caller can send one within the coalescing window, so the request book is moved by hand. The
    // newer status takes the place of the held outcome.
    const latest = h.fakes.request.latest();
    if (latest === null) throw new Error('expected a request');
    h.fakes.requests.update(latest.requestId, { status: 'QUEUED' });
    await h.settle(coalesceMs(h));
    expect(h.fresh()).toEqual(['Sending your request.']);
    droppedOne(h);
  });

  it('[F06] the basket went while the outcome was held', async () => {
    const h = await verifiedCall();
    h.fakes.pairing.deliver({ kind: 'link', link: null });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE]);
    droppedOne(h);
  });

  /** The outcome and the line were just said, and the caller cut into both: both are kept. */
  async function cutCall(): Promise<ConversationHarness> {
    const h = await verifiedCall();
    await h.settle(coalesceMs(h));
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE]);
    h.interrupt();
    return h;
  }

  it('[F06] cut into, then 8: the review total at once, then, after the quiet window, the outcome and the line again, as nothing asked for is still to come', async () => {
    const h = await cutCall();
    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([READY_660]);
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE]);
    expect(loggedAs(h, 'speechRenderEmpty')).toEqual([]);
  });

  it('[F06] cut into, then 8 and 7 at once, which brings the outcome forward: the line is left out, as the review total is still to come', async () => {
    const h = await cutCall();
    h.press('87');
    await h.settle(5_000);
    // 7 gets no line of its own while an answer waits: the review total is said once.
    expect(h.fresh()).toEqual([COFFEE_GONE, READY_660]);
    droppedOne(h);
  });

  it('[F06] cut into, then 8 whose review total loses its offer to the keypad menu, left again: the outcome and the line are said again', async () => {
    const h = await cutCall();
    const item = itemLineOf(h, 'opened', RICE);
    h.press('8#');
    await h.settle();
    expect(h.fresh()).toEqual([READY_660.replace(' Say repeat to hear it again.', ''), item]);
    h.press('0');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([MENU_LEFT, COFFEE_GONE, GUIDANCE]);
  });

  it('[F06] cut into, then 8 on a checkout that is scanning again as the review total is sent: the outcome and the line are said again', async () => {
    const h = await cutCall();
    h.press('8');
    h.fakes.register.setState('SCANNING');
    await h.settle();
    expect(h.fresh()).toEqual([
      'Your basket is no longer marked ready. Your current total is six hundred sixty rupees. Say repeat to hear it again.',
    ]);
    await h.settle(5_000);
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE]);
  });

  it('[F06] a review total that was asked for before the request does not keep it from being said', async () => {
    const h = await soloCall();
    h.press('8');
    await h.settle(2_000);
    await sendRemovalOfFirstItem(h);
    heardAll(h);
    h.fresh();
    h.fakes.requests.update(openRequest(h).requestId, { status: 'REVIEWED_NO_CHANGE' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([statusNow(h), GUIDANCE]);
    // 8 gives the review total on a checkout still marked ready.
    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
  });
});
