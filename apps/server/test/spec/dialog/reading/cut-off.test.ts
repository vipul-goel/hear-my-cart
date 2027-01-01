import { LineIdSchema, SkuSchema } from '@hear-my-cart/contracts';
import { toPaise } from '@hear-my-cart/domain/money';
import { describe, expect, it } from 'vitest';

import type { LineFacts } from '../../../../src/services/facade.js';
import {
  ASK_FOR_ONE,
  QuestionCall,
  REFUSED,
  SETTINGS,
  TOTAL_QUESTION,
  WholeCall,
  titledSettings,
  type Setting,
} from '../draft/spoken-consent-support.js';

/*
 * Lines about the bill that are cut off (docs/FEATURES.md, F03; docs/EDGE_CASES.md, EC-READY-04, -07,
 * -15 and -16; docs/TEST_PLAN.md, T05 and T11): the line at Ready, and the last part of the answer to
 * "What did I miss?". Whole calls over fakes, with both trackers that can tell the end of a line. A line
 * that was cut off has told nothing, so what it was about comes again: once the caller is quiet, as the
 * bill is then, and not without end. When the checkout is completed first, the final bill is said before
 * the closing words. Beside them a yes to "Shall I go on?" after the bill has changed: what is read then
 * is read once.
 */

/* ------------------------------------------------------------------------------------------ *
 * The words, written out
 * ------------------------------------------------------------------------------------------ */

const IS_READY = 'Your basket is marked ready for checkout.';
const SHALL_I_READ = 'Shall I read every item?';
const SHALL_I_GO_ON = 'Shall I go on?';
const ALL_RIGHT = 'All right.';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const COUNT = 'Four different items are on your bill, five units in all.';
const FINAL_BILL = `${COUNT} ${TOTAL}`;
const READY_LINE = `${IS_READY} ${FINAL_BILL} ${SHALL_I_READ}`;
/** The same with one more tea. */
const ONE_MORE_TOTAL = 'Your current total is one thousand three hundred rupees.';
const ONE_MORE_FINAL = `Four different items are on your bill, six units in all. ${ONE_MORE_TOTAL}`;
const ONE_MORE_READY = `${IS_READY} ${ONE_MORE_FINAL} ${SHALL_I_READ}`;

const DEMO_OVER = 'The solo demo is finished, so this call will end now. Thank you, and goodbye.';
const COMPLETED =
  'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.';
const PAIR_AGAIN = 'To carry on, call again and ask the cashier for a new code.';

/** Each item of the sample bill as a yes to the offer has it read. */
const BILL_READ = /Instant coffee, .*rupees.*Rice, .*rupees.*Bread, .*rupees.*Tea, .*rupees/;
const readsBill = (lines: readonly string[]): boolean => BILL_READ.test(lines.join(' '));
const readyLines = (lines: readonly string[]): string[] =>
  lines.filter((line) => line.includes(IS_READY));

/** The lines that give the total of a line before them again, with no offer beside it. */
function totalsAgain(lines: readonly string[]): string[] {
  const told = new Set<string>();
  return lines.filter((line) => {
    const total = /Your current total is [^.]+\./.exec(line)?.[0];
    if (total === undefined) return false;
    const again = told.has(total) && !line.includes('has an offer of');
    told.add(total);
    return again;
  });
}

/* ------------------------------------------------------------------------------------------ *
 * The calls
 * ------------------------------------------------------------------------------------------ */

const CALLS = SETTINGS.filter(({ kind }) => kind === 'draft');
const STAFFED = CALLS.filter(({ mode }) => mode === 'staffed');
const titled = (settings: readonly Setting[]) =>
  titledSettings(settings).map(
    ([title, setting]) => [title.replace('a draft, ', ''), setting] as const,
  );

/** How much of the bill is read by itself, by the words that set it. */
const READING = [
  { reading: 'every item', words: null },
  { reading: 'only the total', words: 'Only totals.' },
  { reading: 'nothing', words: 'Stop reading.' },
] as const;

/** The bill was read out, and so much of it is read from now on. Everything was heard. */
async function onBill(setting: Setting, words: string | null = null): Promise<QuestionCall> {
  const call = new QuestionCall(setting);
  await call.linked();
  if (words !== null) {
    await call.answer(words);
    await call.hearOut();
    await call.pass(3_000);
  }
  call.heard();
  return call;
}

/** The cashier marks the basket ready, and the call learns it as from the register. */
function markReady({ fakes }: QuestionCall): void {
  fakes.register.setState('READY');
  fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'basketReady' } });
}

/** The cashier sets the boxes of tea on a basket that is marked ready, which ends that. */
function editReady({ fakes }: QuestionCall, boxes = 2): void {
  fakes.register.setQuantity('TEA', boxes);
  fakes.register.setState('SCANNING');
  fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'reviewWithdrawn' } });
}

/** The cashier completes the checkout. */
function complete({ fakes }: QuestionCall): void {
  fakes.register.setState('CLOSED');
  fakes.pairing.deliver({ kind: 'announcement', announcement: { kind: 'checkoutCompleted' } });
}

/** The line at Ready was sent just now: by the cashier, or in a solo demo after "I'm finished". */
async function atReady(setting: Setting, words: string | null = null): Promise<QuestionCall> {
  const call = await onBill(setting, words);
  if (call.mode === 'staffed') markReady(call);
  else await call.answer("I'm finished.");
  await call.pass(0);
  expect(call.heard()).toEqual([READY_LINE]);
  return call;
}

/** The last line plays until so long after it was sent. */
async function playsFor(call: WholeCall, ms: number): Promise<void> {
  const sentAt = call.timedLines().at(-1)?.at ?? Number.NaN;
  await call.player.startPlaying({ pass: call.pass });
  await call.pass(Math.max(0, sentAt + ms - call.now()));
}
/** A sound cuts the last line off so long after it was sent. */
async function soundAt(call: WholeCall, ms: number): Promise<void> {
  await playsFor(call, ms);
  await call.player.cutBySound({ pass: call.pass });
}
/** The caller speaks over the last line from so long after it was sent. */
async function wordsAt(call: WholeCall, ms: number, words: string): Promise<void> {
  await playsFor(call, ms);
  await call.player.cutByVoice(words, { pass: call.pass });
}

/** Every line that is said from now on, each heard to its end, for a good while. */
async function rest(call: WholeCall): Promise<string[]> {
  const said = call.heard();
  await call.silence(40_000);
  return [...said, ...call.heard()];
}
/** The same without the words with which a solo demo ends by itself after its closing quiet. */
const restOfCall = async (call: WholeCall): Promise<string[]> =>
  (await rest(call)).filter((line) => line !== DEMO_OVER);

/* ------------------------------------------------------------------------------------------ *
 * The line at Ready comes again
 * ------------------------------------------------------------------------------------------ */

describe.each(titled(CALLS))('[T11][F03] %s: the line at Ready is cut off', (_title, s) => {
  it.each(READING)(
    '[T11][F03] by a sound, with $reading read: it comes again after the quiet, once, and a demo ends only after its closing quiet from then (EC-READY-04, EC-SOLO-18)',
    async ({ words }) => {
      const call = await atReady(s, words);
      await soundAt(call, 3_000);
      await call.pass(600);
      expect(call.heard(), 'not before the quiet').toEqual([]);
      await call.pass(3_000);
      expect(call.heard()).toEqual([READY_LINE]);
      await call.hearOut();
      await call.pass(9_000);
      expect(call.heard(), 'the closing quiet counts from its end').toEqual([]);
      expect(await rest(call)).toEqual(s.mode === 'solo' ? [DEMO_OVER] : []);
    },
  );

  it('[T11][F03] by one sound after another: it comes up to three more times, and no more', async () => {
    const call = await atReady(s);
    for (let again = 1; again <= 3; again += 1) {
      await soundAt(call, 2_000);
      const before = call.lines().length;
      for (let ms = 0; call.lines().length === before && ms < 20_000; ms += 100) {
        await call.pass(100);
      }
      expect(call.heard(), `time ${String(again)}`).toEqual([READY_LINE]);
    }
    await soundAt(call, 2_000);
    expect(readyLines(await rest(call))).toEqual([]);
  });

  it('[T11][F03] by a question: that is answered first, and the line leaves out what the answer has said', async () => {
    const call = await atReady(s);
    await wordsAt(call, 4_000, TOTAL_QUESTION);
    expect(call.heard()).toEqual([TOTAL]);
    await call.hearOut();
    expect(await restOfCall(call)).toEqual([`${IS_READY} ${COUNT} ${SHALL_I_READ}`]);
  });

  it('[T11][F03] by a repeat: 7 says it again at once, and it does not come a third time', async () => {
    const call = await atReady(s);
    await playsFor(call, 3_000);
    await call.player.cutWithKey('7', { pass: call.pass });
    expect(call.heard()).toEqual([READY_LINE]);
    expect(await restOfCall(call)).toEqual([]);
  });

  it.each([1_000, 2_500, 9_000])(
    '[T11][F03] by a yes %i ms after it was sent, with no question before it: the whole bill is read, once, and the line does not come again',
    async (ms) => {
      const call = await atReady(s);
      await wordsAt(call, ms, 'Yes.');
      const said = await restOfCall(call);
      expect(readsBill(said), said.join('\n')).toBe(true);
      expect(said.join(' ').match(/Instant coffee, /g)).toHaveLength(1);
      expect(readyLines(said)).toEqual([]);
      call.expectNothing();
    },
  );

  it.each([1_000, 4_000, 6_900])(
    '[T11][F03] by a no %i ms after it was sent, before its offer can have been reached: "All right.", and the line comes again',
    async (ms) => {
      const call = await atReady(s);
      await wordsAt(call, ms, 'No.');
      expect(await restOfCall(call)).toEqual([ALL_RIGHT, READY_LINE]);
    },
  );

  it.each([7_100, 9_000, 14_000])(
    '[T11][F03] by a no %i ms after it was sent, once its offer can have been reached: "All right.", and the line does not come again',
    async (ms) => {
      const call = await atReady(s);
      await wordsAt(call, ms, 'No.');
      expect(await restOfCall(call)).toEqual([ALL_RIGHT]);
    },
  );

  it.each(['Stop.', 'No, stop.', "That's enough.", 'No more.'])(
    '[T11][F03] by "%s", early or late: the line does not come again, and nothing is read',
    async (words) => {
      for (const ms of [1_000, 9_000]) {
        const call = await atReady(s);
        await wordsAt(call, ms, words);
        const said = await restOfCall(call);
        expect(readyLines(said), `${String(ms)} ms: ${said.join('\n')}`).toEqual([]);
        expect(readsBill(said)).toBe(false);
      }
    },
  );

  it('[T11][T06][F03] by words that ask for a change: the line waits for the answer to the question, and comes once after it (EC-READY-16)', async () => {
    const call = await atReady(s);
    await wordsAt(call, 3_000, ASK_FOR_ONE);
    await call.untilArmed();
    // Longer than the quiet after which the line would come, and shorter than the call waits to ask.
    await call.pass(3_000);
    expect(call.heard()).toEqual([call.question]);
    await call.answer('No.');
    expect(await restOfCall(call)).toEqual([REFUSED.draft, READY_LINE]);
    call.expectNothing();
  });
});

describe.each(titled(STAFFED))('[T11][F03] %s: the bill changes meanwhile', (_title, s) => {
  it('[T11][F03] edited and marked ready again after the cut: one line at Ready, from the bill as it is then', async () => {
    const call = await atReady(s);
    await soundAt(call, 3_000);
    editReady(call);
    await call.pass(200);
    markReady(call);
    const said = await rest(call);
    expect(readyLines(said), said.join('\n')).toEqual([ONE_MORE_READY]);
  });

  it('[T11][F03] edited after the cut and not marked ready again: the line does not come, and the tea is told once', async () => {
    const call = await atReady(s);
    await soundAt(call, 3_000);
    editReady(call);
    const said = await rest(call);
    expect(readyLines(said)).toEqual([]);
    expect(
      said.filter((line) => /\btea\b/i.test(line)),
      said.join('\n'),
    ).toHaveLength(1);
    expect(said.filter((line) => line.includes(ONE_MORE_TOTAL))).toHaveLength(1);
  });

  it('[T11][F03] refused by the platform: the line comes again', async () => {
    const call = await atReady(s);
    await call.player.startPlaying({ pass: call.pass });
    await call.frame('error', { description: 'made up' });
    await call.pass(5_000);
    expect(call.heard()).toEqual([READY_LINE]);
  });

  it.each([
    { ms: 1_000, left: false },
    { ms: 9_000, left: true },
  ])(
    '[T05][F03] two items not read by then, and a no $ms ms into the line: left out is $left (EC-READY-15)',
    async ({ ms, left }) => {
      const call = await onBill(s);
      call.fakes.register.scan('COF-F');
      call.fakes.register.scan('BRD');
      markReady(call);
      await call.pass(0);
      const [line = ''] = call.heard();
      expect(line).toContain(IS_READY);
      await wordsAt(call, ms, 'No.');
      const said = await rest(call);
      expect(said[0]).toBe(ALL_RIGHT);
      const told = said.filter((text) => /filter coffee/i.test(text) && !text.includes(IS_READY));
      expect(told, said.join('\n')).toHaveLength(left ? 0 : 1);
      expect(readyLines(said)).toHaveLength(left ? 0 : 1);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * The checkout is completed
 * ------------------------------------------------------------------------------------------ */

describe.each(titled(STAFFED))('[T11][F03] %s: completed after the line at Ready', (_title, s) => {
  /** The checkout is completed now. Everything that is said until the end, and nothing after it. */
  async function completed(call: QuestionCall): Promise<string[]> {
    complete(call);
    await call.pass(1_000);
    const said = call.heard();
    expect(said.at(-1), 'the closing words are the last').toBe(COMPLETED);
    expect(await rest(call), 'after the closing words').toEqual([]);
    return said;
  }

  it.each(READING)(
    '[T11][F03] the line was cut off by a sound, with $reading read: the final bill, and then the closing words (EC-READY-07)',
    async ({ words }) => {
      for (const ms of [2_000, 15_000]) {
        const call = await atReady(s, words);
        await soundAt(call, ms);
        expect(await completed(call)).toEqual([FINAL_BILL, COMPLETED]);
      }
    },
  );

  it.each(READING)(
    '[T11][F03] the line was heard, with $reading read: the closing words alone',
    async ({ words }) => {
      const call = await atReady(s, words);
      await call.hearOut();
      await call.pass(2_000);
      expect(await completed(call)).toEqual([COMPLETED]);
    },
  );

  it('[T11][F03] the line was cut off, said again and heard: the closing words alone', async () => {
    const call = await atReady(s);
    await soundAt(call, 2_000);
    await call.pass(4_000);
    await call.hearOut();
    expect(call.heard()).toEqual([READY_LINE]);
    expect(await completed(call)).toEqual([COMPLETED]);
  });

  it.each(['No.', 'Stop.'])(
    '[T11][F03] the caller cut the line off with "%s": the final bill up to 13.6 seconds after it was sent, and after that the closing words alone',
    async (words) => {
      for (const [ms, closing] of [
        [8_000, [FINAL_BILL, COMPLETED]],
        [13_400, [FINAL_BILL, COMPLETED]],
        [13_800, [COMPLETED]],
      ] as const) {
        const call = await atReady(s);
        await wordsAt(call, ms, words);
        await call.hearOut();
        call.heard();
        expect(await completed(call), `${String(ms)} ms`).toEqual(closing);
      }
    },
  );

  it('[T11][F03] the caller cut the line off with a yes before that time: the closing words alone once the whole bill was heard with its total, and the final bill when it was not', async () => {
    for (const heard of [true, false]) {
      const call = await atReady(s);
      await wordsAt(call, 8_000, 'Yes.');
      if (heard) await call.silence(30_000);
      else {
        await call.pass(500);
        await call.player.cutBySound({ pass: call.pass });
      }
      expect(readsBill(call.heard())).toBe(true);
      const said = await completed(call);
      if (heard) expect(said).toEqual([COMPLETED]);
      else expect(said.join(' '), 'the total').toContain(TOTAL);
    }
  });

  it('[T11][F03] a sentence that was said since in the same words, and heard, is left out; with nothing left the closing words come alone', async () => {
    const call = await atReady(s);
    await wordsAt(call, 2_000, TOTAL_QUESTION);
    await call.hearOut();
    expect(call.heard()).toEqual([TOTAL]);
    expect(await completed(call)).toEqual([COUNT, COMPLETED]);
  });

  it('[T11][F03][F06] with speech paused and the line cut off by a key: the final bill, and then the closing words', async () => {
    const call = await onBill(s);
    await call.press('*');
    await call.hearOut();
    await call.pass(3_000);
    call.heard();
    markReady(call);
    await call.pass(0);
    expect(readyLines(call.heard())).toHaveLength(1);
    await playsFor(call, 2_000);
    await call.player.cutWithKey('0', { pass: call.pass });
    await call.hearOut();
    call.heard();
    expect(await completed(call)).toEqual([FINAL_BILL, COMPLETED]);
  });

  it('[T11][F03] the bill cannot be read then: the closing words alone', async () => {
    const call = await atReady(s);
    await soundAt(call, 2_000);
    const { query } = call.fakes;
    const view = query.view();
    query.view = () => ({ ...view, available: false }) as unknown as ReturnType<typeof query.view>;
    expect(await completed(call)).toEqual([COMPLETED]);
  });

  it.each([
    ['cancelled', 'laneCancelled'],
    ['reset', 'laneReset'],
  ] as const)(
    '[T11][F03] the line was cut off and the checkout is %s: no final bill',
    async (how, reason) => {
      const call = await atReady(s);
      await soundAt(call, 2_000);
      call.fakes.pairing.endLink(reason);
      await call.pass(1_000);
      expect(await rest(call)).toEqual([
        `The cashier ${how} this checkout, so this call will end now. ${PAIR_AGAIN}`,
      ]);
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * "What did I miss?"
 * ------------------------------------------------------------------------------------------ */

const WHAT_DID_I_MISS = 'What did I miss?';

describe.each(titled(CALLS))('[T05][F03] %s: "What did I miss?" is cut off', (_title, s) => {
  it.each(READING)(
    '[T05][F03] in its last part, by a sound, with $reading read: that part comes again, and then there is nothing new',
    async ({ words }) => {
      const call = await onBill(s, words);
      call.fakes.register.scan('TEA');
      if (words === null) {
        // While every item is read, what was ended with a "stop" is what was missed.
        await call.pass(1_000);
        await wordsAt(call, 500, 'Stop.');
      }
      await call.silence(20_000);
      call.heard();
      await call.answer(WHAT_DID_I_MISS);
      const told: string[] = [];
      // Every part is heard to its end but the one with the total.
      for (let ms = 0; !told.some((line) => line.includes('total is')); ms += 100) {
        if (ms > 30_000) throw new Error(`No total: ${told.join(' | ')}`);
        if (told.length > 0 && call.player.unheard().length > 0) await call.hearOut();
        else await call.pass(100);
        told.push(...call.heard());
      }
      expect(told.join(' ')).toMatch(/\btea\b/i);
      const last = told.at(-1) ?? '';
      await soundAt(call, 500);
      expect(await restOfCall(call)).toEqual([last]);
      await call.answer(WHAT_DID_I_MISS);
      expect((await restOfCall(call)).join(' ')).toContain('Nothing is new on your bill.');
    },
  );
});

/* ------------------------------------------------------------------------------------------ *
 * "Shall I go on?"
 * ------------------------------------------------------------------------------------------ */

const MADE_UP = ['Plum jam', 'Mint sauce', 'Corn flour', 'Kale chips'] as const;

function paise(amount: number) {
  const made = toPaise(amount);
  if (!made.ok) throw new Error('Not an amount.');
  return made.value;
}

/** Behind the items of the sample stand four that are made up, one of each. */
function withMore({ fakes: { query } }: WholeCall): void {
  const real = query.view.bind(query);
  const atFirst = real();
  const inSample = new Set(atFirst.available ? atFirst.lines.map(({ item }) => item.sku) : []);
  query.view = () => {
    const view = real();
    const [pattern] = view.available ? view.lines : [];
    if (!view.available || pattern === undefined) return view;
    const added = MADE_UP.map((name, at): LineFacts => ({
      ...pattern,
      lineId: LineIdSchema.parse(`line-${String(at)}`),
      item: {
        ...pattern.item,
        sku: SkuSchema.parse(`SKU-${String(at)}`),
        name,
        spokenName: name.toLowerCase(),
      },
      quantity: 1,
      unitPricePaise: paise((101 + at) * 100),
      linePricePaise: paise((101 + at) * 100),
      discountPaise: paise(0),
      hasOffer: false,
    }));
    const sum = added.reduce((all, { linePricePaise }) => all + (linePricePaise ?? 0), 0);
    return {
      ...view,
      // As on the register: what is scanned for the first time comes last.
      lines: [
        ...view.lines.filter(({ item }) => inSample.has(item.sku)),
        ...added,
        ...view.lines.filter(({ item }) => !inSample.has(item.sku)),
      ],
      totalPaise: paise((view.totalPaise ?? 0) + sum),
      catalog: [...view.catalog, ...added.map(({ item }) => item)],
    };
  };
}

describe.each(titled(STAFFED))('[T05][F03] %s: eight items at the start', (_title, { tracker }) => {
  /** Six of the eight were read, and "Shall I go on?" was heard to its end. */
  async function asksToGoOn(): Promise<WholeCall> {
    const call = new WholeCall(tracker, 'staffed');
    call.session.start();
    await call.pass(0);
    withMore(call);
    await call.press('2');
    for (let ms = 0; call.lines().at(-1)?.includes(SHALL_I_GO_ON) !== true; ms += 100) {
      if (ms > 90_000) throw new Error('The call does not ask whether to go on.');
      if (call.player.unheard().length > 0) await call.hearOut();
      else await call.pass(100);
    }
    await call.hearOut();
    return call;
  }
  const ALL = ['instant coffee', 'rice', 'bread', 'tea', ...MADE_UP];
  /** How many of these lines tell something of the item. An offer that is still open tells none. */
  const tellings = (lines: readonly string[], item: string): string[] =>
    lines.filter((line) =>
      line
        .split(/(?<=[.?!])\s+/u)
        .some(
          (part) =>
            part.toLowerCase().includes(item.toLowerCase()) && !part.includes('an offer of'),
        ),
    );

  it.each([
    {
      what: 'the first item changes',
      happen: ({ fakes }: WholeCall) => fakes.register.setQuantity('COF-I', 3),
      item: 'instant coffee',
      as: /three packets/i,
      before: 1,
    },
    {
      what: 'an item that was read leaves the bill',
      happen: ({ fakes }: WholeCall) => fakes.register.setQuantity('RIC', 0),
      item: 'rice',
      as: /rice (?:was taken off|is no longer on)/i,
      before: 1,
    },
    {
      what: 'one more item is scanned',
      happen: ({ fakes }: WholeCall) => fakes.register.scan('COF-F'),
      item: 'filter coffee',
      as: /filter coffee.*rupees/i,
      before: 0,
    },
  ])(
    '[T05][F03] $what and the caller says yes: the rest is read, nothing that is unchanged a second time, and the change once',
    async ({ happen, item, as, before }) => {
      const call = await asksToGoOn();
      happen(call);
      await call.answer('Yes.');
      await call.silence(60_000);
      const said = call.lines();
      const all = said.join('\n');
      for (const name of ALL.filter((known) => known !== item)) {
        expect(tellings(said, name), `${name} in:\n${all}`).toHaveLength(1);
      }
      const told = tellings(said, item);
      expect(told, all).toHaveLength(before + 1);
      expect(told.at(-1)).toMatch(as);
      expect(totalsAgain(said), all).toEqual([]);
    },
  );
});
