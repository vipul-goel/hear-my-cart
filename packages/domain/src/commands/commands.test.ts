import { LineIdSchema, type Basket, type RequestId } from '@hear-my-cart/contracts';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  addItem,
  applyLineOffer,
  loadSample,
  scanItem,
  setLineQuantity,
  type BasketChange,
  type BasketRefusal,
} from '../basket/index.js';
import type { Result } from '../kernel/index.js';
import {
  applyCommand,
  type AddItemCommand,
  type ApplyRiceOfferCommand,
  type LoadSampleCommand,
  type RegisterCommand,
  type ScanCommand,
  type SetQuantityCommand,
} from './index.js';
import {
  BREAD,
  CATALOG,
  COFFEE,
  EMPTY_SAMPLE_CATALOG,
  FILTER_COFFEE,
  OTHER_BASKET_ID,
  REQUEST_ID,
  RICE,
  RICE_OFFER_PAISE,
  TEA,
  closed,
  line,
  lineById,
  publishedEvents,
  ready,
  reviewWithdrawnFor,
  scene,
  seededContext,
  snapshotOf,
  type Scene,
} from './test-support.js';

const MISSING_LINE = LineIdSchema.parse('line-missing');

/** Applies a command with a fresh context of the given seed, so two runs mint the same IDs. */
function applyWithSeed(basket: Basket, command: RegisterCommand, seed: number) {
  return applyCommand(basket, command, CATALOG, seededContext(seed));
}

/** The basket module operation a command names, called directly with a fresh context. */
function basketOperation(
  basket: Basket,
  command: RegisterCommand,
  seed: number,
): Result<BasketChange, BasketRefusal> {
  const { ids } = seededContext(seed);
  switch (command.type) {
    case 'LoadSample':
      return loadSample(basket, CATALOG, command.commandId, ids);
    case 'Scan':
      return scanItem(basket, CATALOG, command.sku, command.commandId, ids);
    case 'SetQuantity':
      return setLineQuantity(
        basket,
        {
          lineId: command.lineId,
          expectedLineVersion: command.expectedLineVersion,
          absoluteQuantity: command.absoluteQuantity,
        },
        command.commandId,
      );
    case 'ApplyRiceOffer':
      return applyLineOffer(
        basket,
        CATALOG,
        { lineId: command.lineId, expectedLineVersion: command.expectedLineVersion },
        command.commandId,
      );
    case 'AddItem':
      return addItem(
        basket,
        CATALOG,
        { sku: command.sku, variant: command.variant, quantity: command.absoluteQuantity },
        command.commandId,
        ids,
      );
  }
}

/** Baskets in every state the guards distinguish. */
function baskets(s: Scene): Record<string, Basket> {
  const sample = s.sample();
  const removed = s.apply(sample, s.setQuantity(line(sample, COFFEE), 0)).basket;
  const offered = s.apply(sample, s.applyOffer(line(sample, RICE))).basket;
  const full = s.apply(sample, s.setQuantity(line(sample, COFFEE), 99)).basket;
  return {
    empty: s.empty(),
    sample,
    ready: ready(sample),
    closed: closed(sample),
    closedEmpty: closed(s.empty()),
    removed,
    offered,
    full,
    readyRemoved: ready(removed),
  };
}

/** Commands of every type against a basket, valid and invalid, current and out of date. */
function commandsFor(s: Scene, basket: Basket): RegisterCommand[] {
  const commands: RegisterCommand[] = [
    s.loadSample(),
    s.scan(COFFEE),
    s.scan(TEA),
    s.scan(FILTER_COFFEE),
    s.scan('XYZ'),
    s.addItem('XYZ', 1),
  ];
  // An addition of an item with no line, of one with an active line and of one that was removed.
  for (const sku of [FILTER_COFFEE, COFFEE, BREAD]) {
    for (const quantity of [0, 1, 2, 99, 100, -1, 1.5]) commands.push(s.addItem(sku, quantity));
  }
  for (const target of basket.lines) {
    for (const quantity of [0, 1, 2, 3, 99, 100, -1, 1.5]) {
      commands.push(s.setQuantity(target, quantity));
    }
    commands.push(s.setQuantity(target, 1, { version: target.version + 1 }));
    commands.push(s.setQuantity(target, 1, { version: target.version - 1 }));
    commands.push(s.applyOffer(target));
    commands.push(s.applyOffer(target, { version: target.version + 1 }));
  }
  const ghost = { ...line(s.sample(), COFFEE), lineId: MISSING_LINE };
  commands.push(s.setQuantity(ghost, 1), s.applyOffer(ghost));
  return commands;
}

describe('the five commands of the register', () => {
  it('[T03] LoadSample adds the four sample lines at revision 0 as one sampleLoaded event', () => {
    const s = scene();
    const empty = s.empty();
    const result = s.apply(empty, s.loadSample());
    expect(result.basket.lines.map((l) => [l.sku, l.quantity, l.version, l.discountPaise])).toEqual(
      [
        [COFFEE, 2, 1, 0],
        [RICE, 1, 1, 0],
        [BREAD, 1, 1, 0],
        [TEA, 1, 1, 0],
      ],
    );
    expect(result.basket.totalPaise).toBe(114_000);
    expect(result.basket.revision).toBe(1);
    expect(publishedEvents(result.effects).map((event) => event.kind)).toEqual(['sampleLoaded']);
  });

  it('[F01] LoadSample is refused after revision 0, on a closed basket and with no sample lines', () => {
    const s = scene();
    expect(s.refuse(s.sample(), s.loadSample())).toBe('notAtRevisionZero');
    expect(s.refuse(closed(s.empty()), s.loadSample())).toBe('basketClosed');
    const bare = scene({ catalog: EMPTY_SAMPLE_CATALOG });
    expect(bare.refuse(bare.empty(), bare.loadSample())).toBe('emptySample');
  });

  it('[T09] Scan adds one to the active line or creates a line, on a SCANNING or READY basket', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const more = s.apply(sample, s.scan(COFFEE)).basket;
    expect(line(more, COFFEE)).toMatchObject({ lineId: coffee.lineId, quantity: 3, version: 2 });
    expect(more.totalPaise).toBe(138_000);

    const created = s.apply(sample, s.scan(FILTER_COFFEE)).basket;
    expect(line(created, FILTER_COFFEE)).toMatchObject({ quantity: 1, version: 1 });
    expect(created.lines).toHaveLength(5);

    const fromReady = s.apply(ready(sample), s.scan(TEA)).basket;
    expect(line(fromReady, TEA).quantity).toBe(2);
    expect(fromReady.state).toBe('SCANNING');
  });

  it('[T09] Scan is refused for an unknown item, past 99 and on a closed basket', () => {
    const s = scene();
    const sample = s.sample();
    expect(s.refuse(sample, s.scan('XYZ'))).toBe('unknownItem');
    const full = s.apply(sample, s.setQuantity(line(sample, COFFEE), 99)).basket;
    expect(s.refuse(full, s.scan(COFFEE))).toBe('quantityOutOfRange');
    expect(line(full, COFFEE).quantity).toBe(99);
    expect(s.refuse(closed(sample), s.scan(COFFEE))).toBe('basketClosed');
  });

  it('[T09] SetQuantity sets an absolute quantity from 0 to 99 and refuses anything else', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    for (const quantity of [1, 3, 50, 99]) {
      const after = lineById(
        s.apply(sample, s.setQuantity(coffee, quantity)).basket,
        coffee.lineId,
      );
      expect(after).toMatchObject({ quantity, version: coffee.version + 1 });
    }
    for (const quantity of [-1, 100, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(s.refuse(sample, s.setQuantity(coffee, quantity))).toBe('quantityOutOfRange');
    }
    expect(s.refuse(sample, s.setQuantity(coffee, 2))).toBe('noChange');
  });

  it('[T09] SetQuantity to zero leaves a tombstone with its line ID and no discount', () => {
    const s = scene();
    const sample = s.sample();
    const offered = s.apply(sample, s.applyOffer(line(sample, RICE))).basket;
    const rice = line(offered, RICE);
    expect(rice.discountPaise).toBe(RICE_OFFER_PAISE);

    const removed = s.apply(offered, s.setQuantity(rice, 0)).basket;
    const tombstone = lineById(removed, rice.lineId);
    expect(tombstone).toMatchObject({ quantity: 0, discountPaise: 0, extendedNetPaise: 0 });
    expect(tombstone.version).toBe(rice.version + 1);
    expect(removed.lines).toHaveLength(offered.lines.length);
    expect(removed.totalPaise).toBe(offered.totalPaise - rice.extendedNetPaise);

    // A tombstone is never edited again, at any version.
    expect(s.refuse(removed, s.setQuantity(tombstone, 1))).toBe('lineRemoved');
    expect(s.refuse(removed, s.applyOffer(tombstone))).toBe('lineRemoved');
    expect(s.refuse(removed, s.setQuantity(tombstone, 1, { version: rice.version }))).toBe(
      'lineChanged',
    );
  });

  it('[T03] ApplyRiceOffer sets the 4000 paise discount once, on the rice line only', () => {
    const s = scene();
    const sample = s.sample();
    const rice = line(sample, RICE);
    const offered = s.apply(sample, s.applyOffer(rice)).basket;
    expect(line(offered, RICE)).toMatchObject({
      lineId: rice.lineId,
      discountPaise: RICE_OFFER_PAISE,
      version: rice.version + 1,
    });
    expect(offered.totalPaise).toBe(110_000);

    expect(s.refuse(offered, s.applyOffer(line(offered, RICE)))).toBe('offerNotApplicable');
    for (const sku of [COFFEE, BREAD, TEA]) {
      expect(s.refuse(sample, s.applyOffer(line(sample, sku)))).toBe('offerNotApplicable');
    }
    expect(s.refuse(sample, s.applyOffer(rice, { version: rice.version + 1 }))).toBe('lineChanged');
    expect(s.refuse(sample, s.applyOffer({ ...rice, lineId: MISSING_LINE }))).toBe('lineNotFound');
  });

  it('[T03] the offer stays with the line through a later quantity change', () => {
    const s = scene();
    const sample = s.sample();
    const offered = s.apply(sample, s.applyOffer(line(sample, RICE))).basket;
    const two = s.apply(offered, s.setQuantity(line(offered, RICE), 2)).basket;
    expect(line(two, RICE)).toMatchObject({ quantity: 2, discountPaise: RICE_OFFER_PAISE });
    expect(line(two, RICE).extendedNetPaise).toBe(76_000);
  });

  it('[F07] AddItem creates one new line of an item that has no active line, at the catalogue price, as one lineChanged event with cause addItem', () => {
    const s = scene();
    const sample = s.sample();
    const command = s.addItem(FILTER_COFFEE, 2);
    const result = s.apply(sample, command);
    const added = line(result.basket, FILTER_COFFEE);
    expect(added).toMatchObject({
      sku: FILTER_COFFEE,
      variant: 'std',
      version: 1,
      size: '200 g',
      quantity: 2,
      unitPricePaise: 26_000,
      discountPaise: 0,
      extendedNetPaise: 52_000,
    });
    expect(sample.lines.some((existing) => existing.lineId === added.lineId)).toBe(false);
    expect(result.basket.lines).toEqual([...sample.lines, added]);
    expect(result.basket.totalPaise).toBe(sample.totalPaise + 52_000);
    expect(result.basket.revision).toBe(sample.revision + 1);
    const events = publishedEvents(result.effects);
    expect(events.map((event) => event.kind)).toEqual(['lineChanged']);
    expect(events[0]?.payload).toEqual({
      cause: 'addItem',
      before: null,
      after: added,
      totalPaise: result.basket.totalPaise,
      commandId: command.commandId,
    });
  });

  it('[F07] AddItem is refused with a name of its own while the item has an active line, whatever the quantity', () => {
    const s = scene();
    const sample = s.sample();
    const before = snapshotOf(sample);
    for (const quantity of [1, 2, 3, 99]) {
      expect(s.refuse(sample, s.addItem(COFFEE, quantity))).toBe('itemOnBill');
    }
    const added = s.apply(sample, s.addItem(FILTER_COFFEE, 2)).basket;
    expect(s.refuse(added, s.addItem(FILTER_COFFEE, 2))).toBe('itemOnBill');
    expect(added.lines.filter((l) => l.sku === FILTER_COFFEE)).toHaveLength(1);
    expect(snapshotOf(sample)).toBe(before);
  });

  it('[F07] AddItem after a removal of the same item creates a new line and leaves the removed line as it was', () => {
    const s = scene();
    const sample = s.sample();
    const bread = line(sample, BREAD);
    const removed = s.apply(sample, s.setQuantity(bread, 0)).basket;
    const tombstone = lineById(removed, bread.lineId);
    const result = s.apply(removed, s.addItem(BREAD, 3));
    const added = line(result.basket, BREAD);
    expect(added.lineId).not.toBe(bread.lineId);
    expect(added).toMatchObject({ version: 1, quantity: 3, unitPricePaise: 10_000 });
    expect(lineById(result.basket, bread.lineId)).toEqual(tombstone);
    expect(result.basket.lines).toHaveLength(removed.lines.length + 1);
    expect(publishedEvents(result.effects)[0]?.payload).toMatchObject({
      cause: 'addItem',
      before: null,
      after: added,
    });
  });

  it('[F07] AddItem is refused for a closed basket, an unknown item, and a quantity that is not 1 to 99, in that order', () => {
    const s = scene();
    const sample = s.sample();
    expect(s.refuse(closed(sample), s.addItem('XYZ', 0))).toBe('basketClosed');
    expect(s.refuse(closed(sample), s.addItem(FILTER_COFFEE, 1))).toBe('basketClosed');
    expect(s.refuse(sample, s.addItem('XYZ', 0))).toBe('unknownItem');
    expect(s.refuse(sample, s.addItem('XYZ', 1))).toBe('unknownItem');
    const otherVariant = { ...s.addItem(FILTER_COFFEE, 1), variant: 'large' };
    expect(s.refuse(sample, otherVariant)).toBe('unknownItem');
    expect(s.refuse(sample, s.addItem(COFFEE, 0))).toBe('itemOnBill');
    for (const quantity of [0, 100, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(s.refuse(sample, s.addItem(FILTER_COFFEE, quantity))).toBe('quantityOutOfRange');
    }
    for (const quantity of [1, 99]) {
      const added = s.apply(sample, s.addItem(FILTER_COFFEE, quantity)).basket;
      expect(line(added, FILTER_COFFEE).quantity).toBe(quantity);
    }
    expect(s.refuse(s.empty(), s.addItem(FILTER_COFFEE, 1, { generation: 2 }))).toBe(
      'staleGeneration',
    );
  });
});

describe('guards', () => {
  it('[T09] after the generation check, every guard and result is exactly the basket module one', () => {
    const s = scene();
    let compared = 0;
    for (const [name, basket] of Object.entries(baskets(s))) {
      for (const command of commandsFor(s, basket)) {
        const label = `${name}: ${command.type} ${JSON.stringify(command)}`;
        const expected = basketOperation(basket, command, 5);
        const actual = applyWithSeed(basket, command, 5);
        if (expected.ok) {
          expect(actual.ok, label).toBe(true);
          if (actual.ok) {
            expect(actual.value.basket, label).toEqual(expected.value.basket);
            expect(publishedEvents(actual.value.effects), label).toEqual(expected.value.events);
          }
        } else {
          expect(actual, label).toEqual({ ok: false, error: expected.error });
        }
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(200);
  });

  it('[T09] a command for another basket or generation is staleGeneration before any other guard', () => {
    const s = scene({ generation: 3 });
    for (const [name, basket] of Object.entries(baskets(s))) {
      const before = snapshotOf(basket);
      const target = basket.lines[0] ?? line(s.sample(), COFFEE);
      for (const binding of [
        { basketId: OTHER_BASKET_ID },
        { generation: 2 },
        { generation: 4 },
        { generation: 0 },
        { basketId: OTHER_BASKET_ID, generation: 4 },
      ]) {
        for (const command of [
          s.loadSample(binding),
          s.scan(COFFEE, binding),
          s.scan('XYZ', binding),
          s.setQuantity(target, 1, binding),
          s.setQuantity(target, 100, { ...binding, version: target.version + 9 }),
          s.applyOffer(target, binding),
          s.addItem(FILTER_COFFEE, 1, binding),
          s.addItem('XYZ', 100, binding),
        ]) {
          const result = applyCommand(basket, command, CATALOG, s.ctx);
          expect(result, `${name} ${JSON.stringify(binding)} ${command.type}`).toEqual({
            ok: false,
            error: 'staleGeneration',
          });
        }
      }
      expect(snapshotOf(basket)).toBe(before);
    }
  });

  it('[T09] a refusal returns no basket and no effects and leaves the input basket untouched', () => {
    const s = scene();
    let refused = 0;
    for (const basket of Object.values(baskets(s))) {
      const before = snapshotOf(basket);
      for (const command of commandsFor(s, basket)) {
        const result = applyCommand(basket, command, CATALOG, s.ctx);
        if (result.ok) continue;
        expect(Object.keys(result).sort()).toEqual(['error', 'ok']);
        refused += 1;
      }
      expect(snapshotOf(basket)).toBe(before);
      expect(Object.isFrozen(basket)).toBe(true);
    }
    expect(refused).toBeGreaterThan(100);
  });

  it('[T09] a command bound to a request is guarded and applied exactly like a direct one', () => {
    const s = scene();
    let compared = 0;
    for (const basket of Object.values(baskets(s))) {
      for (const direct of commandsFor(s, basket)) {
        const bound: RegisterCommand = { ...direct, requestId: REQUEST_ID };
        expect(applyWithSeed(basket, bound, 9)).toEqual(applyWithSeed(basket, direct, 9));
        compared += 1;
      }
    }
    expect(compared).toBeGreaterThan(200);
  });

  it('[T09] a quantity is set, never reduced by a relative amount', () => {
    const s = scene();
    const sample = s.sample();
    const three = s.apply(sample, s.setQuantity(line(sample, COFFEE), 3)).basket;
    const one = s.apply(three, s.setQuantity(line(three, COFFEE), 1)).basket;
    expect(line(one, COFFEE).quantity).toBe(1);
    // Asking again for one, at the line's new version, can only find it already at one.
    expect(s.refuse(one, s.setQuantity(line(one, COFFEE), 1))).toBe('noChange');
    expect(line(one, COFFEE).quantity).toBe(1);
  });

  it('[T09] no command names a price, a discount or a total: such fields are never read', () => {
    const s = scene();
    const sample = s.sample();
    const smuggled = {
      unitPricePaise: 1,
      discountPaise: 99_999,
      extendedNetPaise: 0,
      totalPaise: 0,
      quantity: 0,
      quantityDelta: -1,
      relativeQuantity: -1,
    };
    for (const plain of [
      s.scan(COFFEE),
      s.scan(FILTER_COFFEE),
      s.setQuantity(line(sample, COFFEE), 1),
      s.applyOffer(line(sample, RICE)),
      s.addItem(FILTER_COFFEE, 2),
    ]) {
      const loaded = { ...plain, ...smuggled } as unknown as RegisterCommand;
      expect(applyWithSeed(sample, loaded, 11)).toEqual(applyWithSeed(sample, plain, 11));
    }
    const added = s.apply(sample, { ...s.addItem(FILTER_COFFEE, 2), ...smuggled }).basket;
    expect(line(added, FILTER_COFFEE)).toMatchObject({
      quantity: 2,
      unitPricePaise: 26_000,
      discountPaise: 0,
    });
    const offered = s.apply(sample, s.applyOffer(line(sample, RICE))).basket;
    expect(line(offered, RICE).discountPaise).toBe(RICE_OFFER_PAISE);
    const scanned = s.apply(sample, s.scan(FILTER_COFFEE)).basket;
    expect(line(scanned, FILTER_COFFEE).unitPricePaise).toBe(26_000);
  });

  it('[T09] the command types carry no price, discount, total or relative field', () => {
    type Scope = 'type' | 'commandId' | 'basketId' | 'generation' | 'requestId';
    expectTypeOf<keyof LoadSampleCommand>().toEqualTypeOf<Scope>();
    expectTypeOf<keyof ScanCommand>().toEqualTypeOf<Scope | 'sku'>();
    expectTypeOf<keyof SetQuantityCommand>().toEqualTypeOf<
      Scope | 'lineId' | 'expectedLineVersion' | 'absoluteQuantity'
    >();
    expectTypeOf<keyof ApplyRiceOfferCommand>().toEqualTypeOf<
      Scope | 'lineId' | 'expectedLineVersion'
    >();
    expectTypeOf<keyof AddItemCommand>().toEqualTypeOf<
      Scope | 'sku' | 'variant' | 'absoluteQuantity'
    >();
    expectTypeOf<AddItemCommand['requestId']>().toEqualTypeOf<RequestId>();
    expectTypeOf<RegisterCommand['type']>().toEqualTypeOf<
      'LoadSample' | 'Scan' | 'SetQuantity' | 'ApplyRiceOffer' | 'AddItem'
    >();
  });

  it('[T09] a command of any other type is a programming mistake and throws', () => {
    const s = scene();
    const sample = s.sample();
    const before = snapshotOf(sample);
    const strange = { ...s.loadSample(), type: 'ApplyRequest' } as unknown as RegisterCommand;
    expect(() => applyCommand(sample, strange, CATALOG, s.ctx)).toThrow(Error);
    expect(snapshotOf(sample)).toBe(before);
  });
});

describe('effects', () => {
  it('[F07] each event of the change is published once, in order, as the basket module drafted it', () => {
    const s = scene();
    const sample = s.sample();
    for (const command of [
      s.scan(COFFEE),
      s.scan(FILTER_COFFEE),
      s.setQuantity(line(sample, COFFEE), 1),
      s.setQuantity(line(sample, BREAD), 0),
      s.applyOffer(line(sample, RICE)),
      s.addItem(FILTER_COFFEE, 2),
    ]) {
      const expected = basketOperation(sample, command, 13);
      const actual = applyWithSeed(sample, command, 13);
      if (!expected.ok || !actual.ok) throw new Error('both should apply');
      expect(actual.value.effects).toEqual(
        expected.value.events.map((event) => ({ type: 'publish', event })),
      );
    }
  });

  it('[T11] a command on a READY basket returns it to SCANNING and withdraws the review', () => {
    const s = scene();
    const sample = s.sample();
    const readyBasket = ready(sample);
    for (const command of [
      s.scan(TEA),
      s.scan(FILTER_COFFEE),
      s.setQuantity(line(readyBasket, COFFEE), 1),
      s.setQuantity(line(readyBasket, BREAD), 0),
      s.applyOffer(line(readyBasket, RICE)),
      s.addItem(FILTER_COFFEE, 2),
    ]) {
      const result = s.apply(readyBasket, command);
      expect(result.basket.state).toBe('SCANNING');
      const events = publishedEvents(result.effects);
      expect(events.map((event) => event.kind)).toEqual(['basketStateChanged', 'lineChanged']);
      expect(events.map((event) => event.revision)).toEqual([
        readyBasket.revision + 1,
        readyBasket.revision + 2,
      ]);
      expect(events[0]?.payload).toEqual({ from: 'READY', to: 'SCANNING', reason: 'edited' });
      expect(result.effects.map((effect) => effect.type)).toEqual([
        'publish',
        'publish',
        'announce',
      ]);
      expect(result.effects[2]).toEqual(reviewWithdrawnFor(readyBasket));
    }
  });

  it('[T11] a command on a SCANNING basket announces nothing, and a refused one on READY changes nothing', () => {
    const s = scene();
    const sample = s.sample();
    const result = s.apply(sample, s.scan(TEA));
    expect(result.effects.every((effect) => effect.type === 'publish')).toBe(true);

    const readyBasket = ready(sample);
    const before = snapshotOf(readyBasket);
    expect(s.refuse(readyBasket, s.setQuantity(line(readyBasket, COFFEE), 2))).toBe('noChange');
    expect(s.refuse(readyBasket, s.scan('XYZ'))).toBe('unknownItem');
    expect(s.refuse(readyBasket, s.loadSample())).toBe('notAtRevisionZero');
    expect(snapshotOf(readyBasket)).toBe(before);
    expect(readyBasket.state).toBe('READY');
  });
});

describe('the sample basket and its demo totals', () => {
  it('[T03] the coffee-first and rice-first checkpoints come out of the commands', () => {
    const s = scene();
    const sample = s.sample();
    const oneCoffee = s.apply(sample, s.setQuantity(line(sample, COFFEE), 1)).basket;
    expect(oneCoffee.totalPaise).toBe(90_000);
    expect(s.apply(oneCoffee, s.applyOffer(line(oneCoffee, RICE))).basket.totalPaise).toBe(86_000);

    const riceFirst = s.apply(sample, s.applyOffer(line(sample, RICE))).basket;
    expect(riceFirst.totalPaise).toBe(110_000);
    const both = s.apply(riceFirst, s.setQuantity(line(riceFirst, COFFEE), 1)).basket;
    expect(both.totalPaise).toBe(86_000);
  });
});
