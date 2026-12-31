import { describe, expect, it } from 'vitest';

import { relayMessages } from '../../../../src/voice/twilio/messages/index.js';
import { relayFrame } from '../../../../../../tests/support/mock-relay-caller/frames.js';
import {
  MODES,
  NOTHING_DONE,
  UNSUPPORTED,
  after,
  callOn,
  expectNoFacts,
  heardOut,
  labels,
  lengthen,
  namesIn,
  priceOfGood,
  readbackOf,
  type Mode,
  type OpenCall,
} from './call-open-support.js';
import {
  BILLS,
  amountsIn,
  having,
  proposing,
  reply,
  total,
  type Proposed,
} from './open-support.js';

/*
 * A list of more than six entries on a whole call: six, "Shall I go on?", and the next part with a
 * yes that the call reads by itself. The place in the list is gone with the next thing said or
 * pressed, and after a change of the bill the list starts again.
 */

const { sample } = BILLS;
const GO_ON = ' Shall I go on?';
const MORE_LATER = 'There is more on the list. You can ask for it again afterwards.';
const CHANGED = 'The bill has changed.';
const READ_ALL = 'Read me the whole list.';
const LIST = reply([{ ask: 'line' }]);
const TEA: Proposed = { do: 'remove', items: ['tea'] };

/** A call whose bill has the four items of the sample and so many more. */
async function longCall(extra: number, mode: Mode = 'staffed') {
  const call = await callOn('sample', mode);
  const goods = lengthen(call, extra);
  call.model.answer('Yes.', UNSUPPORTED);
  call.model.answer('more', UNSUPPORTED);
  const sum = total(sample) + goods.reduce((all, name) => all + priceOfGood(name), 0);
  return { call, goods, sum, order: [...labels('coffee', 'rice', 'bread', 'tea'), ...goods] };
}

async function one(heard: Promise<string[]>): Promise<string> {
  const lines = await heard;
  expect(lines).toHaveLength(1);
  return lines[0] ?? '';
}

/** Fails when the list goes on, whatever else is said. */
async function expectOver(call: OpenCall, goods: readonly string[]): Promise<void> {
  for (const yes of ['Yes.', 'more']) {
    const heard = await call.say(yes);
    expect(namesIn(heard.join(' '), goods), heard.join(' ')).toEqual([]);
  }
}

describe.each(MODES)('[F02] a long list on a %s call', (mode) => {
  it.each([3, 4, 8, 9])(
    '[F02] with %d items more it is read six at a time, and the total comes once, at the end',
    async (extra) => {
      const { call, goods, sum, order } = await longCall(extra, mode);
      let line = await one(call.say(READ_ALL, LIST));
      for (let part = 0; ; part += 1) {
        const entries = order.slice(part * 6, part * 6 + 6);
        expect(namesIn(line, goods).sort(), line).toEqual([...entries].sort());
        const isLast = (part + 1) * 6 >= order.length;
        expect(line.endsWith(GO_ON), line).toBe(!isLast);
        expect(line).not.toContain(CHANGED);
        if (isLast) {
          expect(amountsIn(line).at(-1), line).toBe(sum);
          break;
        }
        expect(amountsIn(line), line).not.toContain(sum);
        line = await one(call.say(part % 2 === 0 ? 'Yes.' : 'more'));
      }
      await expectOver(call, goods);
      expect(call.done()).toEqual(NOTHING_DONE);
    },
  );

  it.each(['No.', 'stop', "that's enough"])(
    '[F02] "%s" ends it with "All right.", without the model',
    async (no) => {
      const { call, goods } = await longCall(5, mode);
      await call.say(READ_ALL, LIST);
      const asked = call.model.contexts.length;
      expect(await call.say(no)).toEqual(['All right.']);
      expect(call.model.contexts.length).toBe(asked);
      await expectOver(call, goods);
      expect(call.done()).toEqual(NOTHING_DONE);
    },
  );

  it.each([
    [
      'a line is taken off',
      (call: OpenCall) => call.h.fakes.register.setQuantity('BRD', 0),
      having(sample, 'bread', { quantity: 0 }),
      ['coffee', 'rice', 'tea'],
    ],
    [
      'an item is scanned',
      (call: OpenCall) => call.h.fakes.register.scan('COF-F'),
      having(sample, 'filter', { quantity: 1 }),
      ['coffee', 'rice', 'bread', 'tea', 'filter'],
    ],
    [
      'a quantity changes',
      (call: OpenCall) => call.h.fakes.register.setQuantity('COF-I', 1),
      having(sample, 'coffee', { quantity: 1 }),
      ['coffee', 'rice', 'bread', 'tea'],
    ],
  ] as const)(
    '[F02][T03] when %s in between, a yes has the list read from its start, after "The bill has changed."',
    async (_what, change, then, own) => {
      const { call, goods } = await longCall(6, mode);
      await call.say(READ_ALL, LIST);
      change(call);
      await call.h.settle(3_000);
      const line = await one(call.say('Yes.'));
      expect(line.startsWith(`${CHANGED} `), line).toBe(true);
      const order = [...labels(...own), ...goods];
      expect(namesIn(line, goods).sort(), line).toEqual(order.slice(0, 6).sort());
      expect(line.endsWith(GO_ON), line).toBe(true);
      const last = await one(call.say('Yes.'));
      expect(last).not.toContain(CHANGED);
      expect(namesIn(last, goods).sort(), last).toEqual(order.slice(6).sort());
      const added = goods.reduce((all, name) => all + priceOfGood(name), 0);
      expect(amountsIn(last).at(-1), last).toBe(total(then) + added);
    },
  );

  it.each([
    [
      'another question',
      async (call: OpenCall) => {
        const heard = await call.say('What is the total?', reply([{ ask: 'total' }]));
        expect(heard).toHaveLength(1);
      },
    ],
    [
      'words that the call cannot help with',
      async (call: OpenCall) => {
        await call.say('Sing me a song.', UNSUPPORTED);
      },
    ],
    [
      'a key',
      async (call: OpenCall) => {
        await call.press('3');
      },
    ],
    [
      'speech paused and on again',
      async (call: OpenCall) => {
        await call.press('*');
        await call.press('*');
      },
    ],
    [
      'the keypad menu opened and left',
      async (call: OpenCall) => {
        await call.press('#');
        await call.press('0');
      },
    ],
    [
      'a request that was read back and cancelled',
      async (call: OpenCall) => {
        await call.say('Remove the tea.', proposing(TEA));
        await call.say('No.');
      },
    ],
  ] as const)('[F02] %s ends it: a yes later does not go on', async (_what, act) => {
    const { call, goods } = await longCall(5, mode);
    await call.say(READ_ALL, LIST);
    await act(call);
    await expectOver(call, goods);
    expect(call.done().sent).toBe(0);
  });

  it('[T06] while a request waits, the first part asks nothing and the question of the request follows', async () => {
    const { call, goods } = await longCall(5, mode);
    const reading = readbackOf(sample, TEA);
    await call.say('Remove the tea.', proposing(TEA));
    await heardOut(call);
    const heard = await call.say(READ_ALL, LIST);
    expect(heard).toHaveLength(2);
    expect(heard[0]?.endsWith(MORE_LATER), heard[0]).toBe(true);
    expect(heard[0]).not.toContain('?');
    expect(heard[1]).toBe(reading);
    await heardOut(call);
    await call.say('Yes.');
    expect(call.done().sent, 'the yes is for the request').toBe(1);
    expect(namesIn(call.h.said().slice(-1).join(' '), goods.slice(2))).toEqual([]);
  });

  it('[F02] of two lists in one sentence only the last goes on', async () => {
    const { call, goods, order } = await longCall(5, mode);
    const line = await one(
      call.say(
        'how many of each and what does each cost',
        reply([{ ask: 'quantity' }, { ask: 'unitPrice' }]),
      ),
    );
    expect(line.split(MORE_LATER), line).toHaveLength(2);
    expect(line.split(GO_ON.trim()), line).toHaveLength(2);
    expect(line.endsWith(GO_ON), line).toBe(true);
    const next = await one(call.say('Yes.'));
    expect(namesIn(next, goods).sort(), next).toEqual(order.slice(6).sort());
    // The prices go on, not the counts.
    expect(amountsIn(next), next).toEqual(expect.arrayContaining(goods.slice(2).map(priceOfGood)));
  });
});

it('[F02][T13] the end of the link ends the list: a yes later names no item', async () => {
  for (const reason of ['laneCancelled', 'sessionEnded'] as const) {
    const { call, goods } = await longCall(5);
    await call.say(READ_ALL, LIST);
    call.h.fakes.pairing.endLink(reason);
    call.h.speak('Yes.');
    await call.h.settle(2_000);
    expectNoFacts(call.h.fresh(), goods);
  }
});

describe('[T12] a list worded while the keypad menu is open asks nothing', () => {
  const error = (call: OpenCall): void => {
    const message = relayMessages.parseInbound(
      JSON.stringify(relayFrame('error', { description: 'made up' })),
    );
    if (message.type === 'setup') throw new Error('Not a message of a call.');
    call.h.callSession.onMessage(message);
  };

  it.each([
    [
      '7 and the hash key in one instant',
      async (call: OpenCall) => {
        await call.say(READ_ALL, LIST);
        call.h.fresh();
        call.h.press('7#');
        await call.h.settle(2_000);
      },
    ],
    [
      'the hash key while the model is still at the question',
      async (call: OpenCall) => {
        call.model.answer(READ_ALL, after(800, LIST));
        call.h.speak(READ_ALL);
        await call.h.settle(300);
        call.h.fresh();
        call.h.press('#');
        await call.h.settle(3_000);
      },
    ],
    [
      'the hash key in the instant in which the answer is ready',
      async (call: OpenCall) => {
        call.model.answer(READ_ALL, LIST);
        call.h.speak(READ_ALL);
        call.h.press('#');
        await call.h.settle(3_000);
      },
    ],
    [
      'the list being said when the menu opens, and then a platform error',
      async (call: OpenCall) => {
        call.model.answer(READ_ALL, LIST);
        call.h.speak(READ_ALL);
        await call.h.settle();
        call.h.fresh();
        call.h.press('#');
        error(call);
        await call.h.settle(3_000);
      },
    ],
    [
      'a platform error, and the menu opened before the list is said again',
      async (call: OpenCall) => {
        call.model.answer(READ_ALL, LIST);
        call.h.speak(READ_ALL);
        await call.h.settle();
        call.h.fresh();
        error(call);
        call.h.press('#');
        await call.h.settle(3_000);
      },
    ],
  ] as const)('[T12] %s', async (_what, act) => {
    const { call, goods } = await longCall(5);
    await act(call);
    const heard = call.h.fresh();
    expect(heard.join(' '), 'the menu is open').toContain('Keypad menu.');
    expect(
      heard.filter((line) => line.includes(GO_ON.trim())),
      heard.join(' | '),
    ).toEqual([]);
    // Nothing that is said there has the list go on.
    const said = await call.say('Yes.');
    expect(namesIn(said.join(' '), goods.slice(2)), said.join(' ')).toEqual([]);
    expect(call.done()).toEqual(NOTHING_DONE);
  });
});
