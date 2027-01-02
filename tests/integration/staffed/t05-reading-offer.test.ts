import { describe, expect, it } from 'vitest';

import { relayFrame } from '../../support/mock-relay-caller/frames.js';
import { REQUEST_CANCELLED, SENDING } from './helpers/index.js';
import {
  ABOUT_NONE,
  ABOUT_TEA,
  ADD_ONE,
  LAPSED,
  LAPSE_MS,
  OFFERS,
  questionIn,
  titled,
  type Ask,
} from './offer-support.js';
import {
  ITEMS,
  audit,
  isReading,
  onlyReading,
  readOut,
  tellingsOf,
  timeline,
  type Listening,
  type Utterance,
} from './reading-support.js';

/*
 * The bill changes while an offer that nobody asked for waits (docs/TEST_PLAN.md, T05 "Between a
 * question and its yes" and T06; docs/FEATURES.md, F03 and 6.5 to 6.8). Nothing of the bill is said
 * between the offer and its answer. The offer does not hold the reading up for longer than its own
 * message and 10 seconds, and afterwards every change is told once.
 */

const { filterCoffee, bread, tea, rice } = ITEMS;

/** How soon after the offer is over the reading has to go on by itself. */
const SOON_MS = 3_000;

/** The cashier does these without waiting for an answer: a new item, one more, and one less. */
function changeAll({ cashier }: Listening): void {
  cashier.post(cashier.commands.scan(filterCoffee));
  cashier.post(cashier.commands.scan(rice));
  cashier.post(cashier.commands.setQuantity(bread, 0));
}

interface Waiting extends Listening {
  /** The message with the question, and its place among all that was said. */
  readonly message: Utterance;
  readonly asked: number;
}

/** The whole bill was read out, and this was asked: its question is playing. */
async function ask(wanted: Ask, options: Parameters<typeof readOut>[1] = {}): Promise<Waiting> {
  const listening = await readOut('sample', options);
  const { ear, world } = listening;
  if (options.app === undefined) world.model.whenAsked(wanted.words, wanted.answer);
  const asked = ear.count;
  await ear.say(wanted.words);
  const message = await ear.until(/Ask the cashier/, 3_000, asked);
  questionIn(wanted, message.text);
  return { ...listening, message, asked };
}

/** Everything is told now, each change once, and nothing that is not so. */
async function expectToldOnce({ ear, cashier, asked }: Waiting): Promise<void> {
  await ear.quiet();
  audit(ear, cashier.bill(), { accountOf: onlyReading() });
  for (const item of [filterCoffee, rice, bread]) {
    expect(tellingsOf(ear.since(asked), item), `${item.name}\n${timeline(ear)}`).toHaveLength(1);
  }
}

describe.each(titled(OFFERS))('[T05][F03] the bill changes around %s', (_title, wanted) => {
  it.each([
    ['while it is read', 1_000],
    ['after its last word', null],
  ] as const)(
    '[T05][F03] %s, and nobody answers: nothing of the bill until the lapse, and then each change once',
    async (_when, at) => {
      const waiting = await ask(wanted);
      const { ear, message, asked } = waiting;
      if (at === null) await ear.heardOut(message);
      else await ear.pass(at);
      changeAll(waiting);
      const lapse = await ear.until(LAPSED, 30_000, asked);
      expect(ear.since(asked).filter(isReading), timeline(ear)).toEqual([]);
      const over = message.over ?? Infinity;
      expect(lapse.at - over, 'no longer than 10 seconds').toBeLessThanOrEqual(LAPSE_MS + 500);
      expect(lapse.at - over, 'and no shorter').toBeGreaterThanOrEqual(LAPSE_MS - 500);
      await expectToldOnce(waiting);
      const first = ear.said.slice(asked).find(({ text }) => isReading(text));
      expect((first?.at ?? Infinity) - (lapse.over ?? 0), timeline(ear)).toBeLessThanOrEqual(
        SOON_MS,
      );
    },
  );

  it('[T05][F03] a change every second while it waits does not hold the lapse up', async () => {
    const waiting = await ask(wanted);
    const { ear, cashier, message, asked } = waiting;
    while (!ear.since(asked).includes(LAPSED) && ear.world.now() < message.endsAt + 20_000) {
      // Not the tea: a change of the item that is asked about ends the question, as tested below.
      cashier.post(cashier.commands.scan(rice));
      await ear.pass(1_000);
    }
    const lapse = ear.said.slice(asked).find(({ text }) => text === LAPSED);
    expect((lapse?.at ?? Infinity) - message.endsAt).toBeLessThanOrEqual(LAPSE_MS + 500);
    const until = ear.since(asked);
    expect(until.slice(0, until.indexOf(LAPSED)).filter(isReading), timeline(ear)).toEqual([]);
    await ear.quiet();
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });

  it.each(['No.', '2'])(
    '[T05][F03] the answer is %s: nothing of the bill before it, and after it each change once',
    async (no) => {
      const waiting = await ask(wanted);
      const { ear, cashier, asked, message } = waiting;
      await ear.pass(1_000);
      changeAll(waiting);
      await ear.heardOut(message);
      await ear.pass(1_500);
      const between = ear.since(asked);
      const reply = no === '2' ? await ear.press('2') : await ear.say(no);
      expect(between).toEqual([message.text]);
      expect(reply).toEqual([REQUEST_CANCELLED]);
      await expectToldOnce(waiting);
      expect(cashier.cards()).toEqual([]);
    },
  );

  it.each(['Yes.', '1'])(
    '[T05][F03] the answer is %s: nothing of the bill before it, it counts, and after it each change once',
    async (yes) => {
      const waiting = await ask(wanted);
      const { ear, cashier, asked, message } = waiting;
      await ear.pass(1_000);
      changeAll(waiting);
      await ear.heardOut(message);
      const between = (): string[] => ear.since(asked).filter((line) => line !== message.text);
      let reply: string[];
      if (yes === '1') {
        await ear.pass(1_500);
        expect(between()).toEqual([]);
        reply = await ear.press('1');
      } else {
        await ear.pass(3_200);
        expect(between()).toEqual([]);
        reply = await ear.say('Yes.');
      }
      expect(reply[0], timeline(ear)).toBe(SENDING);
      expect(reply.filter(isReading), 'the answer to the yes comes first').toEqual([]);
      await expectToldOnce(waiting);
      expect(cashier.cards()).toMatchObject([wanted.card]);
    },
  );

  it('[T05][F03] another question drops it: what was scanned meanwhile is told once after the answer', async () => {
    const waiting = await ask(wanted);
    const { ear, world, cashier, message } = waiting;
    const words = 'What is the price of one packet of rice?';
    world.model.whenAsked(words, () => ({ kind: 'intent', intent: { kind: 'help' } }));
    await ear.heardOut(message);
    changeAll(waiting);
    await ear.pass(1_000);
    const reply = await ear.say(words);
    expect(reply.filter((line) => line === LAPSED || line === REQUEST_CANCELLED)).toEqual([]);
    await expectToldOnce(waiting);
    expect(ear.since(0)).not.toContain(LAPSED);
    expect(cashier.cards()).toEqual([]);
  });
});

describe('[T05][F03] a question that ended without being sent tells nothing of the bill', () => {
  const ENDS: readonly (readonly [string, (waiting: Waiting) => Promise<unknown>])[] = [
    ['a no', ({ ear }) => ear.answer('No.')],
    ['a 2', ({ ear }) => ear.press('2')],
    ['no answer at all', ({ ear }) => ear.pass(50_000)],
    [
      'a sound over it and then a no',
      async ({ ear }) => {
        await ear.noise();
        await ear.pass(15_000);
        await ear.say('No.');
      },
    ],
  ];

  it.each(ENDS)(
    '[T05][F03] an item to be added, and %s: the call never says that it is off the bill',
    async (_title, end) => {
      const waiting = await ask(ADD_ONE);
      const { ear, cashier, asked, message } = waiting;
      if (!_title.startsWith('a sound')) await ear.heardOut(message);
      else await ear.pass(1_500);
      await end(waiting);
      await ear.quiet();
      const after = ear.since(asked).filter((line) => !line.includes('Ask the cashier to add'));
      expect(after.join(' '), timeline(ear)).not.toMatch(/filter coffee/i);
      expect(after.filter(isReading), 'nothing has changed').toEqual([]);
      expect(cashier.cards()).toEqual([]);
      audit(ear, cashier.bill(), { accountOf: onlyReading() });
    },
  );

  it.each(
    ENDS.flatMap(([title, end]) =>
      OFFERS.map((wanted) => [wanted.title, title, wanted, end] as const),
    ),
  )(
    '[T05][F03] %s, and %s: nothing about the tea, and nothing read again',
    async (_offer, title, wanted, end) => {
      const waiting = await ask(wanted);
      const { ear, cashier, asked, message } = waiting;
      if (!title.startsWith('a sound')) await ear.heardOut(message);
      else await ear.pass(1_500);
      await end(waiting);
      await ear.quiet();
      const after = ear.since(asked).filter((line) => !line.includes('Ask the cashier'));
      expect(after.join(' '), timeline(ear)).not.toMatch(/\btea\b/i);
      expect(after.filter(isReading), 'nothing has changed').toEqual([]);
      expect(cashier.cards()).toEqual([]);
    },
  );

  it('[T05][F03] the item is scanned after the no: it is read once, as any other', async () => {
    const waiting = await ask(ADD_ONE);
    const { ear, cashier, asked } = waiting;
    await ear.heardOut();
    await ear.answer('No.');
    await ear.quiet(3_000);
    await ear.during(cashier.scan(filterCoffee));
    await ear.quiet();
    expect(tellingsOf(ear.since(asked), filterCoffee), timeline(ear)).toHaveLength(1);
    audit(ear, cashier.bill(), { accountOf: onlyReading() });
  });
});

describe('[T05][F03] the item changes under the question about it', () => {
  it.each(['Yes.', '1'])(
    '[T05][F03] the offer ends with its own line, %s sends nothing, and only the reading tells the change, once',
    async (yes) => {
      const waiting = await ask(ABOUT_TEA);
      const { ear, world, cashier, asked, message } = waiting;
      // No question waits for it any more, so it is taken as any other words.
      world.model.whenAsked('Yes.', () => ({ kind: 'intent', intent: { kind: 'unsupported' } }));
      await ear.pass(1_000);
      cashier.post(cashier.commands.scan(tea));
      await ear.heardOut(message);
      await ear.pass(20_000);
      if (yes === '1') await ear.press('1');
      else await ear.say('Yes.');
      await ear.quiet();
      expect(cashier.cards(), message.text).toEqual([]);
      // The caller asked for no change, so there is none to ask for again.
      const said = ear.since(asked);
      expect(said.filter((line) => /changed on the bill|ask for the change/i.test(line))).toEqual(
        [],
      );
      expect(
        said.filter((line) => line === LAPSED),
        timeline(ear),
      ).toHaveLength(1);
      expect(ear.since(asked)).not.toContain(SENDING);
      expect(tellingsOf(ear.since(asked), tea), timeline(ear)).toHaveLength(1);
      expect(cashier.quantityOf(tea)).toBe(2);
    },
  );
});

describe('[T05][F03] the caller makes a sound at an offer and says no word', () => {
  /** How long such a report counts after the caller's last sign (docs/FEATURES.md, section 6.6). */
  const SPEAKING_MS = 10_000;

  it.each(titled(OFFERS))(
    '[T05][F03] %s, and the report that they speak is never taken back: the reading goes on once that and the 10 seconds are over',
    async (_title, wanted) => {
      const waiting = await ask(wanted);
      const { ear, caller, asked, message } = waiting;
      await ear.heardOut(message);
      changeAll(waiting);
      await ear.pass(1_000);
      caller.relay.sendFrame(relayFrame('callerSpeaking', { state: 'on' }));
      const sign = ear.world.now();
      await ear.pass(SPEAKING_MS + LAPSE_MS + 2_000);
      const lapse = ear.said.slice(asked).find(({ text }) => text === LAPSED);
      expect(lapse, timeline(ear)).toBeDefined();
      expect(ear.since(asked).slice(0, ear.since(asked).indexOf(LAPSED)).filter(isReading)).toEqual(
        [],
      );
      await expectToldOnce(waiting);
      const first = ear.said.slice(asked).find(({ text }) => isReading(text));
      expect((first?.at ?? Infinity) - sign, timeline(ear)).toBeLessThanOrEqual(
        SPEAKING_MS + LAPSE_MS + 2_000 + SOON_MS * 2,
      );
    },
  );
});

describe('[T05][F03] an offer on a call that is never told when a message has ended', () => {
  /** The same offer, in words that the built-in model takes to be about the whole bag. */
  const ABOUT_BAG: Ask = {
    ...ABOUT_NONE,
    title: 'the offer after a question about the whole bag',
    words: 'Is anything in my bag vegan?',
  };

  it('[T06][F02] "When does this expire?" names no item: the offer comes without one', async () => {
    const { ear } = await ask(ABOUT_NONE, { app: 'failClosed' });
    expect(ear.said.at(-1)?.text).toContain('Ask the cashier a question about an item?');
  });

  it.each(titled([ABOUT_TEA, ABOUT_BAG]))(
    '[T05][F03] %s lapses by itself, nothing is sent, and the changes are told after it',
    async (_title, wanted) => {
      const waiting = await ask(wanted, { app: 'failClosed' });
      const { ear, cashier, asked } = waiting;
      changeAll(waiting);
      await ear.until(LAPSED, 60_000, asked);
      expect(ear.since(asked).filter(isReading), timeline(ear)).toEqual([]);
      await expectToldOnce(waiting);
      expect(cashier.cards()).toEqual([]);
    },
  );
});
