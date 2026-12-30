import type { RequestCard } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  BRISK_WORD_MS,
  DRAFT_TIMED_OUT,
  ITEMS,
  OFFER_TOO_EARLY,
  ON_SCREEN,
  SENDING,
  TOO_EARLY,
  TOTAL_A,
  billNowShows,
  expectUntouched,
  markLane,
  openTwoLanes,
  plainAnswer,
  totalLine,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';
import {
  ASKS,
  BARE_ANSWERS,
  CASHIER_WORDS,
  KEYS_OF_ANSWER,
  KINDS,
  NOT_COUNTED,
  QUESTIONS,
  REFUSED,
  SAY_YES_OR_NO,
  WRONG_ANSWERS,
  YES_COUNTS_MS,
  YES_TOO_EARLY,
  answer,
  askForOne,
  askToWithdraw,
  asksAgain,
  freshYesAfter,
  hearQuestionAgain,
  listen,
  scriptOtherWords,
  speakUp,
  waitToAnswerMs,
  yesWithNoSign,
  type Kind,
} from './t06-spoken-support.js';

/*
 * Consent by a spoken yes on whole staffed checkouts (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F05
 * and section 6.5): what the caller hears, and what reaches the cashier's screen. No card comes of an
 * answer that does not count, exactly one of a fresh yes or a fresh 1, and no words of the caller do
 * what only the cashier does.
 */

/** What ends each question when nobody has answered it for 45 seconds. As built. */
const TIME_IS_UP: Readonly<Record<Kind, string>> = {
  draft: DRAFT_TIMED_OUT,
  withdrawal: 'The offer to withdraw timed out. Your request was not withdrawn.',
};

/** What a key gets that came before each question could be answered. */
const KEY_TOO_EARLY: Readonly<Record<Kind, string>> = {
  draft: TOO_EARLY,
  withdrawal: OFFER_TOO_EARLY,
};

interface Asked {
  readonly world: World;
  readonly party: Party;
  readonly bystander: LaneMark;
  readonly kind: Kind;
  /** The open request that may be withdrawn, or null for a request that was only read back. */
  readonly open: RequestCard | null;
  /** How many writes the register had, and its bill. */
  readonly writes: number;
  readonly bill: string;
}

/** Asks the question on a call with nothing playing. It is being read. */
async function ask(world: World, party: Party, kind: Kind): Promise<void> {
  if (kind === 'draft') await askForOne(world, party.caller);
  else await askToWithdraw(party.caller);
}

/** One coffee instead of two was asked for and sent with a fresh 1, and all was heard. */
async function sendOne(world: World, { cashier, caller }: Party): Promise<RequestCard> {
  await askForOne(world, caller);
  await caller.hearReadbackOut();
  expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
  await caller.hearEverythingOut();
  return cashier.card();
}

/**
 * Two lanes, and the question asked on the first. With `playingBefore` the total was asked for just
 * before, so that line plays first and the question ends that much later.
 */
async function openAsked(kind: Kind, playingBefore = false): Promise<Asked> {
  const { world, a, b } = await openTwoLanes();
  a.caller.wordMs = BRISK_WORD_MS;
  scriptOtherWords(world);
  const bystander = markLane(world, b);
  const open = kind === 'withdrawal' ? await sendOne(world, a) : null;
  const writes = a.cashier.writes().length;
  const bill = JSON.stringify(a.cashier.bill());
  if (playingBefore) expect(await a.caller.press('3')).toEqual([totalLine(TOTAL_A)]);
  await ask(world, a, kind);
  return { world, party: a, bystander, kind, open, writes, bill };
}

/** No request was sent and none withdrawn, and the bill is as it was. */
function expectNothingDone({ world, party: { cashier }, kind, open, writes, bill }: Asked): void {
  if (kind === 'draft') {
    expect(cashier.framesOf('Card'), 'cards').toEqual([]);
    expect(world.services.requests.openCards(cashier.lane)).toEqual([]);
  } else {
    expect(cashier.framesOf('Card'), 'cards').toHaveLength(1);
    expect(cashier.card(), 'the request is as it was').toEqual(open);
  }
  expect(cashier.writes(), 'writes to the register').toHaveLength(writes);
  expect(JSON.stringify(cashier.bill())).toBe(bill);
}

/** What the question asks for was done once: one card, or the one card withdrawn. */
function expectDoneOnce({ party: { cashier }, kind, writes, bill }: Asked): void {
  expect(cashier.framesOf('Card'), 'cards').toHaveLength(1);
  const { requestId, status } = cashier.card();
  expect(status).toBe(kind === 'draft' ? 'DELIVERED' : 'WITHDRAWN');
  const updates = cashier.framesOf('CardUpdate').map(({ card }) => card);
  expect(updates.every((card) => card.requestId === requestId)).toBe(true);
  expect(updates.filter((card) => card.status === 'WITHDRAWN')).toHaveLength(
    kind === 'draft' ? 0 : 1,
  );
  expect(cashier.writes(), 'the bill is the cashier’s').toHaveLength(writes);
  expect(JSON.stringify(cashier.bill())).toBe(bill);
}

/** The caller listens until the call is silent, and nothing changes any more. */
async function settleDown({ world, party }: Asked): Promise<string[]> {
  return listen(world, party.caller, 6_000);
}

describe.each(KINDS)('[T06] a spoken answer to a %s on a staffed call', (kind) => {
  it.each(WRONG_ANSWERS.map((wrong) => [wrong.title, wrong] as const))(
    '[T06] %s does nothing; the question comes again, and one fresh yes to it counts once (EC-CONS-01)',
    async (_title, wrong) => {
      const asked = await openAsked(kind);
      const { world, party, bystander } = asked;
      const { caller } = party;
      const said = await wrong.give(world, caller);
      expectNothingDone(asked);
      await freshYesAfter(wrong, world, caller, kind, said, () => {
        expectNothingDone(asked);
      });
      await settleDown(asked);
      expectDoneOnce(asked);
      expectUntouched(bystander, party);
    },
  );

  it('[T06] a yes with no sign of when it began does it once when its word comes at its time', async () => {
    const asked = await openAsked(kind);
    const { world, party, bystander } = asked;
    await yesWithNoSign(world, party.caller, YES_COUNTS_MS);
    await settleDown(asked);
    expectDoneOnce(asked);
    expectUntouched(bystander, party);
  });

  it('[T06] the line ends with its question and how to answer it, word for word, and a yes too soon after it is told so; the keys come in place of that sentence only after the second in a row', async () => {
    const asked = await openAsked(kind);
    const { world, party } = asked;
    expect(party.caller.lines().at(-1)).toBe(QUESTIONS[kind]);
    for (const question of [QUESTIONS[kind], `${ASKS[kind]}${KEYS_OF_ANSWER}`]) {
      await party.caller.hearReadbackOut();
      await world.pass(500);
      expect(await party.caller.say('Yes.')).toEqual([YES_TOO_EARLY[kind], question]);
    }
    expectNothingDone(asked);
  });

  it('[T06] a yes and a 1 in either order, and yes twice, do it once', async () => {
    const asked = await openAsked(kind);
    const { world, party } = asked;
    await party.caller.hearReadbackOut();
    await answer(world, party.caller, 'Yes.');
    await party.caller.press('1');
    await speakUp(world, party.caller, 'Yes.');
    await party.caller.press('1');
    await settleDown(asked);
    expectDoneOnce(asked);
  });

  it('[T06] a no, spoken or by 2, in every state ends it, and no answer after it does anything', async () => {
    const STATES: readonly ((asked: Asked) => Promise<string[]>)[] = [
      ({ party }) => party.caller.say('No.'),
      async ({ party }) => {
        await party.caller.hearOut();
        return party.caller.say('No.');
      },
      async ({ world, party }) => {
        await party.caller.hearReadbackOut();
        return answer(world, party.caller, 'No, thanks.');
      },
      ({ party }) => party.caller.press('2'),
      async ({ party }) => {
        await party.caller.hearReadbackOut();
        return party.caller.press('2');
      },
    ];
    // Each on a call of its own: an open request waits only 120 seconds for the cashier.
    for (const [index, refuse] of STATES.entries()) {
      const asked = await openAsked(kind);
      const { world, party } = asked;
      expect(await refuse(asked), `way ${String(index + 1)}`).toEqual([REFUSED[kind]]);
      await party.caller.press('1');
      await listen(world, party.caller, 4_000);
      expectNothingDone(asked);
    }
  });

  it('[T06] a second no gets no line on a call whose platform has not reported any speech of the call: whether the first line was heard is in doubt', async () => {
    for (const refuse of [
      (caller: Party['caller']) => caller.say('No.'),
      (caller: Party['caller']) => caller.press('2'),
    ]) {
      const asked = await openAsked(kind);
      const { world, party } = asked;
      const { caller } = party;
      await caller.hearReadbackOut();
      expect(await refuse(caller)).toEqual([REFUSED[kind]]);
      const questions = world.model.asked().length;
      for (const time of ['second', 'third']) {
        caller.relay.interrupt('');
        await world.pass(800);
        expect(await caller.say('No.'), `the ${time} no`).toEqual([]);
        expectNothingDone(asked);
      }
      expect(world.model.asked(), 'questions to the model').toHaveLength(questions);
    }
  });

  it('[T06] a key ends a question about the bill while it is with the model, and then nobody speaks: the question comes again by itself, and one yes to it counts once', async () => {
    const asked = await openAsked(kind);
    const { world, party, bystander } = asked;
    const { caller } = party;
    const total = plainAnswer({ kind: 'query', field: 'total' }, { delayMs: 2_000 });
    world.model.whenAsked('What is the total?', total);
    await caller.hearReadbackOut();
    expect(await caller.say('What is the total?')).toEqual([]);
    expect(await caller.press('5')).toEqual([]);
    await world.pass(6_500);
    expect(caller.heard()).toEqual([QUESTIONS[kind]]);
    expectNothingDone(asked);
    await caller.hearReadbackOut();
    expect(caller.heard()).toEqual([]);
    await answer(world, caller, 'Yes.');
    await settleDown(asked);
    expectDoneOnce(asked);
    expectUntouched(bystander, party);
  });

  describe('[T06] a 1 early in a reading that is played on, and whose end comes late', () => {
    /**
     * The line about the key was heard to its end. The call takes a key to have cut off what was
     * playing and counts the silence from it. That count was over before the reading had ended: the
     * total was playing before the question.
     */
    async function heardAboutTheKey(): Promise<Asked> {
      const asked = await openAsked(kind, true);
      const { caller } = asked.party;
      expect(await caller.press('1')).toEqual([]);
      await caller.hearOut();
      expect(caller.heard()).toEqual([KEY_TOO_EARLY[kind]]);
      await caller.hearOut();
      expect(caller.heard(), 'while the line about the key plays').toEqual([]);
      expectNothingDone(asked);
      return asked;
    }

    /** Then nobody speaks, and about 5 seconds later the question comes. */
    async function hearTheQuestion(asked: Asked): Promise<void> {
      const { world, party } = asked;
      await world.pass(4_000);
      expect(party.caller.heard(), 'not at once').toEqual([]);
      await world.pass(3_000);
      expect(party.caller.heard(), 'the question, and no line before it').toEqual([
        QUESTIONS[kind],
      ]);
      expectNothingDone(asked);
    }

    it('[T06] the question comes again after the silence, and a clear yes to that reading does it once', async () => {
      const asked = await heardAboutTheKey();
      const { world, party, bystander } = asked;
      await hearTheQuestion(asked);
      await party.caller.hearReadbackOut();
      expect(party.caller.heard()).toEqual([]);
      expectNothingDone(asked);
      await answer(world, party.caller, 'Yes.');
      await settleDown(asked);
      expectDoneOnce(asked);
      expectUntouched(bystander, party);
    });

    it('[T06] without a sign of the caller it comes that once, and then the time is up', async () => {
      const asked = await heardAboutTheKey();
      const { world, party } = asked;
      await hearTheQuestion(asked);
      expect(await listen(world, party.caller, 60_000)).toEqual([SAY_YES_OR_NO, TIME_IS_UP[kind]]);
      await party.caller.press('1');
      expectNothingDone(asked);
    });

    it('[T06] a yes between the line about the key and that reading does nothing, and the question comes for it', async () => {
      const asked = await heardAboutTheKey();
      const { world, party } = asked;
      expect(await answer(world, party.caller, 'Yes.')).toEqual([
        NOT_COUNTED[kind],
        QUESTIONS[kind],
      ]);
      expectNothingDone(asked);
      await listen(world, party.caller, 3_000);
      expectNothingDone(asked);
    });
  });

  it('[T06] silence is no yes: one "Please say yes or no.", and then the time is up', async () => {
    const asked = await openAsked(kind);
    const { world, party } = asked;
    await party.caller.hearReadbackOut();
    const said = await listen(world, party.caller, 50_000);
    expect(said.filter((line) => line === SAY_YES_OR_NO)).toHaveLength(1);
    expect(said[0]).toBe(SAY_YES_OR_NO);
    if (kind === 'draft') expect(said).toEqual([SAY_YES_OR_NO, DRAFT_TIMED_OUT]);
    expectNothingDone(asked);
    // Too late: nothing waits any more.
    await party.caller.press('1');
    await listen(world, party.caller, 3_000);
    expectNothingDone(asked);
  });
});

describe('[T06] a fresh request confirmed twice', () => {
  it.each([
    ['by voice and then by key', ['voice', 'key']],
    ['by key and then by voice', ['key', 'voice']],
  ] as const)('[T06] %s: one card each time, and none in between', async (_title, ways) => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const { cashier, caller } = a;
    for (const [index, way] of ways.entries()) {
      await askForOne(world, caller);
      await caller.hearReadbackOut();
      expect(cashier.framesOf('Card')).toHaveLength(index);
      const said =
        way === 'voice' ? await answer(world, caller, 'Yes, please.') : await caller.press('1');
      expect(said).toEqual([SENDING, ON_SCREEN]);
      expect(cashier.framesOf('Card')).toHaveLength(index + 1);
      expect(cashier.card()).toMatchObject({ itemName: 'Instant coffee', requestedQuantity: 1 });
      await listen(world, caller, 3_000);
      expect(await cashier.decline()).toEqual(APPLIED);
      await listen(world, caller, 6_000);
    }
    expect(cashier.cards()).toHaveLength(2);
    expect(cashier.quantityOf(ITEMS.coffee), 'only the cashier changes the bill').toBe(2);
    expectUntouched(bystander, a);
  });
});

describe('[T06] the bill changes under the question', () => {
  it('[T06] the cashier changes the item: a yes begun before the change, and one after it, send nothing', async () => {
    const asked = await openAsked('draft');
    const { world, party } = asked;
    const { cashier, caller } = party;
    await caller.hearReadbackOut();
    await world.pass(1_000);
    caller.relay.sendInfo({ name: 'clientSpeaking', value: 'on' });
    await world.pass(500);
    expect(await cashier.setQuantity(ITEMS.coffee, 3)).toEqual(APPLIED);
    await caller.say('Yes.');
    await speakUp(world, caller, 'Yes.');
    await listen(world, caller, 5_000);
    expect(cashier.framesOf('Card')).toEqual([]);
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(3);
  });
});

describe('[T06] the cashier approves in the instant of the yes to an offer to withdraw', () => {
  /** The outcome with the tea that held the lane's queue, which is on the bill by then. */
  const OUTCOME = billNowShows('one packet', 106_000);

  it.each(['Yes.', 'No.'])(
    '[T06] the approval is taken first: "%s" after the yes hears how the request stands, and nothing is withdrawn or sent',
    async (again) => {
      const { world, party, bystander, open } = await openAsked('withdrawal');
      const { cashier, caller } = party;
      if (open === null) throw new Error('No request is open.');
      await caller.hearReadbackOut();
      // The caller takes the time to answer that lets the yes count.
      await world.pass(waitToAnswerMs('Yes.'));
      // A slow scan holds the lane's queue, so that the approval and the withdrawal wait behind it.
      world.setCommitFault(cashier, { kind: 'delay', delayMs: 2_000 });
      const tea = cashier.post(cashier.commands.scan(ITEMS.tea));
      await world.settle();
      world.clearFaults(cashier);
      const approval = cashier.post(cashier.commands.applyRequest(open));
      await cashier.sync();
      expect(await speakUp(world, caller, 'Yes.')).toEqual([]);
      expect([tea.result(), approval.result()], 'neither has happened yet').toEqual([null, null]);

      const questions = world.model.asked().length;
      await world.pass(2_000);
      expect([tea.result(), approval.result()]).toEqual([APPLIED, APPLIED]);
      await world.pass(world.config.timing.coalesceMs);
      expect(caller.heard()).toEqual([
        OUTCOME,
        'The status of your request changed, so it was not withdrawn. You can ask for its status.',
      ]);
      expect(await speakUp(world, caller, again)).toEqual([OUTCOME]);
      expect(world.model.asked(), 'questions to the model').toHaveLength(questions);
      await listen(world, caller, 6_000);
      expect(cashier.framesOf('Card'), 'cards').toHaveLength(1);
      expect(cashier.card()).toMatchObject({ requestId: open.requestId, status: 'VERIFIED' });
      expect(cashier.quantityOf(ITEMS.coffee)).toBe(1);
      expectUntouched(bystander, party);
    },
  );
});

describe('[T06] speech never does what only the cashier does', () => {
  /** The words with nothing asked, one after another, with whatever they are answered heard out. */
  async function sayAll({ world, party: { caller } }: Asked): Promise<void> {
    for (const words of [...CASHIER_WORDS, ...BARE_ANSWERS]) {
      await caller.hearEverythingOut();
      await speakUp(world, caller, words);
    }
    await listen(world, caller, 1_000);
  }

  // Each on a call of its own: a question waits 45 seconds for its answer, however often it is read.
  describe.each(KINDS)('[T06] at the question of a %s', (kind) => {
    it.each(CASHIER_WORDS)(
      '[T06] "%s" over the question and after its end does nothing, and the question comes again',
      async (words) => {
        const asked = await openAsked(kind);
        const { world, party } = asked;
        const said = await speakUp(world, party.caller, words);
        expectNothingDone(asked);
        await hearQuestionAgain(world, party.caller, kind, said);
        expect(asksAgain(await answer(world, party.caller, words), kind)).toBe(true);
        expectNothingDone(asked);
      },
    );
  });

  it('[T06] with a card on the cashier’s screen and nothing asked: neither they nor a yes nor a no change it or the bill', async () => {
    const asked = await openAsked('withdrawal');
    const { world, party } = asked;
    expect(await party.caller.press('2')).toEqual([REFUSED.withdrawal]);
    await listen(world, party.caller, 10_500);
    await sayAll(asked);
    expectNothingDone(asked);
    expect(asksAgain(party.caller.lines().slice(-1), 'withdrawal')).toBe(false);
  });

  it('[T06] with a card the cashier wants to talk about: only the cashier decides it', async () => {
    const asked = await openAsked('withdrawal');
    const { world, party } = asked;
    expect(await party.caller.press('2')).toEqual([REFUSED.withdrawal]);
    await listen(world, party.caller, 3_000);
    expect(await party.cashier.discuss()).toEqual(APPLIED);
    await listen(world, party.caller, 3_000);
    const card = party.cashier.card();
    await sayAll(asked);
    expect(party.cashier.card()).toEqual(card);
    expect(party.cashier.writes()).toHaveLength(asked.writes);
    expect(party.cashier.quantityOf(ITEMS.coffee)).toBe(2);
  });
});
