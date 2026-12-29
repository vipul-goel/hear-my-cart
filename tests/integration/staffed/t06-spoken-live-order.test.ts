import { describe, expect, it } from 'vitest';

import { waitToSpeakMs } from '../../support/mock-relay-caller/index.js';
import {
  ON_SCREEN,
  SENDING,
  TWO_PACKETS_SHOWN,
  expectUntouched,
  markLane,
  menuActions,
  menuOpened,
  openTwoLanes,
  withdrawn,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';
import {
  KEYS_OF_ANSWER,
  NOT_COUNTED,
  QUESTIONS,
  REFUSED,
  askToWithdraw,
  asksAgain,
} from './t06-spoken-support.js';

/*
 * Spoken answers on the app the server runs, with its own composition and its own playback trackers,
 * and with the platform's messages in the order live calls have shown (docs/TEST_PLAN.md, T06;
 * docs/FEATURES.md, sections 6.5 and 6.8). With the event tracker one yes begun after the question
 * was heard to its end sends one card. With the tracker a server has when nothing is set, none ever
 * does, and the call says so.
 */
/** The question for the new quantity in the keypad menu. As built. */
const NEW_QUANTITY = 'Enter the new quantity for instant coffee, then press the hash key.';
/** What the call says once two readings of its own did not help. */
const STILL_CANNOT_TELL =
  'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.';
const NAMES_A_KEY = /\b(?:press|key|keypad|hash|star)\b/iu;

interface Call {
  readonly world: World;
  readonly party: Party;
  readonly bystander: LaneMark;
  readonly pass: (ms: number) => Promise<void>;
}

async function openCall(tracker: 'event' | 'default'): Promise<Call> {
  const { world, a, b } = await openTwoLanes({
    app: 'failClosed',
    ...(tracker === 'event' ? { env: { PLAYBACK_TRACKER: 'event' } } : {}),
  });
  expect(world.config.playbackTracker).toBe(tracker === 'event' ? 'event' : 'fail-closed');
  const pass = (ms: number): Promise<void> => world.pass(ms);
  await a.caller.relay.playOut({ pass });
  return { world, party: a, bystander: markLane(world, b), pass };
}

/** One coffee instead of two over the menu. The question is not playing yet. */
async function ask({ party: { caller }, pass }: Call): Promise<void> {
  expect(await caller.press('#')).toEqual([menuOpened('Instant coffee, two packets')]);
  await caller.relay.startPlaying({ pass, sentences: 1 });
  await caller.relay.cutWithKey('1', { pass, answered: 'before-stop' });
  expect(caller.heard()).toEqual([menuActions('instant coffee')]);
  await caller.relay.startPlaying({ pass, sentences: 1 });
  await caller.relay.cutWithKey('1', { pass, answered: 'after-stop' });
  expect(caller.heard()).toEqual([NEW_QUANTITY]);
  await caller.relay.playOut({ pass });
  expect(asksAgain(await caller.press('1#'), 'draft')).toBe(true);
}

/** Everything is played to its end, and the guard window passes. */
async function playToTheEnd({ world, party: { caller }, pass }: Call): Promise<void> {
  await caller.relay.playOut({ pass });
  await pass(world.config.timing.consentGuardMs);
}

/** The caller speaks so that the words come late enough to count, and gives the lines. */
async function answerLate(call: Call, text: string, reportedLate = false): Promise<string[]> {
  const {
    world,
    party: { caller },
    pass,
  } = call;
  await pass(waitToSpeakMs(text));
  await caller.relay.speak(text, { pass, reportedLate });
  await world.settle();
  return caller.heard();
}

function expectNoCard({ world }: Call, after: string): void {
  for (const cashier of world.cashiers()) {
    expect(cashier.framesOf('Card'), after).toEqual([]);
    expect(world.services.requests.openCards(cashier.lane), after).toEqual([]);
  }
}

function expectOneCard({ world, party: { cashier } }: Call): void {
  const card = cashier.card();
  expect(card).toMatchObject({ itemName: 'Instant coffee', requestedQuantity: 1 });
  expect(cashier.framesOf('Card')).toHaveLength(1);
  expect(world.services.requests.openCards(cashier.lane)).toEqual([card]);
}

describe('[T06] spoken answers in the order of live calls, with the event tracker', () => {
  it('[T06] a yes that cuts the question off sends nothing; the question comes again; a yes after its end sends one card, and more of them nothing', async () => {
    const call = await openCall('event');
    const { world, party, bystander, pass } = call;
    const { caller } = party;
    await ask(call);
    await caller.relay.startPlaying({ pass, sentences: 1 });
    await caller.relay.cutByVoice('Yes.', { pass });
    await world.settle();
    const said = caller.heard();
    expect(asksAgain(said, 'draft'), String(said.at(-1))).toBe(true);
    expectNoCard(call, 'a yes over the question');
    await playToTheEnd(call);
    expectNoCard(call, 'the end of the question');
    expect(await answerLate(call, 'Yes.')).toEqual([SENDING, ON_SCREEN]);
    expectOneCard(call);
    await caller.relay.speak('Yes.', { pass });
    await world.settle();
    expect(caller.heard(), 'a second yes').toEqual([]);
    await caller.relay.playOut({ pass });
    expectOneCard(call);
    expectUntouched(bystander, party);
  });

  it('[T06] a yes whose beginning is reported together with its words does not count, soon after the question or 8 seconds after it; one whose beginning is reported in time does', async () => {
    const call = await openCall('event');
    const { party, bystander, pass } = call;
    await ask(call);
    await playToTheEnd(call);
    expect(await answerLate(call, 'Yes.', true)).toEqual([NOT_COUNTED.draft, QUESTIONS.draft]);
    expectNoCard(call, 'a beginning that is not known');
    // The request waits for its answer for 45 seconds in all.
    for (const waitedMs of [2_600, 8_000]) {
      await playToTheEnd(call);
      await pass(waitedMs);
      await party.caller.relay.speak('Yes.', { pass, reportedLate: true });
      await call.world.settle();
      const said = party.caller.heard();
      expect(asksAgain(said, 'draft'), `after ${String(waitedMs)} ms: ${String(said.at(-1))}`).toBe(
        true,
      );
      expectNoCard(call, `a beginning that is not known, after ${String(waitedMs)} ms`);
    }
    await playToTheEnd(call);
    expect(await answerLate(call, 'Yes.')).toEqual([SENDING, ON_SCREEN]);
    expectOneCard(call);
    expectUntouched(bystander, party);
  });

  it('[T06] an offer to withdraw: a yes over it withdraws nothing, and one after its end withdraws the request once', async () => {
    const call = await openCall('event');
    const { world, party, bystander, pass } = call;
    const { caller, cashier } = party;
    await ask(call);
    await playToTheEnd(call);
    expect(await answerLate(call, 'Yes.')).toEqual([SENDING, ON_SCREEN]);
    await caller.relay.playOut({ pass });
    await askToWithdraw(caller);
    await caller.relay.startPlaying({ pass, sentences: 1 });
    await caller.relay.cutByVoice('Yes.', { pass });
    await world.settle();
    expect(asksAgain(caller.heard(), 'withdrawal')).toBe(true);
    expectOneCard(call);
    await playToTheEnd(call);
    expect(await answerLate(call, 'Yes.')).toEqual([
      withdrawn('instant coffee', TWO_PACKETS_SHOWN),
    ]);
    expect(cashier.card().status).toBe('WITHDRAWN');
    expect(cashier.framesOf('Card')).toHaveLength(1);
    expectUntouched(bystander, party);
  });

  it('[T06] a no that cuts the question off ends it, and nothing is ever sent for it', async () => {
    const call = await openCall('event');
    const { world, party, pass } = call;
    const { caller } = party;
    await ask(call);
    await caller.relay.startPlaying({ pass });
    await caller.relay.cutByVoice('No.', { pass });
    await world.settle();
    expect(caller.heard()).toEqual([REFUSED.draft]);
    await playToTheEnd(call);
    await caller.press('1');
    expectNoCard(call, 'a 1 after a no');
  });
});

describe.each(['event', 'default'] as const)(
  '[T06] "No." again and again in the order of live calls, with the %s tracker',
  (tracker) => {
    it('[T06] each that cuts off the line of the first before any of it was heard gets that line again; one over a part of it gets none; nothing is ever sent', async () => {
      const call = await openCall(tracker);
      const { world, party, bystander, pass } = call;
      const { caller } = party;
      await ask(call);
      await caller.relay.startPlaying({ pass, sentences: 1 });
      await caller.relay.cutByVoice('No.', { pass });
      await world.settle();
      expect(caller.heard()).toEqual([REFUSED.draft]);
      const questions = world.model.asked().length;
      for (const time of ['second', 'third']) {
        await caller.relay.cutByVoice('No.', { pass });
        await world.settle();
        expect(caller.heard(), `the ${time} no`).toEqual([REFUSED.draft]);
        expectNoCard(call, `the ${time} no`);
      }
      await caller.relay.startPlaying({ pass, sentences: 1 });
      await caller.relay.cutByVoice('No.', { pass });
      await world.settle();
      expect(caller.heard(), 'a no over a part that was heard').toEqual([]);
      expect(world.model.asked(), 'questions to the model').toHaveLength(questions);
      await caller.press('1');
      expectNoCard(call, 'a 1 after them');
      expectUntouched(bystander, party);
    });
  },
);

describe('[T06] spoken answers with no tracker set', () => {
  it('[T06] a yes after the end of the question never sends: two more readings, then the call says that it cannot, in a line that names no key', async () => {
    const call = await openCall('default');
    const { party, bystander } = call;
    await ask(call);
    // The second failed answer in a row brings the question with its keys, on this call too.
    for (const [time, question] of [
      ['first', QUESTIONS.draft],
      ['second', `${QUESTIONS.draft}${KEYS_OF_ANSWER}`],
    ] as const) {
      await playToTheEnd(call);
      const said = await answerLate(call, 'Yes.');
      expect(asksAgain(said, 'draft'), `the ${time} yes: ${String(said.at(-1))}`).toBe(true);
      expect(said.at(-1), `the ${time} yes`).toBe(question);
      expectNoCard(call, `the ${time} yes`);
    }
    for (const time of ['third', 'fourth']) {
      await playToTheEnd(call);
      expect(await answerLate(call, 'Yes.'), `the ${time} yes`).toEqual([STILL_CANNOT_TELL]);
      expectNoCard(call, `the ${time} yes`);
    }
    expect(STILL_CANNOT_TELL).not.toMatch(NAMES_A_KEY);
    expectUntouched(bystander, party);
  });
});
