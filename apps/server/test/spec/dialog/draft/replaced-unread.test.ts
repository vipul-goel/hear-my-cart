import { describe, expect, it, vi } from 'vitest';

import type { Intent, IntentRef } from '@hear-my-cart/contracts';

import {
  QuestionCall,
  answerWith,
  questionOf,
  titledSettings,
  type Setting,
} from './spoken-consent-support.js';

/*
 * A new request takes the place of one that waits, and the bill cannot be checked any more as the call
 * is about to read the new one back (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06 and T13).
 * The caller still has to learn which request is gone, since that says nothing about the bill. The
 * new request is not read back until the bill can be checked again, and nothing can send it before.
 *
 * The bill is lost right after the call has made the new request, in the same instant: only so is the
 * request made at all, and its reading withheld.
 */

const GONE = 'Your request for instant coffee was cancelled. Nothing was sent.';
const TEA =
  'Tea, 250 g box. The bill shows one box. Ask the cashier to remove this item from the bill? Please say yes to send it, or no to cancel it.';
const COFFEE_TO_THREE =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to three? Please say yes to send it, or no to cancel it.';
const WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
const CONNECTION_PROBLEM =
  'There is a connection problem. I cannot give current bill details right now.';

type Reason = 'stale' | 'gap';
const REASONS: readonly Reason[] = ['stale', 'gap'];

interface NewRequest {
  readonly words: string;
  readonly item: RegExp;
  readonly intent: (ref: IntentRef) => Intent;
}
const REMOVE_TEA: NewRequest = {
  words: 'Remove the tea.',
  item: /\btea\b/i,
  intent: (ref) => ({ kind: 'removeDraft', ref }),
};
const COFFEE_THREE: NewRequest = {
  words: 'Make the coffee three.',
  item: /\binstant coffee\b/i,
  intent: (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 3 }),
};

const settingsOf = (...trackers: readonly Setting['tracker'][]): readonly Setting[] =>
  (['staffed', 'solo'] as const).flatMap((mode) =>
    trackers.map((tracker) => ({ kind: 'draft' as const, mode, tracker })),
  );

/** A linked call is told of a stale source by itself. A demo has no source that could go stale. */
const noticeOf = ({ mode }: Setting, reason: Reason): string[] =>
  mode === 'staffed' && reason === 'stale' ? [CONNECTION_PROBLEM] : [];

/**
 * The change of the coffee to one was read back and waits. The caller asks for something else, and
 * the bill is lost once that request was made, or not at all. Gives what the call says to it.
 */
async function askedInstead(
  setting: Setting,
  { words, item, intent }: NewRequest,
  lost: Reason | null,
): Promise<{ call: QuestionCall; said: string[] }> {
  const call = new QuestionCall(setting);
  await call.linked();
  await call.pass(3_000);
  await call.draftRead();
  expect(call.lines().at(-1), 'the first request').toBe(questionOf('draft'));
  await call.hearOut();
  await call.pass(500);
  call.heard();
  call.reply(words, ({ candidates }) => {
    const found = candidates.find(({ label }) => item.test(label));
    if (found === undefined) throw new Error('The item was not among those sent to the model.');
    return answerWith(intent(found.ref));
  });
  const { draft, register } = call.fakes;
  const create = draft.create.bind(draft);
  const making = vi.spyOn(draft, 'create').mockImplementation((...request) => {
    const made = create(...request);
    if (lost !== null) register.setAvailability(lost);
    return made;
  });
  await call.answer(words);
  await call.pass(0);
  expect(making, 'one new request was made').toHaveBeenCalledTimes(1);
  making.mockRestore();
  return { call, said: call.heard() };
}

/** The bill can be checked again, and the caller asks for the reading. */
async function repeatWithTheBillBack(call: QuestionCall): Promise<string[]> {
  await call.hearOut();
  call.fakes.register.setAvailability(null);
  await call.silence(3_000);
  call.heard();
  await call.answer('Repeat.');
  await call.pass(2_000);
  return call.heard();
}

describe.each(titledSettings(settingsOf('event', 'scripted', 'fail-closed')))(
  '[T06][T13] %s: a request in place of another, and the bill cannot be checked as it is read back',
  (_title, setting) => {
    it.each(REASONS)(
      '[T06][T13] (%s) the call says which request is gone and that it cannot read the new one; "repeat" with the bill back gets the new reading alone',
      async (reason) => {
        const { call, said } = await askedInstead(setting, REMOVE_TEA, reason);
        expect(said).toEqual([...noticeOf(setting, reason), GONE, WITHHELD]);
        call.expectNothing('the new request');
        expect(await repeatWithTheBillBack(call)).toEqual([TEA]);
        call.expectNothing('the new reading');
        expect(call.lines().filter((line) => line === GONE)).toHaveLength(1);
      },
    );

    it.each(REASONS)(
      '[T06][T13] (%s) a request that only corrects the first one: nothing is said to be gone',
      async (reason) => {
        const { call, said } = await askedInstead(setting, COFFEE_THREE, reason);
        expect(said).toEqual([...noticeOf(setting, reason), WITHHELD]);
        expect(await repeatWithTheBillBack(call)).toEqual([COFFEE_TO_THREE]);
        expect(call.lines()).not.toContain(GONE);
        call.expectNothing();
      },
    );

    it('[T06] with the bill there all the time, the line and the new reading', async () => {
      const { call, said } = await askedInstead(setting, REMOVE_TEA, null);
      expect(said).toEqual([GONE, TEA]);
      call.expectNothing();
    });
  },
);

describe.each(titledSettings(settingsOf('event', 'scripted')))(
  '[T06][T13] %s: consent to a request that was not read back yet',
  (_title, setting) => {
    it.each([
      ['a yes', (call: QuestionCall) => call.answer('Yes.')],
      ['a 1', (call: QuestionCall) => call.press('1')],
    ] as const)(
      '[T06][T13] %s in place of the reading sends nothing; a yes after the reading sends the new request, once',
      async (_what, act) => {
        const { call } = await askedInstead(setting, REMOVE_TEA, 'gap');
        await call.hearOut();
        await call.pass(3_000);
        await act(call);
        await call.pass(0);
        call.expectNothing('before any reading');

        expect((await repeatWithTheBillBack(call)).at(-1)).toBe(TEA);
        await call.untilArmed();
        call.expectNothing('hearing it');
        await call.answer('Yes.');
        call.expectOnce();
        expect(call.fakes.requests.sent()).toHaveLength(1);
        expect(call.fakes.requests.sent()[0]).toMatchObject({
          kind: 'remove',
          lineId: call.fakes.register.line('TEA')?.lineId,
        });
      },
    );
  },
);
