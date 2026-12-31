import {
  BasketSchema,
  LineSchema,
  RegisterCatalogItemSchema,
  RequestCardSchema,
  ServerEventSchema,
} from '@hear-my-cart/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { REGISTER_SECTIONS, RegisterScreen } from './App.js';
import {
  INITIAL_VIEW,
  type PairingOfferView,
  type PairingView,
  type RegisterActions,
  type RegisterView,
} from './state/index.js';

const actions: RegisterActions = {
  openLane: () => undefined,
  send: () => null,
};

/** Builds a pairing view from a server event, so that it is one the server could send. */
function pairingFrom(event: unknown): PairingView {
  const parsed = ServerEventSchema.parse(event);
  if (parsed.type !== 'PairingState') throw new Error('expected a pairing state');
  const { generation, status, code, codeExpiresAt, voidReason } = parsed;
  return { generation, status, code, codeExpiresAt, voidReason };
}

function offerFrom(event: unknown): PairingOfferView {
  const parsed = ServerEventSchema.parse(event);
  if (parsed.type !== 'PairingOffer') throw new Error('expected a pairing offer');
  const { generation, offerId, expiresAt } = parsed;
  return { generation, offerId, expiresAt };
}

// Item names carry markup: whatever a panel shows of them must come out as text.
const rice = RegisterCatalogItemSchema.parse({
  sku: 'RIC',
  variant: 'std',
  name: '<img src=x onerror=alert(1)>Rice',
  size: '5 kg',
  unitPricePaise: 40000,
  offerDiscountPaise: 4000,
});
const coffee = RegisterCatalogItemSchema.parse({
  sku: 'COF-I',
  variant: 'std',
  name: '<i class="injected">Instant coffee</i>',
  size: '200 g',
  unitPricePaise: 24000,
  offerDiscountPaise: null,
});
const coffeeLine = LineSchema.parse({
  lineId: 'line-coffee',
  sku: 'COF-I',
  variant: 'std',
  version: 2,
  size: '200 g',
  quantity: 2,
  unitPricePaise: 24000,
  discountPaise: 0,
  extendedNetPaise: 48000,
});
const riceLine = LineSchema.parse({
  lineId: 'line-rice',
  sku: 'RIC',
  variant: 'std',
  version: 1,
  size: '5 kg',
  quantity: 1,
  unitPricePaise: 40000,
  discountPaise: 0,
  extendedNetPaise: 40000,
});
const basket = BasketSchema.parse({
  id: 'basket-one',
  generation: 1,
  mode: 'staffed',
  lane: 'Lane 7Q',
  revision: 4,
  state: 'SCANNING',
  lines: [coffeeLine, riceLine],
  totalPaise: 88000,
  sourceHealth: 'live',
});
const card = RequestCardSchema.parse({
  requestId: 'req-coffee',
  generation: 1,
  requestVersion: 2,
  kind: 'setQuantity',
  itemName: '<i class="injected">Instant coffee</i>',
  size: '200 g',
  unitPricePaise: 24000,
  existingQuantity: 2,
  requestedQuantity: 1,
  offerDiscountPaise: null,
  lineId: 'line-coffee',
  expectedLineVersion: 2,
  status: 'DELIVERED',
  origin: null,
  expiredReason: null,
  failedReason: null,
  actions: ['ApplyRequest', 'Discuss', 'Decline'],
});
const earlierCard = RequestCardSchema.parse({
  ...card,
  requestId: 'req-earlier',
  requestVersion: 3,
  status: 'EXPIRED',
  expiredReason: 'timeout',
  actions: [],
});

const LIVE_WITH_CODE: RegisterView = {
  ...INITIAL_VIEW,
  phase: 'live',
  lane: basket.lane,
  basket,
  catalog: [coffee, rice],
  pairing: pairingFrom({
    type: 'PairingState',
    generation: 1,
    status: 'issued',
    code: '482915',
    codeExpiresAt: 1_767_225_690_000,
    voidReason: null,
  }),
  cards: [earlierCard, card],
  sessionExpiresAt: 1_767_227_400_000,
};

const PENDING_CALLER: RegisterView = {
  ...LIVE_WITH_CODE,
  pairing: pairingFrom({
    type: 'PairingState',
    generation: 1,
    status: 'confirmed',
    code: null,
    codeExpiresAt: null,
    voidReason: null,
  }),
  pairingOffer: offerFrom({
    type: 'PairingOffer',
    generation: 1,
    offerId: 'offer-pending',
    expiresAt: 1_767_225_630_000,
  }),
};

const RECONNECTING: RegisterView = { ...LIVE_WITH_CODE, phase: 'reconnecting' };

const VIEWS: Readonly<Record<string, RegisterView>> = {
  'no lane': INITIAL_VIEW,
  'a live lane with a code and cards': LIVE_WITH_CODE,
  'a pending caller': PENDING_CALLER,
  'a lost connection': RECONNECTING,
};

const render = (view: RegisterView): string =>
  renderToStaticMarkup(<RegisterScreen view={view} actions={actions} />);

describe('[F09] register screen', () => {
  it('[F09] shows its sections under these level-two headings, in this order', () => {
    for (const view of Object.values(VIEWS)) {
      const headings = [...render(view).matchAll(/<h2[^>]*>([^<]*)<\/h2>/g)].map(
        (match) => match[1],
      );
      expect(headings).toEqual([
        'Lane',
        'Pairing',
        'Catalog',
        'Basket',
        'Discounts',
        'Total',
        'Requests',
        'Checkout',
        'Earlier requests',
      ]);
    }
    expect(REGISTER_SECTIONS.map((section) => section.title)).toEqual([
      'Lane',
      'Pairing',
      'Catalog',
      'Basket',
      'Discounts',
      'Total',
      'Requests',
      'Checkout',
      'Earlier requests',
    ]);
  });

  it('[F09] puts the chime setting outside every section, between Checkout and the earlier requests', () => {
    const ID = /^<section id="panel-([a-z]+)"/;
    for (const [name, view] of Object.entries(VIEWS)) {
      const html = render(view);
      expect(html.match(/<input type="checkbox"/g), name).toHaveLength(1);
      const [upToCheckout = '', after = ''] = html.split('<div class="chime-setting">');
      expect(upToCheckout.endsWith('</section>'), name).toBe(true);
      expect(ID.exec(upToCheckout.slice(upToCheckout.lastIndexOf('<section ')))?.[1], name).toBe(
        'checkout',
      );
      const [setting = '', next = ''] = after.split(/(?=<section )/);
      expect(setting, name).toContain('Play a chime when a new request arrives');
      expect(setting, name).toContain(
        'With or without the chime, each new request is shown on this page and announced.',
      );
      expect(ID.exec(next)?.[1], name).toBe('earlier');
    }
  });

  it('[F09] shows the current request as a card in Requests alone, and the one before it as an entry in Earlier requests alone', () => {
    const sections = render(LIVE_WITH_CODE).split(/(?=<section )/);
    const sectionOf = (id: string) =>
      sections.find((section) => section.startsWith(`<section id="panel-${id}"`)) ?? '';
    expect(sectionOf('requests').match(/<h3 /g)).toHaveLength(1);
    expect(sectionOf('requests')).toContain('Waiting for your decision.');
    expect(sectionOf('requests')).not.toContain('Expired');
    expect(sectionOf('earlier').match(/<li>/g)).toHaveLength(1);
    expect(sectionOf('earlier')).toContain('Expired: not approved within 2 minutes.');
    expect(sectionOf('earlier')).not.toContain('Waiting for your decision.');
    for (const id of ['lane', 'pairing', 'catalog', 'basket', 'discounts', 'total', 'checkout']) {
      expect(sectionOf(id), id).not.toContain('Expired: not approved');
    }
  });

  it('[F09] labels each section with its own heading', () => {
    const html = render(LIVE_WITH_CODE);
    const sections = [
      ...html.matchAll(/<section [^>]*aria-labelledby="([^"]+)"[^>]*>\s*<h2 id="([^"]+)"/g),
    ];
    expect(sections).toHaveLength(REGISTER_SECTIONS.length);
    for (const [, labelledBy, headingId] of sections) expect(labelledBy).toBe(headingId);
    expect(new Set(sections.map((match) => match[1])).size).toBe(sections.length);
  });

  it('[F09] renders every state of the lane without an inline style attribute or script', () => {
    for (const [name, view] of Object.entries(VIEWS)) {
      const html = render(view);
      expect(html, name).not.toContain('style=');
      expect(html, name).not.toContain('<script');
    }
  });

  it('[T15] shows text from the server and the catalog as text, never as markup', () => {
    for (const [name, view] of Object.entries(VIEWS)) {
      const html = render(view);
      expect(html, name).not.toContain('<img src=x');
      expect(html, name).not.toContain('class="injected"');
    }
  });

  it('[T16] never renders a caller transcript', () => {
    for (const [name, view] of Object.entries(VIEWS)) {
      expect(render(view).toLowerCase(), name).not.toContain('transcript');
    }
  });
});
