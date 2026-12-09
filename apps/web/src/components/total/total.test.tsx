import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW } from '../../state/view.js';
import {
  COFFEE_LINE,
  PHASES_NOT_LIVE,
  SAMPLE_BASKET,
  basketOf,
  liveView,
  markup,
  sampleBasketIn,
  textOf,
} from '../basket/test-support.js';
import { TotalPanel } from './index.js';

const textFor = (view: Parameters<typeof markup>[1]) => textOf(markup(TotalPanel, view));

describe('TotalPanel', () => {
  it('[F09] shows the running total in rupees', () => {
    expect(textFor(liveView())).toContain('Running total: ₹1,140.00');
    const oneCoffee = basketOf({ lines: [COFFEE_LINE] });
    expect(textFor(liveView({ basket: oneCoffee }))).toContain('Running total: ₹480.00');
  });

  it('[F09] shows a zero running total for an empty basket', () => {
    const empty = basketOf({ lines: [], revision: 0 });
    expect(textFor(liveView({ basket: empty }))).toContain('Running total: ₹0.00');
  });

  it('[T16] gives the basket state in words', () => {
    expect(textFor(liveView({ basket: sampleBasketIn('SCANNING') }))).toContain(
      'Basket state: Scanning',
    );
    expect(textFor(liveView({ basket: sampleBasketIn('READY') }))).toContain(
      'Basket state: Ready for review',
    );
    expect(textFor(liveView({ basket: sampleBasketIn('CLOSED') }))).toContain(
      'Basket state: Closed',
    );
  });

  it("[T16] gives the register feed's health in words", () => {
    expect(textFor(liveView())).toContain('Register feed: Live');
    const stale = basketOf({ lines: SAMPLE_BASKET.lines, sourceHealth: 'stale' });
    expect(textFor(liveView({ basket: stale }))).toContain(
      'Register feed: Stale: no recent heartbeat from the register',
    );
  });

  it('[T16] puts the total, the state and the feed health each in a polite status region', () => {
    const html = markup(TotalPanel, liveView());
    const regions = [...html.matchAll(/<p role="status"[^>]*>([\s\S]*?)<\/p>/g)].map((match) =>
      textOf(match[1] ?? ''),
    );
    expect(regions).toEqual([
      'Running total: ₹1,140.00',
      'Basket state: Scanning',
      'Register feed: Live',
    ]);
    expect(html).not.toMatch(/tabindex|autofocus/i);
  });

  it('[F09] says the figures may be out of date unless the lane is live', () => {
    expect(textFor(liveView())).not.toContain('may be out of date');
    for (const phase of PHASES_NOT_LIVE) {
      expect(textFor(liveView({ phase })), phase).toContain(
        'These are the last figures the server sent. They may be out of date.',
      );
    }
  });

  it('[F09] says when no basket has arrived yet', () => {
    expect(textFor(INITIAL_VIEW)).toBe(
      'No basket yet. The running total appears when the lane connects.',
    );
  });
});
