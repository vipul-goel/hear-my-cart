import { LineIdSchema, VariantSchema, type LineId, type Sku } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  SAMPLE_LINES,
  createFakeFacades,
  type FakeFacades,
  type FakeLineSeed,
} from '../../../../../../tests/support/fake-facade/index.js';
import type { BasketFacts, BasketView, LineFacts, SpokenItem } from '../../../services/facade.js';
import {
  alertsChanged,
  alertsStatus,
  alreadyWatching,
  cannotWatch,
  discountNow,
  lineAnnouncement,
  notWatching,
  offTheBill,
  onRegister,
  repeatsPresent,
  stoppedWatching,
  watching,
  type LineTells,
} from './index.js';

/*
 * The words of the alerts and the watch, over views of the demo basket made by the fake facades.
 */

/** Words that would diagnose a mistake instead of stating what the register shows. */
const DIAGNOSIS =
  /duplicate|mistake|error|wrong|twice|accident|by mistake|overcharg|scanned again/i;

/** A line ID the sample basket does not hold. */
const OTHER_LINE = LineIdSchema.parse('not-a-line-here');

const QUANTITY: LineTells = { quantity: true, discount: false, watchEnded: false };
const DISCOUNT: LineTells = { quantity: false, discount: true, watchEnded: false };
const BOTH: LineTells = { quantity: true, discount: true, watchEnded: false };
const WATCH_ENDED: LineTells = { quantity: true, discount: false, watchEnded: true };

function basket(lines: readonly FakeLineSeed[] = SAMPLE_LINES): FakeFacades {
  return createFakeFacades({ clock: createFakeScheduler(1_000_000), lines });
}

function facts(fakes: FakeFacades): BasketFacts {
  const view = fakes.query.view();
  if (!view.available) throw new Error('expected a view with facts');
  return view;
}

function lineOf(fakes: FakeFacades, sku: Sku): LineFacts {
  const line = fakes.register.line(sku);
  if (line === null) throw new Error('expected that item on the bill');
  return line;
}

function itemOf(fakes: FakeFacades, sku: Sku): SpokenItem {
  const found = facts(fakes).catalog.find((item) => item.sku === sku);
  if (found === undefined) throw new Error('expected that catalog item');
  return found;
}

/** Every sentence these templates can produce over the sample basket, for the checks on all. */
function everyLine(): string[] {
  const fakes = basket();
  const coffee = lineOf(fakes, 'COF-I');
  const rice = fakes.register.setDiscount('RIC', 4000);
  const view = facts(fakes);
  const tea = itemOf(fakes, 'TEA');
  return [
    onRegister(coffee),
    onRegister(lineOf(fakes, 'BRD')),
    offTheBill(coffee.item),
    discountNow(view, rice),
    lineAnnouncement(view, coffee.lineId, BOTH),
    repeatsPresent(view) ?? '',
    alertsChanged(
      { repeats: { on: true, changed: true }, discounts: { on: false, changed: false } },
      repeatsPresent(view),
    ),
    alertsStatus({ repeats: true, discounts: false }),
    watching(tea, coffee.item),
    alreadyWatching(tea),
    cannotWatch(view, coffee.lineId),
    stoppedWatching(tea),
    notWatching(),
  ];
}

describe('what one line shows', () => {
  it('[T05] states the quantity on the register as a fact, in words', () => {
    const fakes = basket();
    expect(onRegister(lineOf(fakes, 'COF-I'))).toBe(
      'Two packets of instant coffee are on the register.',
    );
    expect(onRegister(lineOf(fakes, 'BRD'))).toBe('One loaf of bread is on the register.');
    fakes.register.setQuantity('BRD', 21);
    expect(onRegister(lineOf(fakes, 'BRD'))).toBe(
      'Twenty one loaves of bread are on the register.',
    );
  });

  it('[F03] says a removed line is no longer on the bill', () => {
    const fakes = basket();
    expect(offTheBill(lineOf(fakes, 'COF-I').item)).toBe(
      'Instant coffee is no longer on the bill.',
    );
  });

  it('[F03] says a discount and its amount in words only with complete discount data', () => {
    const fakes = basket();
    const rice = fakes.register.setDiscount('RIC', 4000);
    expect(discountNow(facts(fakes), rice)).toBe('Rice now has a discount of forty rupees.');
    const none = fakes.register.setDiscount('RIC', 0);
    expect(discountNow(facts(fakes), none)).toBe('Rice no longer has a discount.');

    fakes.register.setCompleteness({ prices: true, discounts: false });
    const again = fakes.register.setDiscount('RIC', 4000);
    const incomplete = discountNow(facts(fakes), again);
    expect(incomplete).toBe('The discount on rice changed.');
    expect(incomplete).not.toMatch(/rupee|paise|paisa|no longer/i);
  });
});

describe('one announcement about one line', () => {
  it('[T05] tells what the view shows when it is said, not when it was queued', () => {
    const fakes = basket();
    const coffee = lineOf(fakes, 'COF-I');
    fakes.register.scan('COF-I');
    expect(lineAnnouncement(fakes.query.view(), coffee.lineId, QUANTITY)).toBe(
      'Three packets of instant coffee are on the register.',
    );
  });

  it('[F03] tells the quantity, the discount, or both, as asked', () => {
    const fakes = basket();
    const rice = fakes.register.setDiscount('RIC', 4000);
    const view = fakes.query.view();
    expect(lineAnnouncement(view, rice.lineId, DISCOUNT)).toBe(
      'Rice now has a discount of forty rupees.',
    );
    expect(lineAnnouncement(view, rice.lineId, BOTH)).toBe(
      'One bag of rice is on the register. Rice now has a discount of forty rupees.',
    );
  });

  it('[F03] tells a removed line as off the bill, and that the watch ended when it did', () => {
    const fakes = basket();
    const coffee = lineOf(fakes, 'COF-I');
    fakes.register.setQuantity('COF-I', 0);
    const view = fakes.query.view();
    expect(lineAnnouncement(view, coffee.lineId, DISCOUNT)).toBe(
      'Instant coffee is no longer on the bill.',
    );
    expect(lineAnnouncement(view, coffee.lineId, WATCH_ENDED)).toBe(
      'Instant coffee is no longer on the bill. I have stopped following it.',
    );
  });

  it('[F03] says nothing when the view cannot back the fact', () => {
    const fakes = basket();
    const coffee = lineOf(fakes, 'COF-I');
    const unavailable: BasketView[] = [
      { available: false, reason: 'stale' },
      { available: false, reason: 'gap' },
      { available: false, reason: 'notLinked' },
    ];
    for (const view of unavailable) {
      expect(lineAnnouncement(view, coffee.lineId, BOTH)).toBe('');
    }
    // A line this basket does not hold, such as one of another generation.
    expect(lineAnnouncement(fakes.query.view(), OTHER_LINE, BOTH)).toBe('');
    // Nothing to tell.
    const nothing: LineTells = { quantity: false, discount: false, watchEnded: false };
    expect(lineAnnouncement(fakes.query.view(), coffee.lineId, nothing)).toBe('');
  });
});

describe('a line that was removed and its item scanned again', () => {
  /** The bill after the line of an item was removed and the item scanned again this many times. */
  function scannedAgain(
    sku: Sku,
    scans = 1,
  ): { readonly fakes: FakeFacades; readonly old: LineId } {
    const fakes = basket();
    const old = lineOf(fakes, sku).lineId;
    fakes.register.setQuantity(sku, 0);
    for (let n = 0; n < scans; n += 1) fakes.register.scan(sku);
    expect(lineOf(fakes, sku).lineId, 'the new line').not.toBe(old);
    return { fakes, old };
  }

  /**
   * The same bill in the two ways a view can show a line that is off it: among the removed lines,
   * and among the lines with a quantity of zero.
   */
  function bothWays(view: BasketFacts): readonly BasketFacts[] {
    return [view, { ...view, lines: [...view.removed, ...view.lines], removed: [] }];
  }

  const AGAIN = 'Instant coffee was removed and added again.';
  const ONE = 'One packet of instant coffee is on the register.';
  const TWO = 'Two packets of instant coffee are on the register.';
  const STOPPED = 'I have stopped following it.';
  const DISCOUNT_ENDED: LineTells = { quantity: false, discount: true, watchEnded: true };

  it('[T05] says that it was removed and added again, how many the register shows now, and that following stopped when it did; never that it is off the bill (EC-SPEECH-20)', () => {
    for (const [scans, count] of [
      [1, ONE],
      [2, TWO],
      [3, 'Three packets of instant coffee are on the register.'],
    ] as const) {
      const { fakes, old } = scannedAgain('COF-I', scans);
      for (const view of bothWays(facts(fakes))) {
        expect(lineAnnouncement(view, old, QUANTITY)).toBe(`${AGAIN} ${count}`);
        expect(lineAnnouncement(view, old, WATCH_ENDED)).toBe(`${AGAIN} ${count} ${STOPPED}`);
      }
    }
  });

  it('[F03] with only a discount to tell, says that it was removed and added again and nothing more; the discount of the new line is never told as the discount of the old one', () => {
    const { fakes, old } = scannedAgain('COF-I');
    for (const discountPaise of [0, 4000]) {
      fakes.register.setDiscount('COF-I', discountPaise);
      for (const discounts of [true, false]) {
        fakes.register.setCompleteness({ prices: true, discounts });
        for (const view of bothWays(facts(fakes))) {
          expect(lineAnnouncement(view, old, DISCOUNT)).toBe(AGAIN);
          expect(lineAnnouncement(view, old, BOTH)).toBe(`${AGAIN} ${ONE}`);
          expect(lineAnnouncement(view, old, DISCOUNT_ENDED)).toBe(`${AGAIN} ${STOPPED}`);
        }
      }
    }
  });

  it('[F03] removed and scanned again more than once: how many is that of the line on the bill now', () => {
    const { fakes, old } = scannedAgain('COF-I', 3);
    const second = lineOf(fakes, 'COF-I').lineId;
    fakes.register.setQuantity('COF-I', 0);
    fakes.register.scan('COF-I');
    for (const view of bothWays(facts(fakes))) {
      for (const lineId of [old, second]) {
        expect(lineAnnouncement(view, lineId, WATCH_ENDED)).toBe(`${AGAIN} ${ONE} ${STOPPED}`);
      }
    }
  });

  it('[F03] an announcement about the new line is about that line alone: how many there are, with nothing of the old one', () => {
    const { fakes } = scannedAgain('COF-I', 2);
    const { lineId } = lineOf(fakes, 'COF-I');
    for (const view of bothWays(facts(fakes))) {
      expect(lineAnnouncement(view, lineId, QUANTITY)).toBe(TWO);
    }
  });

  /** Bills that show the line of coffee off them and nothing of that item on them. */
  function coffeeGone(): { readonly bills: readonly BasketFacts[]; readonly old: LineId } {
    const { fakes, old } = scannedAgain('COF-I', 2);
    const again = lineOf(fakes, 'COF-I');
    fakes.register.scan('COF-F');
    const scanned = facts(fakes);
    const variant = VariantSchema.parse('other');
    const otherVariant = { ...again, item: { ...again.item, variant } };
    fakes.register.setQuantity('COF-I', 0);
    return {
      old,
      bills: [
        // Scanned again and removed again, with another item, filter coffee, on the bill.
        ...bothWays(facts(fakes)),
        // The same item on the bill in another variant only.
        ...bothWays({
          ...scanned,
          lines: scanned.lines.map((line) => (line.lineId === again.lineId ? otherVariant : line)),
        }),
      ],
    };
  }

  it('[F03] with the new line removed too, or only another item or another variant on the bill, it is still said to be off the bill', () => {
    const { bills, old } = coffeeGone();
    const gone = 'Instant coffee is no longer on the bill.';
    for (const view of bills) {
      for (const tells of [QUANTITY, DISCOUNT, BOTH]) {
        expect(lineAnnouncement(view, old, tells)).toBe(gone);
      }
      expect(lineAnnouncement(view, old, WATCH_ENDED)).toBe(`${gone} ${STOPPED}`);
    }
  });

  it('[F03] asked to follow the old line, says only that the item was removed and added again', () => {
    for (const scans of [1, 2]) {
      const { fakes, old } = scannedAgain('COF-I', scans);
      for (const view of bothWays(facts(fakes))) expect(cannotWatch(view, old)).toBe(AGAIN);
    }
  });

  it('[F03] asked to follow the old line with the new one removed too, or only another item or another variant on the bill, says that it is off the bill and cannot be followed', () => {
    const { bills, old } = coffeeGone();
    for (const view of bills.filter(({ removed }) => removed.length > 0)) {
      expect(cannotWatch(view, old)).toBe(
        'Instant coffee is no longer on the bill, so I cannot follow it.',
      );
    }
  });

  it('[T05] the words are neutral, say counts in words, and are at most three short sentences', () => {
    const { fakes, old } = scannedAgain('COF-I', 2);
    const view = facts(fakes);
    for (const words of [
      ...[QUANTITY, DISCOUNT, BOTH, WATCH_ENDED].map((tells) => lineAnnouncement(view, old, tells)),
      cannotWatch(view, old),
    ]) {
      expect(words).not.toMatch(DIAGNOSIS);
      expect(words).not.toMatch(/\d/);
      expect(words.split(/(?<=\.)\s+/u).length).toBeLessThanOrEqual(3);
    }
  });
});

describe('alert settings', () => {
  it('[F03] mentions the quantities of two or more already present, in register order', () => {
    const fakes = basket();
    expect(repeatsPresent(fakes.query.view())).toBe(
      'Two packets of instant coffee are on the register.',
    );
    fakes.register.setQuantity('TEA', 3);
    expect(repeatsPresent(fakes.query.view())).toBe(
      'Two packets of instant coffee and three boxes of tea are on the register.',
    );
    fakes.register.setQuantity('BRD', 2);
    expect(repeatsPresent(fakes.query.view())).toBe(
      'Two packets of instant coffee, two loaves of bread and three boxes of tea are on the register.',
    );
  });

  it('[F03] mentions nothing when no line has two or more, or the view cannot say', () => {
    expect(repeatsPresent(basket([{ sku: 'BRD', quantity: 1 }]).query.view())).toBeNull();
    expect(repeatsPresent(basket([]).query.view())).toBeNull();
    expect(repeatsPresent({ available: false, reason: 'stale' })).toBeNull();
    const removed = basket();
    removed.register.setQuantity('COF-I', 0);
    expect(repeatsPresent(removed.query.view())).toBeNull();
  });

  it('[F03] says what a request to set alerts did', () => {
    const on = { on: true, changed: true };
    const off = { on: false, changed: true };
    const stillOn = { on: true, changed: false };
    const stillOff = { on: false, changed: false };
    expect(alertsChanged({ repeats: on }, null)).toBe('Repeat alerts are on.');
    expect(alertsChanged({ repeats: stillOn }, null)).toBe('Repeat alerts are already on.');
    expect(alertsChanged({ discounts: off }, null)).toBe('Discount alerts are off.');
    expect(alertsChanged({ discounts: stillOff }, null)).toBe('Discount alerts are already off.');
    expect(alertsChanged({ repeats: on, discounts: on }, null)).toBe(
      'Repeat and discount alerts are on.',
    );
    expect(alertsChanged({ repeats: off, discounts: stillOn }, null)).toBe(
      'Repeat alerts are off. Discount alerts are already on.',
    );
    expect(
      alertsChanged({ repeats: on }, 'Two packets of instant coffee are on the register.'),
    ).toBe('Repeat alerts are on. Two packets of instant coffee are on the register.');
  });

  it('[F03] says which alerts are on and how to change them', () => {
    expect(alertsStatus({ repeats: false, discounts: false })).toBe(
      'Repeat and discount alerts are off. To change them, say, for example, turn on repeat alerts.',
    );
    expect(alertsStatus({ repeats: true, discounts: false })).toBe(
      'Repeat alerts are on, and discount alerts are off. To change them, say, for example, turn on discount alerts.',
    );
    expect(alertsStatus({ repeats: false, discounts: true })).toBe(
      'Repeat alerts are off, and discount alerts are on. To change them, say, for example, turn on repeat alerts.',
    );
    expect(alertsStatus({ repeats: true, discounts: true })).toBe(
      'Repeat and discount alerts are on. To change them, say, for example, turn off repeat alerts.',
    );
  });
});

describe('the watch', () => {
  it('[F03] says which item is followed, and which one it replaced', () => {
    const fakes = basket();
    const coffee = itemOf(fakes, 'COF-I');
    const tea = itemOf(fakes, 'TEA');
    expect(watching(coffee, null)).toBe(
      'I am now following instant coffee. I will tell you when it changes.',
    );
    expect(watching(tea, coffee)).toBe(
      'I am now following tea instead of instant coffee. I will tell you when it changes.',
    );
    expect(alreadyWatching(tea)).toBe('I am already following tea.');
    expect(stoppedWatching(coffee)).toBe('I have stopped following instant coffee.');
    expect(notWatching()).toBe('I am not following any item.');
  });

  it('[F03] says why an item cannot be followed', () => {
    const fakes = basket();
    const coffee = lineOf(fakes, 'COF-I');
    expect(cannotWatch({ available: false, reason: 'gap' }, coffee.lineId)).toBe(
      'Current bill details are unavailable right now, so I cannot follow an item.',
    );
    expect(cannotWatch(fakes.query.view(), OTHER_LINE)).toBe(
      'That item is not on the bill, so I cannot follow it.',
    );
    fakes.register.setQuantity('COF-I', 0);
    expect(cannotWatch(fakes.query.view(), coffee.lineId)).toBe(
      'Instant coffee is no longer on the bill, so I cannot follow it.',
    );
  });
});

describe('every line', () => {
  it('[T05] is neutral: no line diagnoses a duplicate or a mistake', () => {
    for (const line of everyLine()) expect(line).not.toMatch(DIAGNOSIS);
  });

  it('[F03] says counts and amounts in words, never in digits', () => {
    for (const line of everyLine()) expect(line).not.toMatch(/\d/);
  });

  it('[F03] is short: at most three short sentences, when a setting and a mention go together', () => {
    for (const line of everyLine()) {
      expect(line.length).toBeGreaterThan(0);
      expect(line.split(/(?<=\.)\s+/u).length).toBeLessThanOrEqual(3);
    }
  });
});
