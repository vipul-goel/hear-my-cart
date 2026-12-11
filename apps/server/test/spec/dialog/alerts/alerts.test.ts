import type { Event, Sku } from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { describe, expect, it } from 'vitest';

import type { CallBasketSource, Unsubscribe } from '../../../../src/services/facade.js';
import { loadCatalog } from '../../../../src/services/index.js';
import { createQueryFacade } from '../../../../src/services/query/index.js';
import { lineChangeKey } from '../../../../src/voice/dialog/types.js';
import type { ScriptedPlaybackTracker } from '../../../../src/voice/session/index.js';
import {
  SPEECH_DRAIN_MS,
  createDialogHarness,
  lineOf,
  press,
  say,
  spokenNameOf,
  wait,
  type DialogHarness,
  type DialogHarnessOptions,
} from '../draft/dialog-harness.js';
import { ScriptedRegister } from '../queries/scripted-source.js';
import { DIAGNOSIS, wholeWords } from '../queries/spoken.js';

/*
 * Opt-in alerts and the watch (docs/FEATURES.md, F03 and section 6.6; docs/TEST_PLAN.md, T05),
 * through the alerts dialog's entry points over a real call session. The test flow stands in for
 * the resolver and the controller: a few fixed transcripts turn alerts on or off and start or stop
 * the watch. The register changes come from the fake facades, which deliver each one as the bus
 * would. After each change the test waits long enough for every announcement that is due, the
 * quiet window and the coalescing window included, and counts what was said.
 */

type Call = DialogHarness<ScriptedPlaybackTracker>;

/** A call whose alerts dialog follows the basket, with the transcripts that drive it. */
function alertsCall(options: DialogHarnessOptions = {}): Call {
  const h = createDialogHarness({ ...options, alerts: true });
  h.flow.whenSaid('turn on repeat alerts', (session) => {
    h.dialogs.alerts.set({ repeats: true }, session);
  });
  h.flow.whenSaid('turn alerts off', (session) => {
    h.dialogs.alerts.set({ repeats: false, discounts: false }, session);
  });
  h.flow.whenSaid('follow the coffee', (session) => {
    h.dialogs.alerts.watch(lineOf(h.fake, 'COF-I').lineId, session);
  });
  h.flow.whenSaid('follow the tea', (session) => {
    h.dialogs.alerts.watch(lineOf(h.fake, 'TEA').lineId, session);
  });
  h.flow.whenSaid('stop following', (session) => {
    h.dialogs.alerts.stopWatch(session);
  });
  wait(h, SPEECH_DRAIN_MS);
  return h;
}

/** The texts said after the change, once everything due has been said. */
function saidAfter(h: Call, change: () => void): string[] {
  const mark = h.port.mark();
  change();
  wait(h, SPEECH_DRAIN_MS);
  return h.port.texts(mark);
}

/** Says the words to the call, and returns what it said back once everything due was said. */
function tell(h: Call, words: string): string[] {
  return saidAfter(h, () => {
    say(h, words);
  });
}

function named(h: Call, sku: Sku): RegExp {
  return wholeWords(spokenNameOf(h.fake, sku));
}

/** Fails unless exactly one announcement was made, naming the item, in neutral words. */
function expectOneAnnouncement(spoken: readonly string[], item: RegExp): string {
  expect(spoken, 'one announcement').toHaveLength(1);
  const [announcement = ''] = spoken;
  expect(announcement, 'the announcement names the item').toMatch(item);
  expect(announcement, 'the announcement states facts, not a diagnosis').not.toMatch(DIAGNOSIS);
  return announcement;
}

/**
 * A basket source that can deliver an event again to everyone following the basket's events, as a
 * register feed that repeats itself would. Everything else is the register's own source.
 */
class RedeliveringSource implements CallBasketSource {
  readonly #inner: CallBasketSource;
  readonly #listeners = new Set<(event: Event) => void>();

  constructor(inner: CallBasketSource) {
    this.#inner = inner;
  }

  scope(): BasketScope | null {
    return this.#inner.scope();
  }

  onScope(listener: (scope: BasketScope | null) => void): Unsubscribe {
    return this.#inner.onScope(listener);
  }

  snapshot(scope: BasketScope): ReturnType<CallBasketSource['snapshot']> {
    return this.#inner.snapshot(scope);
  }

  events(scope: BasketScope, listener: (event: Event) => void): Unsubscribe {
    this.#listeners.add(listener);
    const stop = this.#inner.events(scope, listener);
    return () => {
      this.#listeners.delete(listener);
      stop();
    };
  }

  redeliver(event: Event): void {
    for (const listener of [...this.#listeners]) listener(event);
  }
}

describe('[T05] opt-in alerts', () => {
  it('[T05] with alerts off, scans of new and repeated items and a discount applied by hand say nothing (EC-SPEECH-01, EC-SPEECH-15)', () => {
    const h = alertsCall();
    expect(h.dialogs.alerts.settings()).toEqual({
      repeats: false,
      discounts: false,
      watchedLineId: null,
    });
    const spoken = saidAfter(h, () => {
      h.fake.register.scan('BRD');
      wait(h, 2000);
      h.fake.register.scan('COF-F');
      wait(h, 2000);
      h.fake.register.scan('COF-I');
      wait(h, 2000);
      h.fake.register.setDiscount('RIC', 4_000);
    });
    expect(spoken).toEqual([]);
  });

  it('[T05] with repeat alerts on, scanning an item a second time gives one neutral alert (EC-SPEECH-02)', () => {
    const h = alertsCall({ lines: [] });
    h.fake.register.scan('COF-I');
    wait(h, SPEECH_DRAIN_MS);
    tell(h, 'turn on repeat alerts');
    expect(h.dialogs.alerts.settings().repeats).toBe(true);

    const spoken = saidAfter(h, () => {
      h.fake.register.scan('COF-I');
    });
    const alert = expectOneAnnouncement(spoken, named(h, 'COF-I'));
    expect(alert, 'the alert says what the register shows').toMatch(wholeWords('two'));
  });

  it('[T05] the same register event delivered twice gives one alert (EC-SPEECH-07)', () => {
    const catalog = loadCatalog();
    const register = new ScriptedRegister(catalog);
    const source = new RedeliveringSource(register.source);
    const query = createQueryFacade({ catalog, source });
    register.link();
    const h = alertsCall({
      facades: (fake) => ({
        query,
        draft: fake.draft,
        request: fake.request,
        session: fake.session,
      }),
    });
    register.scan('COF-I');
    wait(h, SPEECH_DRAIN_MS);
    tell(h, 'turn on repeat alerts');

    const coffee = catalog.item('COF-I')?.spokenName ?? 'instant coffee';
    const spoken = saidAfter(h, () => {
      register.scan('COF-I');
      wait(h, SPEECH_DRAIN_MS);
      const last = register.events.at(-1);
      if (last === undefined) throw new Error('The register made no event.');
      source.redeliver(last);
      wait(h, SPEECH_DRAIN_MS);
      source.redeliver(last);
    });
    expectOneAnnouncement(spoken, wholeWords(coffee));
    query.close();
  });

  it('[T05] turning repeat alerts on over the sample basket mentions the two packets of instant coffee once (EC-SPEECH-03)', () => {
    const h = alertsCall();
    const spoken = tell(h, 'turn on repeat alerts');
    expect(h.dialogs.alerts.settings().repeats).toBe(true);

    const mentions = spoken.filter((text) => named(h, 'COF-I').test(text));
    expect(mentions, 'instant coffee is mentioned once').toHaveLength(1);
    expect(mentions[0], 'with the count the register shows').toMatch(wholeWords('two'));
    for (const sku of ['RIC', 'BRD', 'TEA']) {
      expect(spoken.join(' '), `${sku} is not a repeat`).not.toMatch(named(h, sku));
    }
    expect(spoken.join(' ')).not.toMatch(DIAGNOSIS);

    const later = saidAfter(h, () => {
      wait(h, SPEECH_DRAIN_MS);
    });
    expect(later, 'the mention is not made again').toEqual([]);
  });

  it('[T05] three scans of one line within 750 milliseconds give one announcement, from the latest state (EC-SPEECH-08)', () => {
    const h = alertsCall();
    tell(h, 'turn on repeat alerts');
    const spoken = saidAfter(h, () => {
      h.fake.register.scan('COF-I');
      wait(h, 300);
      h.fake.register.scan('COF-I');
      wait(h, 300);
      h.fake.register.scan('COF-I');
    });
    const announcement = expectOneAnnouncement(spoken, named(h, 'COF-I'));
    expect(announcement, 'the count the register shows now').toMatch(wholeWords('five'));
  });

  it('[T05] while paused, a matching scan gives no optional alert (EC-PAUSE-23)', () => {
    const h = alertsCall();
    tell(h, 'turn on repeat alerts');
    press(h, '*');
    wait(h, SPEECH_DRAIN_MS);
    expect(h.session.paused()).toBe(true);
    const spoken = saidAfter(h, () => {
      h.fake.register.scan('COF-I');
    });
    expect(spoken).toEqual([]);
  });
});

describe('[T05] the watch', () => {
  it('[T05] while coffee is watched, scans of other goods say nothing and a change to coffee gives one announcement (EC-SPEECH-04)', () => {
    const h = alertsCall();
    tell(h, 'follow the coffee');
    expect(h.dialogs.alerts.settings().watchedLineId).toBe(lineOf(h.fake, 'COF-I').lineId);

    const others = saidAfter(h, () => {
      h.fake.register.scan('TEA');
      wait(h, 2000);
      h.fake.register.scan('BRD');
    });
    expect(others).toEqual([]);

    const coffee = saidAfter(h, () => {
      h.fake.register.setQuantity('COF-I', 3);
    });
    expectOneAnnouncement(coffee, named(h, 'COF-I'));
  });

  it('[T05] a change that matches the watch and repeat alerts gives one announcement (EC-SPEECH-05)', () => {
    const h = alertsCall();
    tell(h, 'follow the coffee');
    tell(h, 'turn on repeat alerts');
    const spoken = saidAfter(h, () => {
      h.fake.register.scan('COF-I');
    });
    expectOneAnnouncement(spoken, named(h, 'COF-I'));
  });

  it('[T05] a request outcome queued for the same change as the watch announcement leaves one announcement: the outcome (EC-SPEECH-06)', () => {
    const h = alertsCall();
    tell(h, 'follow the coffee');
    const outcome = 'Outcome of the request, as the controller says it.';
    const sentBefore = h.tracker.sent().length;

    const spoken = saidAfter(h, () => {
      const after = h.fake.register.setQuantity('COF-I', 1);
      // Standing in for the controller: the outcome of a request about this very change.
      h.flowSession.speech.say({
        priority: 'outcome',
        render: () => outcome,
        coalesceKey: lineChangeKey(after.lineId, after.version),
      });
    });
    expect(spoken).toEqual([outcome]);
    expect(
      h.tracker
        .sent()
        .slice(sentBefore)
        .map((utterance) => utterance.priority),
    ).toEqual(['outcome']);
  });
});

describe('[F03] following one item', () => {
  it('[F03] after the watch is stopped, a change to that item gives no announcement (EC-SPEECH-14)', () => {
    const h = alertsCall();
    tell(h, 'follow the coffee');
    tell(h, 'stop following');
    expect(h.dialogs.alerts.settings().watchedLineId).toBeNull();
    const spoken = saidAfter(h, () => {
      h.fake.register.setQuantity('COF-I', 3);
    });
    expect(spoken).toEqual([]);
  });

  it('[F03] following a second item replaces the watch on the first (EC-SPEECH-18)', () => {
    const h = alertsCall();
    tell(h, 'follow the coffee');
    tell(h, 'follow the tea');
    expect(h.dialogs.alerts.settings().watchedLineId).toBe(lineOf(h.fake, 'TEA').lineId);

    const coffee = saidAfter(h, () => {
      h.fake.register.setQuantity('COF-I', 3);
    });
    expect(coffee, 'the first item is no longer watched').toEqual([]);

    const tea = saidAfter(h, () => {
      h.fake.register.scan('TEA');
    });
    expectOneAnnouncement(tea, named(h, 'TEA'));
  });

  it('[F03] removing the watched line is announced once and ends the watch, and the line added again is not watched (EC-SPEECH-19, EC-SPEECH-20)', () => {
    const h = alertsCall();
    const coffee = named(h, 'COF-I');
    tell(h, 'follow the coffee');

    const removed = saidAfter(h, () => {
      h.fake.register.setQuantity('COF-I', 0);
    });
    expectOneAnnouncement(removed, coffee);
    expect(h.dialogs.alerts.settings().watchedLineId, 'the watch ended').toBeNull();

    const readded = saidAfter(h, () => {
      h.fake.register.scan('COF-I');
      wait(h, 2000);
      h.fake.register.scan('COF-I');
    });
    expect(readded, 'the line added again is not watched').toEqual([]);
  });
});
