import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  CONNECTED,
  NOT_CONNECTED,
  NUMBER_A,
  WAITING_FOR_CASHIER,
} from './helpers/index.js';
import {
  answerTo,
  askToGiveCode,
  atLaneQuestion,
  atWelcome,
  expectAttempts,
  expectChoices,
  expectFirstLaneQuestion,
  expectKeys,
  expectLaneQuestion,
  expectNoKey,
  expectNoLane,
  expectUnanswered,
  expectWaiting,
  inCodeEntry,
  inWords,
  sayYesAndLink,
  speak,
} from './spoken-support.js';
import { SAY_YES_OR_NO } from './t06-spoken-support.js';

/*
 * The question whether to connect to the store and lane, answered by speech (docs/TEST_PLAN.md, T01;
 * docs/FEATURES.md, F01 and section 8). Only a whole answer that is a clear yes or no, said once the
 * question was asked, does anything. A shopper stands in a queue, so most of what the call hears there
 * may be meant for someone else.
 */

/** Sentences that are neither a yes nor a no to the call. */
const NO_ANSWERS = [
  'okay',
  'sure',
  'right',
  'hmm',
  'yes but wait',
  'Yes, but not that one.',
  'yes?',
  'is that my lane',
  'Is that my lane?',
  'yes no',
  // Said to someone else.
  'are you in the queue',
  'yes, this lane is open',
  'Yes, two bags.',
  "yes, that's everything",
  'you go ahead',
  'no problem',
  'yes, I am at the shop',
  'yeah, just these',
  'could you pass me that basket',
  // Something else altogether.
  'how many coffees',
  'send it',
  'four eight two',
] as const;

const YES = ['yes', 'Yes, please.', 'Yeah.', 'Um, yes.', 'go ahead'] as const;
const NO = ['no', 'No.', 'Nope.', 'no thanks'] as const;

describe('[T01] the lane question answered by speech', () => {
  it.each(YES)(
    '[T01][F01] "%s" is the shopper’s confirmation and no more: the call waits, and it is linked only once the cashier accepts',
    async (said) => {
      const { world, cashier, caller } = await atLaneQuestion(NUMBER_A);
      expect(await speak(world, caller, said)).toEqual([WAITING_FOR_CASHIER]);
      expectWaiting(world, cashier, caller);
      await world.pass(20_000);
      expect(caller.heard(), 'no link by itself').toEqual([]);
      expectWaiting(world, cashier, caller);
      expect(await cashier.acceptPair()).toEqual(APPLIED);
      expect(caller.heard()).toEqual([CONNECTED]);
    },
  );

  it('[T01][F01] a yes the cashier never accepts links nothing: after 30 seconds the code is void and the caller is back at the welcome', async () => {
    const { world, cashier, caller } = await atLaneQuestion(NUMBER_A);
    expect(await speak(world, caller, 'yes')).toEqual([WAITING_FOR_CASHIER]);
    await world.pass(world.config.timing.pairAcceptMs);
    const lines = caller.heard();
    expect(lines[0]).toMatch(/pairing did not complete/i);
    expectChoices(lines);
    expect(cashier.pairing()?.status).toBe('void');
    expectAttempts(world, caller, 0);
    expect(caller.lines()).not.toContain(CONNECTED);
  });

  it.each(NO)(
    '[T01][F01] "%s" rejects the lane: nothing is linked, the code is void, no attempt is used, and the caller is back at the welcome with no key named',
    async (said) => {
      const { world, cashier, caller } = await atLaneQuestion(NUMBER_A);
      const lines = await speak(world, caller, said);
      expect(lines[0]).toBe(NOT_CONNECTED);
      expectChoices(lines);
      expectNoKey(lines);
      expectNoLane(world, lines);
      expectAttempts(world, caller, 0);
      expect(cashier.offer()).toBeNull();
      expect(cashier.pairing()).toMatchObject({ status: 'void', voidReason: 'shopperRejected' });
      await caller.hearEverythingOut();

      // A yes now answers nothing, and a new code pairs.
      expectChoices(await answerTo(world, caller, 'yes'));
      expectAttempts(world, caller, 0);
      expect(await cashier.issueCode()).toEqual(APPLIED);
      await caller.hearEverythingOut();
      expectFirstLaneQuestion(await speak(world, caller, inWords(cashier.code())), cashier.lane);
    },
  );

  it.each(NO_ANSWERS)(
    '[T01][F01] "%s" neither connects nor rejects: the same question is asked again, the second time in a row with the keys, and a yes then still counts',
    async (said) => {
      const at = await atLaneQuestion(NUMBER_A);
      const { world, cashier, caller, question } = at;
      expect(await answerTo(world, caller, said), 'the same question').toEqual([question]);
      expectUnanswered(world, cashier, caller);
      await caller.hearEverythingOut();

      for (const time of ['the second time', 'the third time']) {
        const again = await answerTo(world, caller, said);
        expect(again, time).toHaveLength(1);
        expect(again[0]).toContain(cashier.lane);
        expect(again[0]).toContain('?');
        expectKeys(again, ['1', '2']);
        expectUnanswered(world, cashier, caller);
        await caller.hearEverythingOut();
      }
      await sayYesAndLink(at);
      expect(world.model.asked()).toEqual([]);
    },
  );

  it('[T01][F01] "say that again" repeats the question and is no failure: the first unclear answer after it still names no key; "which keys" names 1 and 2 and answers nothing', async () => {
    const at = await atLaneQuestion(NUMBER_A);
    const { world, cashier, caller, question } = at;
    for (const said of ['Say that again.', 'repeat', 'repeat']) {
      expect(await answerTo(world, caller, said), said).toEqual([question]);
      await caller.hearEverythingOut();
    }
    expect(await answerTo(world, caller, 'hmm'), 'the first unclear answer').toEqual([question]);
    await caller.hearEverythingOut();
    expectKeys(await answerTo(world, caller, 'which keys'), ['1', '2']);
    expectUnanswered(world, cashier, caller);
    await caller.hearEverythingOut();
    await sayYesAndLink(at);
  });
});

describe('[T01] a yes before the question', () => {
  it.each(['yes', 'yes yes', 'go ahead'])(
    '[T01][F01] "%s" at the welcome and in the code entry links nothing and is remembered for nothing: the question is still asked and waits for its own answer',
    async (said) => {
      const at = await atWelcome(NUMBER_A);
      const { world, cashier, caller, code } = at;
      expectChoices(await answerTo(world, caller, said));
      await caller.hearEverythingOut();
      await askToGiveCode(at);
      expect((await answerTo(world, caller, said)).length, 'an answer').toBeGreaterThan(0);
      expectAttempts(world, caller, 0);
      await caller.hearEverythingOut();
      expectFirstLaneQuestion(await speak(world, caller, inWords(code)), cashier.lane);
      await caller.hearEverythingOut();
      await world.pass(5_000);
      expectUnanswered(world, cashier, caller);
      expect(caller.heard(), 'the question waits, and the call says so once').toEqual([
        SAY_YES_OR_NO,
      ]);
      await caller.hearEverythingOut();
      await sayYesAndLink(at);
    },
  );

  it('[T01][F01] a yes that comes right behind the code, before the question has been sent, links nothing: the question is asked, and only a yes after it counts', async () => {
    const at = await inCodeEntry(NUMBER_A);
    const { world, cashier, caller, code } = at;
    caller.relay.say(inWords(code));
    caller.relay.say('yes');
    await caller.relay.sync();
    expect(caller.unobserved(), 'the server read both before it said anything').toEqual([]);
    await world.settle();
    const lines = caller.heard();
    expect(lines.length, 'the question is asked').toBeGreaterThan(0);
    expectLaneQuestion(lines.slice(-1), cashier.lane);
    expect(lines).not.toContain(WAITING_FOR_CASHIER);
    expectUnanswered(world, cashier, caller);
    await caller.hearEverythingOut();
    await sayYesAndLink(at);
  });

  it('[T01][F01] a yes that cut the question off before any of it was heard links nothing: the question is asked again', async () => {
    const at = await inCodeEntry(NUMBER_A);
    const { world, cashier, caller, code } = at;
    const pass = (ms: number): Promise<void> => world.pass(ms);
    // The platform reports that everything said so far was played.
    await caller.relay.playOut({ pass });
    expectFirstLaneQuestion(await speak(world, caller, inWords(code)), cashier.lane);
    await caller.relay.cutByVoice('yes', { pass });
    await world.pass(world.config.timing.alertQuietMs);
    const lines = caller.heard();
    expect(lines, 'not taken as an answer').not.toContain(WAITING_FOR_CASHIER);
    expectUnanswered(world, cashier, caller);
    expectLaneQuestion(lines.slice(-1), cashier.lane);
    await caller.relay.playOut({ pass });
    await sayYesAndLink(at);
  });

  it('[T01][F01] a yes said over the question once some of it was heard is an answer', async () => {
    const at = await inCodeEntry(NUMBER_A);
    const { world, cashier, caller, code } = at;
    const pass = (ms: number): Promise<void> => world.pass(ms);
    await caller.relay.playOut({ pass });
    expectFirstLaneQuestion(await speak(world, caller, inWords(code)), cashier.lane);
    await caller.relay.startPlaying({ pass });
    await world.pass(1_000);
    await caller.relay.cutByVoice('yes', { pass });
    await world.pass(world.config.timing.alertQuietMs);
    expect(caller.heard()).toEqual([WAITING_FOR_CASHIER]);
    expectWaiting(world, cashier, caller);
  });

  it('[T01][F01] a no needs no such care: said before the question was heard it still rejects', async () => {
    const at = await inCodeEntry(NUMBER_A);
    const { world, cashier, caller, code } = at;
    expectFirstLaneQuestion(await speak(world, caller, inWords(code)), cashier.lane);
    const lines = await speak(world, caller, 'no');
    expect(lines[0]).toBe(NOT_CONNECTED);
    expect(cashier.pairing()?.status).toBe('void');
    expect(cashier.offer()).toBeNull();
  });
});
