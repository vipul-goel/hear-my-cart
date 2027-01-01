import { describe, expect, it } from 'vitest';

import { createConversationFlow } from '../controller/index.js';
import { COFFEE, itemLineOf, wordsResolver } from '../controller/key-lines-support.js';
import {
  partsWithoutReading,
  sendRemovalOfFirstItem,
  soloCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from '../controller/test-support.js';
import { MENU_LEFT } from '../guided/index.js';
import { RECEIPT_OUTSTANDING } from '../../templates/outcomes/index.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import { createSoloDialog, type SoloDialog } from './index.js';
import {
  COFFEE_GONE,
  FINISHED,
  GUIDANCE,
  HOUR,
  QUIET,
  READY_1140,
  READY_1140_PAUSED,
  READY_ALONE,
  TOTAL_1140,
  announce,
  approve,
  ended,
  fromPlatform,
  heardAll,
  logged,
  loggedAs,
  openRequest,
  verify,
} from './test-support.js';

/*
 * The quiet after the review total that ends a solo demo, on a whole call with the solo dialog that a
 * call is built with (docs/FEATURES.md, F06, "Solo mode" and criterion 25; docs/EDGE_CASES.md,
 * EC-SOLO-18 and EC-SOLO-24): when it starts, when it ends the call, what cancels it, and when it is
 * dropped. Time moves only on the fake scheduler, so that the end is measured to the millisecond
 * against the estimate of the time the lines take to say.
 */

const TOTAL_MS = estimatedSpeakingMs(READY_1140);

/** What the caller says in these tests. No log line may hold a word of it. */
const WORDS = 'marmalade and gherkins';

/** A solo call whose first lines have long been spoken. */
async function quietCall(
  options: Omit<ConversationHarnessOptions, 'start'> = {},
): Promise<ConversationHarness> {
  const h = await soloCall(options);
  await h.settle(60_000);
  expect(h.fresh()).toEqual([]);
  return h;
}

/**
 * The review total as this call says it now: with what to say to hear it again, or with the key
 * while speech is paused.
 */
function totalNow(h: ConversationHarness): string {
  return h.callSession.paused() ? READY_1140_PAUSED : READY_1140;
}

/** Such a call after 8: the review total just said. Returns when the quiet after it is over. */
async function reviewTotal(h: ConversationHarness): Promise<number> {
  const at = h.scheduler.now();
  const total = totalNow(h);
  h.press('8');
  await h.settle();
  expect(h.fresh()).toEqual([total]);
  return at + estimatedSpeakingMs(total) + QUIET;
}

async function until(h: ConversationHarness, time: number): Promise<void> {
  await h.settle(time - h.scheduler.now());
}

/** Fails unless the call ends at `over`, not 1 ms before, with the closing words and nothing else. */
async function endsAt(h: ConversationHarness, over: number): Promise<void> {
  await until(h, over - 1);
  expect(h.fresh(), '1 ms before the quiet is over').toEqual([]);
  expect(ended(h), '1 ms before the quiet is over').toBe(false);
  await h.settle(1);
  expect(h.fresh()).toEqual([FINISHED]);
  expect(h.types().filter((type) => type === 'end')).toHaveLength(1);
  expect(h.types().at(-1)).toBe('end');
}

/** Fails if the call says anything or ends in the hour from now. */
async function staysOn(h: ConversationHarness): Promise<void> {
  await h.settle(HOUR);
  expect(h.fresh()).toEqual([]);
  expect(ended(h)).toBe(false);
  expect(h.callSession.ended).toBe(false);
}

/* ------------------------------------------------------------------------------------------ *
 * The end
 * ------------------------------------------------------------------------------------------ */

describe('[F06] the call ends by itself after the review total', () => {
  it('[F06] 8, and nothing more: the closing words and the end, 10 seconds after the total was spoken', async () => {
    const h = await quietCall();
    await endsAt(h, await reviewTotal(h));
    await h.settle(HOUR);
    expect(h.fresh()).toEqual([]);
  });

  it.each(['1000', '25000'])('[F06] after the quiet that is configured: %s ms', async (quiet) => {
    const h = await quietCall({ env: { SOLO_END_QUIET_MS: quiet } });
    await endsAt(h, (await reviewTotal(h)) - QUIET + Number(quiet));
  });

  it('[F06] 8 straight after the first line: the lines still being spoken count', async () => {
    const h = await soloCall();
    const began = h.scheduler.now();
    const before = h.said().reduce((ms, words) => ms + estimatedSpeakingMs(words), 0);
    h.press('8');
    await h.settle();
    h.fresh();
    await endsAt(h, began + before + TOTAL_MS + QUIET);
  });

  it.each([
    { name: '8, then 7', again: '7' },
    { name: '8, then 8', again: '8' },
  ])('[F06] $name while the total is still being spoken: after both', async ({ again }) => {
    const h = await quietCall();
    const over = await reviewTotal(h);
    await h.settle(2_000);
    h.press(again);
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
    await endsAt(h, over + TOTAL_MS);
  });

  it.each(['7', '8'])(
    '[F06] %s in the last millisecond: the total again, and a whole quiet after it',
    async (again) => {
      const h = await quietCall();
      await until(h, (await reviewTotal(h)) - 1);
      h.press(again);
      await h.settle();
      expect(h.fresh()).toEqual([READY_1140]);
      await endsAt(h, h.scheduler.now() + TOTAL_MS + QUIET);
    },
  );

  it('[F06] a repeat asked for in speech: after the total it says again', async () => {
    const resolver = wordsResolver();
    const h = await quietCall({ parts: (real) => ({ ...real, resolver }) });
    const over = await reviewTotal(h);
    await until(h, over - 1);
    resolver.next = { kind: 'repeat' };
    h.speak('Say that again.');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
    await endsAt(h, h.scheduler.now() + TOTAL_MS + QUIET);
  });

  it('[F06] a copy sent again after a platform error: after the copy', async () => {
    const h = await quietCall();
    const over = await reviewTotal(h);
    await h.settle(1_000);
    fromPlatform(h, { type: 'error', description: 'a fault' });
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
    await endsAt(h, over + TOTAL_MS);
  });

  it('[F06] lines that the call says by itself in the quiet are not cut off: it counts from the last of them', async () => {
    const h = await quietCall();
    const over = await reviewTotal(h);
    await until(h, over - 1);
    const { requestId } = await anyRequest();
    const lineMs = estimatedSpeakingMs(RECEIPT_OUTSTANDING);
    announce(h, { kind: 'receiptOutstanding', requestId });
    await h.settle();
    expect(h.fresh()).toEqual([RECEIPT_OUTSTANDING]);
    const second = h.scheduler.now() + lineMs + QUIET;
    await until(h, second - 1);
    expect(ended(h)).toBe(false);
    announce(h, { kind: 'receiptOutstanding', requestId });
    await h.settle();
    expect(h.fresh()).toEqual([RECEIPT_OUTSTANDING]);
    await endsAt(h, h.scheduler.now() + lineMs + QUIET);
  });

  it('[F06] with speech paused: the closing words are said, and the call ends', async () => {
    const h = await quietCall();
    h.press('*');
    await h.settle(60_000);
    h.fresh();
    const over = await reviewTotal(h);
    expect(h.callSession.paused()).toBe(true);
    await endsAt(h, over);
  });

  it('[F06] the log: one line with fixed words and nothing else, and the end as at the end of every call', async () => {
    const h = await quietCall();
    const over = await reviewTotal(h);
    await until(h, over - 1);
    const before = logged(h).length;
    await h.settle(1);
    const lines = logged(h).slice(before);
    expect(lines.map(({ event }) => event)).toEqual([
      'soloQuietOver',
      'callEndRequested',
      'speechSent',
      'callEndSent',
    ]);
    const [first] = lines;
    expect(Object.keys(first ?? {}).sort()).toEqual(['call', 'event', 'level', 'msg']);
    expect(first?.msg).toBe('the call is ending after the quiet that follows a review total');
  });

  it('[F06] a whole demo: a request sent, received, reviewed with 9 and verified, the line after it, 8, the review total, and the end', async () => {
    const h = await quietCall();
    await sendRemovalOfFirstItem(h);
    heardAll(h);
    h.fakes.requests.update(openRequest(h).requestId, { status: 'DELIVERED' });
    await h.settle(2_000);
    heardAll(h);
    h.fresh();
    h.press('9');
    approve(h);
    verify(h);
    // Long enough for every line so far to have been spoken.
    await h.settle(60_000);
    expect(h.fresh()).toEqual([COFFEE_GONE, GUIDANCE]);
    heardAll(h);
    const ready =
      'Your basket is marked ready for checkout. Your current total is six hundred sixty rupees. Say repeat to hear it again.';
    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([ready]);
    await endsAt(h, h.scheduler.now() + estimatedSpeakingMs(ready) + QUIET);
  });
});

/** A request of another call, for an announcement that needs one. */
async function anyRequest(): Promise<ReturnType<typeof openRequest>> {
  const other = await soloCall();
  await sendRemovalOfFirstItem(other);
  return openRequest(other);
}

/* ------------------------------------------------------------------------------------------ *
 * What cancels it
 * ------------------------------------------------------------------------------------------ */

interface Cancelling {
  readonly name: string;
  readonly happens: (h: ConversationHarness) => void;
  /** Before the review total. */
  readonly before?: (h: ConversationHarness) => Promise<void>;
  /** In the quiet, with no input of the caller: what the input needs. */
  readonly needs?: (h: ConversationHarness) => void;
  /** After the input: what `needs` did is undone, with no input of the caller. */
  readonly after?: (h: ConversationHarness) => void;
}

const pause = async (h: ConversationHarness): Promise<void> => {
  h.press('*');
  await h.settle(60_000);
  expect(h.callSession.paused()).toBe(true);
};

/** The call is in a digit entry, or has a confirmation pending, without a key of the caller. */
const enterQuantity = (h: ConversationHarness): void => {
  h.view().input.collect({ mode: 'quantityDigits', maxDigits: 2 });
};
const leaveEntry = (h: ConversationHarness): void => {
  h.view().input.setMode('conversation');
};
const openConfirmation = (h: ConversationHarness): void => {
  const made = h.fakes.draft.create(coffeeLine(h), { kind: 'remove' });
  if (!made.ok) throw new Error('expected a draft');
  const { draft } = made.value;
  h.view().gate.begin({
    subject: { kind: 'draft', draftId: draft.draftId },
    targetVersion: draft.lineVersion,
    currentTargetVersion: () => draft.lineVersion,
    readback: () => 'A reading.',
    expiresAt: h.scheduler.now() + 2 * HOUR,
  });
};
const endConfirmation = (h: ConversationHarness): void => {
  h.view().gate.end('cancelled');
};

function coffeeLine(h: ConversationHarness) {
  const line = h.fakes.register.line(COFFEE);
  if (line === null) throw new Error('expected the coffee on the bill');
  return line.lineId;
}

const CANCELLING: readonly Cancelling[] = [
  { name: 'a key that does something', happens: (h) => h.press('3') },
  { name: 'a key that does nothing', happens: (h) => h.press('1') },
  {
    name: 'a key the gate takes',
    needs: openConfirmation,
    happens: (h) => h.press('5'),
    after: endConfirmation,
  },
  {
    name: 'a digit of an unfinished entry',
    needs: enterQuantity,
    happens: (h) => h.press('1'),
    after: leaveEntry,
  },
  {
    name: 'a completed entry',
    needs: enterQuantity,
    happens: (h) => h.press('#'),
    after: leaveEntry,
  },
  { name: 'a whole turn of speech', happens: (h) => h.speak(WORDS) },
  { name: 'a partial prompt', happens: (h) => h.speak(WORDS, false) },
  { name: 'a prompt while paused', before: pause, happens: (h) => h.speak(WORDS) },
  { name: 'a partial prompt while paused', before: pause, happens: (h) => h.speak(WORDS, false) },
  { name: 'an interrupt', happens: (h) => h.interrupt() },
  { name: 'an interrupt while paused', before: pause, happens: (h) => h.interrupt() },
  {
    name: 'a clientSpeaking event',
    happens: (h) => fromPlatform(h, { type: 'info', name: 'clientSpeaking', value: 'on' }),
  },
];

describe('[F06] anything the caller does cancels the closing quiet', () => {
  it.each(CANCELLING)(
    '[F06] $name, as the total is spoken and in the last millisecond: the call goes on, and a later review total starts a new quiet',
    async ({ happens, before, needs, after }) => {
      for (const last of [false, true]) {
        const h = await quietCall();
        await before?.(h);
        h.fresh();
        // One millisecond into the total as this call says it, or one before the quiet is over.
        const left = last ? 1 : estimatedSpeakingMs(totalNow(h)) + QUIET - 1;
        const over = await reviewTotal(h);
        await until(h, over - left);
        needs?.(h);
        happens(h);
        after?.(h);
        await h.settle(HOUR);
        expect(ended(h), `with ${String(left)} ms left`).toBe(false);
        expect(h.said()).not.toContain(FINISHED);
        expect(h.capture.lines.join('\n')).not.toMatch(/marmalade|gherkins/i);

        heardAll(h);
        h.fresh();
        h.press('3');
        await h.settle(60_000);
        expect(h.fresh(), 'the call goes on').toEqual([TOTAL_1140]);
        await endsAt(h, await reviewTotal(h));
      }
    },
  );

  it.each(CANCELLING.filter(({ needs }) => needs !== undefined))(
    '[F06] control, what the test does beside $name does not cancel it: without that input the call ends',
    async ({ needs, after }) => {
      const h = await quietCall();
      const over = await reviewTotal(h);
      await until(h, over - 1);
      needs?.(h);
      after?.(h);
      await h.settle(HOUR);
      expect(h.said().at(-1)).toBe(FINISHED);
      expect(ended(h)).toBe(true);
    },
  );

  it('[F06] an event that the agent speaks is nothing the caller did: the call ends', async () => {
    const h = await quietCall();
    const over = await reviewTotal(h);
    await until(h, over - 1);
    fromPlatform(h, { type: 'info', name: 'agentSpeaking', value: 'off' });
    await endsAt(h, over);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What keeps it from ending the call
 * ------------------------------------------------------------------------------------------ */

describe('[F06] the quiet does not end a call in which something is open', () => {
  it('[F06] a request open on a checkout marked ready: no end, not once the request is closed either, until the next review total', async () => {
    const h = await quietCall();
    await reviewTotal(h);
    await sendRemovalOfFirstItem(h);
    await h.settle(60_000);
    h.fresh();
    announce(h, { kind: 'basketReady' });
    await h.settle(60_000);
    expect(h.fresh()).toEqual([READY_1140]);
    expect(ended(h)).toBe(false);
    h.fakes.requests.update(openRequest(h).requestId, {
      status: 'EXPIRED',
      expiredReason: 'timeout',
    });
    await h.settle(60_000);
    expect(h.fresh().at(-1)).toBe(GUIDANCE);
    await staysOn(h);
    await endsAt(h, await reviewTotal(h));
  });

  it('[F06] a confirmation waiting for its key: no end', async () => {
    const h = await quietCall();
    const over = await reviewTotal(h);
    await until(h, over - 1);
    openConfirmation(h);
    await h.settle(60_000);
    expect(h.fresh()).toEqual(['A reading.']);
    expect(h.callSession.gate.pending()).not.toBeNull();
    expect(ended(h)).toBe(false);
  });

  it('[F06] a checkout that is scanning again, with and without its announcement: no end, also once it is ready again', async () => {
    for (const told of [false, true]) {
      const h = await quietCall();
      await reviewTotal(h);
      h.fakes.register.setState('SCANNING');
      if (told) announce(h, { kind: 'reviewWithdrawn' });
      await h.settle(60_000);
      expect(h.fresh()).toHaveLength(told ? 1 : 0);
      h.fakes.register.setState('READY');
      await staysOn(h);
    }
  });

  it('[F06] a bill that cannot be read: no end, also once it can be read again', async () => {
    const h = await quietCall();
    await reviewTotal(h);
    h.fakes.register.setAvailability('gap');
    await h.settle(60_000);
    h.fakes.register.setAvailability(null);
    await h.settle(60_000);
    h.fresh();
    await staysOn(h);
  });

  it.each([
    { name: 'the call was hung up', happens: (h: ConversationHarness) => h.hangUp() },
    {
      name: 'the basket went',
      happens: (h: ConversationHarness) => h.fakes.pairing.deliver({ kind: 'link', link: null }),
    },
  ])('[F06] $name: no closing words, no end, and no timer is left', async ({ happens }) => {
    const h = await quietCall();
    const idle = h.scheduler.pendingCount();
    expect(idle, 'before the review total').toBe(0);
    await reviewTotal(h);
    expect(h.scheduler.pendingCount()).toBeGreaterThan(0);
    happens(h);
    await h.settle();
    expect(h.scheduler.pendingCount()).toBe(0);
    await h.settle(HOUR);
    expect(h.fresh()).toEqual([]);
    expect(ended(h)).toBe(false);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * What the conversation tells the dialog
 * ------------------------------------------------------------------------------------------ */

interface Told {
  readonly h: ConversationHarness;
  /** How many review totals were told since the last call of this. */
  readonly told: () => number;
}

/** A solo call whose own solo dialog is watched, and can be made to throw as it is told. */
async function toldCall(does: () => void = () => undefined): Promise<Told> {
  let count = 0;
  const h = await quietCall({
    flow: (deps) => {
      const real = createSoloDialog(deps);
      const solo: SoloDialog = {
        ...real,
        reviewTotalSaid: () => {
          count += 1;
          does();
          real.reviewTotalSaid();
        },
      };
      return createConversationFlow(deps, { ...partsWithoutReading(deps), solo });
    },
  });
  return {
    h,
    told() {
      const since = count;
      count = 0;
      return since;
    },
  };
}

describe('[F06] the review total is told once each time it is said with its repeat offer', () => {
  it('[F06] for 8, for another 8 and for 7, as it is said and not as it is queued; not for 3, and for 7 not after 3', async () => {
    const { h, told } = await toldCall();
    for (const key of ['8', '8', '7']) {
      h.press(key);
      expect(told(), `${key}, queued`).toBe(0);
      await h.settle();
      expect(h.fresh()).toEqual([READY_1140]);
      expect(told(), `${key}, said`).toBe(1);
    }
    for (const key of ['3', '7']) {
      h.press(key);
      await h.settle();
      expect(h.fresh()).toEqual([TOTAL_1140]);
      expect(told(), key).toBe(0);
    }
    await staysOn(h);
  });

  it('[F06] not when the offer was left out, as the keypad menu was opened before it was sent; 7 once the menu is left has it', async () => {
    const { h, told } = await toldCall();
    h.press('8#');
    await h.settle();
    expect(h.fresh()).toEqual([READY_ALONE, itemLineOf(h, 'opened', COFFEE)]);
    expect(told()).toBe(0);
    await staysOn(h);
    h.press('0');
    await h.settle(60_000);
    expect(h.fresh()).toEqual([MENU_LEFT]);
    h.press('7');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
    expect(told()).toBe(1);
  });

  it('[F06] not when the checkout is no longer marked ready as it is sent', async () => {
    const { h, told } = await toldCall();
    h.press('8');
    h.fakes.register.setState('SCANNING');
    await h.settle();
    expect(h.fresh()).toEqual([
      `Your basket is no longer marked ready. ${TOTAL_1140} Say repeat to hear it again.`,
    ]);
    expect(told()).toBe(0);
    await staysOn(h);
  });

  it('[F06] not when the total is unavailable: the bill cannot be read, or the store’s prices are incomplete', async () => {
    for (const lose of [
      (h: ConversationHarness) => h.fakes.register.setAvailability('gap'),
      (h: ConversationHarness) =>
        h.fakes.register.setCompleteness({ prices: false, discounts: true }),
    ]) {
      const { h, told } = await toldCall();
      h.press('8');
      lose(h);
      await h.settle();
      const said = h.fresh().filter((words) => words.includes('marked ready for checkout'));
      expect(said).toHaveLength(1);
      expect(said[0]).toContain('Say repeat to hear it again.');
      expect(said[0]).not.toContain('one thousand');
      expect(told()).toBe(0);
      await h.settle(HOUR);
      expect(ended(h)).toBe(false);
    }
  });

  it('[F06] a dialog that throws as it is told: the total is said as ever, one failed step is logged with fixed words, and the call goes on', async () => {
    const { h, told } = await toldCall(() => {
      throw new Error(`could not count ${WORDS}`);
    });
    h.press('8');
    await h.settle();
    expect(h.fresh()).toEqual([READY_1140]);
    expect(told()).toBe(1);
    const failed = logged(h).filter(({ level }) => Number(level) >= 40);
    expect(failed).toHaveLength(1);
    expect(failed).toMatchObject([
      { event: 'conversationFailed', step: 'solo', msg: 'the conversation failed at a step' },
    ]);
    expect(Object.keys(failed[0] ?? {}).sort()).toEqual(['call', 'event', 'level', 'msg', 'step']);
    expect(loggedAs(h, 'speechRenderFailed')).toEqual([]);
    h.press('3');
    await h.settle();
    expect(h.fresh()).toEqual([TOTAL_1140]);
  });
});
