import { describe, expect, it } from 'vitest';

import { heardOut, readbackOf, waits, type OpenCall } from './call-open-support.js';
import {
  NOT_UNDERSTOOD_AT_ALL,
  add,
  additionQuestion,
  askWhich,
  askedWhich,
  callCashier,
  draftsOf,
  type Put,
} from './more-requests-open-support.js';
import { proposing, reply, skuOf, type Proposed } from './open-support.js';

/*
 * When the call's question "Which coffee do you mean: instant coffee or filter coffee?" can no longer
 * be answered (docs/TEST_PLAN.md, T04 and T06; docs/FEATURES.md, F04). It ends as soon as a question
 * that a yes would confirm is opened after it, by words or by keys, whatever becomes of that one. A
 * caller who then says "the filter one" has asked for nothing. Asked anew, it can be answered again.
 */

const REMOVE_TEA = { do: 'remove', items: ['tea'] } as const satisfies Proposed;
const TEA_READBACK = readbackOf({ tea: { quantity: 1, off: 0 } }, REMOVE_TEA);

/** The one reply that would make an addition of the answer while the question is open. */
const THE_ADDITION: Put = { how: 'the addition itself', answers: proposing(add('filter')) };

interface Step {
  readonly title: string;
  readonly act: (call: OpenCall) => Promise<unknown>;
}

/** What opens a question that waits for a yes. Each leaves it read and waiting. */
const OPENED: readonly Step[] = [
  {
    title: 'the removal of the tea, asked for in the keypad menu',
    async act(call) {
      await call.press('#');
      await call.press('1');
      expect((await call.press('2')).at(-1)).toBe(TEA_READBACK);
    },
  },
  {
    title: 'the removal of the tea, asked for in words',
    async act(call) {
      expect(await call.say('remove the tea', proposing(REMOVE_TEA))).toEqual([TEA_READBACK]);
    },
  },
  {
    title: 'a bag, asked for in words',
    async act(call) {
      const heard = await call.say('i need a bag', proposing(callCashier('bag')));
      expect(heard).toEqual([expect.stringMatching(/^Ask the cashier\b.*\bbag\b/)]);
    },
  },
  {
    title: 'the offer to ask the cashier',
    async act(call) {
      const heard = await call.say(
        'when does the tea expire',
        reply([{ ask: 'noData', items: ['tea'] }]),
      );
      expect(heard.at(-1)).toMatch(/Ask the cashier about the tea\?/);
    },
  },
];

/** What becomes of it. After each nothing waits any more, and no request is open. */
const ENDED: readonly Step[] = [
  { title: 'ended by a spoken no', act: (call) => call.say('No.') },
  { title: 'ended by key 2', act: (call) => call.press('2') },
  { title: 'left unanswered until its time was up', act: ({ h }) => h.settle(90_000) },
  {
    title: 'confirmed, sent and declined by the cashier',
    async act(call) {
      const { h } = call;
      await call.say('Yes.');
      const sent = h.fakes.requests.sent();
      expect(sent).toHaveLength(1);
      const [request] = sent;
      if (request === undefined) throw new Error('Nothing was sent.');
      h.fakes.requests.update(request.requestId, { status: 'DECLINED', decision: 'declined' });
      await h.settle(10_000);
    },
  },
];

/** The caller was asked which coffee, and then this was opened and heard out. */
async function opened({ act }: Step): Promise<OpenCall> {
  const call = await askedWhich('staffed', ['tea']);
  await act(call);
  expect(waits(call), 'a question waits').toBe(true);
  expect(draftsOf(call)).toBe(1);
  await heardOut(call);
  return call;
}

/** Nothing comes of "the filter one": no readback, no draft, nothing to confirm and nothing sent. */
async function expectNoAnswerAnyMore(
  call: OpenCall,
  answers: Parameters<OpenCall['say']>[1],
): Promise<void> {
  const before = [draftsOf(call), call.done().sent];
  const heard = (await call.say('the filter one', answers)).join(' ');
  expect(heard).not.toBe('');
  expect(heard).not.toMatch(/Ask the cashier to add/);
  expect(waits(call), 'nothing waits for a yes').toBe(false);
  await call.press('1');
  expect([draftsOf(call), call.done().sent], 'drafted and sent').toEqual(before);
}

describe.each(OPENED)('[T04] after the question which coffee came $title', (open) => {
  describe.each(ENDED)('[T04] $title', (end) => {
    it.each([...NOT_UNDERSTOOD_AT_ALL, THE_ADDITION])(
      '[T04] [T06] "the filter one" is no addition any more, when the model gives $how',
      async ({ answers }) => {
        const call = await opened(open);
        await end.act(call);
        expect(waits(call), 'it is over').toBe(false);
        await expectNoAnswerAnyMore(call, answers);
      },
    );

    it('[T04] "add a coffee" asks which again, and "the filter one" then is the addition', async () => {
      const call = await opened(open);
      await end.act(call);
      const sentBefore = call.done().sent;
      await askWhich(call);
      const heard = await call.say('the filter one', THE_ADDITION.answers);
      expect(heard).toEqual([expect.stringMatching(additionQuestion('filter', 1))]);
      await heardOut(call);
      expect(call.done().sent, 'sent before the yes').toBe(sentBefore);
      await call.say('Yes.');
      expect(call.done().sent).toBe(sentBefore + 1);
      expect(call.h.fakes.requests.sent().at(-1)).toMatchObject({
        kind: 'addItem',
        sku: skuOf('filter'),
        quantity: 1,
      });
    });
  });

  it.each([...NOT_UNDERSTOOD_AT_ALL, THE_ADDITION])(
    '[T04] [T06] confirmed and still open at the cashier: "the filter one" drafts nothing, when the model gives $how',
    async ({ answers }) => {
      const call = await opened(open);
      await call.say('Yes.');
      expect(call.done().sent).toBe(1);
      await expectNoAnswerAnyMoreWhileOpen(call, answers);
    },
  );
});

/** The same while a request is open: the keys have a meaning of their own there, so none is pressed. */
async function expectNoAnswerAnyMoreWhileOpen(
  call: OpenCall,
  answers: Parameters<OpenCall['say']>[1],
): Promise<void> {
  const heard = (await call.say('the filter one', answers)).join(' ');
  expect(heard).not.toMatch(/Ask the cashier to add/);
  expect(draftsOf(call)).toBe(1);
  expect(call.done().sent).toBe(1);
}
