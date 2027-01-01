import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  CHECKOUT_COMPLETED,
  LANE_CANCELLED,
  LANE_RESET,
  ONE_COFFEE,
  REVIEW_WITHDRAWN,
  SENDING,
  TWO_PACKETS_SHOWN,
  readyBlocked,
  reviewTotal,
  reviewWithdrawn,
  withdrawn,
  type PostedAction,
} from './helpers/index.js';
import {
  ITEMS,
  factsOf,
  readOut,
  tellingsOf,
  timeline,
  type Listening,
} from './reading-support.js';
import { KINDS, QUESTIONS, REFUSED, type Kind } from './t06-spoken-support.js';

/*
 * The cashier presses Ready, edits a basket that was ready, or ends the checkout while the shopper is
 * asked for a yes (docs/TEST_PLAN.md, T05, T06 and T11; docs/FEATURES.md, F03 and sections 6.5, 6.6 and
 * 7.3; docs/EDGE_CASES.md, EC-READY-05 and EC-READY-16). Whole calls through the relay, with the
 * actions of the register page. What the register holds is checked as well as what is said.
 *
 * Ready is refused while a request is open. So around an offer to withdraw the cashier edits a basket
 * that was marked ready before the request.
 */

const { coffee, rice, bread, tea } = ITEMS;
const WITHDRAWN = withdrawn('instant coffee', TWO_PACKETS_SHOWN);
const DONE: Readonly<Record<Kind, string>> = { draft: SENDING, withdrawal: WITHDRAWN };

/** Either of the two lines about a basket that is marked ready, whatever is left out of it. */
const ABOUT_READY = /marked ready|review total|Shall I read every item/;
const aboutReady = (lines: readonly string[]): string[] =>
  lines.filter((line) => ABOUT_READY.test(line));

/** The total of the sample bill, and with one more tea, in paise. */
const SAMPLE = 114_000;
const ONE_MORE_TEA = 130_000;
/** With one more tea and one more bread. */
const TEA_AND_BREAD = 140_000;
/** The final bill of a checkout that is completed before the line at Ready was heard. */
const FINAL_BILL =
  'Four different items are on your bill, five units in all. Your current total is one thousand one hundred forty rupees.';

/** The question is asked and heard to its end. Gives its place among all that was said. */
async function asked(listening: Listening, kind: Kind): Promise<number> {
  const { ear, world } = listening;
  const from = ear.count;
  if (kind === 'draft') {
    world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
    await ear.say(ONE_COFFEE.words);
  } else await ear.press('6');
  const question = await ear.until(QUESTIONS[kind], 6_000, from);
  await ear.heardOut(question);
  return ear.said.indexOf(question);
}

/** The cashier marks the basket ready, and the shopper hears that and lets the offer pass. */
async function readyHeard({ ear, cashier }: Listening): Promise<void> {
  expect(await ear.during(cashier.ready())).toEqual(APPLIED);
  expect(ear.playing().map(({ text }) => text)).toEqual([reviewTotal(SAMPLE)]);
  await ear.quiet();
  expect(ear.said.at(-1)?.text).toBe(reviewTotal(SAMPLE));
}

/**
 * The bill was read out and Ready was heard. With an offer to withdraw the request was sent after
 * that, with a yes, and is on the cashier's screen.
 */
async function onReady(kind: Kind): Promise<Listening> {
  const listening = await readOut('sample');
  await readyHeard(listening);
  if (kind === 'draft') return listening;
  await asked(listening, 'draft');
  const reply = await listening.ear.answer('Yes.');
  expect(reply[0]).toBe(SENDING);
  await listening.ear.quiet();
  expect(listening.cashier.cards().map(({ status }) => status)).toEqual(['DELIVERED']);
  return listening;
}

const statuses = ({ cashier }: Listening): string[] => cashier.cards().map(({ status }) => status);

describe('[T06][T11] the basket is marked ready while a request waits for its yes', () => {
  const MOMENTS = [
    'while the question is read',
    'while the caller thinks',
    'while the caller says yes',
  ] as const;

  it.each(MOMENTS)(
    '[T06][T11][F03] %s: nothing of it before the yes, which sends one request, and then the line at Ready, once (EC-READY-16)',
    async (moment) => {
      const listening = await readOut('sample');
      const { ear, cashier, world } = listening;
      const pressed = (at: (typeof MOMENTS)[number]) => () => {
        if (at === moment) cashier.post(cashier.commands.ready());
      };
      world.model.whenAsked(ONE_COFFEE.words, ONE_COFFEE.answer);
      const from = ear.count;
      await ear.say(ONE_COFFEE.words);
      const question = await ear.until(QUESTIONS.draft, 6_000, from);
      await ear.pass(2_000);
      pressed(MOMENTS[0])();
      await ear.heardOut(question);
      await ear.pass(1_000);
      pressed(MOMENTS[1])();
      const place = ear.said.indexOf(question);
      const reply = await ear.answer('Yes.', { during: pressed(MOMENTS[2]) });
      const before = ear.since(place).slice(0, ear.count - place - reply.length);
      expect(before, timeline(ear)).toEqual([QUESTIONS.draft]);
      expect(reply[0]).toBe(SENDING);
      await ear.quiet();
      expect(aboutReady(ear.since(place)), timeline(ear)).toEqual([reviewTotal(SAMPLE)]);
      expect(statuses(listening)).toEqual(['DELIVERED']);
      expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: SAMPLE });
    },
  );

  it.each(['before', 'after'] as const)(
    '[T06][T11][F03] in the same moment as the yes, sent just %s it: one request is sent, and the caller hears what the register did with Ready, once (EC-READY-01, EC-READY-16)',
    async (side) => {
      const listening = await readOut('sample');
      const { ear, cashier } = listening;
      const place = await asked(listening, 'draft');
      const pressed: PostedAction[] = [];
      const reply = await ear.answer('Yes.', {
        [side]: () => {
          pressed.push(cashier.post(cashier.commands.ready()));
        },
      });
      expect(reply[0], timeline(ear)).toBe(SENDING);
      await ear.quiet();
      // The register takes one of the two first. Behind the request it refuses Ready.
      const taken = pressed[0]?.result()?.outcome === 'applied';
      expect(cashier.bill().state).toBe(taken ? 'READY' : 'SCANNING');
      expect(aboutReady(ear.since(place)), timeline(ear)).toEqual([
        taken ? reviewTotal(SAMPLE) : readyBlocked('instant coffee'),
      ]);
      expect(statuses(listening)).toEqual(['DELIVERED']);
    },
  );

  it('[T06][T11][F03] and the caller says no: nothing is sent, and the line at Ready follows the line for the no', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    const place = await asked(listening, 'draft');
    expect(await ear.during(cashier.ready())).toEqual(APPLIED);
    await ear.answer('No.');
    await ear.quiet();
    expect(ear.since(place)).toEqual([QUESTIONS.draft, REFUSED.draft, reviewTotal(SAMPLE)]);
    expect(cashier.cards()).toEqual([]);
  });

  it('[T11][T05][F03] and edited before the answer: neither is said, and the tea is told like any other scan', async () => {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    const place = await asked(listening, 'draft');
    expect(await ear.during(cashier.ready())).toEqual(APPLIED);
    expect(await ear.during(cashier.scan(tea))).toEqual(APPLIED);
    expect(ear.since(place)).toEqual([QUESTIONS.draft]);
    expect((await ear.answer('Yes.'))[0]).toBe(SENDING);
    await ear.quiet();
    const said = ear.since(place);
    expect(aboutReady(said), timeline(ear)).toEqual([]);
    expect(tellingsOf(said, tea)).toHaveLength(1);
    expect(said.flatMap((line) => factsOf(line).totals)).toEqual([ONE_MORE_TEA]);
    expect(statuses(listening)).toEqual(['DELIVERED']);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: ONE_MORE_TEA });
  });
});

describe.each(KINDS)('[T06][T11] a ready basket is edited while a %s waits', (kind) => {
  it('[T06][T11][F03] nothing of it before the yes, which counts once, and then that the review total no longer stands, with the new one (EC-READY-05, EC-READY-16)', async () => {
    const listening = await onReady(kind);
    const { ear, cashier } = listening;
    const place = await asked(listening, kind);
    expect(await ear.during(cashier.scan(tea))).toEqual(APPLIED);
    await ear.pass(1_000);
    expect(ear.since(place)).toEqual([QUESTIONS[kind]]);
    const reply = await ear.answer('Yes.');
    expect(reply[0], timeline(ear)).toBe(DONE[kind]);
    await ear.quiet();
    const said = ear.since(place);
    expect(aboutReady(said), timeline(ear)).toEqual([reviewWithdrawn(ONE_MORE_TEA)]);
    expect(tellingsOf(said, tea)).toHaveLength(1);
    expect(said.flatMap((line) => factsOf(line).totals)).toEqual([ONE_MORE_TEA]);
    expect(statuses(listening)).toEqual([kind === 'draft' ? 'DELIVERED' : 'WITHDRAWN']);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: ONE_MORE_TEA });
  });
});

describe('[T11][F03] a ready basket is edited and marked ready again while a request waits', () => {
  it('[T11][F03] the earlier total no longer stands, without a total, and then one line at Ready with the new one', async () => {
    const listening = await onReady('draft');
    const { ear, cashier } = listening;
    const place = await asked(listening, 'draft');
    expect(await ear.during(cashier.scan(tea))).toEqual(APPLIED);
    expect(await ear.during(cashier.ready())).toEqual(APPLIED);
    expect(ear.since(place)).toEqual([QUESTIONS.draft]);
    await ear.answer('No.');
    await ear.quiet();
    const lines = aboutReady(ear.since(place));
    expect(lines, timeline(ear)).toHaveLength(2);
    expect(lines[0]).toBe(REVIEW_WITHDRAWN);
    expect(lines[1]).toMatch(/^Your basket is marked ready for checkout\. .*six units in all\./);
    expect(ear.since(place).flatMap((line) => factsOf(line).totals)).toEqual([ONE_MORE_TEA]);
    expect(cashier.cards()).toEqual([]);
    expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: ONE_MORE_TEA });
  });
});

describe('[T06][T11][F03] two questions, and a yes for each', () => {
  /** A request was answered with this word, and the line at Ready was sent right after the answer. */
  async function offered(word: 'Yes.' | 'No.'): Promise<{ listening: Listening; from: number }> {
    const listening = await readOut('sample');
    const { ear, cashier } = listening;
    await asked(listening, 'draft');
    expect(await ear.during(cashier.ready())).toEqual(APPLIED);
    const from = ear.count;
    const reply = await ear.answer(word);
    expect(reply.slice(0, 2)).toEqual([
      word === 'Yes.' ? SENDING : REFUSED.draft,
      reviewTotal(SAMPLE),
    ]);
    return { listening, from };
  }

  it('[T06][T11][F03] the same word again in the same breath: no bill is read, and one request is sent', async () => {
    const { listening, from } = await offered('Yes.');
    const { ear } = listening;
    await ear.pass(200);
    await ear.say('Yes.');
    await ear.quiet();
    expect(factsOf(ear.since(from).join(' ')).items.size, timeline(ear)).toBe(0);
    expect(ear.since(from).filter((line) => line === SENDING).length).toBeLessThanOrEqual(1);
    expect(statuses(listening)).toEqual(['DELIVERED']);
    // It cut the line at Ready off, which so has told nothing: it comes again, and is heard.
    const ready = ear.said.slice(from).filter(({ text }) => text === reviewTotal(SAMPLE));
    expect(
      ready.map(({ cut }) => cut),
      timeline(ear),
    ).toEqual([true, false]);
  });

  it.each(['Yes.', 'No.'] as const)(
    '[T06][T11][F03] the request was answered with "%s" and the offer to read was heard: a yes to that reads the whole bill, and sends nothing',
    async (word) => {
      const { listening, from } = await offered(word);
      const { ear, cashier } = listening;
      await ear.heardOut(ear.said.find(({ text }) => text === reviewTotal(SAMPLE)));
      const read = ear.count;
      await ear.answer('Yes.');
      await ear.quiet();
      const { items } = factsOf(ear.since(read).join(' '));
      expect([...items.keys()].sort(), timeline(ear)).toEqual(
        [coffee, rice, bread, tea].map(({ name }) => name).sort(),
      );
      expect(ear.since(from).filter((line) => line === SENDING)).toHaveLength(
        word === 'Yes.' ? 1 : 0,
      );
      expect(statuses(listening)).toEqual(word === 'Yes.' ? ['DELIVERED'] : []);
      expect(cashier.bill()).toMatchObject({ state: 'READY', totalPaise: SAMPLE });
    },
  );
});

describe('[T11][T06][F03] the checkout ends while one of the two lines waits for an answer', () => {
  it.each([
    ['completed', 'the line at Ready', CHECKOUT_COMPLETED],
    ['reset', 'the line at Ready', LANE_RESET],
    ['cancelled', 'the line on an edit', LANE_CANCELLED],
    ['reset', 'the line on an edit', LANE_RESET],
  ] as const)(
    '[T11][T06][F03] %s while %s waits: the closing words are the last, nothing of the line is said but the final bill of a checkout that is completed, and no request is sent (EC-READY-16)',
    async (how, what, closing) => {
      const listening = await (what === 'the line at Ready' ? readOut('sample') : onReady('draft'));
      const { ear, cashier, caller } = listening;
      const place = await asked(listening, 'draft');
      const waits = what === 'the line at Ready' ? cashier.ready() : cashier.scan(tea);
      expect(await ear.during(waits)).toEqual(APPLIED);
      expect(ear.since(place)).toEqual([QUESTIONS.draft]);
      expect(await ear.during(how === 'reset' ? cashier.reset() : cashier.end())).toEqual(APPLIED);
      expect(ear.since(place).at(-1)).toBe(closing);
      expect(caller.ended()).toBe(true);
      await ear.pass(20_000);
      expect(ear.since(place).at(-1), timeline(ear)).toBe(closing);
      expect(aboutReady(ear.since(place))).toEqual([]);
      const last = how === 'completed' ? [FINAL_BILL, closing] : [closing];
      expect(ear.since(place), timeline(ear)).toEqual([QUESTIONS.draft, ...last]);
      expect(cashier.cards()).toEqual([]);
    },
  );
});

describe('[T06][T11][F03] a yes to an offer to withdraw while the register is still busy', () => {
  /**
   * A ready basket was edited while the offer waited, and one more scan is being written as the yes
   * comes, which the withdrawal waits behind for so long. Gives what was said from the yes on.
   */
  async function busyFor(ms: number): Promise<{ listening: Listening; from: number; at: number }> {
    const listening = await onReady('withdrawal');
    const { ear, cashier, world } = listening;
    const place = await asked(listening, 'withdrawal');
    expect(await ear.during(cashier.scan(tea))).toEqual(APPLIED);
    await ear.pass(3_200);
    expect(ear.since(place), 'while the offer waits').toEqual([QUESTIONS.withdrawal]);
    const from = ear.count;
    world.setCommitFault(cashier, { kind: 'delay', delayMs: ms });
    const slow = cashier.post(cashier.commands.scan(bread));
    await world.settle();
    world.clearFaults(cashier);
    expect(await ear.say('Yes.'), 'nothing before the register has answered').toEqual([]);
    expect(slow.result(), 'the scan is still being written').toBeNull();
    return { listening, from, at: world.now() };
  }

  it('[T06][T11][F03] first what came of the withdrawal, then that the review total no longer stands, and then the two scans, each once (EC-READY-16)', async () => {
    const { listening, from } = await busyFor(3_000);
    const { ear, cashier } = listening;
    await ear.pass(1_500);
    expect(ear.since(from), timeline(ear)).toEqual([]);
    await ear.quiet();
    const said = ear.since(from);
    expect(said[0], timeline(ear)).toBe(WITHDRAWN);
    expect(said.filter((line) => line === WITHDRAWN)).toHaveLength(1);
    expect(said[1]?.startsWith(REVIEW_WITHDRAWN), timeline(ear)).toBe(true);
    expect(aboutReady(said)).toHaveLength(1);
    expect(tellingsOf(said, tea)).toHaveLength(1);
    expect(tellingsOf(said, bread)).toHaveLength(1);
    expect(said.flatMap((line) => factsOf(line).totals)).toEqual([TEA_AND_BREAD]);
    expect(statuses(listening)).toEqual(['WITHDRAWN']);
    expect(cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: TEA_AND_BREAD });
  });

  it('[T06][T11][F03] the register takes longer than 5 seconds: the held lines wait no longer than that, and what came of the withdrawal is said once, after them', async () => {
    const { listening, from, at } = await busyFor(9_000);
    const { ear } = listening;
    await ear.pass(4_500);
    expect(ear.since(from), timeline(ear)).toEqual([]);
    await ear.pass(1_500);
    expect(ear.said[from]?.text.startsWith(REVIEW_WITHDRAWN), timeline(ear)).toBe(true);
    expect((ear.said[from]?.at ?? 0) - at).toBeLessThanOrEqual(5_500);
    await ear.quiet();
    const said = ear.since(from);
    expect(
      said.filter((line) => line === WITHDRAWN),
      timeline(ear),
    ).toHaveLength(1);
    expect(aboutReady(said)).toHaveLength(1);
    expect(tellingsOf(said, tea)).toHaveLength(1);
    expect(tellingsOf(said, bread)).toHaveLength(1);
    expect(statuses(listening)).toEqual(['WITHDRAWN']);
  });
});
