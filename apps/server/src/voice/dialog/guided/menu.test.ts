import { VariantSchema } from '@hear-my-cart/contracts';
import type { Proposal } from '@hear-my-cart/domain/requests';
import { describe, expect, it, vi } from 'vitest';

import type { AppLogger } from '../../../logging/index.js';
import type { BasketFacts } from '../../../services/facade.js';
import type { CollectedDigits, FlowSession } from '../../session/types.js';
import type { GuidedAction, GuidedKeyAction, GuidedStep } from '../types.js';
import {
  ACTION_KEYS,
  BILL_UNAVAILABLE,
  ITEM_KEYS,
  MENU_LEFT,
  NO_ITEMS,
  QUANTITY_RANGE,
  createGuidedMenu,
} from './index.js';
import {
  menuHarness,
  stoppedConfirmation,
  type BuildOptions,
  type MenuHarness,
} from './test-support.js';

/*
 * The guided request menu on its own (docs/FEATURES.md, sections 6.2 and 6.4): what it says, the
 * step it hands back for each key action and quantity entry, and what it never does. The sample
 * basket is instant coffee 2, rice 1, bread 1 and tea 1, in that register order.
 */

const CHOOSE: GuidedKeyAction = { kind: 'chooseItem' };
const NEXT: GuidedKeyAction = { kind: 'nextItem' };
const BACK: GuidedKeyAction = { kind: 'back' };
const action = (chosen: GuidedAction): GuidedKeyAction => ({
  kind: 'chooseAction',
  action: chosen,
});
const entry = (digits: string): CollectedDigits => ({ mode: 'quantityDigits', digits });

const ITEMS: GuidedStep = { kind: 'menu', context: 'guidedItems' };
const ACTIONS: GuidedStep = { kind: 'menu', context: 'guidedAction' };
const QUANTITY: GuidedStep = { kind: 'menu', context: 'guidedQuantity' };
const CLOSED: GuidedStep = { kind: 'closed' };

const COFFEE_FIRST = `Keypad menu. Instant coffee, two packets. ${ITEM_KEYS}`;
const COFFEE = `Instant coffee, two packets. ${ITEM_KEYS}`;
const RICE = `Rice, one bag. ${ITEM_KEYS}`;
const BREAD = `Bread, one loaf. ${ITEM_KEYS}`;
const TEA = `Tea, one box. ${ITEM_KEYS}`;
const WRAPPED_TO_COFFEE = `That was the last item. Back to the first item. ${COFFEE}`;
const GONE_TO_COFFEE = `That item is no longer on the bill. Back to the first item. ${COFFEE}`;
const AGAIN_TO_COFFEE = `That item was removed and added again. Back to the first item. ${COFFEE}`;

const prompt = (name: string): string =>
  `Enter the new quantity for ${name}, then press the hash key.`;

function change(h: MenuHarness, sku: 'COF-I' | 'RIC' | 'BRD' | 'TEA', proposal: Proposal) {
  return { kind: 'change', change: { lineId: h.line(sku).lineId, proposal } };
}

function act(h: MenuHarness, ...actions: GuidedKeyAction[]): GuidedStep {
  let step: GuidedStep = CLOSED;
  for (const next of actions) step = h.menu.act(next, h.session);
  return step;
}

/** Opens the menu and stands in the quantity entry of the item `nexts` 2s from the first. */
function toQuantity(h: MenuHarness, nexts = 0): void {
  h.menu.open(h.session);
  for (let n = 0; n < nexts; n += 1) h.menu.act(NEXT, h.session);
  h.menu.act(CHOOSE, h.session);
  expect(h.menu.act(action('quantity'), h.session)).toEqual(QUANTITY);
  h.heard();
}

/** Nothing was made, sent or asked: the only facade method the menu called is the view. */
function expectNothingDone(h: MenuHarness): void {
  expect(h.facades.calls).toEqual([]);
  expect(h.facades.requests.sent()).toEqual([]);
  expect(h.facades.draft.current()).toBeNull();
  expect(h.facadeCalls.filter((call) => call !== 'query.view')).toEqual([]);
  expect(h.modelCalls()).toBe(0);
  expect(h.misuse).toEqual([]);
}

describe('[T12] guided menu: opening', () => {
  it('[T12] # opens the menu at the first item on the bill, says its count in words and the keys, and stands in the item list (EC-PAUSE-21)', () => {
    const h = menuHarness();
    expect(h.menu.open(h.session)).toEqual(ITEMS);
    expect(h.said.map((said) => said.priority)).toEqual(['answer']);
    expect(h.heard()).toEqual([COFFEE_FIRST]);
    expectNothingDone(h);
  });

  it('[T12] a line removed from the bill is never offered (EC-DATA-29)', () => {
    const h = menuHarness();
    h.facades.register.setQuantity('BRD', 0);
    h.menu.open(h.session);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([COFFEE_FIRST, RICE, TEA, WRAPPED_TO_COFFEE]);
  });

  it.each([['stale'], ['gap']] as const)(
    '[T12] a bill that cannot be read (%s): the menu says so and closes',
    (reason) => {
      const h = menuHarness();
      h.facades.register.setAvailability(reason);
      expect(h.menu.open(h.session)).toEqual(CLOSED);
      expect(h.heard()).toEqual([BILL_UNAVAILABLE]);
      expect(act(h, CHOOSE)).toEqual(CLOSED);
      expect(h.heard()).toEqual([]);
      expectNothingDone(h);
    },
  );

  it('[T12] a call with no basket: the menu says the bill cannot be read and closes', () => {
    const h = menuHarness({ start: 'unpaired' });
    expect(h.menu.open(h.session)).toEqual(CLOSED);
    expect(h.heard()).toEqual([BILL_UNAVAILABLE]);
    expectNothingDone(h);
  });

  it('[T12] a view that fails: the menu says the bill cannot be read and closes, without throwing', () => {
    const h = menuHarness({ viewFails: () => true });
    expect(h.menu.open(h.session)).toEqual(CLOSED);
    expect(h.heard()).toEqual([BILL_UNAVAILABLE]);
  });

  it('[T12] no items on the bill: the menu says so and closes', () => {
    const h = menuHarness({ lines: [] });
    expect(h.menu.open(h.session)).toEqual(CLOSED);
    expect(h.heard()).toEqual([NO_ITEMS]);
    expectNothingDone(h);
  });

  it('[T12] every line removed: the menu says there are no items and closes', () => {
    const h = menuHarness();
    for (const sku of ['COF-I', 'RIC', 'BRD', 'TEA'] as const)
      h.facades.register.setQuantity(sku, 0);
    expect(h.menu.open(h.session)).toEqual(CLOSED);
    expect(h.heard()).toEqual([NO_ITEMS]);
  });

  it('[T12] the count is the one on the bill when the line is said, not when the key was pressed', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    h.facades.register.setQuantity('COF-I', 3);
    expect(h.heard()).toEqual([`Keypad menu. Instant coffee, three packets. ${ITEM_KEYS}`]);
  });

  it('[T12] a line that left the bill before its words were said is named without a count: no count is guessed', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    h.facades.register.setQuantity('COF-I', 0);
    expect(h.heard()).toEqual([`Keypad menu. Instant coffee. ${ITEM_KEYS}`]);
  });
});

describe('[T12] guided menu: paging the item list', () => {
  it('[T12] 2 moves to the next item in register order and says its count and the keys', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([COFFEE_FIRST, RICE, BREAD, TEA]);
    expectNothingDone(h);
  });

  it('[T12] 2 at the last item returns to the first item and says so (EC-PAUSE-24)', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT, NEXT, NEXT);
    h.heard();
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([WRAPPED_TO_COFFEE]);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([RICE]);
  });

  it('[T12] with one item on the bill, 2 offers it again and says it was the last', () => {
    const h = menuHarness({ lines: [{ sku: 'TEA', quantity: 1 }] });
    h.menu.open(h.session);
    h.heard();
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([`That was the last item. Back to the first item. ${TEA}`]);
  });

  it('[T12] 0 in the item list leaves the menu, which then does nothing (EC-PAUSE-20)', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT);
    h.heard();
    expect(act(h, BACK)).toEqual(CLOSED);
    expect(h.heard()).toEqual([MENU_LEFT]);
    expect(act(h, NEXT)).toEqual(CLOSED);
    expect(act(h, CHOOSE)).toEqual(CLOSED);
    expect(h.menu.quantity(entry('1'), h.session)).toEqual(CLOSED);
    expect(h.heard()).toEqual([]);
    expectNothingDone(h);
  });

  it('[T12] the list follows the bill at each key: an item scanned while the menu is open is offered in its place', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT, NEXT, NEXT);
    h.facades.register.scan('COF-F');
    h.heard();
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([`Filter coffee, one packet. ${ITEM_KEYS}`]);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([WRAPPED_TO_COFFEE]);
  });
});

describe('[T12] guided menu: choosing an item and what to ask', () => {
  it('[T12] 1 chooses the item offered, names it and says the action keys', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT);
    h.heard();
    expect(act(h, CHOOSE)).toEqual(ACTIONS);
    expect(h.heard()).toEqual([`You chose rice. ${ACTION_KEYS}`]);
    expectNothingDone(h);
  });

  it('[T12] 0 in the action menu goes back to the item list at the same item', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT, CHOOSE);
    h.heard();
    expect(act(h, BACK)).toEqual(ITEMS);
    expect(h.heard()).toEqual([RICE]);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([BREAD]);
  });

  it('[T12] EC-PAUSE-13: bread, then 2 for remove, hands back a removal of the bread line for the readback, saying nothing', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT, NEXT, CHOOSE);
    h.heard();
    expect(act(h, action('remove'))).toEqual(change(h, 'BRD', { kind: 'remove' }));
    expect(h.heard()).toEqual([]);
    expectNothingDone(h);
  });

  it.each([['priceReview'], ['discountReview']] as const)(
    '[T12] EC-PAUSE-19: rice, then the key for %s, hands back that review of the rice line',
    (kind) => {
      const h = menuHarness();
      h.menu.open(h.session);
      act(h, NEXT, CHOOSE);
      h.heard();
      expect(act(h, action(kind))).toEqual(change(h, 'RIC', { kind }));
      expect(h.heard()).toEqual([]);
      expectNothingDone(h);
    },
  );

  it('[T12] 1 for quantity asks for the new quantity followed by the hash key, and stands in the quantity entry', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, CHOOSE);
    h.heard();
    expect(act(h, action('quantity'))).toEqual(QUANTITY);
    expect(h.heard()).toEqual([prompt('instant coffee')]);
  });

  it('[T12] once a change is handed back the menu is closed: it does nothing more until # opens it again', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, CHOOSE, action('remove'));
    h.heard();
    expect(act(h, NEXT)).toEqual(CLOSED);
    expect(act(h, BACK)).toEqual(CLOSED);
    expect(h.menu.quantity(entry('1'), h.session)).toEqual(CLOSED);
    expect(h.heard()).toEqual([]);
    expect(h.menu.open(h.session)).toEqual(ITEMS);
    expect(h.heard()).toEqual([COFFEE_FIRST]);
  });
});

describe('[T12] guided menu: the quantity entry', () => {
  it('[T12] EC-PAUSE-14: 0# hands back a removal', () => {
    const h = menuHarness();
    toQuantity(h, 2);
    expect(h.menu.quantity(entry('0'), h.session)).toEqual(change(h, 'BRD', { kind: 'remove' }));
    expect(h.heard()).toEqual([]);
    expectNothingDone(h);
  });

  it('[T12] EC-PAUSE-18: 35# is the quantity thirty-five', () => {
    const h = menuHarness();
    toQuantity(h);
    expect(h.menu.quantity(entry('35'), h.session)).toEqual(
      change(h, 'COF-I', { kind: 'setQuantity', quantity: 35 }),
    );
    expectNothingDone(h);
  });

  it.each([
    ['1', 1],
    ['9', 9],
    ['10', 10],
    ['99', 99],
    ['07', 7],
  ])('[T12] %s# is the quantity %i', (digits, quantity) => {
    const h = menuHarness();
    toQuantity(h, 1);
    expect(h.menu.quantity(entry(digits), h.session)).toEqual(
      change(h, 'RIC', { kind: 'setQuantity', quantity }),
    );
  });

  it('[T12] EC-PAUSE-15: the current quantity is handed on like any other, for the readback to refuse as no change', () => {
    const h = menuHarness();
    toQuantity(h);
    expect(h.menu.quantity(entry('2'), h.session)).toEqual(
      change(h, 'COF-I', { kind: 'setQuantity', quantity: 2 }),
    );
    expectNothingDone(h);
  });

  it('[T12] EC-PAUSE-17: # alone says the prompt again and stays in the quantity entry', () => {
    const h = menuHarness();
    toQuantity(h);
    expect(h.menu.quantity(entry(''), h.session)).toEqual(QUANTITY);
    expect(h.heard()).toEqual([prompt('instant coffee')]);
    expect(h.menu.quantity(entry(''), h.session)).toEqual(QUANTITY);
    expect(h.heard()).toEqual([prompt('instant coffee')]);
    expect(h.menu.quantity(entry('1'), h.session)).toEqual(
      change(h, 'COF-I', { kind: 'setQuantity', quantity: 1 }),
    );
  });

  it('[T12] EC-PAUSE-16: a value above 99, or more than two digits, says the range and the prompt again and stays', () => {
    const h = menuHarness();
    toQuantity(h, 3);
    // Built at run time: the longest entry the quantity entry keeps.
    const longest = '9'.repeat(32);
    for (const digits of ['100', '999', '007', '000', longest]) {
      expect(h.menu.quantity(entry(digits), h.session)).toEqual(QUANTITY);
      expect(h.heard()).toEqual([`${QUANTITY_RANGE} ${prompt('tea')}`]);
    }
    expect(h.menu.quantity(entry('3'), h.session)).toEqual(
      change(h, 'TEA', { kind: 'setQuantity', quantity: 3 }),
    );
    expectNothingDone(h);
  });

  it('[T12] an entry holding anything but digits is not a quantity: the range and the prompt again', () => {
    const h = menuHarness();
    toQuantity(h);
    for (const digits of ['1*', '#', ' 1', '1.5', '-1', 'x']) {
      expect(h.menu.quantity(entry(digits), h.session)).toEqual(QUANTITY);
      expect(h.heard()).toEqual([`${QUANTITY_RANGE} ${prompt('instant coffee')}`]);
    }
  });

  it('[T12] a completed entry of another kind, or a malformed one, changes nothing and says nothing', () => {
    const h = menuHarness();
    toQuantity(h);
    const notQuantities = [
      { mode: 'codeDigits', digits: '12' },
      null,
      'twelve',
      {},
    ] as unknown as CollectedDigits[];
    for (const other of notQuantities) {
      expect(h.menu.quantity(other, h.session)).toEqual(QUANTITY);
    }
    expect(h.heard()).toEqual([]);
    const malformed = { mode: 'quantityDigits', digits: 12 } as unknown as CollectedDigits;
    expect(h.menu.quantity(malformed, h.session)).toEqual(QUANTITY);
    expect(h.heard()).toEqual([`${QUANTITY_RANGE} ${prompt('instant coffee')}`]);
  });

  it('[T12] a quantity outside the quantity entry does nothing and says nothing', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    h.heard();
    expect(h.menu.quantity(entry('1'), h.session)).toEqual(ITEMS);
    act(h, CHOOSE);
    h.heard();
    expect(h.menu.quantity(entry('1'), h.session)).toEqual(ACTIONS);
    expect(h.heard()).toEqual([]);
    expectNothingDone(h);
  });
});

describe('[T12] guided menu: the bill changes under the menu', () => {
  it('[T12] the item chosen left the bill: no change is handed back; the menu says so and starts again from the first item', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT, CHOOSE);
    h.facades.register.setQuantity('RIC', 0);
    h.heard();
    expect(act(h, action('remove'))).toEqual(ITEMS);
    expect(h.heard()).toEqual([GONE_TO_COFFEE]);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([BREAD]);
    expectNothingDone(h);
  });

  it('[T12] the item left the bill during the quantity entry: the entry is not handed on', () => {
    const h = menuHarness();
    toQuantity(h, 1);
    h.facades.register.setQuantity('RIC', 0);
    expect(h.menu.quantity(entry('3'), h.session)).toEqual(ITEMS);
    expect(h.heard()).toEqual([GONE_TO_COFFEE]);
    expectNothingDone(h);
  });

  it('[T12] the item offered left the bill: 1 and 2 start the list again from the first item', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT, NEXT);
    h.facades.register.setQuantity('BRD', 0);
    h.heard();
    expect(act(h, CHOOSE)).toEqual(ITEMS);
    expect(h.heard()).toEqual([GONE_TO_COFFEE]);
    act(h, NEXT);
    h.facades.register.setQuantity('RIC', 0);
    h.heard();
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([GONE_TO_COFFEE]);
  });

  it('[T12] a line removed and scanned again is a new line: the menu never acts on the old one', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, CHOOSE);
    const old = h.line('COF-I').lineId;
    h.facades.register.setQuantity('COF-I', 0);
    h.facades.register.scan('COF-I');
    expect(h.line('COF-I').lineId).not.toBe(old);
    h.heard();
    expect(act(h, action('remove'))).toEqual(ITEMS);
    expect(h.heard()).toEqual([
      `That item was removed and added again. Back to the first item. ${RICE}`,
    ]);
  });

  it('[T12] every item left the bill: the menu says there are no items and closes', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    for (const sku of ['COF-I', 'RIC', 'BRD', 'TEA'] as const)
      h.facades.register.setQuantity(sku, 0);
    h.heard();
    expect(act(h, NEXT)).toEqual(CLOSED);
    expect(h.heard()).toEqual([NO_ITEMS]);
  });

  it.each([['stale'], ['gap']] as const)(
    '[T12] the bill can no longer be read (%s): the menu says so and closes, with nothing handed back',
    (reason) => {
      const h = menuHarness();
      toQuantity(h);
      h.facades.register.setAvailability(reason);
      expect(h.menu.quantity(entry('1'), h.session)).toEqual(CLOSED);
      expect(h.heard()).toEqual([BILL_UNAVAILABLE]);
      expect(act(h, CHOOSE)).toEqual(CLOSED);
      expect(h.heard()).toEqual([]);
      expectNothingDone(h);
    },
  );

  it('[T12] the view fails mid-menu: the menu says the bill cannot be read and closes, without throwing', () => {
    let failing = false;
    const h = menuHarness({ viewFails: () => failing });
    h.menu.open(h.session);
    act(h, CHOOSE);
    h.heard();
    failing = true;
    expect(act(h, action('discountReview'))).toEqual(CLOSED);
    expect(h.heard()).toEqual([BILL_UNAVAILABLE]);
  });
});

describe('[T12] guided menu: the item the menu stands on was removed and scanned again', () => {
  /** Where the menu stands on rice, and a key pressed there. */
  const PLACES: readonly {
    readonly at: string;
    readonly to: (h: MenuHarness) => void;
    readonly key: (h: MenuHarness) => GuidedStep;
  }[] = [
    { at: 'item list: 1', to: (h) => act(h, NEXT), key: (h) => act(h, CHOOSE) },
    { at: 'item list: 2', to: (h) => act(h, NEXT), key: (h) => act(h, NEXT) },
    ...(['quantity', 'remove', 'priceReview', 'discountReview'] as const).map((chosen) => ({
      at: `action menu: the key for ${chosen}`,
      to: (h: MenuHarness) => act(h, NEXT, CHOOSE),
      key: (h: MenuHarness) => act(h, action(chosen)),
    })),
    { at: 'action menu: 0', to: (h) => act(h, NEXT, CHOOSE), key: (h) => act(h, BACK) },
    ...['3', '0', '', '100'].map((digits) => ({
      at: `quantity entry: ${digits}#`,
      to: (h: MenuHarness) => act(h, NEXT, CHOOSE, action('quantity')),
      key: (h: MenuHarness) => h.menu.quantity(entry(digits), h.session),
    })),
  ];
  const [FIRST] = PLACES;
  if (FIRST === undefined) throw new Error('expected a place');

  /** A menu that stands at a place on rice, with every line of it said. */
  function standing({ to }: (typeof PLACES)[number], options: BuildOptions = {}): MenuHarness {
    const h = menuHarness(options);
    h.menu.open(h.session);
    to(h);
    h.heard();
    return h;
  }

  function scanRiceAgain(h: MenuHarness): void {
    const old = h.line('RIC').lineId;
    h.facades.register.setQuantity('RIC', 0);
    h.facades.register.scan('RIC');
    expect(h.line('RIC').lineId, 'the new line').not.toBe(old);
  }

  /** Every later read of the bill gives this bill, made from the one there is. */
  function billReadAs(h: MenuHarness, made: (bill: BasketFacts) => BasketFacts): void {
    const bill = h.facades.query.view();
    if (!bill.available) throw new Error('expected a view with facts');
    vi.spyOn(h.facades.query, 'view').mockReturnValue(made(bill));
  }

  for (const place of PLACES) {
    it(`[T12] ${place.at}: scanned again before the key, or between the key and the line being sent, the menu says that the item was removed and added again and starts again from the first item; neither line of it is acted on`, () => {
      const before = standing(place);
      scanRiceAgain(before);
      expect(place.key(before)).toEqual(ITEMS);
      expect(before.heard()).toEqual([AGAIN_TO_COFFEE]);

      const between = standing(place);
      between.facades.register.setQuantity('RIC', 0);
      expect(place.key(between)).toEqual(ITEMS);
      between.facades.register.scan('RIC');
      expect(between.heard()).toEqual([AGAIN_TO_COFFEE]);

      // The menu stands on the first item now: the next keys are about that one.
      for (const h of [before, between]) {
        expectNothingDone(h);
        expect(act(h, CHOOSE)).toEqual(ACTIONS);
        expect(h.heard()).toEqual([`You chose instant coffee. ${ACTION_KEYS}`]);
        expect(act(h, action('remove'))).toEqual(change(h, 'COF-I', { kind: 'remove' }));
      }
    });
  }

  it('[T12] the new line removed too before the line is sent: the menu says that the item is no longer on the bill', () => {
    const h = standing(FIRST);
    scanRiceAgain(h);
    expect(FIRST.key(h)).toEqual(ITEMS);
    h.facades.register.setQuantity('RIC', 0);
    expect(h.heard()).toEqual([GONE_TO_COFFEE]);
    expectNothingDone(h);
  });

  for (const how of ['unavailable', 'failing'] as const) {
    it(`[T12] the bill ${how} as the line is sent: the menu says that the item was removed and added again if the bill showed it at the key, never that it is off the bill, and no count`, () => {
      const noCount = `Instant coffee. ${ITEM_KEYS}`;
      for (const [again, words] of [
        [true, `That item was removed and added again. Back to the first item. ${noCount}`],
        [false, noCount],
      ] as const) {
        let failing = false;
        const h = standing(FIRST, { viewFails: () => failing });
        if (again) scanRiceAgain(h);
        else h.facades.register.setQuantity('RIC', 0);
        expect(FIRST.key(h)).toEqual(ITEMS);
        // The bill changes the other way, which the call cannot read.
        if (again) h.facades.register.setQuantity('RIC', 0);
        else h.facades.register.scan('RIC');
        if (how === 'failing') failing = true;
        else h.facades.register.setAvailability('stale');
        expect(h.heard()).toEqual([words]);
      }
    });
  }

  it('[T12] the line of the menu before it was not sent: the first item is named plainly, scanned again before the key or after it', () => {
    for (const after of [false, true]) {
      const h = menuHarness();
      h.menu.open(h.session);
      h.heard();
      act(h, NEXT);
      if (after) h.facades.register.setQuantity('RIC', 0);
      else scanRiceAgain(h);
      expect(act(h, CHOOSE)).toEqual(ITEMS);
      if (after) h.facades.register.scan('RIC');
      // Rice was never named to the caller: its line is withdrawn unsent.
      expect(h.said.at(-1)?.render()).toBe(COFFEE);
    }
  });

  it('[T12] the only item on the bill: its new line is the first item, offered and not acted on until a later key', () => {
    const h = menuHarness({ lines: [{ sku: 'TEA', quantity: 1 }] });
    h.menu.open(h.session);
    act(h, CHOOSE);
    h.heard();
    h.facades.register.setQuantity('TEA', 0);
    h.facades.register.scan('TEA');
    expect(act(h, action('remove'))).toEqual(ITEMS);
    expect(h.heard()).toEqual([
      `That item was removed and added again. Back to the first item. ${TEA}`,
    ]);
    expectNothingDone(h);
    expect(act(h, CHOOSE)).toEqual(ACTIONS);
    expect(act(h, action('remove'))).toEqual(change(h, 'TEA', { kind: 'remove' }));
  });

  it('[T12] a bill that holds the removed line among its lines, with a quantity of zero: the same words', () => {
    for (const [again, words] of [
      [true, AGAIN_TO_COFFEE],
      [false, GONE_TO_COFFEE],
    ] as const) {
      const h = standing(FIRST);
      if (again) scanRiceAgain(h);
      else h.facades.register.setQuantity('RIC', 0);
      billReadAs(h, (bill) => ({ ...bill, lines: [...bill.removed, ...bill.lines], removed: [] }));
      expect(FIRST.key(h)).toEqual(ITEMS);
      expect(h.heard()).toEqual([words]);
    }
  });

  it('[T12] only another variant of the item, or another item, on the bill: the menu says that the item is no longer on it', () => {
    const variant = VariantSchema.parse('other');
    const h = standing(FIRST);
    scanRiceAgain(h);
    billReadAs(h, (bill) => ({
      ...bill,
      lines: bill.lines.map((line) =>
        line.item.sku === 'RIC' ? { ...line, item: { ...line.item, variant } } : line,
      ),
    }));
    expect(FIRST.key(h)).toEqual(ITEMS);
    expect(h.heard()).toEqual([GONE_TO_COFFEE]);

    const other = standing(FIRST);
    other.facades.register.setQuantity('RIC', 0);
    other.facades.register.scan('COF-F');
    expect(FIRST.key(other)).toEqual(ITEMS);
    expect(other.heard()).toEqual([GONE_TO_COFFEE]);
  });
});

describe('[T12] guided menu: keys that do not fit, and closing', () => {
  it('[T12] a key action that does not fit where the menu stands does nothing, says nothing and returns the current step', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    h.heard();
    expect(act(h, action('remove'))).toEqual(ITEMS);
    act(h, CHOOSE);
    h.heard();
    expect(act(h, CHOOSE)).toEqual(ACTIONS);
    expect(act(h, NEXT)).toEqual(ACTIONS);
    act(h, action('quantity'));
    h.heard();
    for (const other of [CHOOSE, NEXT, BACK, action('remove'), action('quantity')]) {
      expect(act(h, other)).toEqual(QUANTITY);
    }
    expect(h.heard()).toEqual([]);
    expectNothingDone(h);
  });

  it('[T12] an action the menu does not know is not acted on', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, CHOOSE);
    h.heard();
    const unknown = [
      { kind: 'help' },
      { kind: 'chooseAction', action: 'checkout' },
      { kind: 'chooseAction' },
      null,
      'chooseItem',
    ] as unknown as GuidedKeyAction[];
    for (const other of unknown) expect(act(h, other)).toEqual(ACTIONS);
    expect(h.heard()).toEqual([]);
    expectNothingDone(h);
  });

  it('[T12] before it opens, every call returns closed, says nothing and reads nothing', () => {
    const h = menuHarness();
    expect(act(h, CHOOSE)).toEqual(CLOSED);
    expect(act(h, NEXT)).toEqual(CLOSED);
    expect(act(h, BACK)).toEqual(CLOSED);
    expect(act(h, action('remove'))).toEqual(CLOSED);
    expect(h.menu.quantity(entry('1'), h.session)).toEqual(CLOSED);
    expect(h.said).toEqual([]);
    expect(h.facadeCalls).toEqual([]);
    expect(h.gateCalls).toEqual([]);
  });

  it('[T12] close() closes without a word and forgets the position: # then opens at the first item', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT, NEXT, CHOOSE);
    h.heard();
    h.menu.close();
    h.menu.close();
    expect(h.said.length).toBe(4);
    expect(act(h, action('remove'))).toEqual(CLOSED);
    expect(h.heard()).toEqual([]);
    expect(h.menu.open(h.session)).toEqual(ITEMS);
    expect(h.heard()).toEqual([COFFEE_FIRST]);
  });

  it('[T12] # while the menu is open starts it again at the first item', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    act(h, NEXT, CHOOSE);
    h.heard();
    expect(h.menu.open(h.session)).toEqual(ITEMS);
    expect(h.heard()).toEqual([COFFEE_FIRST]);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([RICE]);
  });

  it('[T12] two menus of two calls keep their own positions', () => {
    const h = menuHarness();
    const other = menuHarness();
    h.menu.open(h.session);
    other.menu.open(other.session);
    act(h, NEXT, NEXT);
    h.heard();
    other.heard();
    expect(other.menu.act(NEXT, other.session)).toEqual(ITEMS);
    expect(other.heard()).toEqual([RICE]);
    expect(act(h, NEXT)).toEqual(ITEMS);
    expect(h.heard()).toEqual([TEA]);
  });
});

describe('[T12] guided menu: failures never throw', () => {
  it('[T12] speech that fails closes the menu, and no method throws', () => {
    const h = menuHarness();
    const broken: FlowSession = {
      ...h.session,
      speech: {
        ...h.session.speech,
        say: () => {
          throw new Error('The speech queue failed.');
        },
      },
    };
    expect(h.menu.open(broken)).toEqual(CLOSED);
    h.menu.open(h.session);
    expect(h.menu.act(CHOOSE, broken)).toEqual(CLOSED);
    expect(act(h, NEXT)).toEqual(CLOSED);
  });

  it('[T12] a gate that fails closes the menu, and no method throws', () => {
    const h = menuHarness();
    const broken: FlowSession = {
      ...h.session,
      gate: {
        ...h.session.gate,
        pending: () => {
          throw new Error('The gate failed.');
        },
      },
    };
    expect(h.menu.open(broken)).toEqual(CLOSED);
    expect(h.said).toEqual([]);
    expectNothingDone(h);
  });

  it('[T12] a logger that fails never stops the menu', () => {
    const h = menuHarness();
    const failing = (): never => {
      throw new Error('The log destination failed.');
    };
    const logger = {
      info: failing,
      warn: failing,
      error: failing,
      debug: failing,
      child: failing,
    } as unknown as AppLogger;
    const menu = createGuidedMenu({ ...h.deps, logger });
    h.pending = stoppedConfirmation(h, 'draft');
    expect(menu.open(h.session)).toEqual(ITEMS);
    expect(h.gateCalls).toEqual(['pending', 'end:cancelled']);
    expect(menu.act(CHOOSE, h.session)).toEqual(ACTIONS);
    expect(menu.act(action('remove'), h.session)).toEqual(change(h, 'COF-I', { kind: 'remove' }));
  });
});

describe('[F04] guided menu: every change goes to the readback, by keypad alone', () => {
  it('[F04] each of the four request kinds is prepared by keypad with no model call, no draft, no confirmation and nothing sent (F04 AC12)', () => {
    const kinds: [string, (h: MenuHarness) => GuidedStep, Proposal][] = [
      [
        'quantity',
        (h) => {
          toQuantity(h);
          return h.menu.quantity(entry('3'), h.session);
        },
        { kind: 'setQuantity', quantity: 3 },
      ],
      [
        'remove',
        (h) => {
          h.menu.open(h.session);
          return act(h, CHOOSE, action('remove'));
        },
        { kind: 'remove' },
      ],
      [
        'priceReview',
        (h) => {
          h.menu.open(h.session);
          return act(h, CHOOSE, action('priceReview'));
        },
        { kind: 'priceReview' },
      ],
      [
        'discountReview',
        (h) => {
          h.menu.open(h.session);
          return act(h, CHOOSE, action('discountReview'));
        },
        { kind: 'discountReview' },
      ],
    ];
    for (const [, run, proposal] of kinds) {
      const h = menuHarness();
      expect(run(h)).toEqual(change(h, 'COF-I', proposal));
      expectNothingDone(h);
      expect(h.gateCalls).toEqual(['pending']);
    }
  });

  it('[F04] the change handed back cannot be altered afterwards', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    const step = act(h, CHOOSE, action('remove'));
    expect(Object.isFrozen(step)).toBe(true);
    if (step.kind !== 'change') throw new Error('Expected a change.');
    expect(Object.isFrozen(step.change)).toBe(true);
    expect(Object.isFrozen(step.change.proposal)).toBe(true);
  });
});

describe('[T06] guided menu: opening it ends a pending confirmation as cancelled', () => {
  it.each([['draft'], ['withdrawal']] as const)(
    '[T06] with a %s confirmation pending, # first ends it as cancelled through the gate, then reads the bill; nothing is sent, withdrawn or discarded by the menu',
    (subject) => {
      const h = menuHarness();
      h.pending = stoppedConfirmation(h, subject);
      expect(h.menu.open(h.session)).toEqual(ITEMS);
      expect(h.gateCalls).toEqual(['pending', 'end:cancelled']);
      expect(h.order.slice(0, 3)).toEqual(['gate.pending', 'gate.end:cancelled', 'query.view']);
      expect(h.heard()).toEqual([COFFEE_FIRST]);
      expectNothingDone(h);
    },
  );

  it('[T06] with nothing pending, opening the menu ends nothing', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    expect(h.gateCalls).toEqual(['pending']);
  });

  it('[T06] the confirmation is ended even when the bill cannot be read and the menu closes at once', () => {
    const h = menuHarness();
    h.facades.register.setAvailability('stale');
    h.pending = stoppedConfirmation(h, 'draft');
    expect(h.menu.open(h.session)).toEqual(CLOSED);
    expect(h.gateCalls).toEqual(['pending', 'end:cancelled']);
    expect(h.heard()).toEqual([BILL_UNAVAILABLE]);
  });

  it('[T06] only opening asks the gate: no other step of the menu ends, opens or reads a confirmation', () => {
    const h = menuHarness();
    h.menu.open(h.session);
    h.pending = stoppedConfirmation(h, 'draft');
    act(h, NEXT, CHOOSE, BACK, CHOOSE, action('quantity'));
    h.menu.quantity(entry(''), h.session);
    h.menu.quantity(entry('4'), h.session);
    h.menu.close();
    expect(h.gateCalls).toEqual(['pending']);
    expect(h.pending).not.toBeNull();
  });
});

describe('[T12] guided menu: log lines', () => {
  it('[T12] log lines carry fixed words only: never a key, a digit, an item or a line', () => {
    const h = menuHarness();
    h.pending = stoppedConfirmation(h, 'draft');
    h.menu.open(h.session);
    act(h, NEXT, CHOOSE, action('quantity'));
    h.menu.quantity(entry(''), h.session);
    h.menu.quantity(entry('100'), h.session);
    h.menu.quantity(entry('35'), h.session);
    h.menu.open(h.session);
    act(h, BACK);
    const records = h.capture.records();
    expect(records.length).toBeGreaterThan(0);
    const allowed = new Set(['level', 'time', 'call', 'msg', 'event', 'reason', 'proposal']);
    for (const record of records) {
      for (const key of Object.keys(record)) expect(allowed).toContain(key);
    }
    const text = h.capture.textWithoutLoggerNumbers();
    for (const sku of ['COF-I', 'RIC', 'BRD', 'TEA'] as const) {
      expect(text).not.toContain(h.line(sku).lineId);
    }
    // The afterEach check of every harness also refuses a keypad character and an item word.
  });
});
