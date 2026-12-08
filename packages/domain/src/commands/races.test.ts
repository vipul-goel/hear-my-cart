import { describe, expect, it } from 'vitest';
import { classifyRejection } from './index.js';
import {
  BREAD,
  COFFEE,
  REQUEST_ID,
  RICE,
  RICE_OFFER_PAISE,
  TEA,
  line,
  lineById,
  publishedEvents,
  scene,
  snapshotOf,
} from './test-support.js';

describe('a command bound to a line version', () => {
  it('[T09] an unrelated tea scan changes the revision, and the bound coffee command still applies', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const bound = s.setQuantity(coffee, 1, { requestId: REQUEST_ID });

    const withTea = s.apply(sample, s.scan(TEA)).basket;
    expect(withTea.revision).toBe(sample.revision + 1);
    expect(line(withTea, COFFEE)).toEqual(coffee);

    const result = s.apply(withTea, bound);
    expect(line(result.basket, COFFEE)).toMatchObject({
      lineId: coffee.lineId,
      quantity: 1,
      version: coffee.version + 1,
    });
    expect(line(result.basket, TEA).quantity).toBe(2);
    expect(result.basket.totalPaise).toBe(106_000);
    expect(publishedEvents(result.effects)).toMatchObject([
      { kind: 'lineChanged', payload: { commandId: bound.commandId, cause: 'setQuantity' } },
    ]);
  });

  it('[T09] a cashier change of coffee to three makes the bound command a typed lineChanged rejection', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const bound = s.setQuantity(coffee, 1, { requestId: REQUEST_ID });

    const three = s.apply(sample, s.setQuantity(coffee, 3)).basket;
    const before = snapshotOf(three);
    expect(s.refuse(three, bound)).toBe('lineChanged');
    expect(classifyRejection('lineChanged')).toBe('lineChanged');
    expect(snapshotOf(three)).toBe(before);
    expect(line(three, COFFEE).quantity).toBe(3);
  });

  it('[T09] a cashier scan of coffee adds to the bound line and raises its version, so the bound command is a typed lineChanged rejection', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const bound = s.setQuantity(coffee, 1, { requestId: REQUEST_ID });
    // Against the line it was bound to, the command applies.
    expect(line(s.apply(sample, bound).basket, COFFEE).quantity).toBe(1);

    const scanned = s.apply(sample, s.scan(COFFEE)).basket;
    expect(line(scanned, COFFEE)).toMatchObject({
      lineId: coffee.lineId,
      quantity: 3,
      version: coffee.version + 1,
    });
    const before = snapshotOf(scanned);
    expect(s.refuse(scanned, bound)).toBe('lineChanged');
    expect(classifyRejection('lineChanged')).toBe('lineChanged');
    expect(snapshotOf(scanned)).toBe(before);
    expect(line(scanned, COFFEE).quantity).toBe(3);
  });

  it('[T09] a cashier scan of rice adds to the bound line and raises its version, so the bound offer is a typed lineChanged rejection', () => {
    const s = scene();
    const sample = s.sample();
    const rice = line(sample, RICE);
    const bound = s.applyOffer(rice, { requestId: REQUEST_ID });
    // Against the line it was bound to, the offer applies.
    expect(line(s.apply(sample, bound).basket, RICE).discountPaise).toBe(RICE_OFFER_PAISE);

    const scanned = s.apply(sample, s.scan(RICE)).basket;
    expect(line(scanned, RICE)).toMatchObject({
      lineId: rice.lineId,
      quantity: 2,
      version: rice.version + 1,
      discountPaise: 0,
    });
    const before = snapshotOf(scanned);
    expect(s.refuse(scanned, bound)).toBe('lineChanged');
    expect(classifyRejection('lineChanged')).toBe('lineChanged');
    expect(snapshotOf(scanned)).toBe(before);
    expect(line(scanned, RICE).discountPaise).toBe(0);
  });

  it('[T09] a cashier fix to the requested quantity leaves the bound command with no effect', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const bound = s.setQuantity(coffee, 1, { requestId: REQUEST_ID });

    const fixed = s.apply(sample, s.setQuantity(coffee, 1)).basket;
    const before = snapshotOf(fixed);
    expect(s.refuse(fixed, bound)).toBe('lineChanged');
    expect(snapshotOf(fixed)).toBe(before);
    expect(line(fixed, COFFEE).quantity).toBe(1);
  });

  it('[T09] a removed line gives lineRemoved, and the request reads it as the line having changed', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const bound = s.setQuantity(coffee, 1, { requestId: REQUEST_ID });

    const removed = s.apply(sample, s.setQuantity(coffee, 0)).basket;
    const tombstone = lineById(removed, coffee.lineId);
    expect(tombstone.quantity).toBe(0);
    const before = snapshotOf(removed);

    // Bound to the version before the removal: the version guard comes first.
    expect(s.refuse(removed, bound)).toBe('lineChanged');
    // Bound to the removed line as it now stands: the tombstone guard.
    expect(s.refuse(removed, s.setQuantity(tombstone, 1, { requestId: REQUEST_ID }))).toBe(
      'lineRemoved',
    );
    expect(classifyRejection('lineRemoved')).toBe('lineChanged');
    expect(snapshotOf(removed)).toBe(before);

    const rice = line(sample, RICE);
    const riceGone = s.apply(sample, s.setQuantity(rice, 0)).basket;
    const riceTombstone = lineById(riceGone, rice.lineId);
    expect(s.refuse(riceGone, s.applyOffer(riceTombstone, { requestId: REQUEST_ID }))).toBe(
      'lineRemoved',
    );
  });

  it('[T09] a line removed and scanned again is a new line, and the old command never touches it', () => {
    const s = scene();
    const sample = s.sample();
    const bread = line(sample, BREAD);
    const removal = s.setQuantity(bread, 0, { requestId: REQUEST_ID });

    const removed = s.apply(sample, s.setQuantity(bread, 0)).basket;
    const readded = s.apply(removed, s.scan(BREAD)).basket;
    const fresh = line(readded, BREAD);
    expect(fresh.lineId).not.toBe(bread.lineId);
    expect(fresh).toMatchObject({ quantity: 1, version: 1 });

    const before = snapshotOf(readded);
    expect(s.refuse(readded, removal)).toBe('lineChanged');
    expect(snapshotOf(readded)).toBe(before);
    expect(line(readded, BREAD)).toEqual(fresh);
  });

  it('[T09] a double click as two command IDs bound to the same line version applies once', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const first = s.setQuantity(coffee, 1, { requestId: REQUEST_ID });
    const second = s.setQuantity(coffee, 1, { requestId: REQUEST_ID });
    expect(first.commandId).not.toBe(second.commandId);

    const once = s.apply(sample, first).basket;
    expect(s.refuse(once, second)).toBe('lineChanged');
    expect(line(once, COFFEE).quantity).toBe(1);
    expect(once.totalPaise).toBe(90_000);
  });

  it('[T09] a double click on the rice offer applies the discount once', () => {
    const s = scene();
    const sample = s.sample();
    const rice = line(sample, RICE);
    const first = s.applyOffer(rice, { requestId: REQUEST_ID });
    const second = s.applyOffer(rice, { requestId: REQUEST_ID });

    const once = s.apply(sample, first).basket;
    expect(s.refuse(once, second)).toBe('lineChanged');
    expect(line(once, RICE).discountPaise).toBe(RICE_OFFER_PAISE);
    expect(once.totalPaise).toBe(110_000);
  });

  it('[T09] a command for the previous generation is staleGeneration, read as a closed basket', () => {
    const next = scene({ generation: 2 });
    const basket = next.sample();
    const old = next.setQuantity(line(basket, COFFEE), 1, {
      generation: 1,
      requestId: REQUEST_ID,
    });
    const before = snapshotOf(basket);
    expect(next.refuse(basket, old)).toBe('staleGeneration');
    expect(classifyRejection('staleGeneration')).toBe('basketClosed');
    expect(snapshotOf(basket)).toBe(before);
  });
});
