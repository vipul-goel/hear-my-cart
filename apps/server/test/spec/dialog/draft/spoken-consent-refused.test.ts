import type { Request } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  WITHDRAWALS,
  armed,
  titledSettings,
  type Mode,
  type QuestionCall,
  type Setting,
} from './spoken-consent-support.js';

/*
 * The offer to withdraw was answered with a clear yes, and the request could not be withdrawn: the
 * cashier's step came first, or the register's services failed (docs/FEATURES.md, section 6.5;
 * docs/TEST_PLAN.md, T06). A caller who then says "Yes." or "No." once more must not be left in
 * silence, as after a yes that did what it was given for: the call says how the request stands.
 * Neither word withdraws or sends anything, and the model sees neither.
 */

/** For so long after the yes, a bare yes or no still belongs to it. */
const JUST_ANSWERED_MS = 10_000;

const DISCUSS = 'The cashier would like to check the item with you.';
const DECLINED =
  'The cashier declined your request for instant coffee. Two packets are on the register.';
/** A request on the cashier's screen, on each kind of call. */
const DELIVERED: Readonly<Record<Mode, string>> = {
  staffed: 'Your request is on the cashier’s screen.',
  solo: 'The simulated cashier received your request and is checking it.',
};

interface Refusal {
  readonly title: string;
  /** What happens in the instant between the yes and the withdrawal, or null when it fails. */
  readonly before: Partial<Request> | null;
  readonly status: Request['status'];
  readonly standing: (mode: Mode) => string;
}

const REFUSALS: readonly Refusal[] = [
  {
    title: 'the cashier chose to check with the caller first',
    before: { status: 'DISCUSS' },
    status: 'DISCUSS',
    standing: () => DISCUSS,
  },
  {
    title: 'the cashier declined it first',
    before: { status: 'DECLINED', decision: 'declined' },
    status: 'DECLINED',
    standing: () => DECLINED,
  },
  {
    title: 'the withdrawal failed',
    before: null,
    status: 'DELIVERED',
    standing: (mode) => DELIVERED[mode],
  },
];

/** The yes was given just now, and the request is as the refusal left it. All of it was heard. */
async function refused(setting: Setting, { before, status }: Refusal) {
  const call = await armed(setting);
  const { fakes } = call;
  const open = fakes.requests.sent().at(-1);
  if (open === undefined) throw new Error('No request was sent.');
  const { request } = fakes;
  const withdraw = request.withdraw.bind(request);
  let attempts = 0;
  request.withdraw = (consent) => {
    attempts += 1;
    if (before === null) return Promise.reject(new Error('The register did not answer.'));
    fakes.requests.update(open.requestId, before);
    return withdraw(consent);
  };
  const sent = call.sent();
  await call.answer('Yes.');
  const answeredAt = call.now();
  await call.hearOut();
  expect(attempts, 'the yes counted').toBe(1);
  const told = call.heard().join(' ');
  expect(told, 'the caller is told that it was not withdrawn').toMatch(/\bnot withdrawn\b/iu);
  expect(told, 'and nothing about sending: the request was sent long ago').not.toMatch(
    /\bnothing was sent\b/iu,
  );
  expect(call.gate()).toBe('none');
  const asked = call.asked.length;
  const expectNothingMore = (): void => {
    expect(call.now() - answeredAt, 'soon after the yes').toBeLessThan(JUST_ANSWERED_MS);
    expect(attempts, 'no second attempt').toBe(1);
    expect(call.sent(), 'nothing is sent').toBe(sent);
    expect(fakes.requests.sent().at(-1)?.status).toBe(status);
    expect(call.asked, 'the model is not asked').toHaveLength(asked);
  };
  return { call, expectNothingMore };
}

describe.each(titledSettings(WITHDRAWALS))(
  '[T06] %s: a yes that could not withdraw the request',
  (_title, setting) => {
    describe.each(REFUSALS.map((refusal) => [refusal.title, refusal] as const))(
      '[T06] %s',
      (_what, refusal) => {
        it.each(['Yes.', 'No.'])(
          '[T06] "%s" after it hears how the request stands, and nothing is withdrawn or sent',
          async (words) => {
            const { call, expectNothingMore } = await refused(setting, refusal);
            const speak = async (each: QuestionCall): Promise<string[]> => {
              await each.speak(words);
              await each.pass(0);
              return each.heard();
            };
            expect(await speak(call)).toEqual([refusal.standing(setting.mode)]);
            expectNothingMore();
          },
        );
      },
    );
  },
);
