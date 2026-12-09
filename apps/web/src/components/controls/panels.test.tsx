import { RegisterCatalogItemSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW, type Panel, type RegisterView } from '../../state/view.js';
import { BasketPanel } from '../basket/index.js';
import {
  GENERATION,
  PHASES_NOT_LIVE,
  basketOf,
  controlsIn,
  elementsIn,
  lineOf,
  liveView,
  markup,
  recorder,
  renderPanel,
  sampleBasketIn,
  sentCommand,
  type RenderedNode,
} from '../basket/test-support.js';
import { CatalogPanel } from '../catalog/index.js';
import { DiscountPanel } from '../discounts/index.js';
import { LanePanel } from '../lane/index.js';
import { TotalPanel } from '../total/index.js';
import { ControlsPanel } from './index.js';

/** These panels in the register's reading order; the pairing and request panels sit between. */
const PANELS: readonly [string, Panel][] = [
  ['Lane', LanePanel],
  ['Catalog', CatalogPanel],
  ['Basket', BasketPanel],
  ['Discounts', DiscountPanel],
  ['Total', TotalPanel],
  ['Checkout', ControlsPanel],
];

const EXPIRES_AT = Date.UTC(2026, 11, 9, 10, 32, 5);

const hostileRice = RegisterCatalogItemSchema.parse({
  sku: 'RIC',
  variant: 'std',
  name: '<img src=x onerror=alert(1)>Rice',
  size: '<i class="injected">5 kg</i>',
  unitPricePaise: 40000,
  offerDiscountPaise: 4000,
});
const hostileCoffee = RegisterCatalogItemSchema.parse({
  sku: 'COF-I',
  variant: 'std',
  name: '<script>alert(1)</script>Instant coffee',
  size: '200 g',
  unitPricePaise: 24000,
  offerDiscountPaise: null,
});

const VIEWS: Readonly<Record<string, RegisterView>> = {
  'no lane': INITIAL_VIEW,
  'a refused lane request': { ...INITIAL_VIEW, laneError: 'rateLimited' },
  'a lane request on its way': { ...INITIAL_VIEW, phase: 'opening' },
  'a lane connecting': { ...INITIAL_VIEW, phase: 'connecting' },
  'a fresh basket': liveView({ basket: basketOf({ lines: [], revision: 0 }) }),
  'the sample basket with an idle warning': liveView({ sessionExpiresAt: EXPIRES_AT }),
  'a basket ready for review': liveView({ basket: sampleBasketIn('READY') }),
  'a closed basket': liveView({ basket: sampleBasketIn('CLOSED') }),
  'a refused Ready': liveView({
    recent: [
      sentCommand(
        { type: 'Ready', generation: GENERATION },
        { outcome: 'rejected', reason: 'requestOpen' },
      ),
    ],
  }),
  'a stale register feed': liveView({
    basket: basketOf({ lines: sampleBasketIn('SCANNING').lines, sourceHealth: 'stale' }),
  }),
  'a lost connection': liveView({ phase: 'reconnecting', sessionExpiresAt: EXPIRES_AT }),
  'an ended session': liveView({ phase: 'ended', serverError: 'sessionExpired' }),
  'hostile item names': liveView({
    catalog: [hostileCoffee, hostileRice],
    basket: basketOf({
      lines: [
        lineOf(hostileCoffee, { lineId: 'line-coffee', version: 5, quantity: 2 }),
        lineOf(hostileRice, { lineId: 'line-rice', version: 2, quantity: 1 }),
      ],
    }),
  }),
};

/** Every panel's rendered tree, one after another, as the screen shows them. */
function screenTree(view: RegisterView): RenderedNode[] {
  const { actions } = recorder();
  return PANELS.flatMap(([, panel]) => renderPanel(panel, view, actions));
}

describe('[F09] register panels', () => {
  it('[T16] puts the controls in reading order: lane, scan buttons, basket lines, discount, then Ready, End and Reset', () => {
    const names = controlsIn(screenTree(liveView({ sessionExpiresAt: EXPIRES_AT }))).map(
      (control) => control.name,
    );
    const line = (label: string) => [
      `New quantity of ${label}`,
      `Set quantity of ${label}`,
      `Remove ${label}`,
    ];
    expect(names).toEqual([
      'Stay signed in',
      'Scan Instant coffee, 200 g ₹240.00 each',
      'Scan Rice, 5 kg ₹400.00 each',
      'Scan Bread, 400 g ₹100.00 each',
      'Scan Tea, 250 g ₹160.00 each',
      'Scan Filter coffee, 200 g ₹260.00 each',
      ...line('Instant coffee, 200 g'),
      ...line('Rice, 5 kg'),
      ...line('Bread, 400 g'),
      ...line('Tea, 250 g'),
      'Apply ₹40.00 discount to Rice, 5 kg',
      'Ready for review',
      'End: cancel the lane',
      'Reset: cancel this basket and start a new one',
    ]);
  });

  it('[T16] every control is off unless the lane is live, except the buttons that open a new lane', () => {
    for (const phase of PHASES_NOT_LIVE) {
      const view = liveView({ phase, sessionExpiresAt: EXPIRES_AT });
      for (const control of controlsIn(screenTree(view))) {
        const opensLane = control.name === 'Start empty' || control.name === 'Load sample';
        const on = opensLane && (phase === 'noLane' || phase === 'ended');
        expect(control.disabled, `${phase}: ${control.name}`).toBe(!on);
      }
    }
  });

  it('[F09] a closed basket turns off every control but Reset', () => {
    const controls = controlsIn(screenTree(liveView({ basket: sampleBasketIn('CLOSED') })));
    expect(controls.filter((control) => !control.disabled).map((control) => control.name)).toEqual([
      'Reset: start a new basket',
    ]);
  });

  it('[T16] acts only through native buttons and forms, and names every control', () => {
    for (const [name, view] of Object.entries(VIEWS)) {
      const tree = screenTree(view);
      for (const element of elementsIn(tree)) {
        const handlers = Object.keys(element.props).filter((prop) => /^on[A-Z]/.test(prop));
        for (const handler of handlers) {
          const allowed =
            (element.type === 'button' && handler === 'onClick') ||
            (element.type === 'form' && handler === 'onSubmit');
          expect(allowed, `${name}: ${element.type} ${handler}`).toBe(true);
        }
        expect(element.props.role ?? 'status', `${name}: ${element.type}`).toBe('status');
        expect(element.props.tabIndex, `${name}: ${element.type}`).toBeUndefined();
        expect(element.props.autoFocus, `${name}: ${element.type}`).toBeUndefined();
      }
      for (const control of controlsIn(tree)) {
        expect(control.name, `${name}: a ${control.kind}`).not.toBe('');
      }
    }
  });

  it('[F09] renders every state without an inline style, a script, a heading above level three or a positive tab stop', () => {
    for (const [name, view] of Object.entries(VIEWS)) {
      for (const [panelName, panel] of PANELS) {
        const html = markup(panel, view);
        const where = `${name}, ${panelName}`;
        expect(html, where).not.toContain('style=');
        expect(html, where).not.toContain('<script');
        expect(html, where).not.toMatch(/<h[12][\s>]/);
        expect(html, where).not.toMatch(/tabindex|autofocus/i);
      }
    }
  });

  it('[F09] shows catalog and server text as text, never as markup', () => {
    for (const [name, view] of Object.entries(VIEWS)) {
      for (const [panelName, panel] of PANELS) {
        const html = markup(panel, view);
        const where = `${name}, ${panelName}`;
        expect(html, where).not.toContain('<img');
        expect(html, where).not.toContain('<i ');
        expect(html, where).not.toContain('class="injected"');
      }
    }
    const html = markup(BasketPanel, VIEWS['hostile item names'] ?? INITIAL_VIEW);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;Rice');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;Instant coffee');
  });

  it('[T16] never shows a caller transcript, and never says paid or payment', () => {
    for (const [name, view] of Object.entries(VIEWS)) {
      for (const [panelName, panel] of PANELS) {
        const html = markup(panel, view).toLowerCase();
        const where = `${name}, ${panelName}`;
        expect(html, where).not.toContain('transcript');
        expect(html, where).not.toMatch(/paid|payment/);
      }
    }
  });
});
