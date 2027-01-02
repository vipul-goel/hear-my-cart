import { describe, expect, it } from 'vitest';

import {
  ON_SCREEN,
  SENDING,
  aboutItem,
  expectUntouched,
  markLane,
  openTwoLanes,
  plainAnswer,
} from './helpers/index.js';
import { TWO_PACKETS_SHOWN } from './helpers/words.js';
import {
  ABOUT_TEA,
  LAPSED,
  LAPSE_MS,
  askFor,
  confirm,
  expectNoCard,
  expectOneCard,
  openAsked,
  watchSending,
  yesAndOne,
  type Ask,
} from './offer-support.js';
import { answer, listen, scriptOtherWords, speakUp } from './t06-spoken-support.js';

/*
 * The model takes a plain question for a request to ask the cashier about an item, on whole staffed
 * checkouts (docs/TEST_PLAN.md, T06; docs/FEATURES.md, F02 criteria 6 and 23, F04 criterion 11 and
 * section 6.5). The caller gets the count, or the line that the call does not know with its offer, and
 * no card comes of it without a yes to that offer. Words that do ask for the cashier are read back.
 */

const asTopicAbout = (item: string) =>
  aboutItem(item, (ref) => ({ kind: 'topicDraft', topic: 'itemQuestion', ref }));

const TWO_COFFEES = `Instant coffee. ${TWO_PACKETS_SHOWN}`;

const IS_TEA_STRONG: Ask = {
  ...ABOUT_TEA,
  title: 'a question about the tea, taken for a request',
  words: 'Is the tea strong?',
  answer: asTopicAbout('tea'),
  typed: /\bstrong\b/i,
};
const ASK_THE_CASHIER: Ask = {
  ...IS_TEA_STRONG,
  title: 'the wish to have the cashier asked about the tea',
  words: 'Ask the cashier whether the tea is strong.',
  offered: false,
};

describe('[T06] "Why two?" taken for a request to ask the cashier', () => {
  it('[T06] after "How many coffees?" the count is said again, no card appears, and a yes and a 1 afterwards send nothing', async () => {
    const { world, a, b } = await openTwoLanes();
    const { cashier, caller } = a;
    scriptOtherWords(world);
    const bystander = markLane(world, b);
    const sending = watchSending(world, a);
    const writes = cashier.writes().length;
    const bill = JSON.stringify(cashier.bill());

    world.model.whenAsked(
      'How many coffees?',
      aboutItem('instant coffee', (ref) => ({ kind: 'query', field: 'quantity', ref })),
    );
    expect(await caller.say('How many coffees?')).toEqual([TWO_COFFEES]);
    await listen(world, caller, 2_000);

    world.model.whenAsked('Why two?', asTopicAbout('instant coffee'));
    expect(await speakUp(world, caller, 'Why two?')).toEqual([TWO_COFFEES]);
    await yesAndOne(world, caller);
    await listen(world, caller, 20_000);
    expect(cashier.framesOf('Card'), 'cards').toEqual([]);
    expect(cashier.writes(), 'writes to the register').toHaveLength(writes);
    expect(JSON.stringify(cashier.bill())).toBe(bill);
    sending.check();
    expectUntouched(bystander, a);
  });
});

describe('[T06] "Is the tea strong?" taken for a request to ask the cashier', () => {
  it('[T06] the caller hears that the call does not know, with the offer, and one yes after it puts one card for the tea on the register', async () => {
    // `openAsked` holds the line against the words of the document.
    const asked = await openAsked(IS_TEA_STRONG);
    const { world, party, bystander } = asked;
    expectNoCard(asked);
    expect(await confirm(world, party.caller, 'yes')).toEqual([SENDING, ON_SCREEN]);
    await yesAndOne(world, party.caller);
    expectOneCard(asked);
    expectUntouched(bystander, party);
  });

  it('[T06] silence ends the offer after 10 seconds, and a 1 and a yes after that send nothing', async () => {
    const asked = await openAsked(IS_TEA_STRONG);
    const { world, party } = asked;
    const { caller } = party;
    await caller.hearOut();
    await world.pass(LAPSE_MS - 200);
    expect(caller.heard()).not.toContain(LAPSED);
    await world.pass(400);
    expect(caller.heard()).toContain(LAPSED);
    await caller.press('1');
    expectNoCard(asked);
    await yesAndOne(world, caller);
    expectNoCard(asked);
  });

  it('[T06] another question drops the offer and is answered, and a yes and a 1 after that send nothing', async () => {
    const asked = await openAsked(IS_TEA_STRONG);
    const { world, party } = asked;
    const { caller } = party;
    world.model.whenAsked('What is my total?', plainAnswer({ kind: 'query', field: 'total' }));
    await caller.hearReadbackOut();
    const said = await speakUp(world, caller, 'What is my total?');
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/one thousand one hundred forty rupees/);
    expect(said[0]).not.toMatch(/cancel|sent|ask the cashier/i);
    await yesAndOne(world, caller);
    expect(caller.lines()).not.toContain(LAPSED);
    expectNoCard(asked);
  });

  it('[T06] the wish to have the cashier asked, said instead of an answer, takes the place of the offer, and a yes sends one card', async () => {
    const asked = await openAsked(IS_TEA_STRONG);
    const { world, party } = asked;
    await party.caller.hearReadbackOut();
    await askFor(world, party.caller, ASK_THE_CASHIER);
    expectNoCard(asked);
    await confirm(world, party.caller, 'yes');
    await listen(world, party.caller, 3_000);
    expectOneCard(asked, ASK_THE_CASHIER);
  });
});

describe('[T06] "Ask the cashier whether the tea is strong."', () => {
  it('[T06] it is read back as a request, with no line that the call does not know, and one yes sends one card for the tea', async () => {
    const asked = await openAsked(ASK_THE_CASHIER);
    const { world, party, bystander } = asked;
    expect(asked.asks).toBe('Ask the cashier about the tea?');
    expectNoCard(asked);
    expect(await confirm(world, party.caller, 'yes')).toEqual([SENDING, ON_SCREEN]);
    await yesAndOne(world, party.caller);
    expectOneCard(asked);
    expectUntouched(bystander, party);
  });

  it('[T06] it does not lapse after 10 seconds as an offer does: the yes after that still sends it', async () => {
    const asked = await openAsked(ASK_THE_CASHIER);
    const { world, party } = asked;
    const { caller } = party;
    await listen(world, caller, 15_000);
    expect(caller.lines()).not.toContain(LAPSED);
    expectNoCard(asked);
    await answer(world, caller, 'Yes.');
    await listen(world, caller, 3_000);
    expectOneCard(asked);
  });
});
