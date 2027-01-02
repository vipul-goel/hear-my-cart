import { describe, expect, it } from 'vitest';

import {
  ABOUT_NONE,
  ABOUT_TEA,
  ADD_ONE,
  A_BAG,
  FRESH,
  OTHER_TEA,
  askingFor,
  freshly,
  type Ask,
  type MoreCall,
} from './more-requests-consent-support.js';
import {
  CANNOT_CONFIRM,
  KEY_TOO_EARLY,
  REFUSED,
  STATUS_QUESTION,
  TOO_EARLY,
} from './spoken-consent-support.js';

/*
 * An open request for an item to be added, or for the cashier's help, is withdrawn as any other is
 * (docs/FEATURES.md, F06 and section 6.5; docs/TEST_PLAN.md, T06): the call asks, and only a fresh yes
 * or a fresh 1 to that question withdraws it, once.
 */

const WITHDRAW =
  /Do you want to withdraw your request[^?]*\? Please say yes to withdraw it, or no to keep it\.$/;

/** One of them was sent and is on the cashier's screen. */
async function open(ask: Ask, mode: 'staffed' | 'solo'): Promise<MoreCall> {
  const call = await askingFor(ask, mode, 'event');
  await freshly(call, '1');
  call.expectSentOnly();
  await call.hearOutcome();
  await call.pass(2_000);
  call.heard();
  return call;
}

/** The offer to withdraw was asked for and sent just now. Gives it. */
async function offered(call: MoreCall, by: 'voice' | 'key'): Promise<string> {
  if (by === 'key') await call.press('6');
  else await call.speak(STATUS_QUESTION);
  await call.pass(0);
  const line = call.heard().at(-1) ?? '';
  expect(line).toMatch(WITHDRAW);
  expect(call.gate()).toBe('reading');
  return line;
}

const status = (call: MoreCall) => call.fakes.requests.sent().at(-1)?.status;

function expectStillOpen(call: MoreCall): void {
  expect(call.withdrawn()).toBe(0);
  expect(status(call)).toBe('DELIVERED');
  expect(call.sent(), 'nothing more is sent').toBe(1);
}

function expectWithdrawnOnce(call: MoreCall): void {
  expect(call.withdrawn()).toBe(1);
  expect(status(call)).toBe('WITHDRAWN');
  expect(call.sent()).toBe(1);
}

const CASES = [ADD_ONE, OTHER_TEA, A_BAG, ABOUT_TEA, ABOUT_NONE].flatMap((ask) =>
  (['staffed', 'solo'] as const).map((mode) => [`${ask.title}, ${mode} call`, ask, mode] as const),
);

describe.each(CASES)('[T06] withdrawing %s', (_title, ask, mode) => {
  it.each((['voice', 'key'] as const).flatMap((by) => FRESH.map((way) => [by, way] as const)))(
    '[T06] asked for by %s: a yes and a 1 too early withdraw nothing, and a fresh %s withdraws it once',
    async (by, way) => {
      const call = await open(ask, mode);
      await offered(call, by);
      await call.speak('Yes.');
      expectStillOpen(call);
      const [told, again = ''] = call.heard();
      expect(told).toBe(TOO_EARLY.withdrawal);
      expect(again).toMatch(WITHDRAW);
      await call.untilArmed();
      await freshly(call, way);
      expectWithdrawnOnce(call);
      await call.press('1');
      await call.answer('Yes.');
      await call.silence(3_000);
      expectWithdrawnOnce(call);
    },
  );

  it('[T06] a 1 before the end of the question is told that it came too early, and withdraws nothing', async () => {
    const call = await open(ask, mode);
    await offered(call, 'key');
    await call.player.startPlaying({ pass: call.pass });
    await call.press('1');
    await call.hearOut();
    expectStillOpen(call);
    const said = call.heard();
    expect([KEY_TOO_EARLY.withdrawal, CANNOT_CONFIRM.withdrawal]).toContain(said[0]);
  });

  it.each(['No.', '2'])('[T06] %s keeps it, and no answer after that withdraws it', async (no) => {
    const call = await open(ask, mode);
    await offered(call, 'voice');
    await call.untilArmed();
    if (no === '2') await call.press('2');
    else await call.answer(no);
    expect(call.heard()).toEqual([REFUSED.withdrawal]);
    await call.hearOut();
    await call.press('1');
    await call.answer('Yes.');
    await call.silence(3_000);
    expectStillOpen(call);
  });

  it('[T06] the words of the question name the request and nothing that was said', async () => {
    const call = await open(ask, mode);
    const line = await offered(call, 'key');
    if (ask === ADD_ONE) expect(line).toMatch(/filter coffee/);
    else if (ask === OTHER_TEA || ask === ABOUT_TEA) expect(line).toMatch(/\btea\b/);
    else expect(line).not.toMatch(/\b(?:coffee|rice|bread|tea)\b/i);
    expect(line).not.toMatch(/torn|expire|null|undefined/i);
  });
});
