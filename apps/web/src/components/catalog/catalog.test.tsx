import { RegisterCatalogItemSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW } from '../../state/view.js';
import {
  CATALOG,
  GENERATION,
  INSTANT_COFFEE,
  PHASES_NOT_LIVE,
  RICE,
  asSent,
  click,
  controlNamed,
  controlsIn,
  liveView,
  markup,
  recorder,
  renderPanel,
  sampleBasketIn,
  textOf,
} from '../basket/test-support.js';
import { CatalogPanel } from './index.js';
import { scanCommand } from './scan.js';

const SCAN_NAMES = [
  'Scan Instant coffee, 200 g ₹240.00 each',
  'Scan Rice, 5 kg ₹400.00 each',
  'Scan Bread, 400 g ₹100.00 each',
  'Scan Tea, 250 g ₹160.00 each',
  'Scan Filter coffee, 200 g ₹260.00 each',
];

describe('CatalogPanel', () => {
  it('[F09] offers one Scan button per catalog item, named with the item and its size and showing its unit price', () => {
    const controls = controlsIn(renderPanel(CatalogPanel, liveView(), recorder().actions));
    expect(controls.map((control) => control.kind)).toEqual(SCAN_NAMES.map(() => 'button'));
    expect(controls.map((control) => control.name)).toEqual(SCAN_NAMES);
    expect(controls.every((control) => !control.disabled)).toBe(true);
  });

  it('[T16] uses native buttons that do not submit a form', () => {
    const html = markup(CatalogPanel, liveView());
    expect(html.match(/<button /g)).toHaveLength(CATALOG.length);
    expect(html.match(/<button type="button"/g)).toHaveLength(CATALOG.length);
    expect(html).not.toMatch(/role=|tabindex|autofocus/i);
  });

  it("[F09] a Scan button sends Scan with the item's SKU on the basket's current generation", () => {
    const view = liveView();
    expect(scanCommand(view, RICE)).toEqual({ type: 'Scan', generation: GENERATION, sku: 'RIC' });
    expect(asSent({ type: 'Scan', generation: GENERATION, sku: 'RIC' })).toMatchObject({
      type: 'Scan',
    });

    const { actions, sent } = recorder();
    const controls = controlsIn(renderPanel(CatalogPanel, view, actions));
    click(controlNamed(controls, 'Scan Instant coffee, 200 g ₹240.00 each'));
    click(controlNamed(controls, 'Scan Rice, 5 kg ₹400.00 each'));
    expect(sent).toEqual([
      { type: 'Scan', generation: GENERATION, sku: INSTANT_COFFEE.sku },
      { type: 'Scan', generation: GENERATION, sku: RICE.sku },
    ]);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[F09] scanning works while the basket is READY', () => {
    const view = liveView({ basket: sampleBasketIn('READY') });
    expect(scanCommand(view, RICE)).toEqual({ type: 'Scan', generation: GENERATION, sku: 'RIC' });
    const controls = controlsIn(renderPanel(CatalogPanel, view, recorder().actions));
    expect(controls.every((control) => !control.disabled)).toBe(true);
  });

  it('[F09] a closed basket turns scanning off', () => {
    const view = liveView({ basket: sampleBasketIn('CLOSED') });
    expect(scanCommand(view, RICE)).toBeNull();
    const { actions, sent } = recorder();
    const controls = controlsIn(renderPanel(CatalogPanel, view, actions));
    expect(controls).toHaveLength(CATALOG.length);
    expect(controls.every((control) => control.disabled)).toBe(true);
    controls.forEach(click);
    expect(sent).toEqual([]);
  });

  it('[T16] every Scan button is off unless the lane is live, and the catalog stays visible', () => {
    for (const phase of PHASES_NOT_LIVE) {
      const view = liveView({ phase });
      expect(scanCommand(view, RICE), phase).toBeNull();
      const { actions, sent } = recorder();
      const controls = controlsIn(renderPanel(CatalogPanel, view, actions));
      expect(
        controls.map((control) => control.name),
        phase,
      ).toEqual(SCAN_NAMES);
      expect(
        controls.every((control) => control.disabled),
        phase,
      ).toBe(true);
      controls.forEach(click);
      expect(sent, phase).toEqual([]);
    }
  });

  it('[F09] shows item names and sizes as text, never as markup', () => {
    const hostile = RegisterCatalogItemSchema.parse({
      sku: 'RIC',
      variant: 'std',
      name: '<img src=x onerror=alert(1)>Rice',
      size: '<b class="injected">5 kg</b>',
      unitPricePaise: 40000,
      offerDiscountPaise: 4000,
    });
    const html = markup(CatalogPanel, liveView({ catalog: [hostile] }));
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<b ');
    expect(html).not.toContain('class="injected"');
    expect(textOf(html)).toContain(
      'Scan <img src=x onerror=alert(1)>Rice, <b class="injected">5 kg</b>',
    );
  });

  it('[F09] says when no catalog has arrived yet', () => {
    expect(textOf(markup(CatalogPanel, INITIAL_VIEW))).toBe(
      'No catalog yet. It arrives when the lane connects.',
    );
  });
});
