import {
  EXPIRED_REASONS,
  isOpenRequestStatus,
  type Request,
  type RequestStatus,
} from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeFacades } from '../../../../../../tests/support/fake-facade/index.js';
import { createFakeIntentProvider } from '../../../ai/index.js';
import { createLineCapture, createLogger } from '../../../logging/index.js';
import type { BasketView, VoiceFacades } from '../../../services/facade.js';
import { statedByStatus } from '../../session/facts/index.js';
import { requestStatusAnswer } from '../../templates/query/index.js';
import {
  MORE_SHAPES,
  MORE_STATUSES,
  SKU,
  UNAVAILABLE,
  additionRequest,
  line,
  lineIdOf,
  moreRequests,
  sampleLines,
  sampleView,
  topicRequest,
} from '../../templates/query/test-support.js';
import { configFor } from '../controller/test-support.js';
import { lineChangeKey } from '../types.js';
import { createOutcomesDialog, type OutcomeAnnouncement, type OutcomeLine } from './index.js';

/*
 * The outcomes dialog for the two kinds of request that change no line of the bill: an item asked to
 * be added, and a topic for the cashier (docs/FEATURES.md, F06 and section 7.4; docs/TEST_PLAN.md,
 * T08, T10 and T14). Asked of the dialog alone: every line that it gives for an announcement, with
 * its words, its coalescing key and the facts it states. The words of each status are the status
 * template's, and `templates/query/status.test.ts` has them in full.
 */

const ONE = 'one packet of filter coffee, two hundred sixty rupees.';
const TOTAL = 'Your current total is one thousand four hundred rupees.';
const WITHDRAWN =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';

type Parts = Parameters<typeof sampleView>[0];

/** The sample bill with this many packets of filter coffee on a line of their own. */
const withAdded = (quantity = 1, parts: Parts = {}): BasketView =>
  sampleView({ lines: [...sampleLines(), line(SKU.filterCoffee, { quantity })], ...parts });

type Options = Parameters<typeof additionRequest>[1];

const addition = (status: RequestStatus, options: Options = {}): Request =>
  additionRequest(status, { sku: SKU.filterCoffee, quantity: 1, ...options });
const aboutTheTea = (status: RequestStatus): Request =>
  topicRequest(status, { lineId: lineIdOf(SKU.tea) });

/** The outcomes dialog of a call whose latest request and bill are the ones the test sets. */
function bench(latest: Request | null, view: BasketView = sampleView()) {
  const scheduler = createFakeScheduler(1_000_000);
  const fakes = createFakeFacades({ clock: scheduler, start: 'linked' });
  const now = { latest, view };
  const facades: VoiceFacades = {
    query: {
      view: () => now.view,
      onNotice: (listener) => fakes.query.onNotice(listener),
      close: () => {
        fakes.query.close();
      },
    },
    draft: fakes.draft,
    request: {
      latest: () => now.latest,
      open: () =>
        now.latest !== null && isOpenRequestStatus(now.latest.status) ? now.latest : null,
      submit: (consent) => fakes.request.submit(consent),
      withdraw: (consent) => fakes.request.withdraw(consent),
    },
    session: fakes.session,
  };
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
    facades,
  });
  const given = (announcement: OutcomeAnnouncement): readonly OutcomeLine[] =>
    dialog.heard(announcement).lines;
  return {
    now,
    given,
    /** The one line given for the status of the latest request. */
    status(): OutcomeLine {
      if (now.latest === null) throw new Error('expected a request');
      const [only, ...more] = given({ kind: 'requestStatus', request: now.latest });
      if (only === undefined || more.length > 0) throw new Error('expected one line');
      return only;
    },
    /** The words of a line as it is sent now, while speech is on. */
    say: (said: OutcomeLine): string => said.render(true, () => now.view, false),
  };
}

describe('[T08] the outcome of an item asked to be added', () => {
  const observed = lineChangeKey(lineIdOf(SKU.filterCoffee), 1);

  it.each([
    ['approved', 'COMMAND', `Your bill now shows ${ONE} ${TOTAL}`, ['linePrice', 'total']],
    [
      'scanned by hand',
      'MANUAL',
      `Your bill already shows ${ONE} ${TOTAL}`,
      ['linePrice', 'total'],
    ],
  ] as const)(
    '[T08] verified, %s: one line under the key of the write that put the item on the bill, so that no other line tells that write',
    (_name, origin, words, fields) => {
      const request = addition('VERIFIED', { origin });
      const b = bench(request, withAdded());
      const said = b.status();
      expect(said).toMatchObject({
        priority: 'outcome',
        coalesceKey: observed,
        verifiedAt: request.timestamps.closedAt,
      });
      expect(b.say(said)).toBe(words);
      expect(said.states?.().map(({ field }) => field)).toEqual(fields);
    },
  );

  it('[T09] closed because the bill shows another number: under the key of that line, and under none when the item is off the bill', () => {
    const more = bench(addition('STALE', { shown: 2 }), withAdded(2));
    const said = more.status();
    expect(said.coalesceKey).toBe(observed);
    expect(said.verifiedAt).toBeUndefined();
    expect(more.say(said)).toBe(
      'Your request for one packet of filter coffee was closed. Your bill shows two packets of filter coffee, five hundred twenty rupees. You can make a new request.',
    );
    const none = bench(addition('STALE', { shown: null }));
    expect(none.status().coalesceKey).toBeUndefined();
  });

  it.each([
    ['approved', 'COMMAND', 'now'],
    ['scanned by hand', 'MANUAL', 'already'],
  ] as const)(
    '[T10] %s on a basket that was marked ready: that the review total no longer stands, without the total, then the outcome with it',
    (_name, origin, since) => {
      const b = bench(addition('VERIFIED', { origin }), withAdded());
      const [withdrawn] = b.given({ kind: 'reviewWithdrawn' });
      const status = b.status();
      if (withdrawn === undefined) throw new Error('expected a line');
      expect([b.say(withdrawn), b.say(status)]).toEqual([
        WITHDRAWN,
        `Your bill ${since} shows ${ONE} ${TOTAL}`,
      ]);
      expect(withdrawn.states?.()).toEqual([]);
    },
  );

  it('[T10] closed on such a basket because the bill shows another number: its words give no total, so the first line keeps it', () => {
    const b = bench(addition('STALE', { quantity: 2, shown: 1 }), withAdded());
    const [withdrawn] = b.given({ kind: 'reviewWithdrawn' });
    const status = b.status();
    if (withdrawn === undefined) throw new Error('expected a line');
    expect(b.say(withdrawn)).toBe(`${WITHDRAWN} ${TOTAL}`);
    expect(b.say(status)).not.toContain('total');
  });

  it('[T14] once the lane has ended, every outcome of it is worded as for a call with no bill: no item and no amount', () => {
    const settled = MORE_STATUSES['an addition'].filter((status) => !isOpenRequestStatus(status));
    for (const status of settled) {
      for (const request of moreRequests('an addition', status)) {
        const b = bench(request, withAdded());
        b.given({ kind: 'laneEnded', reason: 'laneReset' });
        const words = b.say(b.status());
        expect(words).toBe(requestStatusAnswer(request, UNAVAILABLE.notLinked));
        expect(words).not.toMatch(/coffee|rupee/iu);
      }
    }
  });
});

describe('[F06] the outcome of either kind, in every status', () => {
  it.each(MORE_SHAPES)(
    '[F06] %s: one outcome line with the words and the facts of its status, and none for an approval that waits',
    (shape) => {
      for (const mode of ['staffed', 'solo'] as const) {
        for (const view of [sampleView({ mode }), withAdded(1, { mode }), UNAVAILABLE.stale]) {
          for (const status of MORE_STATUSES[shape]) {
            for (const request of moreRequests(shape, status)) {
              const b = bench(request, view);
              if (status === 'APPROVED_PENDING') {
                expect(b.given({ kind: 'requestStatus', request })).toEqual([]);
                continue;
              }
              const said = b.status();
              expect(said.priority).toBe('outcome');
              expect(b.say(said)).toBe(requestStatusAnswer(request, view));
              expect(said.states?.()).toEqual(statedByStatus(request, view));
              if (shape !== 'an addition') expect(said.coalesceKey).toBeUndefined();
            }
          }
        }
      }
    },
  );

  it('[F06] to discuss: an addition is spoken of as a request for its item, a topic in the words of its kind', () => {
    const b = bench(addition('DISCUSS'));
    expect(b.say(b.status())).toBe(
      'The cashier would like to check your request for filter coffee with you.',
    );
  });

  it('[F06] a topic that the cashier closed: what the cashier did, and in a solo demo that nobody acts on it', () => {
    for (const request of [
      aboutTheTea('REVIEWED_NO_CHANGE'),
      topicRequest('REVIEWED_NO_CHANGE', { topic: 'bag' }),
    ]) {
      const staffed = bench(request);
      expect(staffed.say(staffed.status())).toBe('The cashier marked your request as done.');
      const solo = bench(request, sampleView({ mode: 'solo' }));
      expect(solo.say(solo.status())).toBe(
        'The simulated cashier has seen your request. In this demo nobody acts on it.',
      );
    }
  });
});

describe('[F08] a refused Ready or End, and the end of the lane, with either kind open', () => {
  const OPEN = [
    ['an addition', addition('DELIVERED'), ' for filter coffee'],
    ['a topic about a line', aboutTheTea('DELIVERED'), ' for tea'],
    ['a topic alone', topicRequest('DELIVERED', { topic: 'bag' }), ''],
  ] as const;

  it.each(OPEN)(
    '[F08] %s: the refusal names the item the request is about, if there is one',
    (_name, request, forItem) => {
      const { requestId } = request;
      const b = bench(request);
      const sayAll = (action: 'ready' | 'end'): string[] =>
        b.given({ kind: 'closeBlocked', requestId, action }).map((said) => b.say(said));
      expect(sayAll('ready')).toEqual([
        `Your basket cannot be marked ready yet, because your request${forItem} is still open. You can ask for its status.`,
      ]);
      b.now.view = sampleView({ state: 'READY' });
      expect(sayAll('end')).toEqual([
        `The checkout cannot be finished yet, because your request${forItem} is still open. You can ask for its status.`,
      ]);
      b.now.view = UNAVAILABLE.stale;
      expect(sayAll('end')).toEqual([
        'The checkout cannot be finished yet, because your request is still open. You can ask for its status.',
      ]);
    },
  );

  it.each(['APPROVED_PENDING', 'UNCERTAIN'] as const)(
    '[T14] an addition that is %s as the lane ends: that the register has not confirmed it, with its item, then the end',
    (status) => {
      const [first, last, ...more] = bench(addition(status)).given({
        kind: 'laneEnded',
        reason: 'laneReset',
      });
      expect(more).toEqual([]);
      const nothing = (): BasketView => UNAVAILABLE.notLinked;
      expect(first?.render(true, nothing, false)).toBe(
        'Your request for filter coffee was approved, but the register has not confirmed the change. Please check with the cashier.',
      );
      expect(last?.render(true, nothing, false)).toMatch(/^The cashier reset this checkout/u);
    },
  );

  it('[T14] a topic that is open as the lane ends gives no line of its own: its cancellation comes as its status', () => {
    for (const status of ['QUEUED', 'DELIVERED', 'DISCUSS'] as const) {
      for (const request of [topicRequest(status), aboutTheTea(status)]) {
        expect(bench(request).given({ kind: 'laneEnded', reason: 'laneReset' })).toHaveLength(1);
      }
    }
    for (const expiredReason of EXPIRED_REASONS) {
      const words = bench(topicRequest('EXPIRED', { expiredReason }));
      expect(words.say(words.status())).not.toMatch(/change|on the register/iu);
    }
  });
});
