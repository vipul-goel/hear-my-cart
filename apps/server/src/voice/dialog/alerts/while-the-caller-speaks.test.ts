import { describe, expect, it } from 'vitest';

import { SPEAKING_AT_MOST_MS } from '../../session/index.js';
import { CALLER_OFF, CALLER_ON, prompt } from '../../session/playback/test-support.js';
import { BREAD, COFFEE, RICE, lineOf } from '../controller/key-lines-support.js';
import { quietCall, type CallThatReads, type SentLine } from '../reading/in-a-call/test-support.js';

/*
 * An alert and an announcement of the watched line while the platform reports that the caller speaks,
 * in whole calls (docs/FEATURES.md, F03, acceptance criterion 9; docs/EDGE_CASES.md, EC-SPEECH-09;
 * docs/TEST_PLAN.md, T05). The calls read only totals, so that the alerts tell the changes and the
 * reading has the total to say after them: each of the two waits for the caller, and they wait for the
 * same 10 seconds and not for one after the other.
 *
 * The sample bill has two packets of instant coffee, and one each of rice, bread and tea.
 */

const QUIET_MS = 1_500;
const TRACKERS = ['event', 'failClosed'] as const;
type Tracker = (typeof TRACKERS)[number];

interface Change {
  readonly name: string;
  readonly make: (call: CallThatReads) => void;
  readonly alert: string;
  readonly total: string;
}

const CHANGES: readonly Change[] = [
  {
    name: 'a repeat alert',
    make: ({ h }) => h.fakes.register.scan(BREAD),
    alert: 'Two loaves of bread are on the register.',
    total: 'Your current total is one thousand two hundred forty rupees.',
  },
  {
    name: 'a discount alert',
    make: ({ h }) => h.fakes.register.setDiscount(RICE, 4_000),
    alert: 'Rice now has a discount of forty rupees.',
    total: 'Your current total is one thousand one hundred rupees.',
  },
  {
    name: 'an announcement of the watched line',
    make: ({ h }) => h.fakes.register.setQuantity(COFFEE, 1),
    alert: 'One packet of instant coffee is on the register.',
    total: 'Your current total is nine hundred rupees.',
  },
];
const CASES = TRACKERS.flatMap((tracker) => CHANGES.map((change) => ({ tracker, ...change })));

/** A call that follows its coffee, with both kinds of alert on and only totals read. */
async function callWithAlerts(tracker: Tracker): Promise<CallThatReads> {
  const { call, resolver } = await quietCall({ tracker });
  const { h } = call;
  resolver.next = { kind: 'watch', lineId: lineOf(h, COFFEE).lineId };
  await h.utter('Follow the coffee.');
  resolver.next = { kind: 'alerts', repeats: true, discounts: true };
  await h.utter('Tell me about repeats and discounts.');
  resolver.next = {
    kind: 'query',
    question: { field: 'unitPrice', lineId: lineOf(h, RICE).lineId },
  };
  call.reading.setLevel('totals', h.view());
  await call.heardOut();
  return call;
}

/** The lines sent since there were so many, each with the milliseconds from this moment. */
const since = ({ lines }: CallThatReads, from: number, at: number): [number, SentLine][] =>
  lines.slice(from).map((line) => [line.at - at, line]);

describe('[T05][F03] an alert in a whole call, and a caller who is reported to speak', () => {
  it.each(CASES)(
    '[T05][F03] $tracker tracker, $name: nothing until they have stopped and the quiet window is over, then the alert, and then the total',
    async ({ tracker, make, alert, total }) => {
      const call = await callWithAlerts(tracker);
      const { h } = call;
      call.hear(CALLER_ON);
      make(call);
      await h.settle(8_000);
      expect(call.fresh()).toEqual([]);
      call.hear(CALLER_OFF);
      await h.settle(QUIET_MS - 1);
      expect(call.fresh()).toEqual([]);
      await h.settle(1);
      expect(call.fresh()).toEqual([alert]);
      expect(await call.heardOut()).toEqual([total]);
    },
  );

  it.each(CASES)(
    '[T05][F03] $tracker tracker, $name, and the report that they have stopped is lost: the alert after 10 seconds, and the total as soon after it as without the caller, not 10 seconds later',
    async ({ tracker, make, alert, total }) => {
      const run = async (speaks: boolean): Promise<[number, SentLine][]> => {
        const call = await callWithAlerts(tracker);
        const at = call.h.scheduler.now();
        const from = call.lines.length;
        if (speaks) call.hear(CALLER_ON);
        make(call);
        expect(await call.heardOut()).toEqual([alert, total]);
        return since(call, from, at);
      };
      const [[alertAt] = [0], [totalAt] = [0]] = await run(true);
      const [[alertAlone] = [0], [totalAlone] = [0]] = await run(false);
      expect(alertAt).toBe(SPEAKING_AT_MOST_MS);
      expect(alertAlone).toBeLessThan(QUIET_MS);
      expect(totalAt - alertAt).toBeLessThanOrEqual(totalAlone - alertAlone);
      expect(totalAt).toBeLessThan(2 * SPEAKING_AT_MOST_MS);
    },
  );

  it.each(TRACKERS)(
    '[T05][F03] %s tracker, several changes while they speak, and then their question: the answer first, and the alerts after the quiet window, once each and as the bill is then',
    async (tracker) => {
      const call = await callWithAlerts(tracker);
      const { h } = call;
      call.hear(CALLER_ON);
      h.fakes.register.scan(BREAD);
      h.fakes.register.setQuantity(COFFEE, 1);
      await h.settle(3_000);
      h.fakes.register.scan(BREAD);
      await h.settle(3_000);
      expect(call.fresh()).toEqual([]);
      call.hear(CALLER_OFF, prompt('How much is the rice?'));
      await h.settle(QUIET_MS - 1);
      expect(call.fresh()).toEqual(['The unit price of rice is four hundred rupees, for one bag.']);
      const after = await call.heardOut();
      expect(after.filter((text) => /bread/u.test(text))).toEqual([
        'Three loaves of bread are on the register.',
      ]);
      expect(after.filter((text) => /coffee/u.test(text))).toEqual([
        'One packet of instant coffee is on the register.',
      ]);
    },
  );
});
