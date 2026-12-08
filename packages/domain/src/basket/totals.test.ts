import type { Basket, FixtureCheckpoint, Line } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { STANDARD_VARIANT } from '../catalog/index.js';
import { createSeededRandom, type Result } from '../kernel/index.js';
import {
  activeLineFor,
  applyLineOffer,
  markReady,
  scanItem,
  setLineQuantity,
  type BasketChange,
  type BasketRefusal,
} from './index.js';
import {
  COFFEE,
  FILTER_COFFEE,
  FIXTURE,
  RICE,
  expectValidChange,
  line,
  scene,
} from './test-support.js';

/**
 * Replays fixture checkpoints from the loaded sample. Each step makes the change that separates a
 * checkpoint from the one before: the instant coffee quantity, or the rice offer. After each step
 * the basket must match the checkpoint. Returns the totals seen.
 */
function replay(checkpoints: readonly FixtureCheckpoint[]): number[] {
  const s = scene();
  let basket = s.sample();
  let previous: FixtureCheckpoint | null = null;
  const totals: number[] = [];

  for (const checkpoint of checkpoints) {
    if (previous !== null) {
      if (checkpoint.instantCoffeeQuantity !== previous.instantCoffeeQuantity) {
        basket = s.setQuantity(basket, COFFEE, checkpoint.instantCoffeeQuantity).basket;
      }
      if (checkpoint.riceDiscountPaise !== previous.riceDiscountPaise) {
        expect(previous.riceDiscountPaise).toBe(0);
        expect(checkpoint.riceDiscountPaise).toBe(s.catalog.offerFor(RICE)?.discountPaise);
        basket = s.offer(basket, RICE).basket;
      }
    }
    expect(line(basket, COFFEE).quantity).toBe(checkpoint.instantCoffeeQuantity);
    expect(line(basket, RICE).discountPaise).toBe(checkpoint.riceDiscountPaise);
    expect(basket.totalPaise).toBe(checkpoint.totalPaise);
    totals.push(basket.totalPaise);
    previous = checkpoint;
  }
  return totals;
}

/** Checks every line and the total against plain arithmetic, independent of the money module. */
function expectExactAmounts(basket: Basket): void {
  let sum = 0;
  for (const entry of basket.lines) {
    expect(entry.extendedNetPaise).toBe(
      entry.quantity * entry.unitPricePaise - entry.discountPaise,
    );
    expect(entry.extendedNetPaise).toBeGreaterThanOrEqual(0);
    expect(Number.isSafeInteger(entry.extendedNetPaise)).toBe(true);
    if (entry.quantity === 0) expect(entry.discountPaise).toBe(0);
    if (entry.discountPaise !== 0) {
      expect(entry.sku).toBe(RICE);
      expect(entry.discountPaise).toBe(4000);
    }
    sum += entry.extendedNetPaise;
  }
  expect(basket.totalPaise).toBe(sum);
  expect(Number.isSafeInteger(basket.totalPaise)).toBe(true);
}

describe('register totals', () => {
  it('[T03] the loaded sample has the four sample lines in fixture order and totals 114000', () => {
    const basket = scene().sample();

    expect(
      basket.lines.map((entry) => [
        entry.sku,
        entry.quantity,
        entry.unitPricePaise,
        entry.discountPaise,
        entry.extendedNetPaise,
      ]),
    ).toEqual([
      ['COF-I', 2, 24000, 0, 48000],
      ['RIC', 1, 40000, 0, 40000],
      ['BRD', 1, 10000, 0, 10000],
      ['TEA', 1, 16000, 0, 16000],
    ]);
    expect(basket.lines.map((entry) => [entry.sku, entry.quantity])).toEqual(
      FIXTURE.sampleLines.map((sample) => [sample.sku, sample.quantity]),
    );
    for (const entry of basket.lines) {
      expect(entry.variant).toBe(STANDARD_VARIANT);
      expect(entry.version).toBe(1);
    }
    expect(activeLineFor(basket, FILTER_COFFEE)).toBeNull();
    expect(basket.totalPaise).toBe(114000);
    expect(basket.totalPaise).toBe(FIXTURE.checkpoints.coffeeFirst[0]?.totalPaise);
  });

  it('[T03] coffee corrected first follows the fixture checkpoints: 114000, 90000, then 86000', () => {
    expect(FIXTURE.checkpoints.coffeeFirst.map((checkpoint) => checkpoint.totalPaise)).toEqual([
      114000, 90000, 86000,
    ]);
    expect(replay(FIXTURE.checkpoints.coffeeFirst)).toEqual([114000, 90000, 86000]);
  });

  it('[T03] the rice offer first follows the fixture checkpoints: 114000, 110000, then 86000', () => {
    expect(FIXTURE.checkpoints.riceFirst.map((checkpoint) => checkpoint.totalPaise)).toEqual([
      114000, 110000, 86000,
    ]);
    expect(replay(FIXTURE.checkpoints.riceFirst)).toEqual([114000, 110000, 86000]);
  });

  it('[T03] an empty basket totals 0, and so does a basket whose every line was removed', () => {
    const s = scene();
    expect(s.empty().totalPaise).toBe(0);
    expect(s.empty('solo').totalPaise).toBe(0);

    let basket = s.sample();
    for (const sample of FIXTURE.sampleLines) {
      basket = s.setQuantity(basket, sample.sku, 0).basket;
    }
    expect(basket.lines).toHaveLength(4);
    expect(basket.lines.every((entry) => entry.quantity === 0)).toBe(true);
    expect(basket.totalPaise).toBe(0);
  });

  it('[T03] instant coffee at 99 gives a line of 2376000 paise', () => {
    const s = scene();
    const basket = s.setQuantity(s.sample(), COFFEE, 99).basket;
    expect(line(basket, COFFEE)).toMatchObject({ quantity: 99, extendedNetPaise: 2376000 });
    expect(basket.totalPaise).toBe(2442000);
  });

  it('[T03] 99 of every catalog item totals exactly 11484000 paise', () => {
    const s = scene();
    let basket = s.empty();
    for (const item of s.catalog.items) {
      basket = s.scan(basket, item.sku).basket;
      basket = s.setQuantity(basket, item.sku, 99).basket;
    }
    expect(basket.lines).toHaveLength(5);
    expect(basket.totalPaise).toBe(11484000);
    expectExactAmounts(basket);
  });

  it('[T03] over a seeded run of edits every net is quantity times price less discount, never negative, and the total is their sum', () => {
    const s = scene({ seed: 9 });
    const random = createSeededRandom(77);
    const skus = s.catalog.items.map((item) => item.sku);
    const expected = new Set<BasketRefusal>([
      'quantityOutOfRange',
      'noChange',
      'offerNotApplicable',
    ]);
    let basket = s.sample();
    let applied = 0;

    for (let step = 0; step < 400; step += 1) {
      const sku = skus[random.nextInt(skus.length)] ?? COFFEE;
      const target = activeLineFor(basket, sku);
      const choice = random.nextInt(6);
      const setTo = (current: Line, absoluteQuantity: number) =>
        setLineQuantity(
          basket,
          { lineId: current.lineId, expectedLineVersion: current.version, absoluteQuantity },
          s.command(),
        );

      let result: Result<BasketChange, BasketRefusal>;
      if (choice === 0 || target === null) {
        result = scanItem(basket, s.catalog, sku, s.command(), s.ids);
      } else if (choice === 1) {
        result = setTo(target, random.nextInt(100));
      } else if (choice === 2) {
        result = setTo(target, 0);
      } else if (choice === 3) {
        result = applyLineOffer(
          basket,
          s.catalog,
          { lineId: target.lineId, expectedLineVersion: target.version },
          s.command(),
        );
      } else if (choice === 4 && basket.state === 'SCANNING') {
        result = markReady(basket);
      } else {
        result = setTo(target, Math.min(target.quantity + 1, 99));
      }

      if (result.ok) {
        expectValidChange(result.value, basket);
        basket = result.value.basket;
        applied += 1;
      } else {
        expect(expected.has(result.error), result.error).toBe(true);
      }
      expectExactAmounts(basket);
    }
    expect(applied).toBeGreaterThan(200);
  });
});
