import { describe, expect, it } from 'vitest';

import { CALLER_OFF, CALLER_ON } from '../../session/playback/test-support.js';
import { approveAndVerify, callUnderWay, quietCall } from '../reading/in-a-call/test-support.js';
import { TEA, coalesceMs, lineOf, sendRemoval } from './key-lines-support.js';

/*
 * The correction of a value that the call has said, while the platform reports that the caller speaks,
 * in whole calls (docs/FEATURES.md, F03; docs/TEST_PLAN.md, T05, T11 and T13): while speech is not
 * paused it waits as an alert does. What the caller has asked for, and the outcome of their request,
 * wait for nobody. The alerts themselves are in `alerts/while-the-caller-speaks.test.ts`.
 */

const QUIET_MS = 1_500;
const TRACKERS = ['event', 'failClosed'] as const;

describe('[T13][F03] a value that was said changes while the caller speaks', () => {
  it.each(TRACKERS)(
    '[T13][F03] %s tracker: the correction waits until they have stopped, and for the quiet window as an alert does',
    async (tracker) => {
      const { call, resolver } = await quietCall({ tracker });
      const { h } = call;
      call.reading.setLevel('nothing', h.view());
      await call.heardOut();
      resolver.next = {
        kind: 'query',
        question: { field: 'linePrice', lineId: lineOf(h, TEA).lineId },
      };
      await h.utter('What did the tea come to?');
      await h.settle();
      expect(call.fresh()).toHaveLength(1);
      call.hear(CALLER_ON);
      h.fakes.register.scan(TEA);
      await h.settle(7_000);
      expect(call.fresh()).toEqual([]);
      call.hear(CALLER_OFF);
      await h.settle(QUIET_MS - 1);
      expect(call.fresh()).toEqual([]);
      await h.settle(1);
      expect(call.fresh()).toEqual([expect.stringMatching(/three hundred twenty rupees/u)]);
      expect(call.lines.at(-1)?.priority).toBe('alert');
    },
  );
});

describe('[T05][T11][F03] what waits for no caller', () => {
  it.each(TRACKERS)(
    '[T05][F03] %s tracker: the total that they ask for with 3, while they are reported to speak',
    async (tracker) => {
      const call = await callUnderWay({ tracker });
      call.hear(CALLER_ON);
      call.h.press('3');
      await call.h.settle();
      expect(call.fresh()).toEqual([
        'Your current total is one thousand one hundred forty rupees.',
      ]);
    },
  );

  it('[T11][F03] the outcome of their request, said for the first time', async () => {
    const call = await callUnderWay({ tracker: 'scripted' });
    call.h.fresh();
    await sendRemoval(call.h);
    await call.heardOut();
    call.hear(CALLER_ON);
    approveAndVerify(call);
    // The window in which several lines on one change become one, as ever.
    await call.h.settle(coalesceMs(call.h));
    expect(call.fresh()).toEqual([
      expect.stringMatching(/^Instant coffee is no longer on your bill\./u),
    ]);
  });
});
