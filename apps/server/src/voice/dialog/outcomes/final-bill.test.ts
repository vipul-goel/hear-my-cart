import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import { createFakeIntentProvider } from '../../../ai/index.js';
import { createLineCapture, createLogger } from '../../../logging/index.js';
import type { VoiceFacades } from '../../../services/facade.js';
import { configFor } from '../controller/test-support.js';
import {
  createOutcomesDialog,
  type OutcomeAnnouncement,
  type OutcomeWords,
  type OutcomesDialog,
  type ReadyUnheard,
} from './index.js';

/*
 * The words that end a completed checkout, asked of the outcomes dialog alone (docs/FEATURES.md, F03;
 * docs/EDGE_CASES.md, EC-READY-16; docs/TEST_PLAN.md, T04, T05 and T11): the closing words, and before
 * them the final bill when the conversation says that the line at Ready was not heard.
 *
 * The sample bill has two packets of instant coffee, and one each of rice, bread and tea, for one
 * thousand one hundred forty rupees.
 */

const UNITS = 'Four different items are on your bill, five units in all.';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const CLOSING =
  'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.';
const COMPLETED: OutcomeAnnouncement = { kind: 'checkoutCompleted' };

interface Bench {
  readonly fakes: FakeFacades;
  readonly dialog: OutcomesDialog;
}

function bench(change: (fakes: FakeFacades) => Partial<VoiceFacades> = () => ({})): Bench {
  const scheduler = createFakeScheduler(1_000_000);
  const fakes = createFakeFacades({ clock: scheduler, start: 'linked' });
  const config = configFor();
  const logger = createLogger({ destination: createLineCapture().destination });
  const dialog = createOutcomesDialog({
    call: fakes.callHandle,
    config,
    logger,
    clock: scheduler,
    scheduler,
    intents: createFakeIntentProvider({
      clock: scheduler,
      scheduler,
      logger,
      timeoutMs: config.timing.modelTimeoutMs,
    }),
    facades: { ...fakes, ...change(fakes) },
  });
  return { fakes, dialog };
}

const closed = (b: Bench): Bench => {
  b.fakes.register.setState('READY');
  b.fakes.register.setState('CLOSED');
  return b;
};

/** The line at Ready was not heard, and these sentences were told since. */
const unheard = (told: readonly string[] = [], counts = true): ReadyUnheard => ({
  told: (sentence) => told.includes(sentence),
  counts,
});

/** The lines as they are sent, when the link has ended and the bill cannot be read any more. */
const said = ({ lines }: OutcomeWords): string[] =>
  lines.map(({ render }) => render(true, () => ({ available: false, reason: 'notLinked' }), false));

describe('[F03][T11] the words that end a completed checkout', () => {
  it('[F03][T11] the line at Ready was not heard: the final bill, then the closing words, both answers, and the end', () => {
    const words = closed(bench()).dialog.heard(COMPLETED, false, unheard());
    expect(said(words)).toEqual([`${UNITS} ${TOTAL}`, CLOSING]);
    expect(words.lines.map(({ priority }) => priority)).toEqual(['answer', 'answer']);
    expect(words.then).toBe('end');
  });

  it.each([
    { how: 'left out', given: undefined },
    { how: 'null', given: null },
  ])('[F03][T11] it was heard ($how): the closing words alone', ({ given }) => {
    const words = closed(bench()).dialog.heard(COMPLETED, false, given);
    expect(said(words)).toEqual([CLOSING]);
    expect(words.then).toBe('end');
  });

  it('[F03][T05] from the bill as it was completed, whatever becomes of the basket before the line is sent', () => {
    const b = bench();
    b.fakes.register.setQuantity('TEA', 0);
    const words = closed(b).dialog.heard(COMPLETED, false, unheard());
    b.fakes.pairing.endLink('sessionEnded');
    expect(said(words)).toEqual([
      'Three different items are on your bill, four units in all. One item was taken off your bill, tea. Your current total is nine hundred eighty rupees.',
      CLOSING,
    ]);
  });

  it.each([
    { told: [TOTAL], left: [UNITS] },
    { told: [UNITS], left: [TOTAL] },
    { told: [UNITS, TOTAL], left: [] },
    { told: ['Your current total is nine hundred rupees.'], left: [`${UNITS} ${TOTAL}`] },
  ])('[F03][T05] $told was told since: $left is left of it', ({ told, left }) => {
    const words = closed(bench()).dialog.heard(COMPLETED, false, unheard(told));
    expect(said(words)).toEqual([...left, CLOSING]);
  });

  it('[F03][T05] on a call that does not read its bill: the total alone, as in its line at Ready', () => {
    const words = closed(bench()).dialog.heard(COMPLETED, false, unheard([], false));
    expect(said(words)).toEqual([TOTAL, CLOSING]);
  });

  it('[F03][T05] with nothing left on the bill: that it is empty, and its total', () => {
    const b = bench();
    for (const sku of ['COF-I', 'RIC', 'BRD', 'TEA'] as const) b.fakes.register.setQuantity(sku, 0);
    expect(said(closed(b).dialog.heard(COMPLETED, false, unheard()))).toEqual([
      'Four items were taken off your bill, instant coffee, rice, bread and tea. No items are on the bill. Your current total is zero rupees.',
      CLOSING,
    ]);
  });

  it('[F03][T05] the store does not vouch for its prices: no amount is given as the total', () => {
    const b = bench();
    b.fakes.register.setCompleteness({ prices: false, discounts: true });
    const [bill, ...rest] = said(closed(b).dialog.heard(COMPLETED, false, unheard()));
    expect(bill).toContain(UNITS);
    expect(bill).not.toContain('marked ready');
    expect(bill).not.toContain(TOTAL);
    expect(rest).toEqual([CLOSING]);
  });
});

describe('[F03][T04] the bill cannot be read as the checkout is completed', () => {
  it.each(['gap', 'stale'] as const)(
    '[F03][T04] the view is not available (%s): the closing words alone',
    (reason) => {
      const b = closed(bench());
      b.fakes.register.setAvailability(reason);
      expect(said(b.dialog.heard(COMPLETED, false, unheard()))).toEqual([CLOSING]);
    },
  );

  it('[F03][T04] reading it fails: the same, and the call still ends', () => {
    const b = bench(({ query }) => ({
      query: {
        ...query,
        view: () => {
          throw new Error('The view cannot be read.');
        },
      },
    }));
    const words = closed(b).dialog.heard(COMPLETED, false, unheard());
    expect(said(words)).toEqual([CLOSING]);
    expect(words.then).toBe('end');
  });
});

describe('[F03][T04] every other end of the checkout', () => {
  it.each(['laneReset', 'laneCancelled', 'sessionEnded'] as const)(
    '[F03][T04] %s: the words of it alone, also when the line at Ready was not heard',
    (reason) => {
      const ended: OutcomeAnnouncement = { kind: 'laneEnded', reason };
      const words = bench().dialog.heard(ended, false, unheard());
      expect(said(words)).toEqual(said(bench().dialog.heard(ended)));
      expect(said(words).join(' ')).not.toContain(TOTAL);
      expect(words.then).toBe('end');
    },
  );
});
