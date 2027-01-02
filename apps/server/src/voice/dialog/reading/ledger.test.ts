import { describe, expect, it } from 'vitest';

import type { BasketFacts, LineFacts, Question } from '../../../services/facade.js';
import { statedByOpen, statedFrom } from '../../session/facts/stated.js';
import {
  SKU,
  change,
  line,
  lineIdOf,
  nineLineView,
  sampleLines,
  sampleView,
  view,
} from '../../templates/query/test-support.js';
import {
  NOTHING_TOLD,
  TELLS_NOTHING,
  doubting,
  itemsOnBill,
  keyOf,
  leftToTell,
  naming,
  offersLeft,
  placeToGoOn,
  tellingBill,
  tellingItems,
  tellingStated,
  tellingTotal,
  totalLeft,
  totalNow,
  wasTold,
  type Told,
} from './ledger.js';

/*
 * What the shopper has been told of the bill, and what is left to tell (docs/FEATURES.md, F03;
 * docs/TEST_PLAN.md, T05): by item and by fact, from the bill as it is, and never from a list of
 * what happened.
 */

const { coffee, rice, bread, tea } = SKU;

/** What is left to tell, as "<sku> <quantity on the bill, or off>, told <quantity, first or part>". */
const left = (bill: BasketFacts, told: Told): string[] =>
  leftToTell(bill, told).map(({ item, told: before, line: now }) => {
    const known = before === null ? 'first' : String(before.quantity);
    return `${item.sku} ${now === null ? 'off' : String(now.quantity)}, told ${known}`;
  });

/** Everything on this bill was told, item by item, and its total. */
const toldAll = (bill: BasketFacts): Told => {
  const items = itemsOnBill(bill).map(({ item }) => item);
  return tellingTotal(
    bill,
    offersLeft(bill, NOTHING_TOLD),
  )(tellingItems(bill, items)(NOTHING_TOLD));
};

const factsOf = (told: Told, sku: string) => {
  const { quantity, linePricePaise, discountPaise } = told.items.get(`${sku}:std`) ?? {
    quantity: undefined,
    linePricePaise: undefined,
    discountPaise: undefined,
  };
  return { quantity, linePricePaise, discountPaise };
};

/** The sample bill with this line in place of the one of its item. */
const sampleWith = (now: LineFacts, parts: Parameters<typeof view>[0] = {}): BasketFacts =>
  view({
    lines: sampleLines().map((each) => (each.item.sku === now.item.sku ? now : each)),
    ...parts,
  });

describe('[F03] what is left to tell of the bill', () => {
  it('[F03] with nothing told, every item on it, in its order, as the first time', () => {
    expect(left(sampleView(), NOTHING_TOLD)).toEqual([
      'COF-I 2, told first',
      'RIC 1, told first',
      'BRD 1, told first',
      'TEA 1, told first',
    ]);
    expect(left(view(), NOTHING_TOLD)).toEqual([]);
  });

  it('[T05] once all of it was told, nothing, however often the same bill comes', () => {
    const told = toldAll(sampleView());
    expect(left(sampleView(), told)).toEqual([]);
    expect(left(sampleView({ revision: 9 }), told)).toEqual([]);
  });

  it('[F03] a changed quantity, price or discount, with what was told before', () => {
    const told = toldAll(sampleView());
    expect(left(sampleWith(line(coffee, { quantity: 3 })), told)).toEqual(['COF-I 3, told 2']);
    expect(leftToTell(sampleWith(line(rice, { discountPaise: 4_000 })), told)).toMatchObject([
      { item: { sku: rice }, told: { quantity: 1, linePricePaise: 40_000, discountPaise: 0 } },
    ]);
  });

  it('[T05] a change that was undone before it was told leaves nothing', () => {
    const told = toldAll(sampleView());
    expect(left(sampleWith(line(coffee, { quantity: 1, version: 2 })), told)).toHaveLength(1);
    expect(left(sampleWith(line(coffee, { quantity: 2, version: 3 })), told)).toEqual([]);
  });

  it('[F03] an item that was told and taken off, after those on the bill', () => {
    const told = toldAll(sampleView());
    const [, , , teaLine = line(tea)] = sampleLines();
    const bill = view({
      lines: [line(coffee, { quantity: 1 }), teaLine],
      removed: [line(rice, { quantity: 0 }), line(bread, { quantity: 0 })],
    });
    expect(left(bill, told)).toEqual(['COF-I 1, told 2', 'RIC off, told 1', 'BRD off, told 1']);
    const after = tellingItems(
      bill,
      leftToTell(bill, told).map(({ item }) => item),
    )(told);
    expect(left(bill, after)).toEqual([]);
  });

  it('[F03] an item that came and went before anything was told of it is not named', () => {
    const bill = view({ lines: [line(rice)], removed: [line(tea, { quantity: 0 })] });
    expect(left(bill, NOTHING_TOLD)).toEqual(['RIC 1, told first']);
  });

  it('[T05] an item taken off and scanned again, before that was told, leaves nothing', () => {
    const told = toldAll(sampleView());
    const again = line(bread, { lineId: lineIdOf(bread, 2) });
    const bill = sampleWith(again, { removed: [line(bread, { quantity: 0 })] });
    expect(left(bill, told)).toEqual([]);
  });

  it('[F03] an item that was told to be off the bill and is scanned again', () => {
    const off = view({ removed: [line(bread, { quantity: 0 })] });
    const told = tellingItems(off, [line(bread).item])(toldAll(sampleView()));
    expect(factsOf(told, bread)).toEqual({
      quantity: 0,
      linePricePaise: null,
      discountPaise: null,
    });
    expect(left(view({ lines: [line(bread)] }), told)).toContain('BRD 1, told 0');
  });

  it('[F03] an item on two lines counts once, by its first line', () => {
    const twice = view({
      lines: [line(coffee), line(rice), line(coffee, { lineId: lineIdOf(coffee, 2) })],
    });
    expect(left(twice, NOTHING_TOLD)).toEqual(['COF-I 1, told first', 'RIC 1, told first']);
    expect(left(twice, toldAll(twice))).toEqual([]);
  });
});

describe('[F03] where a yes goes on with the bill', () => {
  it('[F03] the first line of the bill with something left to tell', () => {
    const bill = nineLineView();
    expect(placeToGoOn(bill, NOTHING_TOLD)).toBe(0);
    const six = itemsOnBill(bill).slice(0, 6);
    const told = tellingItems(
      bill,
      six.map(({ item }) => item),
    )(NOTHING_TOLD);
    expect(placeToGoOn(bill, told)).toBe(6);
    expect(placeToGoOn(bill, tellingBill(bill)(told))).toBeNull();
  });

  it('[F03] after the last line for an item that is off the bill, which has no line to go on from', () => {
    const allButCoffee = view({
      lines: [line(rice), line(bread), line(tea)],
      removed: [line(coffee, { quantity: 0 })],
    });
    const told = tellingItems(sampleView(), [line(coffee).item])(NOTHING_TOLD);
    const rest = tellingItems(allButCoffee, [line(rice).item, line(bread).item, line(tea).item]);
    expect(left(allButCoffee, rest(told))).toEqual(['COF-I off, told 2']);
    // There is something to go on with, so it is a place: that the item was taken off, and the total.
    expect(placeToGoOn(allButCoffee, rest(told))).toBe(3);
    const all = tellingItems(allButCoffee, [line(coffee).item])(rest(told));
    expect(placeToGoOn(allButCoffee, all)).toBeNull();
  });
});

describe('[F03] facts that cannot be said', () => {
  const INCOMPLETE = { pricesComplete: false, discountsComplete: false } as const;

  it('[F03] are not left to tell, and are once they can be said', () => {
    const told = toldAll(sampleView(INCOMPLETE));
    expect(factsOf(told, coffee)).toEqual({
      quantity: 2,
      linePricePaise: null,
      discountPaise: null,
    });
    expect(left(sampleView(INCOMPLETE), told)).toEqual([]);
    expect(left(sampleView(), told)).toHaveLength(4);
  });

  it('[F03] whose value was told before are not told again', () => {
    const told = toldAll(sampleView());
    expect(left(sampleView(INCOMPLETE), told)).toEqual([]);
    expect(left(sampleView(), told)).toEqual([]);
  });

  it('[F03] a quantity that is no quantity does not keep the reading busy', () => {
    const strange = view({ lines: [{ ...line(rice), quantity: 2.5 }] });
    const told = toldAll(strange);
    expect(left(strange, told)).toEqual([]);
    expect(factsOf(told, rice).quantity).toBeNull();
  });
});

describe('[F03] the total and the offers', () => {
  it('[F03] the total is told as it is, and again only when it is another one', () => {
    const told = toldAll(sampleView());
    expect(told.total).toBe(114_000);
    expect(totalNow(sampleView())).toBe(114_000);
    expect(totalNow(sampleWith(line(coffee)))).toBe(90_000);
    expect(NOTHING_TOLD.total).toBeNull();
  });

  it('[F03] a total that cannot be given is told as that, once', () => {
    const bill = sampleView({ pricesComplete: false });
    expect(totalNow(bill)).toBe('unavailable');
    expect(tellingTotal(bill, [])(NOTHING_TOLD).total).toBe('unavailable');
  });

  it('[F03] an offer that is not on the bill yet is left until it was told', () => {
    const offers = offersLeft(sampleView(), NOTHING_TOLD);
    expect(offers.map(({ item }) => item.sku)).toEqual([rice]);
    const told = tellingTotal(sampleView(), offers)(NOTHING_TOLD);
    expect(offersLeft(sampleView(), told)).toEqual([]);
    // Told once, also when the item is taken off and scanned again.
    const again = sampleWith(line(rice, { lineId: lineIdOf(rice, 2) }));
    expect(offersLeft(again, told)).toEqual([]);
  });

  it('[F03] no offer is left that is on the bill, or while the discounts are incomplete', () => {
    expect(offersLeft(sampleWith(line(rice, { discountPaise: 4_000 })), NOTHING_TOLD)).toEqual([]);
    expect(offersLeft(sampleView({ discountsComplete: false }), NOTHING_TOLD)).toEqual([]);
    expect(offersLeft(sampleView({ store: null }), NOTHING_TOLD)).toEqual([]);
  });
});

describe('[F03] what another line of the call tells, by the facts it states', () => {
  const answer = (bill: BasketFacts, ...states: Question[]): Told =>
    tellingStated(bill, states, false)(NOTHING_TOLD);

  it('[F03] a quantity alone leaves the price to tell', () => {
    const told = answer(sampleView(), { field: 'quantity', lineId: lineIdOf(coffee) });
    expect(factsOf(told, coffee)).toEqual({
      quantity: 2,
      linePricePaise: null,
      discountPaise: null,
    });
    expect(left(sampleView(), told)).toContain('COF-I 2, told 2');
  });

  it('[F03] a line price stands for the price, the quantity and the discount', () => {
    const bill = sampleWith(line(rice, { discountPaise: 4_000 }));
    const told = answer(bill, { field: 'linePrice', lineId: lineIdOf(rice) });
    expect(factsOf(told, rice)).toEqual({
      quantity: 1,
      linePricePaise: 36_000,
      discountPaise: 4_000,
    });
    expect(left(bill, told)).not.toContain('RIC 1, told 1');
  });

  it('[F03] the price of one unit, or a size, tells nothing of the line but that there is one', () => {
    const told = answer(
      sampleView(),
      { field: 'unitPrice', lineId: lineIdOf(coffee) },
      { field: 'size', lineId: lineIdOf(coffee) },
    );
    expect([...told.items.keys()]).toEqual([`${coffee}:std`]);
    expect(wasTold(told, `${coffee}:std`)).toBe(false);
    expect(left(sampleView(), told)).toEqual(left(sampleView(), NOTHING_TOLD));
    // Whoever has heard of the item hears too that it was taken off.
    const without = view({ removed: [line(coffee, { quantity: 0 })] });
    expect(left(without, told)).toEqual(['COF-I off, told null']);
    const whole = answer(sampleView(), { field: 'linePrice', lineId: lineIdOf(coffee) });
    const sizeAfter = [{ field: 'size', lineId: lineIdOf(coffee) }] as const;
    expect(tellingStated(sampleView(), sizeAfter, false)(whole)).toEqual(whole);
    // So does the question of a request, which names the item that it is about.
    expect(naming(line(coffee).item)(whole)).toEqual(whole);
    expect(left(without, naming(line(coffee).item)(NOTHING_TOLD))).toEqual([
      'COF-I off, told null',
    ]);
  });

  describe('[T05] an item that was told to be off the bill, and was scanned again', () => {
    const { item } = line(coffee);
    const without = view({ removed: [line(coffee, { quantity: 0 })] });
    const toldOff = tellingItems(without, [item])(NOTHING_TOLD);
    const about = (field: Question['field']) =>
      tellingStated(sampleView(), [{ field, lineId: lineIdOf(coffee) }], false);

    it.each([
      ['the question of a request', naming(item)],
      ['the price of one', about('unitPrice')],
      ['its discount', about('discount')],
      ['its quantity', about('quantity')],
    ] as const)(
      '[T05] %s names it as one on the bill: it is told as the first time, and that it was taken off again',
      (_, names) => {
        expect(left(without, toldOff)).toEqual([]);
        const told = names(toldOff);
        expect(factsOf(told, coffee).linePricePaise).toBeNull();
        expect(left(sampleView(), told)[0]).toMatch(/^COF-I 2, told (?:first|2)$/u);
        expect(left(without, told)).toHaveLength(1);
      },
    );

    it.each(['discount', 'repeats'] as const)(
      '[T05] an answer about all items (%s) that does not name it says nothing of it',
      (field) => {
        const single = sampleWith(line(coffee));
        const told = tellingStated(single, [{ field }], false)(toldOff);
        expect(factsOf(told, coffee)).toEqual(factsOf(toldOff, coffee));
        expect(left(single, told)).toContain('COF-I 1, told 0');
        expect(left(without, told)).not.toContain('COF-I off, told 0');
      },
    );
  });

  it('[F03] a fact that the words only rest on was not told', () => {
    const told = answer(
      sampleView(),
      { field: 'linePrice', lineId: lineIdOf(coffee), unnamed: true },
      { field: 'total', unnamed: true },
    );
    expect(told).toEqual(NOTHING_TOLD);
  });

  it('[F03] the total', () => {
    expect(answer(sampleView(), { field: 'total' }).total).toBe(114_000);
  });

  it('[F03] the whole bill read out leaves nothing but the offer', () => {
    for (const bill of [sampleView(), nineLineView()]) {
      const states = statedByOpen(bill, { ask: 'line', of: 'all', items: [], number: 0 }, 0);
      const first = tellingStated(bill, states, false)(NOTHING_TOLD);
      const rest = statedByOpen(bill, { ask: 'line', of: 'all', items: [], number: 0 }, 6);
      const told = tellingStated(bill, rest, false)(first);
      expect(left(bill, told)).toEqual([]);
      expect(told.total).toBe(bill.totalPaise);
    }
  });

  it('[F03] an item that is off the bill, whatever was asked of it', () => {
    const bill = view({ lines: [line(rice)], removed: [line(coffee, { quantity: 0 })] });
    const states = statedFrom(bill, { field: 'linePrice', lineId: lineIdOf(coffee) });
    const told = tellingStated(bill, states, false)(toldAll(sampleView()));
    expect(factsOf(told, coffee).quantity).toBe(0);
    expect(left(bill, told)).not.toContain('COF-I off, told 2');
  });

  it('[F03] an item that has another line by now is told by that line', () => {
    const again = line(coffee, { lineId: lineIdOf(coffee, 2) });
    const bill = view({ lines: [again], removed: [line(coffee, { quantity: 0 })] });
    const told = answer(bill, { field: 'linePrice', lineId: lineIdOf(coffee) });
    expect(factsOf(told, coffee).quantity).toBe(1);
  });

  it('[F03] a line that the bill does not hold tells nothing', () => {
    expect(answer(view(), { field: 'linePrice', lineId: lineIdOf(coffee) })).toEqual(NOTHING_TOLD);
  });

  it('[F03] the discounts: those named, no discount for the items told before, and the offers', () => {
    const bill = nineLineView();
    const before = tellingItems(bill, [line(coffee).item])(NOTHING_TOLD);
    const told = tellingStated(bill, [{ field: 'discount' }], false)(before);
    expect(factsOf(told, coffee).discountPaise).toBe(0);
    expect(offersLeft(bill, told)).toEqual([]);
    // Nothing else of an item with an offer was said.
    expect(factsOf(told, rice)).toEqual({ quantity: null, linePricePaise: null, discountPaise: 0 });
    expect(told.items.has('TEA:std')).toBe(false);
  });

  it('[F03] the discount of one line, and that it has an offer', () => {
    const told = answer(sampleView(), { field: 'discount', lineId: lineIdOf(rice) });
    expect(factsOf(told, rice)).toEqual({ quantity: null, linePricePaise: null, discountPaise: 0 });
    expect(offersLeft(sampleView(), told)).toEqual([]);
  });

  it('[F03] what is on the bill more than once', () => {
    const told = answer(sampleView(), { field: 'repeats' });
    expect([...told.items.keys()]).toEqual([`${coffee}:std`]);
    expect(factsOf(told, coffee).quantity).toBe(2);
  });

  it('[F03] that nothing is on it more than once, for the items told before', () => {
    const told = toldAll(sampleView());
    const single = sampleWith(line(coffee));
    const after = tellingStated(single, [{ field: 'repeats' }], false)(told);
    expect(factsOf(after, coffee)).toEqual({
      quantity: 1,
      linePricePaise: 48_000,
      discountPaise: 0,
    });
    const none = tellingStated(view(), [{ field: 'repeats' }], false)(told);
    expect([...none.items.values()].map(({ quantity }) => quantity)).toEqual([0, 0, 0, 0]);
  });

  it('[F03] the latest changes, by what each of them changed', () => {
    const before = line(coffee, { quantity: 2 });
    const now = line(coffee, { quantity: 1, version: 2 });
    const discounted = line(rice, { discountPaise: 4_000, version: 2 });
    const bill = view({
      lines: [now, discounted],
      changes: [change(before, now), change(line(rice), discounted, 3, 'riceOffer')],
    });
    const told = answer(bill, { field: 'changes' });
    expect(factsOf(told, coffee)).toEqual({
      quantity: 1,
      linePricePaise: null,
      discountPaise: null,
    });
    expect(factsOf(told, rice)).toEqual({
      quantity: null,
      linePricePaise: null,
      discountPaise: 4_000,
    });
  });
});

describe('[T05] a line that tells a register write tells it whole', () => {
  it('[T05] the price follows from the count, for someone who knew the price before', () => {
    const now = sampleWith(line(coffee, { quantity: 1, version: 2 }));
    const states: Question[] = [{ field: 'quantity', lineId: lineIdOf(coffee) }];
    const outcome = tellingStated(now, states, true)(toldAll(sampleView()));
    expect(factsOf(outcome, coffee)).toEqual({
      quantity: 1,
      linePricePaise: 24_000,
      discountPaise: 0,
    });
    expect(left(now, outcome)).toEqual([]);
    // The total counts only where it is stated.
    expect(outcome.total).toBe(114_000);
    // An answer with the same words leaves the new price to tell.
    const asAnswer = tellingStated(now, states, false)(toldAll(sampleView()));
    expect(left(now, asAnswer)).toEqual(['COF-I 1, told 1']);
  });

  it('[T05] a fact of the item that was never told is left to tell', () => {
    const now = sampleWith(line(coffee, { quantity: 1, version: 2 }));
    const states: Question[] = [{ field: 'quantity', lineId: lineIdOf(coffee) }];
    const told = tellingStated(now, states, true)(NOTHING_TOLD);
    expect(factsOf(told, coffee).linePricePaise).toBeNull();
    expect(left(now, told)).toContain('COF-I 1, told 1');
  });

  it('[T05] with the prices incomplete, the count of an item that came with the write leaves nothing but a discount that is there', () => {
    const states: Question[] = [{ field: 'quantity', lineId: lineIdOf(coffee) }];
    const now = sampleView({ pricesComplete: false });
    const told = tellingStated(now, states, true)(NOTHING_TOLD);
    expect(factsOf(told, coffee)).toEqual({ quantity: 2, linePricePaise: null, discountPaise: 0 });
    expect(left(now, told)).not.toContain('COF-I 2, told 2');
    // Once the price can be said it is left to tell, and an answer tells no more than its words.
    expect(left(sampleView(), told)).toContain('COF-I 2, told 2');
    expect(left(now, tellingStated(now, states, false)(NOTHING_TOLD))).toContain('COF-I 2, told 2');
    const reduced = sampleWith(line(coffee, { discountPaise: 4_000 }), { pricesComplete: false });
    const counted = tellingStated(reduced, states, true)(NOTHING_TOLD);
    expect(factsOf(counted, coffee).discountPaise).toBeNull();
    expect(left(reduced, counted)).toContain('COF-I 1, told 1');
  });

  it('[T05] a discount that another write put on the line is left to tell, with the price', () => {
    // The cashier takes the offer up and declines the other request: the outcome names the count.
    const now = sampleWith(line(rice, { discountPaise: 4_000, version: 2 }));
    const quantity: Question[] = [{ field: 'quantity', lineId: lineIdOf(rice) }];
    const declined = tellingStated(now, quantity, true)(toldAll(sampleView()));
    expect(factsOf(declined, rice)).toEqual({
      quantity: 1,
      linePricePaise: 40_000,
      discountPaise: 0,
    });
    expect(left(now, declined)).toEqual(['RIC 1, told 1']);
  });

  it('[T05] a count that another write changed is left to tell after the outcome of a discount', () => {
    const now = sampleWith(line(rice, { quantity: 2, discountPaise: 4_000, version: 3 }));
    const discount: Question[] = [{ field: 'discount', lineId: lineIdOf(rice) }];
    const reviewed = tellingStated(now, discount, true)(toldAll(sampleView()));
    expect(factsOf(reviewed, rice)).toEqual({
      quantity: 1,
      linePricePaise: 40_000,
      discountPaise: 4_000,
    });
    expect(left(now, reviewed)).toEqual(['RIC 2, told 1']);
    // With the same count nothing is left.
    const same = sampleWith(line(rice, { discountPaise: 4_000, version: 2 }));
    expect(left(same, tellingStated(same, discount, true)(toldAll(sampleView())))).toEqual([]);
  });
});

describe('[T05] a line that was cut off, of which nobody knows how much was heard', () => {
  const removed = { removed: [line(bread, { quantity: 0 })] };
  /** The sample bill after the bread was taken off it. */
  const without = view({
    lines: sampleLines().filter(({ item }) => item.sku !== bread),
    ...removed,
  });
  /** The same after the bread was scanned again. */
  const scannedAgain = sampleWith(line(bread, { lineId: lineIdOf(bread, 2) }), removed);
  const offTold = tellingItems(without, [line(bread).item]);

  it('[T05] it has told nothing, and what it held is left to tell', () => {
    const told = doubting(offTold)(toldAll(sampleView()));
    expect(factsOf(told, bread)).toEqual(factsOf(toldAll(sampleView()), bread));
    expect(left(without, told)).toEqual(['BRD off, told 1']);
  });

  it('[T05] an item that is back as it was told before the line is told all the same, once', () => {
    const told = doubting(offTold)(toldAll(sampleView()));
    expect(left(scannedAgain, told)).toEqual(['BRD 1, told 1']);
    const after = tellingItems(scannedAgain, [line(bread).item])(told);
    expect(left(scannedAgain, after)).toEqual([]);
  });

  it('[T05] an item that only such a line named is told to be off once it is, and not before', () => {
    const told = doubting(tellingItems(sampleView(), [line(bread).item]))(NOTHING_TOLD);
    expect(wasTold(told, `${bread}:std`)).toBe(false);
    expect(left(sampleView(), told)).toEqual(left(sampleView(), NOTHING_TOLD));
    expect(left(view(removed), told)).toEqual(['BRD off, told null']);
    expect(left(view(removed), tellingItems(view(removed), [line(bread).item])(told))).toEqual([]);
  });

  it('[T05] only what it gave otherwise is in doubt', () => {
    const told = toldAll(sampleView());
    const same = tellingItems(sampleView(), [line(coffee).item, line(bread).item]);
    expect(doubting(same)(told)).toEqual(told);
    expect(doubting(TELLS_NOTHING)(told)).toEqual(told);
  });

  it('[T05] a later line ends the doubt of what it tells, and of a price that follows from it', () => {
    const more = sampleWith(line(coffee, { quantity: 3, version: 2 }));
    const told = doubting(tellingItems(more, [line(coffee).item]))(toldAll(sampleView()));
    expect(left(sampleView(), told)).toEqual(['COF-I 2, told 2']);
    const quantity: Question[] = [{ field: 'quantity', lineId: lineIdOf(coffee) }];
    // An answer leaves the price in doubt. The outcome of a request does not.
    expect(left(sampleView(), tellingStated(sampleView(), quantity, false)(told))).toEqual([
      'COF-I 2, told 2',
    ]);
    expect(left(sampleView(), tellingStated(sampleView(), quantity, true)(told))).toEqual([]);
  });

  it('[T05] a doubt stays through another line that is cut off, and is gone with the whole bill', () => {
    const once = doubting(offTold)(toldAll(sampleView()));
    const again = tellingItems(scannedAgain, [line(bread).item]);
    const twice = doubting(again)(once);
    expect(left(scannedAgain, twice)).toEqual(['BRD 1, told 1']);
    // Two lines, both of them cut off, the later one first.
    const both = doubting((so) => doubting(again)(offTold(so)))(toldAll(sampleView()));
    expect(left(scannedAgain, both)).toEqual(['BRD 1, told 1']);
    expect(left(scannedAgain, tellingBill(scannedAgain)(twice))).toEqual([]);
  });

  it('[T05] an item told to be off the bill, and named in such a line since, is told to be off again', () => {
    const off = offTold(toldAll(sampleView()));
    expect(left(without, off)).toEqual([]);
    const told = doubting(naming(line(bread).item))(off);
    expect(left(without, told)).toEqual(['BRD off, told 0']);
    // That nothing at all is on the bill tells it too.
    const nothing = tellingStated(view(removed), [{ field: 'repeats' }], false)(told);
    expect(left(view(removed), nothing)).toEqual([]);
  });

  it('[T05] the total is told again, also when it is back to the one told before', () => {
    const told = toldAll(sampleView());
    expect(totalLeft(sampleView(), told)).toBe(false);
    const cut = doubting(tellingTotal(without, []))(told);
    expect(totalLeft(sampleView(), cut)).toBe(true);
    expect(totalLeft(sampleView(), tellingTotal(sampleView(), [])(cut))).toBe(false);
    expect(totalLeft(sampleView(), doubting(tellingTotal(sampleView(), []))(told))).toBe(false);
  });

  it('[F03] an empty bill has a total to tell to whoever has heard of anything on it', () => {
    expect(totalLeft(view(), NOTHING_TOLD)).toBe(false);
    expect(totalLeft(sampleView(), NOTHING_TOLD)).toBe(true);
    const item = tellingItems(sampleView(), [line(bread).item]);
    expect(totalLeft(view(removed), item(NOTHING_TOLD))).toBe(true);
    expect(totalLeft(view(removed), doubting(item)(NOTHING_TOLD))).toBe(true);
    expect(totalLeft(view(), tellingTotal(view(), [])(NOTHING_TOLD))).toBe(false);
  });
});

describe('[F03] a shopper who wants no more read out', () => {
  it('[F03] the whole bill counts as told, and the total does not', () => {
    const bill = view({ lines: [line(rice), line(tea)], removed: [line(coffee, { quantity: 0 })] });
    const before = tellingItems(sampleView(), [line(coffee).item])(NOTHING_TOLD);
    const told = tellingBill(bill)(before);
    expect(left(bill, told)).toEqual([]);
    expect(told.total).toBeNull();
    expect(factsOf(told, coffee).quantity).toBe(0);
  });
});

describe('[F03] what was told is never changed in place', () => {
  it('[F03] a telling gives another state and leaves the one before it', () => {
    const before = toldAll(sampleView());
    const copy = new Map(before.items);
    tellingItems(view(), [line(coffee).item])(before);
    tellingStated(sampleWith(line(coffee)), [{ field: 'repeats' }], true)(before);
    expect(before.items).toEqual(copy);
    expect(NOTHING_TOLD.items.size).toBe(0);
    expect(keyOf({ sku: line(rice).item.sku, variant: line(rice).item.variant })).toBe('RIC:std');
  });
});
