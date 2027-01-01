import { RequestSchema, type Request } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  createFakeFacades,
  type FakeFacades,
} from '../../../../../../tests/support/fake-facade/index.js';
import { createFakeIntentProvider } from '../../../ai/index.js';
import { createLineCapture, createLogger } from '../../../logging/index.js';
import type { BasketView } from '../../../services/facade.js';
import { configFor } from '../controller/test-support.js';
import { createOutcomesDialog, type OutcomeAnnouncement, type OutcomeLine } from './index.js';

/*
 * The two lines of the outcomes dialog that wait until a question is answered, asked of the dialog
 * alone (docs/FEATURES.md, F05, F06 and F08; docs/TEST_PLAN.md, T05, T06 and T13): the review total,
 * and that it no longer stands. Each makes its notes as it is given words: what the shopper knows, and
 * the total that the status of a request owes for it. When those words do not go out, since a question
 * came to wait meanwhile, the notes are undone.
 *
 * The sample bill has two packets of instant coffee, and one each of rice, bread and tea, for one
 * thousand one hundred forty rupees; with one packet it comes to nine hundred.
 */

const READY = 'Your basket is marked ready for checkout.';
const NO_LONGER =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';
const FIVE_UNITS = 'Four different items are on your bill, five units in all.';
const FOUR_UNITS = 'Four different items are on your bill, four units in all.';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
const TOTAL_900 = 'Your current total is nine hundred rupees.';
const EVERY_ITEM = 'Shall I read every item?';
const STATES_TOTAL = { field: 'total' };

interface Bench {
  readonly register: FakeFacades['register'];
  /** The one line for what the call hears. */
  readonly line: (announcement: OutcomeAnnouncement, asked?: boolean) => OutcomeLine;
  /** The words of a line that is sent now, in a call that reads its bill; `said` was said meanwhile. */
  readonly words: (line: OutcomeLine, said?: readonly string[]) => string;
  /** The cashier applies a request: one packet of coffee, or the offer on rice. The request then. */
  readonly applied: (sku?: 'COF-I' | 'RIC') => Request;
}

function bench(): Bench {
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
    facades: fakes,
  });
  const view = (): BasketView => fakes.query.view();
  return {
    register: fakes.register,
    line: (announcement, asked) => {
      const [line, ...more] = dialog.heard(announcement, asked).lines;
      if (line === undefined || more.length > 0) throw new Error('Not one line.');
      return line;
    },
    words: (line, said = []) =>
      line.render(
        true,
        view,
        false,
        () => true,
        false,
        (sentence) => said.includes(sentence),
      ),
    applied: (sku = 'COF-I') => {
      const coffee = sku === 'COF-I';
      const before = fakes.register.line(sku);
      if (coffee) fakes.register.setQuantity(sku, 1);
      else fakes.register.setDiscount(sku, 4_000);
      const after = fakes.register.line(sku);
      const now = view();
      if (before === null || after === null || !now.available) throw new Error('No such item.');
      return RequestSchema.parse({
        requestId: 'held-line-request',
        version: 1,
        basketId: 'fake-basket',
        generation: 1,
        lineId: before.lineId,
        kind: coffee ? 'setQuantity' : 'discountReview',
        expected: {
          lineVersion: before.version,
          quantity: before.quantity,
          unitPricePaise: before.unitPricePaise,
          discountPaise: before.discountPaise,
        },
        proposedQuantity: coffee ? 1 : null,
        status: 'VERIFIED',
        decision: 'approved',
        commandId: 'held-line-command',
        origin: 'COMMAND',
        expiredReason: null,
        failedReason: null,
        observed: {
          revision: now.revision,
          lineVersion: after.version,
          quantity: after.quantity,
          discountPaise: after.discountPaise,
        },
        timestamps: { queuedAt: 1, approvedAt: 1, closedAt: 1, updatedAt: 1 },
      });
    },
  };
}

/** The basket is marked ready, and the line for it, not worded yet. */
const ready = (b: Bench): OutcomeLine => {
  b.register.setState('READY');
  return b.line({ kind: 'basketReady' });
};

/** The basket that is marked ready is edited, and the line for it, not worded yet. */
const edited = (b: Bench, edit: () => void): OutcomeLine => {
  b.register.setState('SCANNING');
  edit();
  return b.line({ kind: 'reviewWithdrawn' });
};
const oneCoffee = (b: Bench) => () => b.register.setQuantity('COF-I', 1);

describe('[T06][F05] which lines of the outcomes dialog wait for an answer', () => {
  it('[T06][F05][F06] the review total that the cashier brings, and that it no longer stands; not the one that the caller asked for, nor any other line', () => {
    const b = bench();
    expect(b.line({ kind: 'basketReady' }).byItself).toBe(true);
    expect(b.line({ kind: 'reviewWithdrawn' }).byItself).toBe(true);
    expect(b.line({ kind: 'basketReady' }, true).byItself).toBeUndefined();
    const others: readonly OutcomeAnnouncement[] = [
      { kind: 'requestStatus', request: b.applied() },
      { kind: 'checkoutCompleted' },
      { kind: 'laneEnded', reason: 'laneReset' },
    ];
    for (const announcement of others) {
      expect(b.line(announcement).byItself, announcement.kind).toBeUndefined();
    }
  });
});

describe('[T05][T06] words that did not go out, since a question came to wait', () => {
  it('[T05][T06][F05][F06] of the review total: the shopper does not know of it, so an edit then tells them nothing of it', () => {
    const b = bench();
    const review = ready(b);
    expect(b.words(review)).toBe(`${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`);
    review.waits?.(true);
    const withdrawn = edited(b, oneCoffee(b));
    withdrawn.waits?.(false);
    expect(b.words(withdrawn)).toBe('');
    expect(b.words(review)).toBe('');
    expect(review.states?.()).toEqual([]);
  });

  it('[T05][T06][F05][F06] of the review total that went out, and waits to be said once more: the shopper knows of it, and the edit is told', () => {
    const b = bench();
    const review = ready(b);
    b.words(review);
    review.waits?.(false);
    const withdrawn = edited(b, oneCoffee(b));
    expect(b.words(withdrawn)).toBe(`${NO_LONGER} ${TOTAL_900}`);
    expect(withdrawn.states?.()).toEqual([STATES_TOTAL]);
  });

  it('[T05][F03] of the review total that was cut off, on a basket that is edited before it is said again: nothing by itself, and words when the shopper asks for it', () => {
    const b = bench();
    const review = ready(b);
    b.words(review);
    review.waits?.(false);
    b.words(edited(b, oneCoffee(b)));
    expect(b.words(review), 'by itself').toBe('');
    expect(b.words(review), 'asked for with 7').toContain(TOTAL_900);
  });

  it('[T05][T06][F05][F06] of the line on the edit: it is said whole once the question is over, and the next one only after another review total', () => {
    const b = bench();
    b.words(ready(b));
    const withdrawn = edited(b, oneCoffee(b));
    expect(b.words(withdrawn)).toBe(`${NO_LONGER} ${TOTAL_900}`);
    withdrawn.waits?.(true);
    expect(b.words(withdrawn)).toBe(`${NO_LONGER} ${TOTAL_900}`);
    const next = b.line({ kind: 'reviewWithdrawn' });
    next.waits?.(false);
    expect(b.words(next)).toBe('');
  });

  /** A request is applied on a ready basket: the line on the edit, and the one on the request. */
  function appliedAtReady(b: Bench, sku: 'COF-I' | 'RIC'): [OutcomeLine, OutcomeLine] {
    b.words(ready(b));
    let request: Request | undefined;
    const withdrawn = edited(b, () => {
      request = b.applied(sku);
    });
    if (request === undefined) throw new Error('No request was applied.');
    return [withdrawn, b.line({ kind: 'requestStatus', request })];
  }

  it('[T06][T13][F06][F08] of the line on the edit that an approved request made, which left the total to the outcome: the outcome is said first then and has told the total, so it is given once', () => {
    const b = bench();
    const [withdrawn, outcome] = appliedAtReady(b, 'COF-I');
    expect(b.words(withdrawn), 'it leaves the total to the outcome').toBe(NO_LONGER);
    withdrawn.waits?.(true);
    const said = b.words(outcome);
    expect(said).toBe(`Your bill now shows one packet. ${TOTAL_900}`);
    expect(b.words(withdrawn, [TOTAL_900])).toBe(NO_LONGER);
    expect(withdrawn.states?.()).toEqual([]);
  });

  it.each([
    { how: 'went out', unsaid: false, total: true },
    { how: 'did not go out, as a question came to wait', unsaid: true, total: false },
  ])(
    '[T06][T13][F06][F08] the same, whose words $how, and the change is undone before the outcome, whose own words give no total: only an outcome that owes the total adds it',
    ({ unsaid, total }) => {
      const b = bench();
      const [withdrawn, outcome] = appliedAtReady(b, 'RIC');
      expect(b.words(withdrawn)).toBe(NO_LONGER);
      withdrawn.waits?.(unsaid);
      b.register.setDiscount('RIC', 0);
      const confirmed = 'The register confirmed your request.';
      expect(b.words(outcome)).toBe(total ? `${confirmed} ${TOTAL}` : confirmed);
      if (!unsaid) return;
      expect(b.words(withdrawn), 'the line that waited gives it itself').toBe(
        `${NO_LONGER} ${TOTAL}`,
      );
      expect(withdrawn.states?.()).toEqual([STATES_TOTAL]);
    },
  );
});

describe('[T05][T13] a review total that waited, and what was told meanwhile', () => {
  it.each([
    { said: [TOTAL], words: `${READY} ${FIVE_UNITS} ${EVERY_ITEM}`, total: false, count: true },
    { said: [FIVE_UNITS], words: `${READY} ${TOTAL} ${EVERY_ITEM}`, total: true, count: false },
    { said: [FIVE_UNITS, TOTAL], words: `${READY} ${EVERY_ITEM}`, total: false, count: false },
    {
      said: [FOUR_UNITS, TOTAL_900],
      words: `${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`,
      total: true,
      count: true,
    },
  ])(
    '[T05][T13][F03][F05] $said was said: it gives $words, and states what it gives',
    ({ said, words, total, count }) => {
      const b = bench();
      const review = ready(b);
      review.waits?.(false);
      expect(b.words(review, said)).toBe(words);
      const states = review.states?.() ?? [];
      expect(states.some(({ field }) => field === 'total')).toBe(total);
      expect(states.some(({ field }) => field !== 'total')).toBe(count);
      // Said again, it is whole.
      expect(b.words(review, said)).toBe(`${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`);
    },
  );

  it('[T05][F05] one that did not wait leaves nothing out', () => {
    const b = bench();
    expect(b.words(ready(b), [FIVE_UNITS, TOTAL])).toBe(
      `${READY} ${FIVE_UNITS} ${TOTAL} ${EVERY_ITEM}`,
    );
  });
});
