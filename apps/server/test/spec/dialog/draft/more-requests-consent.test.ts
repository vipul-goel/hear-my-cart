import { describe, expect, it } from 'vitest';

import {
  ASKS,
  FRESH,
  REQUESTS,
  WRONG_WAYS,
  askingFor,
  freshly,
  type MoreCall,
} from './more-requests-consent-support.js';
import {
  REFUSED,
  SAY_YES_OR_NO,
  TIMED_OUT,
  TOO_EARLY,
  answerWith,
} from './spoken-consent-support.js';

/*
 * When an item to be added, a topic for the cashier and an offer of the call may be sent, on whole
 * calls with every tracker that can tell when a line has ended (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, F05 and section 6.5). Nothing comes of an answer that does not count, one request
 * of a fresh yes or a fresh 1, and nothing more of a second one.
 */

const CALLS = [
  { mode: 'staffed', tracker: 'event' },
  { mode: 'staffed', tracker: 'scripted' },
  { mode: 'solo', tracker: 'event' },
] as const;
const CASES = CALLS.flatMap(({ mode, tracker }) =>
  ASKS.map(
    (ask) => [`${ask.title}, ${mode} call, ${tracker} tracker`, ask, mode, tracker] as const,
  ),
);

describe.each(CASES)('[T06] %s', (_title, ask, mode, tracker) => {
  const asking = (): Promise<MoreCall> => askingFor(ask, mode, tracker);

  it.each(WRONG_WAYS.map((way) => [way.title, way] as const))(
    '[T06] %s sends nothing, and one fresh yes to the question read again sends it once',
    async (_way, { give, leavesASound }) => {
      const call = await asking();
      await give(call);
      call.expectNoneSent();
      await call.untilArmed();
      call.expectNoneSent('hearing it again');
      if (leavesASound === true) {
        call.heard();
        await call.answer('Yes.');
        if (call.sent() === 0) expect(call.heard().at(-1)).toContain(call.asks);
      }
      if (call.sent() === 0) await call.freshYes();
      call.expectSentOnly();
    },
  );

  it('[T06] a yes too early is told so, and the question is read again in the same words', async () => {
    const call = await asking();
    await call.speak('Yes.');
    const [first, second = '', ...more] = call.heard();
    expect(first).toBe(TOO_EARLY.draft);
    expect(second.endsWith(call.question), second).toBe(true);
    expect(more).toEqual([]);
    call.expectNoneSent();
  });

  it.each(FRESH)(
    '[T06] a fresh %s sends it once, and no yes and no 1 after it sends more',
    async (answer) => {
      const call = await asking();
      await freshly(call, answer);
      call.expectSentOnly();
      await call.press('1');
      await call.answer('Yes.');
      await call.hearOut();
      await call.press('1');
      await call.answer('Yes.');
      await call.silence(3_000);
      call.expectSentOnly();
    },
  );

  it.each([
    ['a no over it', (call: MoreCall) => call.speak('No.')],
    [
      'a no after it',
      async (call: MoreCall) => {
        await call.untilArmed();
        await call.answer('No.');
      },
    ],
    ['a 2 over it', (call: MoreCall) => call.press('2')],
    [
      'a 2 after it',
      async (call: MoreCall) => {
        await call.untilArmed();
        await call.press('2');
      },
    ],
  ])('[T06] %s ends it, and no answer after that sends anything', async (_way, refuse) => {
    const call = await asking();
    await refuse(call);
    expect(call.heard()).toEqual([REFUSED.draft]);
    expect(call.gate()).toBe('none');
    await call.hearOut();
    await call.press('1');
    await call.answer('Yes.');
    await call.silence(5_000);
    call.expectNoneSent();
  });

  it.each(['Yes, but not yet.', 'Okay.', 'Maybe.'])(
    '[T06] "%s" sends nothing; a request is asked for again, and an offer is given up, with a yes after it sending nothing',
    async (words) => {
      const call = await asking();
      call.reply(words, answerWith({ kind: 'unsupported' }));
      await call.untilArmed();
      await call.answer(words);
      call.expectNoneSent();
      const heard = call.heard();
      expect(heard, 'the words are answered').not.toEqual([]);
      const askedAgain = heard.some((line) => line.includes(call.asks));
      expect(askedAgain, 'the question is read again').toBe(!ask.offered);
      if (ask.offered) expect(call.gate(), 'nothing waits').toBe('none');
      await call.hearOut();
      await call.pass(300);
      await call.answer('Yes.');
      if (ask.offered) call.expectNoneSent('the offer was given up');
      else call.expectSentOnly();
    },
  );
});

describe.each(REQUESTS.map((ask) => [ask.title, ask] as const))('[T06] %s', (_title, ask) => {
  it('[T06] silence: one reminder, and after 45 seconds the time is up, with nothing sent then or later', async () => {
    const call = await askingFor(ask, 'staffed', 'event');
    await call.silence(50_000);
    expect(call.heard()).toEqual([SAY_YES_OR_NO, TIMED_OUT]);
    expect(call.gate()).toBe('none');
    await call.press('1');
    await call.answer('Yes.');
    await call.silence(3_000);
    call.expectNoneSent();
  });
});
