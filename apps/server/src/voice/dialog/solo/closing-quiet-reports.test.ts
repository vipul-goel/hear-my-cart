import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  type PlaybackTracker,
} from '../../session/index.js';
import { RECEIPT_OUTSTANDING } from '../../templates/outcomes/index.js';
import { COFFEE } from '../controller/key-lines-support.js';
import {
  sendRemovalOfFirstItem,
  soloCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from '../controller/test-support.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import { createSoloDialog, type SoloDialog } from './index.js';
import {
  FINISHED,
  HOUR,
  QUIET,
  READY_1140,
  TOTAL_1140,
  announce,
  ended,
  fromPlatform,
  heardAll,
  logged,
  loggedAs,
  openRequest,
} from './test-support.js';

/*
 * The quiet after the review total that ends a solo demo, on a whole call whose playback tracker
 * reports lines as finished, as a call typed at a terminal has them: the quiet counts from the
 * report, is never shorter than its setting, and a report does nothing but bring the end nearer. The
 * same calls with the trackers a phone call can have, which report nothing, end by the estimate to the
 * millisecond (docs/FEATURES.md, F06, "Solo mode"). Without reports: `closing-quiet.test.ts`.
 */

const TOTAL_MS = estimatedSpeakingMs(READY_1140);
const NOTICE_MS = estimatedSpeakingMs(RECEIPT_OUTSTANDING);

/** A solo call with nothing reported yet. Its first lines have long been spoken. */
async function quietCall(
  options: Omit<ConversationHarnessOptions, 'start'> = {},
): Promise<ConversationHarness> {
  const h = await soloCall(options);
  await h.settle(60_000);
  return h;
}

/** 8, and the review total said. */
async function reviewTotal(h: ConversationHarness): Promise<void> {
  h.press('8');
  await h.settle();
  expect(h.fresh().at(-1)).toBe(READY_1140);
}

/** The tracker reports the line sent last as finished. */
function lastFinished(h: ConversationHarness): void {
  h.tracker.finish();
}

/** Fails unless the call ends `ms` from now, not 1 ms before, with the closing words alone. */
async function endsIn(h: ConversationHarness, ms: number): Promise<void> {
  await h.settle(ms - 1);
  expect(h.fresh(), '1 ms before').toEqual([]);
  expect(ended(h), '1 ms before').toBe(false);
  await h.settle(1);
  expect(h.fresh()).toEqual([FINISHED]);
  expect(h.types().filter((type) => type === 'end')).toHaveLength(1);
  expect(h.types().at(-1)).toBe('end');
}

async function staysOn(h: ConversationHarness): Promise<void> {
  await h.settle(HOUR);
  expect(h.said()).not.toContain(FINISHED);
  expect(ended(h)).toBe(false);
}

/** A line that the call says by itself, with no input of the caller. It may be lost in the send. */
async function byItself(h: ConversationHarness): Promise<void> {
  const other = await soloCall();
  await sendRemovalOfFirstItem(other);
  announce(h, { kind: 'receiptOutstanding', requestId: openRequest(other).requestId });
  await h.settle();
}

async function saysByItself(h: ConversationHarness): Promise<void> {
  await byItself(h);
  expect(h.fresh()).toEqual([RECEIPT_OUTSTANDING]);
}

describe('[F06][F10] the closing quiet counts from a line reported as finished', () => {
  it('[F06][F10] the review total shown at once: the call ends exactly the quiet after it', async () => {
    const h = await quietCall();
    await reviewTotal(h);
    await h.settle(20);
    lastFinished(h);
    await endsIn(h, QUIET);
  });

  it.each(['1000', '25000'])(
    '[F06][F10] the quiet that is configured, %s ms, is never cut short',
    async (quiet) => {
      const h = await quietCall({ env: { SOLO_END_QUIET_MS: quiet } });
      await reviewTotal(h);
      lastFinished(h);
      await endsIn(h, Number(quiet));
    },
  );

  it('[F06][F10] straight after many lines whose estimates run far ahead: the report of the review total covers them all', async () => {
    const h = await soloCall();
    for (let count = 0; count < 5; count += 1) {
      h.press('3');
      await h.settle();
    }
    expect(h.fresh()).toHaveLength(5);
    await reviewTotal(h);
    lastFinished(h);
    await endsIn(h, QUIET);
  });

  it('[F06][F10] a report of a line before the review total: the total has its whole estimate from then, and the quiet follows', async () => {
    const h = await quietCall();
    h.press('3');
    await h.settle();
    const total = h.tracker.lastSent();
    h.fresh();
    await reviewTotal(h);
    await h.settle(500);
    h.tracker.finish(total?.id);
    await endsIn(h, TOTAL_MS + QUIET);
  });

  it('[F06][F10] a line the call says by itself after the total: not reported, its estimate decides, counted from the report; reported, the quiet counts from it', async () => {
    for (const reported of [false, true]) {
      const h = await quietCall();
      await reviewTotal(h);
      const total = h.tracker.lastSent();
      await saysByItself(h);
      await h.settle(300);
      h.tracker.finish(total?.id);
      if (reported) {
        await h.settle(300);
        lastFinished(h);
      }
      await endsIn(h, (reported ? 0 : NOTICE_MS) + QUIET);
    }
  });

  it('[F06][F10] a report later than the estimate, in the last millisecond of the quiet: a whole quiet from the report', async () => {
    const h = await quietCall();
    await reviewTotal(h);
    await h.settle(TOTAL_MS + QUIET - 1);
    lastFinished(h);
    await endsIn(h, QUIET);
  });

  it('[F06][F10] 7 in the quiet: the total again, and its own report counts', async () => {
    const h = await quietCall();
    await reviewTotal(h);
    lastFinished(h);
    await h.settle(QUIET - 1);
    h.press('7');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
    await h.settle(40);
    lastFinished(h);
    await endsIn(h, QUIET);
  });

  it('[F06][F10] the review total cut off, with no input told: it counts whole, also when it is reported after that', async () => {
    const h = await quietCall();
    await reviewTotal(h);
    h.tracker.interrupt();
    await h.settle(1_000);
    lastFinished(h);
    await endsIn(h, TOTAL_MS - 1_000 + QUIET);
  });

  it('[F06][F10] reported twice, and an older line after it: the end does not move', async () => {
    const h = await quietCall();
    await reviewTotal(h);
    const total = h.tracker.lastSent();
    h.tracker.finish(total?.id);
    await h.settle(4_000);
    h.tracker.finish(total?.id);
    heardAll(h);
    await endsIn(h, QUIET - 4_000);
  });

  it('[F06][F10] the review total sent again after a platform error: a report of the first leaves the copy its whole estimate, a report of the copy covers both, and the first reported after the copy moves nothing', async () => {
    for (const reports of ['the first', 'the first, then the copy', 'the copy, then the first']) {
      const h = await quietCall();
      await reviewTotal(h);
      const first = h.tracker.lastSent();
      await h.settle(1_000);
      fromPlatform(h, { type: 'error', description: 'a fault' });
      await h.settle();
      expect(h.fresh(), 'the copy').toEqual([READY_1140]);
      const copy = h.tracker.lastSent();
      expect(copy?.id).not.toBe(first?.id);
      await h.settle(300);
      if (reports === 'the copy, then the first') {
        h.tracker.finish(copy?.id);
        await h.settle(200);
        h.tracker.finish(first?.id);
        await endsIn(h, QUIET - 200);
        continue;
      }
      h.tracker.finish(first?.id);
      if (reports === 'the first') {
        await endsIn(h, TOTAL_MS + QUIET);
        continue;
      }
      await h.settle(200);
      h.tracker.finish(copy?.id);
      await endsIn(h, QUIET);
    }
  });

  it('[F06][F10] a line lost in the send, then a notice of the session, which stands for it: the end comes a whole quiet after the report of the notice, and not before', async () => {
    let fails = false;
    const h = await quietCall({ sendThrows: () => fails });
    await reviewTotal(h);
    lastFinished(h);
    fails = true;
    await byItself(h);
    fails = false;
    expect(h.fresh(), 'the line is lost').toEqual([]);
    expect(loggedAs(h, 'speechSendFailed')).toHaveLength(1);
    // The total was reported, so no error has it sent again; the third gives the notice.
    for (let count = 0; count < 3; count += 1) {
      fromPlatform(h, { type: 'error', description: 'a fault' });
    }
    await h.settle();
    expect(h.fresh()).toEqual([h.flow.prompts.feedLoss()]);
    // The estimate of the lost line still runs, so the end would come later if it still counted.
    expect(NOTICE_MS).toBeGreaterThan(300);
    await h.settle(300);
    lastFinished(h);
    await endsIn(h, QUIET);
  });
});

describe('[F06][F10] a report does nothing but bring a running countdown forward', () => {
  it.each([
    { name: 'a key', happens: (h: ConversationHarness) => h.press('3') },
    { name: 'speech', happens: (h: ConversationHarness) => h.speak('marmalade', false) },
  ])(
    '[F06][F10] after $name cancelled it, reports of every line start none: the call goes on, until the next review total',
    async ({ happens }) => {
      const h = await quietCall();
      await reviewTotal(h);
      happens(h);
      await h.settle();
      heardAll(h);
      await staysOn(h);
      heardAll(h);
      await staysOn(h);
      h.fresh();
      await reviewTotal(h);
      lastFinished(h);
      await endsIn(h, QUIET);
    },
  );

  it.each([
    { name: 'a key', happens: (h: ConversationHarness) => h.press('3') },
    { name: 'speech that has begun', happens: (h: ConversationHarness) => h.speak('Well', false) },
  ])(
    '[F06][F10] a report that waits its turn behind $name that cancels the countdown: it is told after that, and no countdown comes back',
    async ({ happens }) => {
      const order: string[] = [];
      let asInputComes: (() => void) | null = null;
      const h = await quietCall({
        parts: (real, deps) => {
          const own = createSoloDialog(deps);
          const solo: SoloDialog = {
            ...own,
            input: () => {
              asInputComes?.();
              order.push('input');
              own.input();
            },
            lineFinished: () => {
              order.push('lineFinished');
              own.lineFinished?.();
            },
          };
          return { ...real, solo };
        },
      });
      await reviewTotal(h);
      order.length = 0;
      const total = h.tracker.lastSent();
      // The report comes while the countdown still runs, inside the handling of the input.
      asInputComes = () => h.tracker.finish(total?.id);
      happens(h);
      asInputComes = null;
      expect(order).toEqual(['input', 'lineFinished']);
      await staysOn(h);
      h.fresh();
      await reviewTotal(h);
      lastFinished(h);
      await endsIn(h, QUIET);
    },
  );

  it('[F06][F10] with no review total said, reports end nothing', async () => {
    const h = await quietCall();
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([TOTAL_1140]);
    heardAll(h);
    await staysOn(h);
    expect(h.scheduler.pendingCount()).toBe(0);
  });

  it('[F06][F10] a call with reports says and logs what the same call without them does', async () => {
    const run = async (reports: boolean): Promise<readonly unknown[]> => {
      const h = await quietCall();
      await reviewTotal(h);
      if (reports) heardAll(h);
      await h.settle(HOUR);
      return [h.said(), h.types(), logged(h), h.trace];
    };
    expect(await run(true)).toEqual(await run(false));
  });

  it('[F06][F10] a request open, a checkout that is scanning again, or a bill that cannot be read, as the quiet after a report is over: no end', async () => {
    for (const open of ['request', 'scanning', 'unread'] as const) {
      const h = await quietCall();
      await reviewTotal(h);
      if (open === 'request') {
        await sendRemovalOfFirstItem(h);
        announce(h, { kind: 'basketReady' });
        await h.settle();
      } else if (open === 'scanning') h.fakes.register.setState('SCANNING');
      else h.fakes.register.setAvailability('gap');
      expect(h.said().at(-1), 'the review total was said last').toBe(READY_1140);
      heardAll(h);
      await staysOn(h);
    }
  });

  it('[F06][F10][T06] a confirmation waiting for its key, its readback reported: no end, and nothing is sent', async () => {
    const h = await quietCall();
    await reviewTotal(h);
    const line = h.fakes.register.line(COFFEE);
    if (line === null) throw new Error('expected the coffee on the bill');
    const made = h.fakes.draft.create(line.lineId, { kind: 'remove' });
    if (!made.ok) throw new Error('expected a draft');
    const { draft } = made.value;
    h.view().gate.begin({
      subject: { kind: 'draft', draftId: draft.draftId },
      targetVersion: draft.lineVersion,
      currentTargetVersion: () => draft.lineVersion,
      readback: () => 'A reading.',
      expiresAt: h.scheduler.now() + 2 * HOUR,
    });
    await h.settle();
    heardAll(h);
    await staysOn(h);
    expect(h.callSession.gate.pending()?.state).toBe('armed');
    expect(h.fakes.requests.sent()).toEqual([]);
  });

  it('[F06][F10] a call that was hung up: reports leave no timer, and nothing is said', async () => {
    const h = await quietCall();
    await reviewTotal(h);
    h.hangUp();
    heardAll(h);
    expect(h.scheduler.pendingCount()).toBe(0);
    await staysOn(h);
  });
});

describe('[F06] on a phone call the closing quiet counts from the estimate, as it did', () => {
  const PHONE: readonly { name: string; track: () => PlaybackTracker }[] = [
    { name: 'the fail-closed tracker', track: createFailClosedPlaybackTracker },
    {
      name: 'the event tracker',
      track: () =>
        createEventPlaybackTracker({
          clock: { now: () => 0 },
          logger: createLogger({ destination: createLineCapture().destination }),
        }),
    },
  ];

  /** What the platform might send as speech plays. None of it is read as the end of a line. */
  function platformEvents(h: ConversationHarness): void {
    for (const name of ['agentSpeaking', 'tokensPlayed', 'playbackFinished']) {
      for (const value of ['on', 'off', READY_1140]) {
        fromPlatform(h, { type: 'info', name, value });
      }
    }
  }

  it.each(PHONE)(
    '[F06] with $name: the end comes the quiet after the estimate of the total, and of a line after it, to the millisecond, whatever the platform’s events are',
    async ({ track }) => {
      for (const more of [false, true]) {
        const h = await quietCall({ track });
        h.fresh();
        await reviewTotal(h);
        if (more) await saysByItself(h);
        platformEvents(h);
        await h.settle(1_000);
        platformEvents(h);
        await endsIn(h, TOTAL_MS + (more ? NOTICE_MS : 0) - 1_000 + QUIET);
      }
    },
  );
});
