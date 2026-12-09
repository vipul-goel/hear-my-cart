import { RegisterCatalogItemSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW } from '../../state/view.js';
import {
  CATALOG,
  COFFEE_LINE,
  GENERATION,
  PHASES_NOT_LIVE,
  RICE,
  RICE_LINE,
  TEA_LINE,
  asSent,
  basketOf,
  click,
  controlNamed,
  controlsIn,
  lineOf,
  liveView,
  markup,
  recorder,
  renderPanel,
  sampleBasketIn,
  textOf,
} from '../basket/test-support.js';
import { DiscountPanel } from './index.js';
import { applyOfferCommand, offerableLines } from './offers.js';

const APPLY_RICE = 'Apply ₹40.00 discount to Rice, 5 kg';

const riceWithDiscount = lineOf(RICE, {
  lineId: 'line-rice',
  version: 3,
  quantity: 1,
  discountPaise: 4000,
});

describe('DiscountPanel', () => {
  it('[F09] offers the discount of each eligible line, naming the amount and the item', () => {
    const controls = controlsIn(renderPanel(DiscountPanel, liveView(), recorder().actions));
    expect(controls.map((control) => [control.kind, control.name, control.disabled])).toEqual([
      ['button', APPLY_RICE, false],
    ]);
    const html = markup(DiscountPanel, liveView());
    expect(html.match(/<button type="button"/g)).toHaveLength(1);
    expect(html).not.toMatch(/role=|tabindex|autofocus/i);
  });

  it("[F09] the discount button sends ApplyRiceOffer with the line's ID and current version on the current generation", () => {
    const view = liveView();
    const expected = {
      type: 'ApplyRiceOffer',
      generation: GENERATION,
      lineId: 'line-rice',
      expectedLineVersion: 2,
    };
    expect(applyOfferCommand(view, RICE_LINE.lineId)).toEqual(expected);

    const { actions, sent } = recorder();
    click(controlNamed(controlsIn(renderPanel(DiscountPanel, view, actions)), APPLY_RICE));
    expect(sent).toEqual([expected]);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[F09] binds the discount to the version the view holds now', () => {
    const newer = lineOf(RICE, { lineId: 'line-rice', version: 8, quantity: 2 });
    const view = liveView({ basket: basketOf({ lines: [COFFEE_LINE, newer] }) });
    expect(applyOfferCommand(view, RICE_LINE.lineId)).toMatchObject({ expectedLineVersion: 8 });
    expect(textOf(markup(DiscountPanel, view))).toContain(APPLY_RICE);
  });

  it('[F09] offers nothing for a line with a discount, an item with no offer, or a removed line', () => {
    const removedRice = lineOf(RICE, { lineId: 'line-rice', version: 4, quantity: 0 });
    for (const lines of [[COFFEE_LINE, TEA_LINE], [riceWithDiscount], [removedRice]]) {
      const basket = basketOf({ lines });
      const view = liveView({ basket });
      expect(offerableLines(basket, CATALOG)).toEqual([]);
      for (const line of lines) expect(applyOfferCommand(view, line.lineId)).toBeNull();
      expect(controlsIn(renderPanel(DiscountPanel, view, recorder().actions))).toEqual([]);
    }
  });

  it('[F09] lists the discounts already applied as text', () => {
    const view = liveView({ basket: basketOf({ lines: [COFFEE_LINE, riceWithDiscount] }) });
    const text = textOf(markup(DiscountPanel, view));
    expect(text).toBe('Discounts applied:Rice, 5 kg: ₹40.00 off');
  });

  it('[F09] says when no discount applies', () => {
    const view = liveView({ basket: basketOf({ lines: [COFFEE_LINE, TEA_LINE] }) });
    expect(textOf(markup(DiscountPanel, view))).toBe(
      'No discount applies to the items in the basket.',
    );
    expect(textOf(markup(DiscountPanel, INITIAL_VIEW))).toBe(
      'No basket yet. It arrives when the lane connects.',
    );
  });

  it('[F09] a closed basket turns the discount off', () => {
    const view = liveView({ basket: sampleBasketIn('CLOSED') });
    expect(applyOfferCommand(view, RICE_LINE.lineId)).toBeNull();
    const { actions, sent } = recorder();
    const controls = controlsIn(renderPanel(DiscountPanel, view, actions));
    expect(controls.map((control) => [control.name, control.disabled])).toEqual([
      [APPLY_RICE, true],
    ]);
    controls.forEach(click);
    expect(sent).toEqual([]);
  });

  it('[F09] the discount can be applied while the basket is READY', () => {
    const view = liveView({ basket: sampleBasketIn('READY') });
    expect(applyOfferCommand(view, RICE_LINE.lineId)).toMatchObject({ type: 'ApplyRiceOffer' });
  });

  it('[T16] the discount button is off unless the lane is live', () => {
    for (const phase of PHASES_NOT_LIVE) {
      const view = liveView({ phase });
      expect(applyOfferCommand(view, RICE_LINE.lineId), phase).toBeNull();
      const { actions, sent } = recorder();
      const controls = controlsIn(renderPanel(DiscountPanel, view, actions));
      expect(
        controls.map((control) => [control.name, control.disabled]),
        phase,
      ).toEqual([[APPLY_RICE, true]]);
      controls.forEach(click);
      expect(sent, phase).toEqual([]);
    }
  });

  it('[F09] shows item names as text, never as markup', () => {
    const hostile = RegisterCatalogItemSchema.parse({
      sku: 'RIC',
      variant: 'std',
      name: '<img src=x onerror=alert(1)>Rice',
      size: '5 kg',
      unitPricePaise: 40000,
      offerDiscountPaise: 4000,
    });
    const line = lineOf(hostile, { lineId: 'line-rice', version: 2, quantity: 1 });
    const html = markup(
      DiscountPanel,
      liveView({ catalog: [hostile], basket: basketOf({ lines: [line] }) }),
    );
    expect(html).not.toContain('<img');
    expect(textOf(html)).toBe('Apply ₹40.00 discount to <img src=x onerror=alert(1)>Rice, 5 kg');
  });
});
