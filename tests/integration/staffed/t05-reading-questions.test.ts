import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  HOW_MANY_REMAIN,
  ONE_COFFEE,
  ON_SCREEN,
  REQUEST_CANCELLED,
  SENDING,
  aboutItem,
  menuActions,
  menuOpened,
  plainAnswer,
  withdrawn,
  TWO_PACKETS_SHOWN,
} from './helpers/index.js';
import {
  ITEMS,
  audit,
  factsOf,
  isReading,
  onlyReading,
  readOut,
  tellingsOf,
  timeline,
  type InTheSameMoment,
  type Listening,
} from './reading-support.js';
import { KINDS, QUESTIONS, SAY_YES_OR_NO, YES_TOO_EARLY, type Kind } from './t06-spoken-support.js';

/*
 * The bill changes while a question waits for its yes (docs/TEST_PLAN.md, T05 and T06;
 * docs/FEATURES.md, F03 and 6.5 to 6.8). From the question to its yes the call says the question and
 * nothing of the bill, whatever the cashier does and at whatever moment. The yes counts as if nothing
 * had been scanned, and afterwards every change is told once.
 */

const { coffee, filterCoffee, rice, bread, tea } = ITEMS;

/** The cashier does these without waiting for an answer. None touches the coffee of the request. */
const CHANGES = {
  scan: ({ cashier }: Listening) => cashier.post(cashier.commands.scan(tea)),
  'first scan': ({ cashier }: Listening) => cashier.post(cashier.commands.scan(filterCoffee)),
  removal: ({ cashier }: Listening) => cashier.post(cashier.commands.setQuantity(bread, 0)),
  discount: ({ cashier }: Listening) => cashier.post(cashier.commands.applyRiceOffer()),
} as const;
type Change = keyof typeof CHANGES;
const ALL_CHANGES = Object.keys(CHANGES) as Change[];

/** When the cashier does it, seen from the question and its yes. */
const MOMENTS = [
  'as the words that are answered with the question come, just before them',
  'as the words that are answered with the question come, just after them',
  'while the question is read',
  'just after its last word',
  'while the caller thinks',
  'while the caller says yes',
  'as the yes comes, just before it',
  'as the yes comes, just after it',
] as const;
type Moment = (typeof MOMENTS)[number];

/**
 * The question is asked, answered with a yes, and at these moments the cashier does this. Gives what
 * was said from the question on until the yes, and what was said to the yes at once.
 */
async function askAndAnswer(
  listening: Listening,
  kind: Kind,
  at: Partial<Record<Moment, () => unknown>>,
): Promise<{
  /** The place of the question among all that was said. */
  readonly asked: number;
  readonly between: string[];
  readonly reply: string[];
}> {
  const { ear, world } = listening;
  const now = (moment: Moment) => () => void at[moment]?.();
  const beside = (...[before, after]: readonly [Moment, Moment]): InTheSameMoment => ({
    before: now(before),
    after: now(after),
  });
  const from = ear.count;
  if (kind === 'draft') {
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    await ear.say(ONE_COFFEE.words, beside(MOMENTS[0], MOMENTS[1]));
  } else {
    await ear.press('6', beside(MOMENTS[0], MOMENTS[1]));
  }
  // A key that cut off a line is answered once the platform has reported the cut.
  const question = await ear.until(QUESTIONS[kind], 6_000, from);
  await ear.pass(2_000);
  now(MOMENTS[2])();
  await ear.heardOut(question);
  await ear.pass(100);
  now(MOMENTS[3])();
  await ear.pass(1_500);
  now(MOMENTS[4])();
  const reply = await ear.answer(
    'Yes.',
    { during: now(MOMENTS[5]), before: now(MOMENTS[6]), after: now(MOMENTS[7]) },
    2_000,
  );
  const asked = ear.said.indexOf(question);
  return { asked, between: ear.since(asked).slice(0, ear.count - asked - reply.length), reply };
}

/** What a yes to each is answered with, and what the request then is. */
const WITHDRAWN = withdrawn('instant coffee', TWO_PACKETS_SHOWN);

/** A call whose whole bill was read out, with a request open when the question is about one. */
async function before(kind: Kind): Promise<Listening> {
  const listening = await readOut('sample');
  if (kind === 'withdrawal') {
    await askAndAnswer(listening, 'draft', {});
    await listening.ear.quiet(6_000);
  }
  return listening;
}

/** The yes counted: the request was sent, or withdrawn. */
function expectCounted({ cashier, ear }: Listening, kind: Kind, reply: readonly string[]): void {
  expect(reply[0], timeline(ear)).toBe(kind === 'draft' ? SENDING : WITHDRAWN);
  expect(cashier.cards().map(({ status }) => status)).toEqual([
    kind === 'draft' ? 'DELIVERED' : 'WITHDRAWN',
  ]);
}

describe.each(KINDS)('[T06][F03] the bill changes around a %s and its yes', (kind) => {
  it.each(MOMENTS)(
    '[T05][F03] everything is changed %s: nothing of it is said before the yes, the yes counts, and then it is told once',
    async (moment) => {
      const listening = await before(kind);
      const { ear, cashier } = listening;
      const { between, reply } = await askAndAnswer(listening, kind, {
        [moment]: () => {
          for (const change of ALL_CHANGES) CHANGES[change](listening);
        },
      });
      expect(between, timeline(ear)).toEqual([QUESTIONS[kind]]);
      expectCounted(listening, kind, reply);
      expect(reply.filter(isReading), 'the answer to the yes comes first').toEqual([]);
      await ear.quiet();
      audit(ear, cashier.bill(), { accountOf: onlyReading() });
    },
  );

  it('[T05][F03] a change at every moment of it: nothing of them before the yes, and afterwards each once', async () => {
    const listening = await before(kind);
    const { ear, cashier } = listening;
    const scans = Object.fromEntries(
      MOMENTS.map((moment) => [moment, () => CHANGES.scan(listening)]),
    );
    const { asked, between, reply } = await askAndAnswer(listening, kind, {
      ...scans,
      [MOMENTS[2]]: () => CHANGES.discount(listening),
      [MOMENTS[4]]: () => CHANGES.removal(listening),
    });
    expect(between, timeline(ear)).toEqual([QUESTIONS[kind]]);
    expectCounted(listening, kind, reply);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    expect(tellingsOf(ear.since(asked), tea), 'the scans, put together').toHaveLength(1);
    expect(cashier.quantityOf(tea)).toBe(7);
  });

  it('[T06][F03] an item is being read as the question is asked: that line ends, and no other follows before the yes', async () => {
    const listening = await before(kind);
    const { ear, cashier } = listening;
    await ear.during(cashier.scan(tea));
    await ear.until(/^Tea/);
    await ear.during(cashier.scan(filterCoffee));
    await ear.during(cashier.scan(bread));
    const { between, reply } = await askAndAnswer(listening, kind, {});
    expect(between, timeline(ear)).toEqual([QUESTIONS[kind]]);
    expectCounted(listening, kind, reply);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T06][F03] nobody answers: the question is asked for again, and nothing of the bill comes before it is over', async () => {
    const listening = await before(kind);
    const { ear, world, cashier } = listening;
    const from = ear.count;
    if (kind === 'draft') {
      world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
      await ear.say(ONE_COFFEE.words);
    } else await ear.press('6');
    await ear.heardOut();
    for (const change of ALL_CHANGES) CHANGES[change](listening);
    await ear.pass(25_000);
    const said = ear.since(from);
    expect(said.filter(isReading)).toEqual([]);
    expect(said).toContain(SAY_YES_OR_NO);
    await ear.answer('No.');
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    expect(cashier.cards().map(({ status }) => status)).toEqual(
      kind === 'draft' ? [] : ['DELIVERED'],
    );
  });

  it('[T06][F03] an early yes stays an early yes when an item was being read, and when one was just scanned', async () => {
    const listening = await before(kind);
    const { ear, world, cashier } = listening;
    await ear.during(cashier.scan(tea));
    await ear.until(/^Tea/);
    const from = ear.count;
    if (kind === 'draft') {
      world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
      await ear.say(ONE_COFFEE.words);
    } else await ear.press('6');
    const asked = ear.said.indexOf(await ear.until(QUESTIONS[kind], 6_000, from));
    await ear.pass(500);
    CHANGES['first scan'](listening);
    await ear.say('Yes.');
    expect(ear.since(asked), timeline(ear)).toEqual([
      QUESTIONS[kind],
      YES_TOO_EARLY[kind],
      QUESTIONS[kind],
    ]);
    expect(cashier.cards().map(({ status }) => status)).toEqual(
      kind === 'draft' ? [] : ['DELIVERED'],
    );
    await ear.heardOut();
    const reply = await ear.answer('Yes.');
    expectCounted(listening, kind, reply);
    expect(ear.since(from).slice(0, -reply.length).filter(isReading)).toEqual([]);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});

describe('[T06][F03] a yes, a no and keys that no question waits for', () => {
  it.each(['Yes.', 'Yes, go ahead.'])(
    '[T06][F03] %s over an item that is read is no answer to it: nothing is sent, and the item is told after it',
    async (words) => {
      const listening = await readOut('sample');
      const { ear, world, cashier } = listening;
      world.model.whenAsked(words, plainAnswer({ kind: 'unsupported' }));
      await ear.during(cashier.scan(tea));
      await ear.until(/^Tea/);
      await ear.pass(500);
      await ear.say(words);
      await ear.quiet();
      expect(cashier.cards()).toEqual([]);
      expect(ear.since(0).filter((line) => line === SENDING)).toEqual([]);
      audit(ear, cashier.bill(), { accountOf: onlyReading() });
    },
  );

  it.each(['1', '2', '111'])(
    '[T06][F03] %s pressed while an item is read sends nothing, and the item is told after it',
    async (keys) => {
      const listening = await readOut('sample');
      const { ear, cashier } = listening;
      await ear.during(cashier.scan(tea));
      await ear.until(/^Tea/);
      await ear.pass(500);
      await ear.press(keys);
      await ear.quiet();
      expect(cashier.cards()).toEqual([]);
      expect(ear.since(0).filter((line) => line === SENDING)).toEqual([]);
      audit(ear, cashier.bill(), { accountOf: onlyReading() });
    },
  );

  it('[T06][F03] a yes that answered one question is no yes for the item read after it, nor is a second one', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked('Yes.', plainAnswer({ kind: 'unsupported' }));
    await askAndAnswer(listening, 'draft', { [MOMENTS[4]]: () => CHANGES.scan(listening) });
    await ear.until(/^Tea/);
    await ear.say('Yes.');
    await ear.quiet();
    expect(cashier.cards()).toHaveLength(1);
    expect(ear.since(0).filter((line) => line === SENDING)).toHaveLength(1);
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});

describe('[T05][F03] the bill changes while the call waits for other words or keys', () => {
  const LESS = 'Make it one less.';
  const FEWER = 'Fewer instant coffees, please.';

  it('[T05][F03] "Which item do you mean?": nothing is read before the answer, nor before the yes to the request it leads to', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(LESS, plainAnswer({ kind: 'clarify', change: 'item' }));
    world.model.whenAsked(
      'The instant coffee.',
      aboutItem('instant coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
    );
    const from = ear.count;
    const [question = ''] = await ear.say(LESS);
    expect(question).toMatch(/^Which .*\?$/);
    CHANGES.scan(listening);
    await ear.heardOut();
    CHANGES.discount(listening);
    await ear.pass(1_000);
    await ear.say('The instant coffee.', { before: () => CHANGES.removal(listening) });
    const readback = await ear.until(/Ask the cashier to change two packets to one\?/, 3_000, from);
    expect(ear.since(from)).toEqual([question, readback.text]);
    await ear.heardOut(readback);
    const reply = await ear.answer('Yes.');
    expect(ear.since(from).slice(0, 3)).toEqual([question, readback.text, SENDING]);
    expect(reply[0]).toBe(SENDING);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T05][F03] "How many should remain?": nothing is read before the answer', async () => {
    const listening = await readOut('sample');
    const { ear, world, cashier } = listening;
    world.model.whenAsked(
      FEWER,
      aboutItem('instant coffee', (ref) => ({ kind: 'clarify', change: 'count', ref })),
    );
    world.model.whenAsked(
      'One.',
      aboutItem('instant coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 })),
    );
    const from = ear.count;
    expect(await ear.say(FEWER, { after: () => CHANGES.removal(listening) })).toEqual([
      HOW_MANY_REMAIN,
    ]);
    CHANGES.scan(listening);
    await ear.heardOut();
    await ear.pass(1_000);
    CHANGES.discount(listening);
    await ear.say('One.');
    const readback = await ear.until(/\?/, 3_000, from + 1);
    expect(ear.since(from)).toEqual([HOW_MANY_REMAIN, readback.text]);
    expect(factsOf(readback.text).totals).toEqual([]);
    await ear.heardOut(readback);
    expect(await ear.answer('No.')).toEqual([REQUEST_CANCELLED]);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it('[T05][F03] the keypad menu and a quantity typed in it: nothing is read until the request was sent, and then everything once', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    const from = ear.count;
    const post = (change: Change) => () => void CHANGES[change](listening);
    expect(await ear.press('#', { before: post('scan') })).toEqual([
      menuOpened('Instant coffee, two packets'),
    ]);
    await ear.heardOut();
    await ear.pass(6_000);
    expect(await ear.press('1', { after: post('removal') })).toEqual([
      menuActions('instant coffee'),
    ]);
    await ear.heardOut();
    await ear.pass(6_000);
    const [entry = ''] = await ear.press('1');
    expect(entry).toMatch(/quantity/);
    post('discount')();
    await ear.heardOut();
    await ear.pass(1_000);
    await ear.press('1');
    post('scan')();
    await ear.pass(500);
    await ear.press('#', { before: post('first scan') });
    const readback = await ear.until(/Ask the cashier to change two packets to one\?/, 3_000, from);
    expect(ear.since(from)).toEqual([
      menuOpened('Instant coffee, two packets'),
      menuActions('instant coffee'),
      entry,
      readback.text,
    ]);
    await ear.heardOut(readback);
    await ear.pass(300);
    expect(await ear.press('1')).toEqual([SENDING, ON_SCREEN]);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
    expect(cashier.quantityOf(tea)).toBe(3);
  });

  it('[T05][F03] the keypad menu left with 0: what was scanned meanwhile is told then, once', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    const from = ear.count;
    await ear.press('#');
    await ear.pass(2_000);
    expect(await ear.during(cashier.scan(rice))).toEqual(APPLIED);
    expect(await ear.during(cashier.scan(coffee))).toEqual(APPLIED);
    await ear.pass(10_000);
    // The menu had just said two packets: that is put right, and it is the one telling of this change.
    const corrected = 'Instant coffee. Three packets are on the register.';
    expect(ear.since(from)).toEqual([menuOpened('Instant coffee, two packets'), corrected]);
    await ear.press('0');
    await ear.quiet();
    const told = { 'Instant coffee': { quantity: 3, pricePaise: 72_000, discountPaise: 0 } };
    audit(ear, cashier.bill(), { accountOf: onlyReading({ [corrected]: told }) });
  });
});
