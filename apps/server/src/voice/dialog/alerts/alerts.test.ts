import { LineIdSchema, type LineId, type Sku } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { BasketNotice, Question } from '../../../services/facade.js';
import type { Utterance } from '../../session/index.js';
import { lineChangeKey, type AlertsDialog } from '../types.js';
import { createAlertsDialog } from './index.js';
import { callHarness, type CallHarness, type CallHarnessOptions } from './test-support.js';

/*
 * The alerts dialog on one call: the fake facades, a real call session and the fake scheduler.
 * Each test drives the register as the cashier would and listens to what the call sends.
 */

/** Words that would diagnose a mistake instead of stating what the register shows. */
const DIAGNOSIS = /duplicate|mistake|error|wrong|twice|accident|scanned again/i;

const OTHER_LINE = LineIdSchema.parse('not-a-line-here');

interface Call {
  readonly h: CallHarness;
  readonly alerts: AlertsDialog;
}

/** A linked call whose alerts dialog follows the basket. */
function linkedCall(options: CallHarnessOptions = {}): Call {
  const h = callHarness(options);
  const alerts = createAlertsDialog(h.deps);
  alerts.start(h.session);
  return { h, alerts };
}

/** Turns repeat alerts on and lets the answer be said; the words are dropped. */
function repeatsOn({ h, alerts }: Call): void {
  alerts.set({ repeats: true }, h.session);
  h.settle();
  h.fresh();
}

function discountsOn({ h, alerts }: Call): void {
  alerts.set({ discounts: true }, h.session);
  h.settle();
  h.fresh();
}

/** Watches a line and lets the answer be said; the words are dropped. */
function watchLine({ h, alerts }: Call, lineId: LineId): void {
  alerts.watch(lineId, h.session);
  h.settle();
  h.fresh();
}

/**
 * What the conversation does when a request about a write to a line is verified: its outcome,
 * under the same key, at the outcome priority.
 */
function sayOutcome(h: CallHarness, lineId: LineId, version: number, words: string): void {
  h.session.speech.say({
    priority: 'outcome',
    coalesceKey: lineChangeKey(lineId, version),
    render: () => words,
  });
}

/** The latest notice about a register write that the call heard. */
function lastLineNotice(h: CallHarness): BasketNotice {
  const notice = h.notices.findLast(
    (candidate) => candidate.kind === 'applied' && candidate.event.kind === 'lineChanged',
  );
  if (notice === undefined) throw new Error('expected a register write');
  return notice;
}

/** The utterances the alerts dialog queued at the alert priority. */
function alertsQueued(h: CallHarness): readonly Utterance[] {
  return h.queued.filter((utterance) => utterance.priority === 'alert');
}

describe('alerts are opt-in', () => {
  it('[T05] start off, with no watch', () => {
    const { alerts } = linkedCall();
    expect(alerts.settings()).toEqual({ repeats: false, discounts: false, watchedLineId: null });
  });

  it('[T05] with alerts off, routine scans and changes say nothing', () => {
    const { h } = linkedCall();
    h.facades.register.scan('BRD');
    h.facades.register.scan('COF-I');
    h.facades.register.setQuantity('TEA', 2);
    h.facades.register.setDiscount('RIC', 4000);
    h.settle();
    expect(h.said()).toEqual([]);
    expect(h.queued).toEqual([]);
  });

  it('[T05] with repeat alerts on and a basket started empty, scanning bread a second time gives exactly one alert', () => {
    const call = linkedCall({ lines: [] });
    const { h, alerts } = call;
    alerts.set({ repeats: true }, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['Repeat alerts are on.']);
    h.facades.register.scan('BRD');
    h.settle();
    expect(h.fresh()).toEqual([]);
    h.facades.register.scan('BRD');
    h.settle();
    expect(h.fresh()).toEqual(['Two loaves of bread are on the register.']);
  });

  it('[T05] coffee scanned, repeat alerts turned on, coffee scanned again: one neutral alert', () => {
    const call = linkedCall({ lines: [] });
    const { h, alerts } = call;
    h.facades.register.scan('COF-I');
    alerts.set({ repeats: true }, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['Repeat alerts are on.']);
    h.facades.register.scan('COF-I');
    h.settle();
    const heard = h.fresh();
    expect(heard).toEqual(['Two packets of instant coffee are on the register.']);
    expect(heard.join(' ')).not.toMatch(DIAGNOSIS);
  });

  it('[F03] turning on repeat alerts on the sample basket mentions the two packets of instant coffee, once', () => {
    const { h, alerts } = linkedCall();
    alerts.set({ repeats: true }, h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'Repeat alerts are on. Two packets of instant coffee are on the register.',
    ]);
    alerts.set({ repeats: true }, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['Repeat alerts are already on.']);
    expect(alerts.settings().repeats).toBe(true);
  });

  it('[F03] turning on discount alerts mentions no quantity', () => {
    const { h, alerts } = linkedCall();
    alerts.set({ discounts: true }, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['Discount alerts are on.']);
    expect(alerts.settings()).toEqual({ repeats: false, discounts: true, watchedLineId: null });
  });

  it('[F03] a discount alert: a discount that appears or changes, only while discount alerts are on', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    discountsOn(call);
    h.facades.register.setDiscount('RIC', 4000);
    h.settle();
    expect(h.fresh()).toEqual(['Rice now has a discount of forty rupees.']);
    h.facades.register.setDiscount('RIC', 0);
    h.settle();
    expect(h.fresh()).toEqual(['Rice no longer has a discount.']);
    // A scan is not a discount change.
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual([]);
    alerts.set({ discounts: false }, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['Discount alerts are off.']);
    h.facades.register.setDiscount('RIC', 4000);
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[T05] with discount alerts off, the rice offer applied by hand gives no alert', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    h.facades.register.setDiscount('RIC', 4000);
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[T05] repeat alerts are only for scans that bring a line to two or more', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    h.facades.register.scan('TEA');
    h.settle();
    expect(h.fresh()).toEqual(['Two boxes of tea are on the register.']);
    // The cashier sets a quantity: not a scan.
    h.facades.register.setQuantity('BRD', 3);
    // A new line from a scan has one.
    h.facades.register.scan('COF-F');
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[F03] turning repeat alerts off stops them, and takes back one still waiting', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    repeatsOn(call);
    h.facades.register.scan('COF-I');
    alerts.set({ repeats: false }, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['Repeat alerts are off.']);
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual([]);
    expect(alerts.settings().repeats).toBe(false);
  });

  it('[F03] with neither kind named, nothing changes and the call says which alerts are on and how to change them', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    alerts.set({}, h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'Repeat and discount alerts are off. To change them, say, for example, turn on repeat alerts.',
    ]);
    repeatsOn(call);
    alerts.set({}, h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'Repeat alerts are on, and discount alerts are off. To change them, say, for example, turn on discount alerts.',
    ]);
    expect(alerts.settings()).toEqual({ repeats: true, discounts: false, watchedLineId: null });
  });

  it('[F03] both kinds set at once are said together', () => {
    const { h, alerts } = linkedCall();
    alerts.set({ repeats: true, discounts: true }, h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'Repeat and discount alerts are on. Two packets of instant coffee are on the register.',
    ]);
    alerts.set({ repeats: false, discounts: true }, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['Repeat alerts are off. Discount alerts are already on.']);
  });

  it('[F03] alerts cannot be changed while speech is paused', () => {
    const { h, alerts } = linkedCall();
    h.session.setPaused(true);
    h.settle();
    h.fresh();
    alerts.set({ repeats: true, discounts: true }, h.session);
    alerts.set({}, h.session);
    h.settle();
    expect(h.fresh()).toEqual([]);
    expect(alerts.settings()).toEqual({ repeats: false, discounts: false, watchedLineId: null });
  });

  it('[T05] a redelivered register event gives no second alert', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    h.facades.register.scan('COF-I');
    const notice = lastLineNotice(h);
    // Again while the first alert waits, and again after it was said.
    h.redeliver(notice);
    h.settle();
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
    h.redeliver(notice);
    h.redeliver(notice);
    h.settle();
    expect(h.fresh()).toEqual([]);
    expect(alertsQueued(h)).toHaveLength(1);
  });
});

describe('the watch', () => {
  it('[T05] while coffee is watched, other goods give no alert and a change to coffee gives one', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    const coffee = h.line('COF-I');
    alerts.watch(coffee.lineId, h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'I am now following instant coffee. I will tell you when it changes.',
    ]);
    expect(alerts.settings().watchedLineId).toBe(coffee.lineId);
    h.facades.register.scan('TEA');
    h.facades.register.scan('BRD');
    h.facades.register.setDiscount('RIC', 4000);
    h.settle();
    expect(h.fresh()).toEqual([]);
    h.facades.register.setQuantity('COF-I', 3);
    h.settle();
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
  });

  it('[F03] a watch tells a discount change of the watched line', () => {
    const call = linkedCall();
    const { h } = call;
    watchLine(call, h.line('RIC').lineId);
    h.facades.register.setDiscount('RIC', 4000);
    h.settle();
    expect(h.fresh()).toEqual(['Rice now has a discount of forty rupees.']);
  });

  it('[T05] a change that matches the watch and a repeat alert gives one announcement', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
    expect(alertsQueued(h)).toHaveLength(1);
  });

  it('[T05] a verified request on the watched line gives one announcement: the outcome', () => {
    const call = linkedCall();
    const { h } = call;
    const coffee = h.line('COF-I');
    watchLine(call, coffee.lineId);
    // The cashier's write that verifies the request, then its outcome under the same key.
    const written = h.facades.register.setQuantity('COF-I', 1);
    sayOutcome(h, coffee.lineId, written.version, 'Your bill now shows one.');
    h.settle();
    expect(h.fresh()).toEqual(['Your bill now shows one.']);
  });

  it('[T05] the outcome wins also when it is queued before the alert', () => {
    const call = linkedCall();
    const { h } = call;
    const coffee = h.line('COF-I');
    watchLine(call, coffee.lineId);
    repeatsOn(call);
    sayOutcome(h, coffee.lineId, coffee.version + 1, 'Your bill now shows three.');
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual(['Your bill now shows three.']);
  });

  it('[T05] with alerts off and no watch, a verified request outcome is still announced', () => {
    const { h } = linkedCall();
    const written = h.facades.register.setQuantity('COF-I', 1);
    sayOutcome(h, written.lineId, written.version, 'Your bill now shows one.');
    h.settle();
    expect(h.fresh()).toEqual(['Your bill now shows one.']);
  });

  it('[F03] after the watch is stopped, a change to that item gives no alert', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    watchLine(call, h.line('COF-I').lineId);
    alerts.stopWatch(h.session);
    h.settle();
    expect(h.fresh()).toEqual(['I have stopped following instant coffee.']);
    expect(alerts.settings().watchedLineId).toBeNull();
    h.facades.register.setQuantity('COF-I', 3);
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[F03] stopping a watch takes back its waiting announcement; a correction on that line is still spoken', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    const coffee = h.line('COF-I');
    watchLine(call, coffee.lineId);
    h.facades.register.setQuantity('COF-I', 3);
    alerts.stopWatch(h.session);
    h.settle();
    expect(h.fresh()).toEqual(['I have stopped following instant coffee.']);
    const written = h.facades.register.setQuantity('COF-I', 1);
    sayOutcome(h, coffee.lineId, written.version, 'Your bill now shows one.');
    h.settle();
    expect(h.fresh()).toEqual(['Your bill now shows one.']);
  });

  it('[F03] stopping a watch keeps what an opted-in alert waiting on that line has to tell', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    repeatsOn(call);
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.scan('COF-I');
    alerts.stopWatch(h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'I have stopped following instant coffee.',
      'Three packets of instant coffee are on the register.',
    ]);
  });

  it('[F03] stopping when nothing is watched says so', () => {
    const { h, alerts } = linkedCall();
    alerts.stopWatch(h.session);
    h.settle();
    expect(h.fresh()).toEqual(['I am not following any item.']);
  });

  it('[T05] following a second item replaces the first: a change to the first then gives no alert', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    const tea = h.line('TEA');
    watchLine(call, h.line('COF-I').lineId);
    alerts.watch(tea.lineId, h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'I am now following tea instead of instant coffee. I will tell you when it changes.',
    ]);
    expect(alerts.settings().watchedLineId).toBe(tea.lineId);
    h.facades.register.setQuantity('COF-I', 3);
    h.settle();
    expect(h.fresh()).toEqual([]);
    h.facades.register.setQuantity('TEA', 2);
    h.settle();
    expect(h.fresh()).toEqual(['Two boxes of tea are on the register.']);
  });

  it('[F03] replacing the watch takes back what is still waiting about the first item', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.setQuantity('COF-I', 3);
    alerts.watch(h.line('TEA').lineId, h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'I am now following tea instead of instant coffee. I will tell you when it changes.',
    ]);
  });

  it('[F03] asking to follow the watched item again keeps the watch', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    const coffee = h.line('COF-I');
    watchLine(call, coffee.lineId);
    alerts.watch(coffee.lineId, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['I am already following instant coffee.']);
    h.facades.register.setQuantity('COF-I', 3);
    h.settle();
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
  });

  it('[T05] removing the watched line is announced once and ends the watch; the re-added line is not watched', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.setQuantity('COF-I', 0);
    h.settle();
    expect(h.fresh()).toEqual([
      'Instant coffee is no longer on the bill. I have stopped following it.',
    ]);
    expect(alerts.settings().watchedLineId).toBeNull();
    h.facades.register.scan('COF-I');
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[F03] a watch of an item not on the bill, or while the view is unavailable, says it cannot and changes nothing', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    const coffee = h.line('COF-I');
    const bread = h.line('BRD');
    watchLine(call, coffee.lineId);
    h.facades.register.setQuantity('BRD', 0);
    alerts.watch(bread.lineId, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['Bread is no longer on the bill, so I cannot follow it.']);
    alerts.watch(OTHER_LINE, h.session);
    h.settle();
    expect(h.fresh()).toEqual(['That item is not on the bill, so I cannot follow it.']);
    h.facades.register.setAvailability('stale');
    alerts.watch(h.line('TEA').lineId, h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'Current bill details are unavailable right now, so I cannot follow an item.',
    ]);
    h.facades.register.setAvailability(null);
    expect(alerts.settings().watchedLineId).toBe(coffee.lineId);
    h.facades.register.setQuantity('COF-I', 3);
    h.settle();
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
  });

  it('[F03] a watch cannot be started or stopped while speech is paused', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    const coffee = h.line('COF-I');
    watchLine(call, coffee.lineId);
    h.session.setPaused(true);
    alerts.stopWatch(h.session);
    alerts.watch(h.line('TEA').lineId, h.session);
    h.settle();
    expect(h.fresh()).toEqual([]);
    expect(alerts.settings().watchedLineId).toBe(coffee.lineId);
  });

  it('[F03] the watch ends without a word when the link ends', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.setQuantity('COF-I', 3);
    h.facades.pairing.endLink('laneReset');
    h.settle();
    expect(h.fresh()).toEqual([]);
    expect(alerts.settings().watchedLineId).toBeNull();
  });

  it('[F03] the watch ends without a word when the view is of a basket that does not hold the line', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    watchLine(call, h.line('COF-I').lineId);
    const view = h.facades.query.view();
    if (!view.available) throw new Error('expected a view with facts');
    h.redeliver({ kind: 'availability', view: { ...view, lines: [], removed: [] } });
    h.settle();
    expect(h.fresh()).toEqual([]);
    expect(alerts.settings().watchedLineId).toBeNull();
  });

  it('[F03] a change of the watched line missed while the view was unavailable is told once when it is back', () => {
    const call = linkedCall();
    const { h } = call;
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.setAvailability('gap');
    h.facades.register.setQuantity('COF-I', 3);
    h.facades.register.setQuantity('COF-I', 4);
    h.settle();
    expect(h.fresh()).toEqual([]);
    h.facades.register.setAvailability(null);
    h.settle();
    expect(h.fresh()).toEqual(['Four packets of instant coffee are on the register.']);
    const back = h.notices.at(-1);
    if (back === undefined) throw new Error('expected a notice');
    h.redeliver(back);
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[F03] a removal of the watched line missed while the view was unavailable ends the watch, said once', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.setAvailability('stale');
    h.facades.register.setQuantity('COF-I', 0);
    h.facades.register.setAvailability(null);
    h.settle();
    expect(h.fresh()).toEqual([
      'Instant coffee is no longer on the bill. I have stopped following it.',
    ]);
    expect(alerts.settings().watchedLineId).toBeNull();
  });
});

describe('a line removed, and its item scanned again before the call says so', () => {
  const COFFEE_AGAIN = 'Instant coffee was removed and added again.';
  const ONE_COFFEE = 'One packet of instant coffee is on the register.';
  const TWO_COFFEES = 'Two packets of instant coffee are on the register.';
  const STOPPED = 'I have stopped following it.';
  const FOLLOWING = 'I am now following instant coffee. I will tell you when it changes.';
  const COFFEE_GONE = 'Instant coffee is no longer on the bill. I have stopped following it.';
  const BREAD_GONE = 'Bread is no longer on the bill, so I cannot follow it.';
  const BREAD_AGAIN = 'Bread was removed and added again.';
  const CANNOT_CHECK =
    'Current bill details are unavailable right now, so I cannot follow an item.';

  /** Removes the line of an item and scans the item again, this many times: the old and new line. */
  function removedAndScanned(
    { h }: Call,
    sku: Sku,
    scans = 1,
  ): { readonly old: LineId; readonly again: LineId } {
    const old = h.line(sku).lineId;
    h.facades.register.setQuantity(sku, 0);
    for (let n = 0; n < scans; n += 1) h.facades.register.scan(sku);
    const again = h.line(sku).lineId;
    expect(again, 'the new line').not.toBe(old);
    return { old, again };
  }

  /** A call that follows instant coffee, which is then removed and scanned again; nothing is said. */
  function coffeeScannedAgain(scans = 1): Call & { readonly old: LineId; readonly again: LineId } {
    const call = linkedCall();
    watchLine(call, call.h.line('COF-I').lineId);
    const lines = removedAndScanned(call, 'COF-I', scans);
    expect(call.h.fresh(), 'before the announcement').toEqual([]);
    return { ...call, ...lines };
  }

  /** What the announcement queued last states, as it was last worded. */
  function statedLast(h: CallHarness): readonly Question[] {
    const alert = alertsQueued(h).at(-1);
    if (alert?.states === undefined) throw new Error('expected an announcement that states facts');
    return alert.states();
  }

  for (const [scans, count] of [
    [1, ONE_COFFEE],
    [2, TWO_COFFEES],
    [3, 'Three packets of instant coffee are on the register.'],
  ] as const) {
    it(`[T05] the watched line, with ${String(scans)} on the new line: said once, that it was removed and added again, how many there are now and that following stopped; the quantity is stated under the old line; nothing is watched after it and a later scan is not announced (EC-SPEECH-19, EC-SPEECH-20)`, () => {
      const { h, alerts, old } = coffeeScannedAgain(scans);
      h.settle();
      expect(h.fresh()).toEqual([`${COFFEE_AGAIN} ${count} ${STOPPED}`]);
      expect(statedLast(h)).toEqual([{ field: 'quantity', lineId: old }]);
      expect(alerts.settings().watchedLineId).toBeNull();
      h.facades.register.scan('COF-I');
      h.facades.register.setDiscount('COF-I', 1000);
      h.settle();
      expect(h.fresh()).toEqual([]);
    });
  }

  it('[T05] scanned once more while the announcement waits: it tells how many there are as it is said', () => {
    const { h } = coffeeScannedAgain();
    h.advance(h.config.timing.coalesceMs - 1);
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual([`${COFFEE_AGAIN} ${TWO_COFFEES} ${STOPPED}`]);
  });

  it('[F03] the removal and the scan both missed while the view was unavailable: said once, in the same words', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.setAvailability('gap');
    removedAndScanned(call, 'COF-I');
    h.settle();
    expect(h.fresh()).toEqual([]);
    h.facades.register.setAvailability(null);
    h.settle();
    expect(h.fresh()).toEqual([`${COFFEE_AGAIN} ${ONE_COFFEE} ${STOPPED}`]);
    expect(alerts.settings().watchedLineId).toBeNull();
  });

  it('[F03] the caller follows the item again before the announcement is said: it does not say that following stopped, and the new line is followed', () => {
    const { h, alerts, old, again } = coffeeScannedAgain();
    alerts.watch(again, h.session);
    h.settle();
    expect(h.fresh()).toEqual([FOLLOWING, `${COFFEE_AGAIN} ${ONE_COFFEE}`]);
    expect(statedLast(h)).toEqual([{ field: 'quantity', lineId: old }]);
    expect(alerts.settings().watchedLineId).toBe(again);
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual([TWO_COFFEES]);
  });

  it('[F03] the caller follows another item before the announcement is said: it says that following stopped, and the other item is followed', () => {
    const { h, alerts } = coffeeScannedAgain();
    const tea = h.line('TEA').lineId;
    alerts.watch(tea, h.session);
    h.settle();
    expect(h.fresh()).toEqual([
      'I am now following tea. I will tell you when it changes.',
      `${COFFEE_AGAIN} ${ONE_COFFEE} ${STOPPED}`,
    ]);
    expect(alerts.settings().watchedLineId).toBe(tea);
  });

  for (const { how, ends, reply } of [
    {
      how: 'stops again',
      ends: ({ h, alerts }: Call): void => {
        alerts.stopWatch(h.session);
      },
      reply: 'I have stopped following instant coffee.',
    },
    {
      how: 'then follows tea instead',
      ends: ({ h, alerts }: Call): void => {
        alerts.watch(h.line('TEA').lineId, h.session);
      },
      reply: 'I am now following tea instead of instant coffee. I will tell you when it changes.',
    },
  ]) {
    it(`[F03] the caller follows the item again and ${how}, both before the announcement is said: it says how many there are now and that following stopped`, () => {
      const call = coffeeScannedAgain();
      const { h, alerts, again } = call;
      alerts.watch(again, h.session);
      ends(call);
      h.settle();
      expect(h.fresh()).toEqual([FOLLOWING, reply, `${COFFEE_AGAIN} ${ONE_COFFEE} ${STOPPED}`]);
      expect(alerts.settings().watchedLineId).not.toBe(again);
    });
  }

  it('[F03] a discount alert about a line that was removed and scanned again says only that, and states nothing', () => {
    const call = linkedCall();
    const { h } = call;
    discountsOn(call);
    h.facades.register.setDiscount('RIC', 4000);
    removedAndScanned(call, 'RIC');
    h.settle();
    expect(h.fresh()).toEqual(['Rice was removed and added again.']);
    expect(statedLast(h)).toEqual([]);
  });

  it('[F03] a repeat alert about a line that was removed and scanned again says that and how many there are now', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    h.facades.register.scan('COF-I');
    const { old } = removedAndScanned(call, 'COF-I');
    h.settle();
    expect(h.fresh()).toEqual([`${COFFEE_AGAIN} ${ONE_COFFEE}`]);
    expect(statedLast(h)).toEqual([{ field: 'quantity', lineId: old }]);
  });

  it('[F03] the new line is removed too before the announcement is said: the item is said to be off the bill', () => {
    const { h, old } = coffeeScannedAgain();
    h.facades.register.setQuantity('COF-I', 0);
    h.settle();
    expect(h.fresh()).toEqual([COFFEE_GONE]);
    expect(statedLast(h)).toEqual([{ field: 'quantity', lineId: old }]);
  });

  it('[F03] only another item is scanned: the watched one is said to be off the bill', () => {
    const call = linkedCall();
    const { h } = call;
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.setQuantity('COF-I', 0);
    h.facades.register.scan('COF-F');
    h.settle();
    expect(h.fresh()).toEqual([COFFEE_GONE]);
  });

  /** A call that follows instant coffee and has been asked to follow bread, which is off the bill. */
  function breadRefused(): Call & { readonly coffee: LineId } {
    const call = linkedCall();
    const coffee = call.h.line('COF-I').lineId;
    const bread = call.h.line('BRD').lineId;
    watchLine(call, coffee);
    call.h.facades.register.setQuantity('BRD', 0);
    call.alerts.watch(bread, call.h.session);
    return { ...call, coffee };
  }

  /** The last answer said again, as 7 does. */
  function saidAgain(h: CallHarness): string[] {
    h.session.speech.repeat();
    h.settle();
    return h.fresh();
  }

  it('[F03] asked to follow a line that was removed: scanned again before the reply is said, the reply is only that it was removed and added again; it states nothing and the item followed stays', () => {
    const { h, alerts, coffee } = breadRefused();
    const reply = h.queued.at(-1);
    h.facades.register.scan('BRD');
    h.settle();
    expect(h.fresh()).toEqual([BREAD_AGAIN]);
    expect(reply?.priority).toBe('answer');
    expect(reply?.states?.() ?? []).toEqual([]);
    expect(alerts.settings().watchedLineId).toBe(coffee);
    // Neither line of bread is followed, and coffee still is.
    h.facades.register.scan('BRD');
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
  });

  it('[F03] asked to follow a line whose item was scanned again already: the reply is the same', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    const coffee = h.line('COF-I').lineId;
    watchLine(call, coffee);
    const { old } = removedAndScanned(call, 'BRD');
    alerts.watch(old, h.session);
    h.settle();
    expect(h.fresh()).toEqual([BREAD_AGAIN]);
    expect(alerts.settings().watchedLineId).toBe(coffee);
  });

  it('[F03] the reply said again follows the bill: off it, scanned again, and off it once more; the item followed stays', () => {
    const { h, alerts, coffee } = breadRefused();
    h.settle();
    expect(h.fresh()).toEqual([BREAD_GONE]);
    expect(saidAgain(h)).toEqual([BREAD_GONE]);
    h.facades.register.scan('BRD');
    expect(saidAgain(h)).toEqual([BREAD_AGAIN]);
    h.facades.register.scan('COF-F');
    h.facades.register.setQuantity('BRD', 0);
    expect(saidAgain(h)).toEqual([BREAD_GONE]);
    expect(alerts.settings().watchedLineId).toBe(coffee);
  });

  for (const reason of ['stale', 'gap'] as const) {
    it(`[F03] a bill that cannot be checked (${reason}) as the reply is said, or said again: the reply is that, and not that the item is off the bill; once the bill can be checked, what it shows`, () => {
      const first = breadRefused();
      first.h.facades.register.setAvailability(reason);
      first.h.settle();
      expect(first.h.fresh()).toEqual([CANNOT_CHECK]);

      const { h } = breadRefused();
      h.settle();
      expect(h.fresh()).toEqual([BREAD_GONE]);
      h.facades.register.scan('BRD');
      h.facades.register.setAvailability(reason);
      expect(saidAgain(h)).toEqual([CANNOT_CHECK]);
      h.facades.register.setAvailability(null);
      expect(saidAgain(h)).toEqual([BREAD_AGAIN]);
    });
  }

  it('[F03] an item not on the bill, and a bill that could not be checked when the caller asked: the replies do not change with a later bill', () => {
    const { h, alerts } = linkedCall();
    alerts.watch(OTHER_LINE, h.session);
    h.facades.register.scan('BRD');
    h.settle();
    const unknown = 'That item is not on the bill, so I cannot follow it.';
    expect(h.fresh()).toEqual([unknown]);
    expect(saidAgain(h)).toEqual([unknown]);
    const bread = h.line('BRD').lineId;
    h.facades.register.setQuantity('BRD', 0);
    h.facades.register.setAvailability('gap');
    alerts.watch(bread, h.session);
    h.facades.register.setAvailability(null);
    h.facades.register.scan('BRD');
    h.settle();
    expect(h.fresh()).toEqual([CANNOT_CHECK]);
    expect(saidAgain(h)).toEqual([CANNOT_CHECK]);
    expect(alerts.settings().watchedLineId).toBeNull();
  });
});

describe('one logical change, one announcement', () => {
  it('[T05] updates of one line within the coalescing window give one announcement of where it stands', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    const step = h.config.timing.coalesceMs - 100;
    h.facades.register.scan('COF-I');
    h.advance(step);
    h.facades.register.scan('COF-I');
    h.advance(step);
    const last = h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual(['Five packets of instant coffee are on the register.']);
    // Said under the key of the newest write, which an outcome about that write shares.
    const sent = alertsQueued(h).at(-1);
    expect(sent?.coalesceKey).toBe(lineChangeKey(last.lineId, last.version));
  });

  it('[T05] updates further apart than the coalescing window give one announcement each', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    h.facades.register.scan('COF-I');
    h.advance(h.config.timing.coalesceMs);
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual(['Four packets of instant coffee are on the register.']);
  });

  it('[T05] an outcome about the newest of fast writes replaces the one announcement of them', () => {
    const call = linkedCall();
    const { h } = call;
    const coffee = h.line('COF-I');
    watchLine(call, coffee.lineId);
    h.facades.register.setQuantity('COF-I', 3);
    h.advance(200);
    const written = h.facades.register.setQuantity('COF-I', 1);
    sayOutcome(h, coffee.lineId, written.version, 'Your bill now shows one.');
    h.settle();
    expect(h.fresh()).toEqual(['Your bill now shows one.']);
  });

  it('[T05] a scan of a line within the window of its discount change keeps the discount announcement, said once', () => {
    const call = linkedCall();
    const { h } = call;
    discountsOn(call);
    h.facades.register.setDiscount('RIC', 4000);
    h.advance(100);
    h.facades.register.scan('RIC');
    h.settle();
    expect(h.fresh()).toEqual(['Rice now has a discount of forty rupees.']);
  });

  it('[T05] a later change of the line is told from the latest state while the alert waits', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    h.facades.register.scan('COF-I');
    h.advance(100);
    // The cashier sets it back to one: the alert tells the line as it stands.
    h.facades.register.setQuantity('COF-I', 1);
    h.settle();
    expect(h.fresh()).toEqual(['One packet of instant coffee is on the register.']);
  });

  it('[T05] every alert and watch announcement is an optional alert, under the key of its write', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    discountsOn(call);
    watchLine(call, h.line('TEA').lineId);
    const coffee = h.facades.register.scan('COF-I');
    const rice = h.facades.register.setDiscount('RIC', 4000);
    const tea = h.facades.register.setQuantity('TEA', 0);
    h.settle();
    expect(alertsQueued(h).map((utterance) => utterance.coalesceKey)).toEqual([
      lineChangeKey(coffee.lineId, coffee.version),
      lineChangeKey(rice.lineId, rice.version),
      lineChangeKey(tea.lineId, tea.version),
    ]);
    for (const utterance of h.queued) {
      if (utterance.coalesceKey !== undefined) expect(utterance.priority).toBe('alert');
    }
    expect(h.fresh()).toEqual([
      'Three packets of instant coffee are on the register.',
      'Rice now has a discount of forty rupees.',
      'Tea is no longer on the bill. I have stopped following it.',
    ]);
  });

  it('[T05] an outcome due together with an optional alert is spoken first', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    h.facades.register.scan('TEA');
    const written = h.facades.register.setQuantity('COF-I', 1);
    sayOutcome(h, written.lineId, written.version, 'Your bill now shows one.');
    h.settle();
    expect(h.fresh()).toEqual([
      'Your bill now shows one.',
      'Two boxes of tea are on the register.',
    ]);
  });
});

describe('when the caller speaks, and in pause mode', () => {
  it('[T05] an optional alert is not spoken while the caller speaks, and waits for the quiet window after', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    const quiet = h.config.timing.alertQuietMs;
    h.speak('how much is the', false);
    h.facades.register.scan('COF-I');
    h.advance(quiet - 1);
    expect(h.fresh()).toEqual([]);
    h.advance(1);
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
  });

  it('[T05] in pause mode a matching scan gives no optional alert, and a request outcome is still announced', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    watchLine(call, h.line('COF-I').lineId);
    h.session.setPaused(true);
    h.facades.register.scan('COF-I');
    h.facades.register.scan('TEA');
    h.settle();
    expect(h.fresh()).toEqual([]);
    const written = h.facades.register.setQuantity('COF-I', 1);
    sayOutcome(h, written.lineId, written.version, 'Your bill now shows one.');
    h.settle();
    expect(h.fresh()).toEqual(['Your bill now shows one.']);
    // Nothing that changed in pause is said once speech is on again.
    h.session.setPaused(false);
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[T05] removing the watched line while paused ends the watch without a word', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    watchLine(call, h.line('COF-I').lineId);
    h.session.setPaused(true);
    h.facades.register.setQuantity('COF-I', 0);
    h.settle();
    expect(alerts.settings().watchedLineId).toBeNull();
    h.session.setPaused(false);
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[T05] an alert queued before the pause is held in pause and said once speech is on again', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    h.facades.register.scan('COF-I');
    h.session.setPaused(true);
    h.settle();
    expect(h.fresh()).toEqual([]);
    h.session.setPaused(false);
    h.settle();
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
    h.settle();
    expect(h.fresh()).toEqual([]);
  });

  it('[T05] a change while paused takes back the waiting alert about that line', () => {
    const call = linkedCall();
    const { h } = call;
    repeatsOn(call);
    h.facades.register.scan('COF-I');
    h.session.setPaused(true);
    h.facades.register.scan('COF-I');
    h.session.setPaused(false);
    h.settle();
    expect(h.fresh()).toEqual([]);
  });
});

describe('following the basket', () => {
  it('[F03] starting twice subscribes once: one change, one announcement', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    alerts.start(h.session);
    alerts.start(h.session);
    expect(h.listeners()).toBe(1);
    repeatsOn(call);
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual(['Three packets of instant coffee are on the register.']);
  });

  it('[F03] stop ends following, unsubscribes, forgets the watch and drops what waits', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    repeatsOn(call);
    watchLine(call, h.line('TEA').lineId);
    h.facades.register.scan('COF-I');
    alerts.stop();
    expect(h.listeners()).toBe(0);
    expect(alerts.settings().watchedLineId).toBeNull();
    h.facades.register.scan('COF-I');
    h.facades.register.setQuantity('TEA', 3);
    h.settle();
    expect(h.fresh()).toEqual([]);
    // Started again, it follows again, with the settings the caller chose.
    alerts.start(h.session);
    expect(h.listeners()).toBe(1);
    h.facades.register.scan('COF-I');
    h.settle();
    expect(h.fresh()).toEqual(['Five packets of instant coffee are on the register.']);
  });

  it('[T12] alerts and the watch work without the model', () => {
    const call = linkedCall();
    const { h, alerts } = call;
    repeatsOn(call);
    watchLine(call, h.line('COF-I').lineId);
    h.facades.register.scan('COF-I');
    alerts.stopWatch(h.session);
    alerts.set({}, h.session);
    h.settle();
    expect(h.said().length).toBeGreaterThan(0);
    expect(h.modelCalls()).toBe(0);
  });
});
