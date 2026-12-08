import {
  BasketSchema,
  EventIdSchema,
  EventSchema,
  type Basket,
  type CommandId,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import {
  applyLineOffer,
  closeBasket,
  createBasket,
  loadSample,
  markReady,
  scanItem,
  setLineQuantity,
  type BasketChange,
  type CloseReason,
} from './index.js';
import {
  BREAD,
  COFFEE,
  FILTER_COFFEE,
  LANE,
  RICE,
  applied,
  expectRefusal,
  line,
  lineById,
  scene,
  seededIds,
  type Scene,
} from './test-support.js';

/** Edits that each change one line, run against whatever basket they are given. */
function lineEdits(s: Scene): [string, (basket: Basket, command: CommandId) => BasketChange][] {
  return [
    [
      'a scan',
      (basket, command) => applied(scanItem(basket, s.catalog, COFFEE, command, s.ids), basket),
    ],
    [
      'a quantity change',
      (basket, command) => {
        const coffee = line(basket, COFFEE);
        const input = {
          lineId: coffee.lineId,
          expectedLineVersion: coffee.version,
          absoluteQuantity: 1,
        };
        return applied(setLineQuantity(basket, input, command), basket);
      },
    ],
    [
      'the offer',
      (basket, command) => {
        const rice = line(basket, RICE);
        const input = { lineId: rice.lineId, expectedLineVersion: rice.version };
        return applied(applyLineOffer(basket, s.catalog, input, command), basket);
      },
    ],
  ];
}

describe('revisions and versions', () => {
  it('[F02] each change takes the next revision, with no gap, and the basket revision is that of its last event', () => {
    const s = scene();
    const changes: BasketChange[] = [];
    const record = (change: BasketChange): Basket => {
      changes.push(change);
      return change.basket;
    };

    let basket = s.empty();
    basket = record(s.scan(basket, BREAD));
    basket = record(s.scan(basket, FILTER_COFFEE));
    basket = record(s.setQuantity(basket, BREAD, 3));
    basket = record(s.ready(basket));
    basket = record(s.setQuantity(basket, FILTER_COFFEE, 0));
    basket = record(s.scan(basket, RICE));
    basket = record(s.offer(basket, RICE));
    basket = record(s.ready(basket));
    basket = record(s.close(basket, 'checkoutCompleted'));

    expect(changes.map((change) => change.basket.revision)).toEqual([1, 2, 3, 4, 6, 7, 8, 9, 10]);
    const events = changes.flatMap((change) => change.events);
    expect(events.map((event) => event.revision)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(events.map((event) => event.kind)).toEqual([
      'lineChanged',
      'lineChanged',
      'lineChanged',
      'basketStateChanged',
      'basketStateChanged',
      'lineChanged',
      'lineChanged',
      'lineChanged',
      'basketStateChanged',
      'basketStateChanged',
    ]);
    for (const change of changes) {
      expect(change.basket.revision).toBe(change.events.at(-1)?.revision);
    }
    expect(basket.state).toBe('CLOSED');
  });

  it('[F02] a new line starts at version 1 and every change to that line adds one', () => {
    const s = scene();
    const sample = s.sample();
    const coffeeId = line(sample, COFFEE).lineId;
    const riceId = line(sample, RICE).lineId;

    const scanned = s.scan(sample, COFFEE).basket;
    const five = s.setQuantity(scanned, COFFEE, 5).basket;
    let basket = s.setQuantity(five, COFFEE, 0).basket;
    expect(lineById(sample, coffeeId).version).toBe(1);
    expect(lineById(scanned, coffeeId).version).toBe(2);
    expect(lineById(five, coffeeId).version).toBe(3);
    expect(lineById(basket, coffeeId)).toMatchObject({ version: 4, quantity: 0 });

    basket = s.offer(basket, RICE).basket;
    expect(lineById(basket, riceId).version).toBe(2);
    basket = s.setQuantity(basket, RICE, 3).basket;
    expect(lineById(basket, riceId).version).toBe(3);

    // Changes to other lines and to the basket state leave a line's version alone.
    basket = s.scan(basket, BREAD).basket;
    basket = s.ready(basket).basket;
    expect(lineById(basket, riceId).version).toBe(3);

    // A re-added item is a new line at version 1.
    basket = s.scan(basket, COFFEE).basket;
    expect(line(basket, COFFEE)).toMatchObject({ version: 1, quantity: 1 });
    expect(lineById(basket, coffeeId).version).toBe(4);
  });

  it('[F02] the sample load is one sampleLoaded event at revision 1 with the command ID, every line and the total', () => {
    const s = scene({ seed: 33 });
    const twin = seededIds(33);
    const fresh = s.empty();
    const command = s.command();
    const change = applied(loadSample(fresh, s.catalog, command, s.ids), fresh);

    expect(change.events).toHaveLength(1);
    const [event] = change.events;
    expect(event).toEqual({
      basketId: fresh.id,
      generation: fresh.generation,
      revision: 1,
      kind: 'sampleLoaded',
      payload: { commandId: command, lines: change.basket.lines, totalPaise: 114000 },
    });
    expect(change.basket.lines.map((entry) => entry.lineId)).toEqual([
      twin.lineId(),
      twin.lineId(),
      twin.lineId(),
      twin.lineId(),
    ]);
    expect(change.basket.lines.every((entry) => entry.version === 1)).toBe(true);
  });

  it('[F02] a scan, a quantity change, a removal and the offer are each one lineChanged event with its cause, before, after and total', () => {
    const s = scene();
    const sample = s.sample();
    const coffee = line(sample, COFFEE);
    const rice = line(sample, RICE);
    const created = s.command();
    const aggregated = s.command();
    const changed = s.command();
    const removed = s.command();
    const offered = s.command();

    const scanNew = applied(scanItem(sample, s.catalog, FILTER_COFFEE, created, s.ids), sample);
    const filterCoffee = line(scanNew.basket, FILTER_COFFEE);
    expect(scanNew.events).toEqual([
      {
        basketId: sample.id,
        generation: sample.generation,
        revision: 2,
        kind: 'lineChanged',
        payload: {
          commandId: created,
          cause: 'scan',
          before: null,
          after: filterCoffee,
          totalPaise: 140000,
        },
      },
    ]);

    const scanMore = applied(scanItem(sample, s.catalog, COFFEE, aggregated, s.ids), sample);
    expect(scanMore.events[0]?.payload).toEqual({
      commandId: aggregated,
      cause: 'scan',
      before: coffee,
      after: { ...coffee, version: 2, quantity: 3, extendedNetPaise: 72000 },
      totalPaise: 138000,
    });

    const one = { lineId: coffee.lineId, expectedLineVersion: coffee.version };
    const setOne = applied(
      setLineQuantity(sample, { ...one, absoluteQuantity: 1 }, changed),
      sample,
    );
    expect(setOne.events[0]?.payload).toEqual({
      commandId: changed,
      cause: 'setQuantity',
      before: coffee,
      after: { ...coffee, version: 2, quantity: 1, extendedNetPaise: 24000 },
      totalPaise: 90000,
    });

    const setZero = applied(
      setLineQuantity(sample, { ...one, absoluteQuantity: 0 }, removed),
      sample,
    );
    expect(setZero.events[0]?.payload).toEqual({
      commandId: removed,
      cause: 'setQuantity',
      before: coffee,
      after: { ...coffee, version: 2, quantity: 0, extendedNetPaise: 0 },
      totalPaise: 66000,
    });

    const riceInput = { lineId: rice.lineId, expectedLineVersion: rice.version };
    const offer = applied(applyLineOffer(sample, s.catalog, riceInput, offered), sample);
    expect(offer.events[0]?.payload).toEqual({
      commandId: offered,
      cause: 'riceOffer',
      before: rice,
      after: { ...rice, version: 2, discountPaise: 4000, extendedNetPaise: 36000 },
      totalPaise: 110000,
    });
  });
});

describe('ready and closed baskets', () => {
  it('[F02] editing a READY basket returns it to SCANNING: basketStateChanged at the next revision, then lineChanged', () => {
    const s = scene();
    for (const [name, edit] of lineEdits(s)) {
      const ready = s.ready(s.sample()).basket;
      expect(ready.revision, name).toBe(2);
      const change = edit(ready, s.command());

      expect(change.basket.state, name).toBe('SCANNING');
      expect(change.basket.revision, name).toBe(4);
      expect(
        change.events.map((event) => [event.kind, event.revision]),
        name,
      ).toEqual([
        ['basketStateChanged', 3],
        ['lineChanged', 4],
      ]);
      expect(change.events[0]?.payload, name).toEqual({
        from: 'READY',
        to: 'SCANNING',
        reason: 'edited',
      });
    }
  });

  it('[F02] an edit of a SCANNING basket is a single lineChanged event', () => {
    const s = scene();
    for (const [name, edit] of lineEdits(s)) {
      const sample = s.sample();
      const change = edit(sample, s.command());
      expect(
        change.events.map((event) => [event.kind, event.revision]),
        name,
      ).toEqual([['lineChanged', 2]]);
      expect(change.basket.state, name).toBe('SCANNING');
    }
  });

  it('[F02] a refused edit of a READY basket leaves it READY at the same revision', () => {
    const s = scene();
    const ready = s.ready(s.offer(s.sample(), RICE).basket).basket;
    const coffee = line(ready, COFFEE);
    const rice = line(ready, RICE);

    expectRefusal(
      ready,
      (basket) =>
        setLineQuantity(
          basket,
          { lineId: coffee.lineId, expectedLineVersion: coffee.version, absoluteQuantity: 2 },
          s.command(),
        ),
      'noChange',
    );
    expectRefusal(
      ready,
      (basket) =>
        applyLineOffer(
          basket,
          s.catalog,
          { lineId: rice.lineId, expectedLineVersion: rice.version },
          s.command(),
        ),
      'offerNotApplicable',
    );
    expectRefusal(
      ready,
      (basket) => scanItem(basket, s.catalog, 'XYZ', s.command(), s.ids),
      'unknownItem',
    );
    expect(ready.state).toBe('READY');
  });

  it('[F02] markReady moves SCANNING to READY at the next revision, keeping lines and total', () => {
    const s = scene();
    const sample = s.sample();
    const change = s.ready(sample);

    expect(change.basket.state).toBe('READY');
    expect(change.basket.revision).toBe(sample.revision + 1);
    expect(change.basket.lines).toEqual(sample.lines);
    expect(change.basket.totalPaise).toBe(114000);
    expect(change.events).toEqual([
      {
        basketId: sample.id,
        generation: sample.generation,
        revision: sample.revision + 1,
        kind: 'basketStateChanged',
        payload: { from: 'SCANNING', to: 'READY', reason: 'ready' },
      },
    ]);

    const empty = s.empty();
    expect(s.ready(empty).basket).toMatchObject({ state: 'READY', revision: 1, totalPaise: 0 });
  });

  it('[F02] markReady on a READY basket is notScanning and on a CLOSED basket is basketClosed', () => {
    const s = scene();
    const ready = s.ready(s.sample()).basket;
    const closed = s.close(ready, 'laneReset').basket;
    expectRefusal(ready, (basket) => markReady(basket), 'notScanning');
    expectRefusal(closed, (basket) => markReady(basket), 'basketClosed');
  });

  it('[F02] closeBasket completes a checkout only from READY, cancels only from SCANNING, and resets either', () => {
    const s = scene();
    const scanning = s.sample();
    const ready = s.ready(scanning).basket;

    expectRefusal(scanning, (basket) => closeBasket(basket, 'checkoutCompleted'), 'notReady');
    expectRefusal(ready, (basket) => closeBasket(basket, 'laneCancelled'), 'notScanning');

    const allowed: [Basket, CloseReason][] = [
      [ready, 'checkoutCompleted'],
      [scanning, 'laneCancelled'],
      [scanning, 'laneReset'],
      [ready, 'laneReset'],
    ];
    for (const [basket, reason] of allowed) {
      const change = s.close(basket, reason);
      expect(change.basket.state, reason).toBe('CLOSED');
      expect(change.basket.lines, reason).toEqual(basket.lines);
      expect(change.basket.totalPaise, reason).toBe(basket.totalPaise);
      expect(change.events, reason).toEqual([
        {
          basketId: basket.id,
          generation: basket.generation,
          revision: basket.revision + 1,
          kind: 'basketStateChanged',
          payload: { from: basket.state, to: 'CLOSED', reason },
        },
      ]);
      for (const again of ['checkoutCompleted', 'laneCancelled', 'laneReset'] as const) {
        expectRefusal(change.basket, (closed) => closeBasket(closed, again), 'basketClosed');
      }
    }
  });
});

describe('the records every change returns', () => {
  it('[F02] every basket passes the basket schema and every event draft passes the event schema once numbered, with no request ID', () => {
    const s = scene();
    const staffed = createBasket({
      id: seededIds(3).basketId(),
      generation: 2,
      mode: 'staffed',
      lane: LANE,
    });
    const solo = createBasket({
      id: seededIds(4).basketId(),
      generation: 0,
      mode: 'solo',
      lane: null,
    });
    const changes: BasketChange[] = [staffed, solo];
    const push = (change: BasketChange): Basket => {
      changes.push(change);
      return change.basket;
    };

    let basket = push(
      applied(loadSample(staffed.basket, s.catalog, s.command(), s.ids), staffed.basket),
    );
    basket = push(s.scan(basket, FILTER_COFFEE));
    basket = push(s.setQuantity(basket, COFFEE, 1));
    basket = push(s.offer(basket, RICE));
    basket = push(s.ready(basket));
    basket = push(s.setQuantity(basket, RICE, 0));
    basket = push(s.scan(basket, RICE));
    push(s.close(basket, 'laneReset'));
    push(applied(markReady(solo.basket), solo.basket));

    const kinds = new Set<string>();
    let sequence = 0;
    for (const change of changes) {
      expect(BasketSchema.safeParse(change.basket).error).toBeUndefined();
      expect(Object.isFrozen(change.basket)).toBe(true);
      expect(Object.isFrozen(change.basket.lines)).toBe(true);
      for (const event of change.events) {
        kinds.add(event.kind);
        expect('requestId' in event).toBe(false);
        const numbered = {
          ...event,
          eventId: EventIdSchema.parse(`evt-number-${String(sequence)}`),
          sequence,
          emittedAt: 1_700_000_000_000 + sequence,
        };
        expect(EventSchema.safeParse(numbered).error).toBeUndefined();
        sequence += 1;
      }
    }
    expect([...kinds].sort()).toEqual([
      'basketStarted',
      'basketStateChanged',
      'lineChanged',
      'sampleLoaded',
    ]);
  });
});
