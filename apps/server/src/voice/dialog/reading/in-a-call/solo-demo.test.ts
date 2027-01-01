import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  prompt,
} from '../../../session/playback/test-support.js';
import { estimatedSpeakingMs } from '../../../session/speaking-time.js';
import {
  HOW_TO_CHANGE,
  NOTHING_SCANNED,
  READ_EVERY_ITEM,
} from '../../../templates/reading/index.js';
import {
  BREAD,
  COFFEE,
  RICE,
  TEA,
  lineOf,
  sendRemoval,
  wordsResolver,
} from '../../controller/key-lines-support.js';
import { SOLO_STARTED } from '../../controller/words.js';
import { ASK_ANOTHER, SOLO_FINISHED } from '../../solo/words.js';
import {
  approveAndVerify,
  callThatReads,
  type AskingCall,
  type CallThatReads,
  type ReadingCallOptions,
} from './test-support.js';

/*
 * A solo demo in which every item is read as the simulated cashier scans it (docs/FEATURES.md, F06,
 * "Solo mode"; docs/TEST_PLAN.md, T02): the scans wait for the reading, for the caller and for a
 * request, and go on whatever the caller has turned off. The lane of these calls is a stand-in that
 * scans on each signal; the real one is in the integration tests. A caller who says nothing at all is
 * in `silent-caller.test.ts`, and the end of a demo in `ready.test.ts`.
 */

const SCANS = [COFFEE, RICE, COFFEE, BREAD, TEA] as const;

const THE_RICE = 'Rice, five kilos, four hundred rupees.';
const COFFEE_AGAIN = 'Instant coffee again. Two packets now, four hundred eighty rupees.';
const THE_BREAD = /^Bread, .* one hundred rupees\.$/u;
const THE_TEA = /^Tea, .* one hundred sixty rupees\.$/u;

/** A demo just begun, whose caller's words go to a resolver that the test sets. */
async function demo(options: Pick<ReadingCallOptions, 'tracker'> = {}): Promise<AskingCall> {
  const resolver = wordsResolver();
  const call = await callThatReads({
    mode: 'solo',
    lines: [],
    toScan: SCANS,
    parts: (real) => ({ ...real, resolver }),
    ...options,
  });
  return { call, resolver };
}

/** Moves the time on until the last line sent matches, and gives the lines sent until then. */
async function until(call: CallThatReads, line: string | RegExp): Promise<string[]> {
  const sent: string[] = [];
  const found = (text: string): boolean =>
    typeof line === 'string' ? text === line : line.test(text);
  for (let looks = 0; looks < 6_000; looks += 1) {
    sent.push(...call.fresh());
    if (sent.some(found)) return sent;
    await call.h.settle(10);
  }
  throw new Error('the line was not said');
}

/** The items on the bill and how many of each. */
function onTheBill({ h }: CallThatReads): (readonly [sku: string, quantity: number])[] {
  const view = h.fakes.query.view();
  if (!view.available) throw new Error('expected the bill');
  return view.lines.map(({ item, quantity }) => [item.sku, quantity] as const);
}

describe('[T02][F06] the caller does something while the bill is scanned', () => {
  it('[F03][F06] a question over an item: the answer, that item again, and only then the next scan', async () => {
    const { call, resolver } = await demo();
    const { h } = call;
    await until(call, THE_RICE);
    await h.settle(1_000);
    resolver.next = { kind: 'query', question: { field: 'total' } };
    call.hear(CALLER_ON, INTERRUPT, CALLER_OFF, prompt('What is my total?'));
    await h.settle();
    resolver.next = { kind: 'abandoned' };
    expect(call.fresh()).toEqual(['Your current total is six hundred forty rupees.']);
    expect(onTheBill(call)).toHaveLength(2);
    expect(await until(call, THE_RICE)).toEqual([THE_RICE]);
    await h.settle(estimatedSpeakingMs(THE_RICE) + 900);
    expect(call.fresh()).toEqual([]);
    expect(onTheBill(call), 'nothing is scanned while the item is read').toHaveLength(2);
    expect(await until(call, THE_TEA)).toEqual([
      COFFEE_AGAIN,
      expect.stringMatching(THE_BREAD),
      expect.stringMatching(THE_TEA),
    ]);
  });

  it('[F03][F06] two keys, one right after the other: the second may not have cut off the first answer, so nothing is scanned before both have had their time', async () => {
    const { call } = await demo();
    const { h } = call;
    await until(call, THE_RICE);
    await h.settle(2_000);
    h.press('3');
    await h.settle(20);
    h.press('3');
    await h.settle();
    const total = 'Your current total is six hundred forty rupees.';
    expect(call.fresh()).toEqual([total, total]);
    await h.settle(2 * estimatedSpeakingMs(total));
    expect(onTheBill(call)).toHaveLength(2);
    // The scans have paused for so long that the total is due, with the offer not told yet. It is the
    // first total of the reading, so how to hear less follows it.
    expect(await until(call, COFFEE_AGAIN)).toEqual([
      expect.stringMatching(/^Your current total is six hundred forty rupees\. Rice has an offer/u),
      HOW_TO_CHANGE,
      COFFEE_AGAIN,
    ]);
  });

  it('[F03][F06] keys over long lines, with no report that they were cut off: the next scan does not wait for the whole time of any of them', async () => {
    const { call } = await demo();
    const { h } = call;
    await until(call, THE_RICE);
    for (let keys = 0; keys < 3; keys += 1) {
      h.press('0');
      await h.settle(1_500);
    }
    h.press('3');
    await h.settle();
    const pressed = call.fresh();
    expect(pressed).toHaveLength(4);
    const cutOffMs = pressed.slice(0, 3).reduce((sum, help) => sum + estimatedSpeakingMs(help), 0);
    expect(cutOffMs).toBeGreaterThan(60_000);
    const from = h.scheduler.now();
    await until(call, COFFEE_AGAIN);
    expect(h.scheduler.now() - from).toBeLessThan(30_000);
  });

  it('[F05][F06] a request during the scans: nothing is scanned until it is settled, and the outcome tells the change', async () => {
    // Only a tracker that can say that the question was heard lets a request be sent.
    const { call } = await demo({ tracker: 'scripted' });
    const { h } = call;
    await until(call, COFFEE_AGAIN);
    h.fresh();
    await sendRemoval(h);
    expect(onTheBill(call)).toHaveLength(2);
    await call.heardOut();
    expect(h.fakes.request.open(), 'the request waits').not.toBeNull();
    expect(onTheBill(call), 'nothing is scanned meanwhile').toHaveLength(2);
    approveAndVerify(call);
    const after = await until(call, THE_TEA);
    expect(after).toEqual([
      'Instant coffee is no longer on your bill. Your current total is four hundred rupees.',
      ASK_ANOTHER,
      expect.stringMatching(THE_BREAD),
      expect.stringMatching(THE_TEA),
    ]);
  });

  it('[F03][F06] star over an item: the caller’s words are not taken, and the bill is scanned and read to its end, with that item again', async () => {
    const { call } = await demo();
    await until(call, THE_RICE);
    await call.h.settle(1_000);
    call.hear(SPEECH_ON, keyPress('*'), SPEECH_OFF, INTERRUPT);
    expect(call.h.callSession.paused()).toBe(true);
    const [paused, ...read] = await call.heardOut();
    expect(paused).toMatch(/paused/u);
    expect(read).toEqual([
      THE_RICE,
      COFFEE_AGAIN,
      expect.stringMatching(THE_BREAD),
      expect.stringMatching(THE_TEA),
      expect.stringMatching(/^Your current total is one thousand one hundred forty rupees\./u),
    ]);
  });

  it('[F06] the caller hangs up: nothing is said or scanned any more, and no timer is left', async () => {
    const { call } = await demo();
    const { h } = call;
    await until(call, THE_RICE);
    h.hangUp();
    await h.settle(120_000);
    expect(call.fresh()).toEqual([]);
    expect(onTheBill(call)).toHaveLength(2);
    expect(h.scheduler.pendingCount()).toBe(0);
  });
});

describe('[T02][F06] the caller has turned the reading down', () => {
  it.each(['totals', 'nothing'] as const)(
    '[F03][F06] %s: the scans go on all the same, and the demo comes to its end',
    async (level) => {
      const { call } = await demo();
      const { h } = call;
      call.reading.setLevel(level, h.view());
      const sent = await call.heardOut();
      expect(onTheBill(call)).toEqual([
        [COFFEE, 2],
        [RICE, 1],
        [BREAD, 1],
        [TEA, 1],
      ]);
      expect(sent.join(' '), 'no item is read').not.toMatch(/coffee, |bread, |tea, /iu);
      expect(sent.some((text) => text.includes('one thousand one hundred forty'))).toBe(
        level === 'totals',
      );
      h.press('8');
      await h.settle();
      expect(call.fresh().at(-1)).toMatch(/one thousand one hundred forty rupees\. Shall I/u);
      expect((await call.heardOut()).at(-1)).toBe(SOLO_FINISHED);
    },
  );
});

describe('[T02][F06] a caller who only asks and finishes', () => {
  it('[F06] a question in the middle, "I’m finished" after the last item: the review total with its offer, a no, and the demo goes on until the caller finishes again', async () => {
    const { call, resolver } = await demo();
    const { h } = call;
    await until(call, THE_BREAD);
    resolver.next = {
      kind: 'query',
      question: { field: 'linePrice', lineId: lineOf(h, RICE).lineId },
    };
    await h.utter('How much is the rice?', 4_000);
    expect(call.fresh()).toEqual(['The line price of rice is four hundred rupees, for one bag.']);
    await call.heardOut();
    await h.utter("I'm finished.");
    expect(call.fresh()).toEqual([expect.stringMatching(/ Shall I read every item\?$/u)]);
    await h.utter('No.');
    expect(await call.heardOut()).toEqual(['All right.']);
    expect(h.callSession.ended).toBe(false);
    await h.utter("I'm finished.");
    const [ready, ...rest] = await call.heardOut();
    expect(ready).toContain(READ_EVERY_ITEM);
    expect(rest).toEqual([SOLO_FINISHED]);
  });

  it('[F06] all of a silent demo is told in little more than a minute', async () => {
    const { call } = await demo();
    await call.h.settle(120_000);
    const sent = call.timed();
    expect(sent.map(([, text]) => text).slice(0, 2)).toEqual([SOLO_STARTED, NOTHING_SCANNED]);
    expect(sent.at(-1)?.[1]).toBe(HOW_TO_CHANGE);
    const [at, total] = sent.at(-2) ?? [0, ''];
    expect(total).toMatch(/^Your current total is one thousand one hundred forty rupees\./u);
    const took = at + estimatedSpeakingMs(total);
    expect(took).toBeGreaterThan(30_000);
    expect(took).toBeLessThan(75_000);
  });
});
