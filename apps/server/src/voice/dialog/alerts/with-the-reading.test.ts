import { describe, expect, it } from 'vitest';

import { alertsStatus } from '../../templates/alerts/index.js';
import { HEARD_ANYWAY } from '../../templates/reading/index.js';
import { READING_LEVELS, type ReadingLevel } from '../reading/index.js';
import { lineChangeKey, type AlertsDialog } from '../types.js';
import { createAlertsDialog } from './index.js';
import { callHarness, type CallHarness } from './test-support.js';

/*
 * The alerts beside the reading of the bill (docs/FEATURES.md, F03; docs/TEST_PLAN.md, T05). While
 * every item and every change is read, the alerts add nothing of their own, and one change is told
 * once. For a shopper who has turned the reading down they work as they do without it. The reading
 * here is only how much it reads: what it says itself is not in these tests.
 */

interface Call {
  readonly h: CallHarness;
  readonly alerts: AlertsDialog;
  /** The shopper asks for this much to be read. */
  readonly read: (level: ReadingLevel) => void;
}

/** A linked call that follows its coffee, with both kinds of alert on. */
function callThatReads(level: ReadingLevel): Call {
  const h = callHarness();
  let now = level;
  const listeners: ((level: ReadingLevel) => void)[] = [];
  const alerts = createAlertsDialog(h.deps, {
    readsItems: () => now === 'items',
    onLevel: (listener) => {
      listeners.push(listener);
    },
  });
  alerts.start(h.session);
  alerts.set({ repeats: true, discounts: true }, h.session);
  alerts.watch(h.line('COF-I').lineId, h.session);
  h.settle();
  h.fresh();
  return {
    h,
    alerts,
    read: (next) => {
      now = next;
      for (const listener of listeners) listener(next);
    },
  };
}

/** What each kind of alert, and the watch, are about: one change each. */
const CHANGES: readonly {
  readonly name: string;
  readonly make: (h: CallHarness) => void;
  readonly alert: string;
}[] = [
  {
    name: 'a second loaf of bread, with repeat alerts on',
    make: (h) => {
      h.facades.register.scan('BRD');
    },
    alert: 'Two loaves of bread are on the register.',
  },
  {
    name: 'a discount on rice, with discount alerts on',
    make: (h) => {
      h.facades.register.setDiscount('RIC', 4000);
    },
    alert: 'Rice now has a discount of forty rupees.',
  },
  {
    name: 'one packet of the coffee that is followed taken off',
    make: (h) => {
      h.facades.register.setQuantity('COF-I', 1);
    },
    alert: 'One packet of instant coffee is on the register.',
  },
];

describe('[F03] alerts beside the reading of the bill', () => {
  it.each(CHANGES)('[T05] while every item is read, $name is told by the reading alone', (one) => {
    const { h } = callThatReads('items');
    one.make(h);
    h.settle();
    expect(h.fresh()).toEqual([]);
    expect(h.queued.filter(({ priority }) => priority === 'alert')).toEqual([]);
  });

  it.each(CHANGES)('[F03] with only totals, or nothing read, $name gives one alert', (one) => {
    for (const level of ['totals', 'nothing'] as const) {
      const { h } = callThatReads(level);
      one.make(h);
      h.settle();
      expect(h.fresh(), level).toEqual([one.alert]);
    }
  });

  it.each(READING_LEVELS)(
    '[F03] with %s read, every reply about alerts and the watch is the same, but that with every item read one about alerts says that each change is read anyway',
    (level) => {
      const { h, alerts } = callThatReads(level);
      const anyway = level === 'items' ? ` ${HEARD_ANYWAY}` : '';
      alerts.set({ repeats: false }, h.session);
      alerts.set({ repeats: true }, h.session);
      alerts.set({}, h.session);
      alerts.stopWatch(h.session);
      alerts.watch(h.line('TEA').lineId, h.session);
      h.settle();
      expect(h.fresh()).toEqual([
        `Repeat alerts are off.${anyway}`,
        `Repeat alerts are on. Two packets of instant coffee are on the register.${anyway}`,
        `${alertsStatus({ repeats: true, discounts: true })}${anyway}`,
        expect.stringContaining('instant coffee'),
        expect.stringContaining('tea'),
      ]);
      expect(alerts.settings()).toEqual({
        repeats: true,
        discounts: true,
        watchedLineId: h.line('TEA').lineId,
      });
    },
  );

  it('[T05] the outcome of a request is announced however much is read', () => {
    for (const level of READING_LEVELS) {
      const { h } = callThatReads(level);
      h.facades.register.setQuantity('COF-I', 1);
      const { lineId, version } = h.line('COF-I');
      h.session.speech.say({
        priority: 'outcome',
        coalesceKey: lineChangeKey(lineId, version),
        render: () => 'The outcome of a request.',
      });
      h.settle();
      expect(h.fresh(), level).toEqual(['The outcome of a request.']);
    }
  });

  it('[T05] what waits as every item is read again is left to the reading', () => {
    const { h, read } = callThatReads('totals');
    h.facades.register.scan('BRD');
    h.advance(10);
    read('items');
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[F03] turned down again, the alerts go on from the bill as it is: nothing old is told', () => {
    const { h, alerts, read } = callThatReads('items');
    h.facades.register.setQuantity('COF-I', 1);
    h.settle();
    read('totals');
    h.settle();
    expect(h.fresh()).toEqual([]);
    h.facades.register.setQuantity('COF-I', 3);
    h.settle();
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
    expect(alerts.settings().watchedLineId).toBe(h.line('COF-I').lineId);
  });

  it('[F03] a watched item taken off while every item is read ends the watch', () => {
    const { h, alerts, read } = callThatReads('items');
    h.facades.register.setQuantity('COF-I', 0);
    h.settle();
    expect(h.fresh()).toEqual([]);
    expect(alerts.settings().watchedLineId).toBeNull();
    read('nothing');
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh(), 'its new line is not followed').toEqual([]);
  });

  it('[F03] a change missed while the bill could not be read is left to the reading too', () => {
    for (const [level, heard] of [
      ['items', []],
      ['totals', ['One packet of instant coffee is on the register.']],
    ] as const) {
      const { h } = callThatReads(level);
      h.facades.register.setAvailability('stale');
      h.facades.register.setQuantity('COF-I', 1);
      h.facades.register.setAvailability(null);
      h.settle();
      expect(h.fresh(), level).toEqual(heard);
    }
  });

  it('[F03] setting how much is read before the call has a basket, or after it ended, does nothing', () => {
    const h = callHarness();
    let listener: ((level: ReadingLevel) => void) | null = null;
    const alerts = createAlertsDialog(h.deps, {
      readsItems: () => true,
      onLevel: (next) => {
        listener = next;
      },
    });
    const say = (level: ReadingLevel): void => listener?.(level);
    expect(() => {
      say('items');
      alerts.start(h.session);
      alerts.stop();
      say('totals');
      say('items');
    }).not.toThrow();
    expect(h.queued).toEqual([]);
  });
});
