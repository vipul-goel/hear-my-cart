import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  NOTHING_HERE,
  NO_BREAD,
  NUMBER_A,
  ONE_COFFEE,
  ON_SCREEN,
  REQUEST_ALREADY_OPEN,
  askAndSend,
  hearUntilSilent,
  openParty,
  openWorld,
  totalLine,
  type Party,
  type World,
} from './helpers/index.js';
import {
  A_FILTER_COFFEE,
  CHECK_LINE,
  CLAIMS,
  DONE_LINE,
  EVERY_TOPIC,
  TWO_FILTER_COFFEES,
  billNow,
  byItsWords,
  expectWordsKept,
  hearAll,
  sendInWords,
  type InWords,
} from './more-requests-call-support.js';
import { ADDED, REQUEST_LIFE_MS, activeLines, billHeld } from './more-requests-support.js';

/*
 * How a request for an item to be added and a request for the cashier's help end, over whole calls:
 * the caller asks in their own words, hears the readback out and sends it, and the cashier acts
 * (docs/TEST_PLAN.md, T10; docs/FEATURES.md, F06 and section 7.4). Every world is checked when its
 * test ends: no log line holds what the caller said.
 */

interface OnCall extends Party {
  readonly world: World;
}

/** The request is on the cashier's screen, sent by the caller, and nothing is playing. */
async function sentOnCall(asked: InWords): Promise<OnCall> {
  const world = await openWorld();
  const party = await openParty(world, NUMBER_A);
  await sendInWords(world, party, asked);
  return { world, ...party };
}

/** What a step makes of the request. It gives the lines that the caller has heard for it already. */
type Step = (call: OnCall) => Promise<readonly string[]>;

/** The caller asks for the status and answers the offer to withdraw with a fresh 1. */
const withdraw: Step = async ({ caller }) => {
  const offered = await caller.press('6');
  expect(offered[0]).toBe(ON_SCREEN);
  expect(offered.at(-1)).toMatch(
    /withdraw.*\? Please say yes to withdraw it, or no to keep it\.$/i,
  );
  await caller.hearReadbackOut();
  const heard = await caller.press('1');
  expect(heard, 'one line for the withdrawal').toHaveLength(1);
  return heard;
};

/** Two minutes pass, and nobody has done anything. */
const waitTooLong: Step = async ({ world }) => {
  await world.pass(REQUEST_LIFE_MS);
  return [];
};

/** The step is taken, and everything that is said of it is heard out. */
async function outcomeOf(call: OnCall, step: Step): Promise<{ said: string[]; read: string[] }> {
  const heard = await step(call);
  const { said, read } = await hearAll(call.world, call);
  return { said: [...heard, ...said], read };
}

/** An approval, a scan or any other press that the register carries out. */
const pressed = async (answer: Promise<unknown>): Promise<readonly string[]> => {
  expect(await answer).toEqual(APPLIED);
  return [];
};

const PRICED = 'one packet of filter coffee, two hundred sixty rupees';

/** Each way in which the request to add one packet ends, or is taken up. */
const ENDS_OF_AN_ADDITION: Readonly<
  Record<string, { readonly act: Step; readonly status: string }>
> = {
  approved: { act: ({ cashier }) => pressed(cashier.approve()), status: 'VERIFIED' },
  scanned: { act: ({ cashier }) => pressed(cashier.scan(ADDED)), status: 'VERIFIED' },
  declined: { act: ({ cashier }) => pressed(cashier.decline()), status: 'DECLINED' },
  withdrawn: { act: withdraw, status: 'WITHDRAWN' },
  expired: { act: waitTooLong, status: 'EXPIRED' },
  discussed: { act: ({ cashier }) => pressed(cashier.discuss()), status: 'DISCUSS' },
};

async function endOfAnAddition(end: string, asked = A_FILTER_COFFEE) {
  const how = ENDS_OF_AN_ADDITION[end];
  if (how === undefined) throw new Error(`No such end: ${end}`);
  const call = await sentOnCall(asked);
  const outcome = await outcomeOf(call, how.act);
  expectWordsKept(call);
  return { ...call, ...outcome, text: outcome.said.join(' ') };
}

describe('[T10] what becomes of an item that was asked for', () => {
  it('[T10] approved: the item, its price and the new total in one line, one line on the bill, and nothing of it is read again', async () => {
    const { world, cashier, said, read } = await endOfAnAddition('approved');
    expect(said).toEqual([
      expect.stringMatching(
        new RegExp(
          `^Your bill now shows ${PRICED}\\. Your (?:total is now|current total is) one thousand four hundred rupees\\.$`,
        ),
      ),
    ]);
    expect(read, 'read of the bill after the outcome').toEqual([]);
    expect(activeLines(world, cashier)).toMatchObject([{ quantity: 1 }]);
    expect(billHeld(world, cashier).totalPaise).toBe(140_000);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND', actions: [] });
  });

  it('[T10] scanned by the cashier before any press: "already", the item and its price once, the new total once, and one line on the bill', async () => {
    const { world, cashier, said, read, text } = await endOfAnAddition('scanned');
    expect(said).toHaveLength(1);
    expect(text).toMatch(new RegExp(`^Your bill already shows ${PRICED}\\.`));
    const all = [...said, ...read].join(' ');
    expect(all.match(/filter coffee/gi), 'the item is told once').toHaveLength(1);
    expect(all.match(/one thousand four hundred rupees/g), 'the total is told once').toHaveLength(
      1,
    );
    expect(activeLines(world, cashier)).toMatchObject([{ quantity: 1 }]);
    expect(billHeld(world, cashier).totalPaise).toBe(140_000);
    expect(cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'MANUAL', actions: [] });
  });

  it('[T10] closed because the cashier scanned one where two were asked for: what the bill shows now, that the caller can ask again, and neither "failed" nor "declined"', async () => {
    const call = await sentOnCall(TWO_FILTER_COFFEES);
    const { world, cashier } = call;
    const { said, read } = await outcomeOf(call, () => pressed(cashier.scan(ADDED)));
    const text = said.join(' ');
    expect(cashier.card()).toMatchObject({ status: 'STALE', actions: [] });
    expect(text).toMatch(/\bone packet\b/i);
    expect(text).toMatch(/\bfilter coffee\b/i);
    expect(text).toMatch(
      /\b(?:ask (?:for it |for more )?again|new request|ask for (?:more|another))\b/i,
    );
    expect(text).not.toMatch(
      /\b(?:fail\w*|declin\w*|reject\w*|refus\w*|error|expired|withdr\w*)\b/i,
    );
    expect(
      read.filter((line) => /filter coffee/i.test(line)),
      'the item is not read a second time',
    ).toEqual([]);
    expect(activeLines(world, cashier)).toMatchObject([{ quantity: 1 }]);
    expect([...said, ...read].join(' ').match(/one thousand four hundred rupees/g)).toHaveLength(1);
    expectWordsKept(call);
  });

  it.each([
    { end: 'declined', tells: /\bcashier declined\b/i },
    { end: 'withdrawn', tells: /\bwithdr(?:ew|awn)\b/i },
    { end: 'expired', tells: /\bexpired\b/i },
  ])(
    '[T10] $end: said as such, with the item, and the bill is as it was',
    async ({ end, tells }) => {
      const { world, cashier, said, read, text } = await endOfAnAddition(end);
      expect(said).toHaveLength(1);
      expect(text).toMatch(tells);
      expect(text).toMatch(/\bfilter coffee\b/i);
      expect(text, 'nothing says that it is on the bill').not.toMatch(
        /\b(?:now|already) shows\b|\bon the register\b/i,
      );
      expect(read, 'nothing of the bill has changed, so nothing is read').toEqual([]);
      expect(cashier.card().status).toBe(ENDS_OF_AN_ADDITION[end]?.status);
      expect(activeLines(world, cashier)).toEqual([]);
      expect(billHeld(world, cashier).totalPaise).toBe(114_000);
      expect(cashier.writes()).toHaveLength(1);
    },
  );

  it('[T10] check with shopper names the item and is no end: the cashier can still press, and the outcome follows', async () => {
    const call = await endOfAnAddition('discussed');
    const { world, cashier, said, text } = call;
    expect(said).toHaveLength(1);
    expect(text).toMatch(/\bcashier would like to check\b.*\bfilter coffee\b/i);
    expect(activeLines(world, cashier)).toEqual([]);
    expect(cashier.card().status).toBe('DISCUSS');
    await pressed(cashier.decline());
    const after = await hearAll(world, call);
    expect(after.said).toEqual([expect.stringMatching(/\bcashier declined\b.*\bfilter coffee\b/i)]);
  });

  it('[T10] each of its ends has words of its own', async () => {
    const heard: string[] = [];
    for (const end of Object.keys(ENDS_OF_AN_ADDITION)) {
      heard.push((await endOfAnAddition(end)).text);
    }
    const stale = await sentOnCall(TWO_FILTER_COFFEES);
    const closed = await outcomeOf(stale, () => pressed(stale.cashier.scan(ADDED)));
    heard.push(closed.said.join(' '));
    expect(heard.every((text) => text.length > 0)).toBe(true);
    expect(new Set(heard).size, heard.join('\n')).toBe(heard.length);
  });
});

/** Each way in which a request for the cashier's help ends, or is taken up. */
const ENDS_OF_A_TOPIC: readonly {
  readonly how: string;
  readonly act: Step;
  readonly status: string;
  readonly tells: RegExp;
}[] = [
  {
    how: 'done',
    act: ({ cashier }) => pressed(cashier.closeReview()),
    status: 'REVIEWED_NO_CHANGE',
    tells: /^The cashier marked your request as done\.$/,
  },
  {
    how: 'check with shopper',
    act: ({ cashier }) => pressed(cashier.discuss()),
    status: 'DISCUSS',
    tells: /^The cashier would like to check with you\.$/,
  },
  {
    how: 'declined',
    act: ({ cashier }) => pressed(cashier.decline()),
    status: 'DECLINED',
    tells: /\bcashier declined\b/i,
  },
  { how: 'withdrawn', act: withdraw, status: 'WITHDRAWN', tells: /\bwithdr(?:ew|awn)\b/i },
  { how: 'expired', act: waitTooLong, status: 'EXPIRED', tells: /\bexpired\b/i },
];

describe('[T10] what becomes of a request for help', () => {
  for (const asked of EVERY_TOPIC) {
    it.each(ENDS_OF_A_TOPIC)(
      `[T10] "${asked.words}" $how: one line that claims no more than that, and the bill is the same before and after`,
      async ({ act, status, tells }) => {
        const call = await sentOnCall(asked);
        const { world, cashier } = call;
        const before = billNow(world, cashier);
        const { said, read } = await outcomeOf(call, act);
        expect(said).toEqual([expect.stringMatching(tells)]);
        expect(said.join(' ')).not.toMatch(CLAIMS);
        if (asked.hides !== undefined) expect(said.join(' ')).not.toMatch(asked.hides);
        expect(read, 'nothing of the bill is read for it').toEqual([]);
        expect(cashier.card().status).toBe(status);
        expect(billNow(world, cashier), 'the bill').toEqual(before);
        expect(cashier.writes(), 'only the sample was ever written').toHaveLength(1);
        expectWordsKept(call);
      },
    );
  }

  it('[T10] each of its ends has words of its own, and none of them is an outcome of an addition', async () => {
    const [asked] = EVERY_TOPIC;
    if (asked === undefined) throw new Error('No topic.');
    const heard: string[] = [];
    for (const { act } of ENDS_OF_A_TOPIC) {
      const call = await sentOnCall(asked);
      heard.push((await outcomeOf(call, act)).said.join(' '));
    }
    expect(new Set(heard).size, heard.join('\n')).toBe(ENDS_OF_A_TOPIC.length);
    for (const text of heard) expect(text).not.toMatch(/\bbill (?:now|already) shows\b/i);
  });

  it('[T10] after "check with you" the cashier marks it as done, and that is said as well', async () => {
    const [, , , , , bag] = EVERY_TOPIC;
    if (bag?.topic !== 'bag') throw new Error('Not the bag.');
    const call = await sentOnCall(bag);
    await pressed(call.cashier.discuss());
    expect((await hearAll(call.world, call)).said).toEqual([CHECK_LINE]);
    await pressed(call.cashier.closeReview());
    expect((await hearAll(call.world, call)).said).toEqual([DONE_LINE]);
  });
});

describe('[T10] one request at a time, whatever its kind', () => {
  const BAG = EVERY_TOPIC.find(({ topic }) => topic === 'bag') ?? A_FILTER_COFFEE;

  it.each([
    { open: 'an item to be added', first: A_FILTER_COFFEE, second: BAG },
    { open: 'an item to be added', first: A_FILTER_COFFEE, second: TWO_FILTER_COFFEES },
    { open: 'help', first: BAG, second: A_FILTER_COFFEE },
  ])(
    '[T10] while a request for $open is open, "$second.words" is not drafted, and a 1 after it sends nothing',
    async ({ first, second }) => {
      const call = await sentOnCall(first);
      const { world, cashier, caller } = call;
      const card = cashier.card();
      const bill = billNow(world, cashier);
      world.model.whenAsked(second.words, byItsWords);
      expect(await caller.say(second.words)).toEqual([REQUEST_ALREADY_OPEN]);
      await caller.hearReadbackOut();
      expect(await caller.press('1')).toEqual([NOTHING_HERE]);
      await hearUntilSilent(world, caller);
      expect(caller.heard()).toEqual([]);
      expect(cashier.cards()).toEqual([card]);
      expect(billNow(world, cashier)).toEqual(bill);
      expectWordsKept(call);
    },
  );

  it('[T10] while one of them is open a change of the bill is not drafted either, and while a change is open neither of them is', async () => {
    const call = await sentOnCall(BAG);
    const { world, caller, cashier } = call;
    world.model.whenAsked(NO_BREAD.words, NO_BREAD.answer);
    expect(await caller.say(NO_BREAD.words)).toEqual([REQUEST_ALREADY_OPEN]);
    await hearUntilSilent(world, caller);
    await pressed(cashier.closeReview());
    expect((await hearAll(world, call)).said).toEqual([DONE_LINE]);

    await askAndSend(world, call, ONE_COFFEE);
    await hearUntilSilent(world, caller);
    for (const { words } of [A_FILTER_COFFEE, BAG]) {
      world.model.whenAsked(words, byItsWords);
      expect(await caller.say(words)).toEqual([REQUEST_ALREADY_OPEN]);
      await hearUntilSilent(world, caller);
    }
    expect(cashier.cards()).toHaveLength(2);
  });

  it('[T10] once the first has ended the next one is sent as if it were the first', async () => {
    const call = await sentOnCall(BAG);
    const { world, cashier, caller } = call;
    await pressed(cashier.closeReview());
    expect((await hearAll(world, call)).said).toEqual([DONE_LINE]);
    await sendInWords(world, call, A_FILTER_COFFEE);
    await pressed(cashier.approve());
    const { said } = await hearAll(world, call);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(PRICED);
    expect(cashier.cards().map(({ status }) => status)).toEqual(['REVIEWED_NO_CHANGE', 'VERIFIED']);
    expect(await caller.press('3')).toEqual([totalLine(140_000)]);
  });
});
