import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  DRAFT_TIMED_OUT,
  ITEMS,
  ON_SCREEN,
  SENDING,
  expectUntouched,
  type Party,
} from './helpers/index.js';
import {
  ADDED,
  ADD_ONE,
  ADD_TWO,
  ASKS,
  A_BAG,
  OTHER_TEA,
  REQUESTS,
  askFor,
  confirm,
  expectNoCard,
  expectOneCard,
  freshYes,
  hearAgain,
  openAsked,
  titled,
  yesAndOne,
  type Asked,
} from './offer-support.js';
import {
  CASHIER_WORDS,
  REFUSED,
  SAY_YES_OR_NO,
  WRONG_ANSWERS,
  YES_COUNTS_MS,
  YES_TOO_EARLY,
  answer,
  listen,
  speakUp,
  yesWithNoSign,
} from './t06-spoken-support.js';

/*
 * Consent to an item to be added, to a topic for the cashier and to an offer of the call, on whole
 * staffed checkouts (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F05 and section 6.5): no card comes of
 * an answer that does not count, exactly one of a fresh yes or a fresh 1, and no more of a second.
 */

/** What is no clear yes or no: an offer is dropped by it, and a request is read again. */
const OTHER_WORDS = ['a yes with other words', 'an unclear answer'];
const WRONG = WRONG_ANSWERS.filter(({ title }) => !OTHER_WORDS.includes(title));
const UNCLEAR = WRONG_ANSWERS.filter(({ title }) => OTHER_WORDS.includes(title));

describe.each(titled(ASKS))('[T06] %s on a staffed call', (_title, ask) => {
  it.each(WRONG.map((wrong) => [wrong.title, wrong] as const))(
    '[T06] %s sends nothing; the question comes again, and one fresh yes to it sends one card (EC-CONS-01)',
    async (_wrong, wrong) => {
      const asked = await openAsked(ask);
      const { world, party, bystander, asks } = asked;
      await wrong.give(world, party.caller);
      expectNoCard(asked);
      await freshYes(world, party.caller, asks, wrong, () => {
        expectNoCard(asked);
      });
      await listen(world, party.caller, 6_000);
      expectOneCard(asked);
      expectUntouched(bystander, party);
    },
  );

  it.each(UNCLEAR.map((wrong) => [wrong.title, wrong] as const))(
    '[T06] %s sends nothing; a request is asked for again, and an offer is given up, with a yes after it sending nothing',
    async (_wrong, wrong) => {
      const asked = await openAsked(ask);
      const { world, party, asks } = asked;
      const said = await wrong.give(world, party.caller);
      expectNoCard(asked);
      const again = said.some((line) => line.includes(asks));
      expect(again, 'the question is read again').toBe(!ask.offered);
      await party.caller.hearReadbackOut();
      await answer(world, party.caller, 'Yes.');
      await listen(world, party.caller, 3_000);
      if (ask.offered) expectNoCard(asked);
      else expectOneCard(asked);
    },
  );

  it.each(['yes', '1'] as const)(
    '[T06] a fresh %s sends one card, which holds exactly what was read and nothing of the words; a second yes and a second 1 add none',
    async (way) => {
      const asked = await openAsked(ask);
      const { world, party, bystander } = asked;
      expect(await confirm(world, party.caller, way)).toEqual([SENDING, ON_SCREEN]);
      const card = expectOneCard(asked);
      if ('lineId' in card) expect(card.lineId).toBe(lineOfTea(party));
      await party.caller.press('1');
      await speakUp(world, party.caller, 'Yes.');
      await yesAndOne(world, party.caller);
      expect(expectOneCard(asked).requestId).toBe(card.requestId);
      expectUntouched(bystander, party);
    },
  );

  it('[T06] a yes with no sign of when it began counts from its time on, and not 1 ms before', async () => {
    const early = await openAsked(ask);
    await yesWithNoSign(early.world, early.party.caller, YES_COUNTS_MS - 1);
    expectNoCard(early);
    const asked = await openAsked(ask);
    await yesWithNoSign(asked.world, asked.party.caller, YES_COUNTS_MS);
    await listen(asked.world, asked.party.caller, 3_000);
    expectOneCard(asked);
  });

  it('[T06] a yes too soon is told so, and the question comes again in the same words', async () => {
    const asked = await openAsked(ask);
    const { world, party, asks } = asked;
    await party.caller.hearReadbackOut();
    await world.pass(500);
    const [told, again = '', ...more] = await party.caller.say('Yes.');
    expect(told).toBe(YES_TOO_EARLY.draft);
    expect(again.endsWith(`${asks} Please say yes to send it, or no to cancel it.`)).toBe(true);
    expect(more).toEqual([]);
    expectNoCard(asked);
  });

  it.each<readonly [string, (asked: Asked) => Promise<string[]>]>([
    ['a no over it', ({ party }) => party.caller.say('No.')],
    [
      'a no after it',
      async ({ world, party }) => {
        await party.caller.hearReadbackOut();
        return answer(world, party.caller, 'No, thanks.');
      },
    ],
    ['a 2 over it', ({ party }) => party.caller.press('2')],
    [
      'a 2 after it',
      async ({ party }) => {
        await party.caller.hearReadbackOut();
        return party.caller.press('2');
      },
    ],
  ])('[T06] %s ends it, and no answer after that sends a card', async (_way, refuse) => {
    const asked = await openAsked(ask);
    const { world, party } = asked;
    expect(await refuse(asked)).toEqual([REFUSED.draft]);
    await party.caller.press('1');
    await yesAndOne(world, party.caller);
    expectNoCard(asked);
  });

  it('[T06] words that only the cashier can act on send, approve and write nothing', async () => {
    for (const words of CASHIER_WORDS.slice(0, 6)) {
      const asked = await openAsked(ask);
      await asked.party.caller.hearReadbackOut();
      await answer(asked.world, asked.party.caller, words);
      expectNoCard(asked);
    }
  });
});

const lineOfTea = ({ cashier }: Party): string | undefined =>
  cashier.bill().lines.find(({ sku }) => sku === 'TEA')?.lineId;

describe('[T06] a request that the caller asked for and nobody answers', () => {
  it.each(titled(REQUESTS))(
    '[T06] %s: one reminder, and the time is up after 45 seconds, not after 10; then nothing is sent',
    async (_title, ask) => {
      const asked = await openAsked(ask);
      const { world, party } = asked;
      await party.caller.hearReadbackOut();
      expect(await listen(world, party.caller, 50_000)).toEqual([SAY_YES_OR_NO, DRAFT_TIMED_OUT]);
      await yesAndOne(world, party.caller);
      expectNoCard(asked);
    },
  );
});

describe('[T06] the number asked for', () => {
  it('[T06] two packets are read back, and the card says two', async () => {
    const asked = await openAsked(ADD_TWO);
    expect(await confirm(asked.world, asked.party.caller, 'yes')).toEqual([SENDING, ON_SCREEN]);
    expectOneCard(asked);
  });

  it('[T06] a corrected number replaces the first question, and only the new one is sent', async () => {
    const asked = await openAsked(ADD_ONE);
    const { world, party } = asked;
    await party.caller.hearReadbackOut();
    world.model.whenAsked(ADD_TWO.words, ADD_TWO.answer);
    const said = await party.caller.say(ADD_TWO.words);
    expect(said.at(-1)).toMatch(/Ask the cashier to add two packets of filter coffee/);
    expectNoCard(asked);
    await confirm(world, party.caller, 'yes');
    await listen(world, party.caller, 2_000);
    expectOneCard(asked, ADD_TWO);
  });
});

describe('[T06] the item of an addition comes on the bill between the question and its yes', () => {
  /** What the call says beside what it reads of the bill, from the scan to some time after the yes. */
  async function scannedThen(
    way: 'yes' | '1',
    offAgain: boolean,
  ): Promise<{ readonly asked: Asked; readonly said: string[] }> {
    const asked = await openAsked(ADD_ONE);
    const { world, party } = asked;
    const { cashier, caller } = party;
    await caller.hearReadbackOut();
    expect(await cashier.scan(ADDED)).toEqual(APPLIED);
    if (offAgain) expect(await cashier.setQuantity(ADDED, 0)).toEqual(APPLIED);
    const said = caller.heard();
    said.push(...(way === '1' ? await caller.press('1') : await answer(world, caller, 'Yes.')));
    said.push(...(await listen(world, caller, 8_000)));
    return { asked, said };
  }

  function expectNeverSent({ world, party: { cashier }, sending }: Asked): void {
    expect(cashier.framesOf('Card')).toEqual([]);
    expect(world.services.requests.openCards(cashier.lane)).toEqual([]);
    sending.check();
  }

  it.each(['yes', '1'] as const)(
    '[T06] the cashier has scanned it: a %s sends nothing, and the call says what the bill shows now',
    async (way) => {
      const { asked, said } = await scannedThen(way, false);
      const { world, party } = asked;
      expectNeverSent(asked);
      expect(said).not.toContain(SENDING);
      expect(said.join(' ')).toMatch(/\bnothing was sent\b/i);
      expect(said.join(' ')).toMatch(/\bfilter coffee\b/i);
      expect(said.join(' ')).toMatch(/\bone packet\b/i);
      expect(party.cashier.quantityOf(ADDED), 'the scan, and nothing more').toBe(1);
      await yesAndOne(world, party.caller);
      expectNeverSent(asked);
      expect(party.cashier.quantityOf(ADDED)).toBe(1);
    },
  );

  it.each(['yes', '1'] as const)(
    '[T06] the cashier has scanned it and taken it off again: a %s sends nothing either',
    async (way) => {
      const { asked, said } = await scannedThen(way, true);
      const { world, party } = asked;
      expectNeverSent(asked);
      expect(said).not.toContain(SENDING);
      expect(said.join(' ')).toMatch(/\bnothing was sent\b/i);
      expect(said.join(' ')).not.toMatch(/\bone packet (?:of filter coffee )?is on\b/i);
      expect(party.cashier.quantityOf(ADDED)).toBe(0);
      await yesAndOne(world, party.caller);
      expectNeverSent(asked);
    },
  );

  it('[T06] another item scanned under the question changes nothing of it: a yes sends the addition', async () => {
    const asked = await openAsked(ADD_ONE);
    const { world, party } = asked;
    await party.caller.hearReadbackOut();
    expect(await party.cashier.scan(ITEMS.bread)).toEqual(APPLIED);
    expect(party.caller.heard()).toEqual([]);
    expect(await answer(world, party.caller, 'Yes.')).toEqual([SENDING, ON_SCREEN]);
    expect(party.cashier.framesOf('Card')).toHaveLength(1);
    asked.sending.check();
  });
});

describe('[T06] an open request of these kinds is withdrawn through the same gate', () => {
  const OFFER =
    /Do you want to withdraw your request[^?]*\? Please say yes to withdraw it, or no to keep it\.$/;
  const HOW_IT_STANDS = 'What about my request?';

  it.each(
    [ADD_ONE, OTHER_TEA, A_BAG, ...ASKS.filter(({ offered }) => offered)].flatMap((ask) => [
      [ask.title, 'by voice', ask] as const,
      [ask.title, 'by key', ask] as const,
    ]),
  )(
    '[T06] %s, %s: an early answer withdraws nothing, and a fresh one withdraws it once',
    async (_title, by, ask) => {
      const asked = await openAsked(ask);
      const { world, party } = asked;
      const { cashier, caller } = party;
      await confirm(world, caller, by === 'by voice' ? '1' : 'yes');
      await listen(world, caller, 3_000);
      const card = expectOneCard(asked);
      const withdrawn = (): number =>
        cashier.framesOf('CardUpdate').filter(({ card: { status } }) => status === 'WITHDRAWN')
          .length;

      world.model.whenAsked(HOW_IT_STANDS, () => ({
        kind: 'intent',
        intent: { kind: 'query', field: 'status' },
      }));
      const offer = (): Promise<string[]> =>
        by === 'by voice' ? speakUp(world, caller, HOW_IT_STANDS) : caller.press('6');
      const said = await offer();
      expect(said.at(-1)).toMatch(OFFER);
      expect(said.at(-1)).not.toMatch(ask.typed);

      const [question = ''] =
        /Do you want to withdraw your request[^?]*\?/.exec(said.at(-1) ?? '') ?? [];
      await (by === 'by voice' ? speakUp(world, caller, 'Yes.') : caller.press('1'));
      expect(withdrawn(), 'too early').toBe(0);
      expect(cashier.card()).toEqual(card);
      await hearAgain(world, caller, question);
      expect(withdrawn()).toBe(0);
      await (by === 'by voice' ? answer(world, caller, 'Yes.') : caller.press('1'));
      await listen(world, caller, 3_000);
      expect(withdrawn(), 'withdrawn once').toBe(1);
      expect(cashier.card()).toMatchObject({ requestId: card.requestId, status: 'WITHDRAWN' });
      await yesAndOne(world, caller);
      expect(withdrawn()).toBe(1);
      expect(cashier.framesOf('Card'), 'and nothing is sent again').toHaveLength(1);
      asked.sending.check();
    },
  );
});

describe('[T06] one after the other on one call', () => {
  it('[T06] each request needs its own question and its own yes: three cards for three', async () => {
    const asked = await openAsked(ADD_ONE);
    const { world, party } = asked;
    const { cashier, caller } = party;
    for (const [index, ask] of [ADD_ONE, OTHER_TEA, A_BAG].entries()) {
      if (index > 0) await askFor(world, caller, ask);
      expect(cashier.framesOf('Card')).toHaveLength(index);
      await confirm(world, caller, index % 2 === 0 ? 'yes' : '1');
      await listen(world, caller, 3_000);
      expect(cashier.framesOf('Card')).toHaveLength(index + 1);
      expect(cashier.card()).toMatchObject(ask.card);
      expect(await cashier.decline()).toEqual(APPLIED);
      await listen(world, caller, 6_000);
      await yesAndOne(world, caller);
      expect(cashier.framesOf('Card')).toHaveLength(index + 1);
    }
    asked.sending.check();
  });
});
