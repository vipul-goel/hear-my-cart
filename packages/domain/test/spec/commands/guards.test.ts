/*
 * Guarded register commands, written from the command table, the race rules and the command
 * contract: a command checks every guard against the basket it is given and either applies at once
 * or is refused with a typed reason and changes nothing. A card is bound to the original line and
 * its version; a quantity is always absolute; an unrelated scan leaves a request bound to another
 * line valid; a removed and re-added line is a different line.
 */
import { BasketIdSchema, LineIdSchema, RequestIdSchema } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import { applyLineOffer, setLineQuantity } from '../../../src/basket/index.js';
import type {
  CommandRejection,
  RegisterCommand,
  RejectionClass,
} from '../../../src/commands/api.js';
import { classifyRejection } from '../../../src/commands/index.js';
import {
  BREAD,
  COFFEE,
  RICE,
  RegisterBench,
  TEA,
  must,
  publishedIn,
  unwrap,
} from './command-harness.js';

/** The request a cashier's approval carries out. */
const REQUEST = RequestIdSchema.parse('req-coffee');

describe('[T09] stale targets and unrelated scans', () => {
  test('[T09] after the cashier sets coffee to three, Change to 1 bound to the old line version is refused as lineChanged and coffee stays at three', () => {
    const bench = new RegisterBench();
    const coffee = bench.line(COFFEE);
    const changeToOne = bench.setQuantity(coffee, 1, { requestId: REQUEST });

    bench.applied(bench.setQuantity(coffee, 3), 'The cashier setting coffee to three');
    const three = bench.line(COFFEE);
    expect(three).toMatchObject({ lineId: coffee.lineId, quantity: 3 });
    expect(three.version).toBeGreaterThan(coffee.version);

    const rejection = bench.refused(changeToOne, 'Change to 1 bound to the old version');
    expect(rejection).toBe('lineChanged');
    expect(classifyRejection(rejection)).toBe('lineChanged');
    expect(bench.line(COFFEE)).toEqual(three);
  });

  test('[T09] after a manual fix of coffee to one, Change to 1 can no longer be applied and coffee stays at one', () => {
    const bench = new RegisterBench();
    const coffee = bench.line(COFFEE);
    const changeToOne = bench.setQuantity(coffee, 1, { requestId: REQUEST });

    bench.applied(bench.setQuantity(coffee, 1), 'The cashier fixing coffee by hand');
    const fixed = bench.line(COFFEE);

    const rejection = bench.refused(changeToOne, 'Change to 1 after the manual fix');
    expect(rejection).toBe('lineChanged');
    expect(classifyRejection(rejection)).toBe('lineChanged');
    expect(bench.line(COFFEE)).toEqual(fixed);
    expect(fixed.quantity).toBe(1);
    expect(bench.basket.totalPaise).toBe(90_000);
  });

  test('[T09] an unrelated tea scan changes the basket revision but not the coffee line, and Change to 1 still applies', () => {
    const bench = new RegisterBench();
    const coffee = bench.line(COFFEE);
    const changeToOne = bench.setQuantity(coffee, 1, { requestId: REQUEST });
    const revision = bench.basket.revision;

    bench.applied(bench.scan(TEA), 'Scanning tea');
    expect(bench.basket.revision).toBeGreaterThan(revision);
    expect(bench.line(COFFEE)).toEqual(coffee);
    expect(bench.line(TEA).quantity).toBe(2);

    bench.applied(changeToOne, 'Change to 1 after the tea scan');
    expect(bench.line(COFFEE)).toMatchObject({ lineId: coffee.lineId, quantity: 1 });
    // 114000 + one tea (16000) - one coffee (24000)
    expect(bench.basket.totalPaise).toBe(106_000);
  });

  test('[T09] after coffee is removed and scanned again, the new line has a new ID and a change bound to the removed line never touches it', () => {
    const bench = new RegisterBench();
    const original = bench.line(COFFEE);
    const changeToOne = bench.setQuantity(original, 1, { requestId: REQUEST });

    bench.applied(bench.setQuantity(original, 0), 'The cashier removing coffee');
    const tombstone = bench.lineById(original.lineId);
    expect(tombstone.quantity).toBe(0);
    bench.applied(bench.scan(COFFEE), 'Scanning coffee again');
    const readded = bench.line(COFFEE);
    expect(readded.lineId).not.toBe(original.lineId);
    expect(readded.quantity).toBe(1);

    expect(bench.refused(changeToOne, 'Change to 1 bound to the removed line')).toBe('lineChanged');
    const onTombstone = bench.refused(
      bench.setQuantity(tombstone, 1, { requestId: REQUEST }),
      'A change of the removed line at its current version',
    );
    expect(onTombstone).toBe('lineRemoved');
    expect(classifyRejection(onTombstone)).toBe('lineChanged');

    expect(bench.line(COFFEE)).toEqual(readded);
    expect(bench.lineById(original.lineId)).toEqual(tombstone);
  });

  test('[T09] the rice offer bound to a removed rice line is refused, and rice scanned again carries no discount', () => {
    const bench = new RegisterBench();
    const original = bench.line(RICE);
    const offer = bench.riceOffer(original, { requestId: REQUEST });

    bench.applied(bench.setQuantity(original, 0), 'The cashier removing rice');
    bench.applied(bench.scan(RICE), 'Scanning rice again');
    const readded = bench.line(RICE);

    expect(bench.refused(offer, 'The offer bound to the removed rice line')).toBe('lineChanged');
    expect(readded.lineId).not.toBe(original.lineId);
    expect(bench.line(RICE)).toEqual(readded);
    expect(readded.discountPaise).toBe(0);
  });
});

describe('[T09] absolute quantities', () => {
  test('[T09] a quantity command sets the absolute value it names, never a relative amount', () => {
    const bench = new RegisterBench();

    const five = bench.applied(bench.setQuantity(bench.line(COFFEE), 5), 'Coffee set to five');
    expect(bench.line(COFFEE).quantity).toBe(5);
    const one = bench.applied(bench.setQuantity(bench.line(COFFEE), 1), 'Coffee set to one');
    expect(bench.line(COFFEE).quantity).toBe(1);
    expect(bench.basket.totalPaise).toBe(90_000);

    const afters = [...publishedIn(five.effects), ...publishedIn(one.effects)].map((event) =>
      event.kind === 'lineChanged' ? event.payload.after.quantity : null,
    );
    expect(afters).toEqual([5, 1]);
  });

  test('[T09] two removals of bread bound to the same line version remove it once', () => {
    const bench = new RegisterBench();
    const bread = bench.line(BREAD);
    const first = bench.setQuantity(bread, 0, { requestId: REQUEST });
    const repeat = bench.setQuantity(bread, 0, { requestId: REQUEST });

    bench.applied(first, 'Remove bread');
    const removed = bench.lineById(bread.lineId);
    expect(bench.refused(repeat, 'The repeated removal')).toBe('lineChanged');

    expect(bench.lineById(bread.lineId)).toEqual(removed);
    expect(removed.quantity).toBe(0);
    expect(bench.basket.lines.filter((line) => line.sku === BREAD)).toHaveLength(1);
    expect(bench.basket.totalPaise).toBe(104_000);
  });
});

interface RefusalCase {
  readonly name: string;
  readonly reason: CommandRejection;
  /** Prepares the basket with accepted commands and returns the command that must be refused. */
  readonly command: (bench: RegisterBench) => RegisterCommand;
}

const REFUSALS: readonly RefusalCase[] = [
  {
    name: 'a change bound to an old line version',
    reason: 'lineChanged',
    command: (bench) => {
      const coffee = bench.line(COFFEE);
      bench.applied(bench.setQuantity(coffee, 3), 'Coffee set to three');
      return bench.setQuantity(coffee, 1);
    },
  },
  {
    name: 'a change of a line not in the basket',
    reason: 'lineNotFound',
    command: (bench) =>
      bench.setQuantity({ ...bench.line(COFFEE), lineId: LineIdSchema.parse('line-missing') }, 1),
  },
  {
    name: 'a change of a removed line',
    reason: 'lineRemoved',
    command: (bench) => {
      const bread = bench.line(BREAD);
      bench.applied(bench.setQuantity(bread, 0), 'Bread removed');
      return bench.setQuantity(bench.lineById(bread.lineId), 1);
    },
  },
  {
    name: 'a change to quantity 100',
    reason: 'quantityOutOfRange',
    command: (bench) => bench.setQuantity(bench.line(COFFEE), 100),
  },
  {
    name: 'a change to quantity -1',
    reason: 'quantityOutOfRange',
    command: (bench) => bench.setQuantity(bench.line(COFFEE), -1),
  },
  {
    name: 'a change to quantity 1.5',
    reason: 'quantityOutOfRange',
    command: (bench) => bench.setQuantity(bench.line(COFFEE), 1.5),
  },
  {
    name: 'a change to a non-numeric quantity',
    reason: 'quantityOutOfRange',
    command: (bench) => bench.setQuantity(bench.line(COFFEE), Number.NaN),
  },
  {
    name: 'a change to the current quantity',
    reason: 'noChange',
    command: (bench) => bench.setQuantity(bench.line(COFFEE), 2),
  },
  {
    name: 'a scan that would make 100',
    reason: 'quantityOutOfRange',
    command: (bench) => {
      bench.applied(bench.setQuantity(bench.line(TEA), 99), 'Tea set to 99');
      return bench.scan(TEA);
    },
  },
  {
    name: 'a scan of an item not in the catalog',
    reason: 'unknownItem',
    command: (bench) => bench.scan('MILK'),
  },
  {
    name: 'the rice offer on coffee',
    reason: 'offerNotApplicable',
    command: (bench) => bench.riceOffer(bench.line(COFFEE)),
  },
  {
    name: 'the rice offer a second time',
    reason: 'offerNotApplicable',
    command: (bench) => {
      bench.applied(bench.riceOffer(bench.line(RICE)), 'The rice offer');
      return bench.riceOffer(bench.line(RICE));
    },
  },
  {
    name: 'Load sample after the basket has changed',
    reason: 'notAtRevisionZero',
    command: (bench) => bench.loadSample(),
  },
  {
    name: 'a command naming another generation',
    reason: 'staleGeneration',
    command: (bench) =>
      bench.setQuantity(bench.line(COFFEE), 1, { generation: bench.basket.generation + 1 }),
  },
  {
    name: 'a command naming another basket',
    reason: 'staleGeneration',
    command: (bench) =>
      bench.setQuantity(bench.line(COFFEE), 1, {
        basketId: BasketIdSchema.parse('basket-other'),
      }),
  },
  {
    name: 'a change to 100 in another generation',
    reason: 'staleGeneration',
    command: (bench) =>
      bench.setQuantity(bench.line(COFFEE), 100, { generation: bench.basket.generation + 1 }),
  },
  {
    name: 'a change on a closed basket',
    reason: 'basketClosed',
    command: (bench) => {
      bench.close('laneCancelled');
      return bench.setQuantity(bench.line(COFFEE), 1);
    },
  },
  {
    name: 'a scan on a closed basket',
    reason: 'basketClosed',
    command: (bench) => {
      bench.close('laneCancelled');
      return bench.scan(TEA);
    },
  },
];

describe('[T09] a refused command changes nothing', () => {
  test.each(REFUSALS)(
    '[T09] $name is refused with $reason and leaves lines, revision and total as they were',
    ({ reason, command }) => {
      const bench = new RegisterBench();
      const refused = command(bench);
      expect(bench.refused(refused, 'The command')).toBe(reason);
    },
  );
});

/** What each rejection means for an approved request, as the command contract states it. */
const MEANING = {
  staleGeneration: 'basketClosed',
  basketClosed: 'basketClosed',
  lineChanged: 'lineChanged',
  lineRemoved: 'lineChanged',
  itemOnBill: 'lineChanged',
  quantityOutOfRange: 'quantityOutOfRange',
  offerNotApplicable: 'offerNotApplicable',
  notAtRevisionZero: 'registerRejected',
  emptySample: 'registerRejected',
  unknownItem: 'registerRejected',
  lineNotFound: 'registerRejected',
  noChange: 'registerRejected',
  amountUnsafe: 'registerRejected',
} as const satisfies Record<CommandRejection, RejectionClass>;

const REJECTIONS = Object.entries(MEANING) as [CommandRejection, RejectionClass][];

describe('[T08] [T09] what a rejection means for an approved request', () => {
  test.each(REJECTIONS)(
    '[T08] [T09] the rejection %s is classified as %s',
    (rejection, meaning) => {
      expect(classifyRejection(rejection)).toBe(meaning);
    },
  );
});

describe('[T09] what an applied command publishes', () => {
  test('[T09] a change on a scanning basket publishes exactly the events of its change, in order', () => {
    const bench = new RegisterBench();
    const coffee = bench.line(COFFEE);
    const command = bench.setQuantity(coffee, 1, { requestId: REQUEST });
    const expected = unwrap(
      setLineQuantity(
        bench.basket,
        { lineId: coffee.lineId, expectedLineVersion: coffee.version, absoluteQuantity: 1 },
        command.commandId,
      ),
      'The same change made by the basket functions',
    );

    const applied = bench.applied(command, 'Change to 1');

    expect(applied.basket).toEqual(expected.basket);
    expect(applied.effects).toEqual(expected.events.map((event) => ({ type: 'publish', event })));
  });

  test('[T09] the rice offer publishes exactly the events of its change and takes the amount from the catalog offer', () => {
    const bench = new RegisterBench();
    const rice = bench.line(RICE);
    const command = bench.riceOffer(rice, { requestId: REQUEST });
    const expected = unwrap(
      applyLineOffer(
        bench.basket,
        bench.catalog,
        { lineId: rice.lineId, expectedLineVersion: rice.version },
        command.commandId,
      ),
      'The same offer made by the basket functions',
    );

    const applied = bench.applied(command, 'The rice offer');

    expect(applied.basket).toEqual(expected.basket);
    expect(applied.effects).toEqual(expected.events.map((event) => ({ type: 'publish', event })));
    expect(bench.line(RICE).discountPaise).toBe(4_000);
    expect(bench.basket.totalPaise).toBe(110_000);
  });

  test('[T09] scans aggregate on the active line and a new item gets a new line, each publishing one numbered event', () => {
    const bench = new RegisterBench();
    const tea = bench.line(TEA);
    const before = bench.recorder.events.length;

    const again = bench.applied(bench.scan(TEA), 'Scanning tea again');
    const filter = bench.applied(bench.scan('COF-F'), 'Scanning filter coffee');

    expect(bench.line(TEA)).toMatchObject({ lineId: tea.lineId, quantity: 2 });
    const added = must(
      bench.basket.lines.find((line) => line.sku === 'COF-F'),
      'the filter coffee line',
    );
    expect(added).toMatchObject({ quantity: 1, discountPaise: 0 });
    expect(publishedIn(again.effects).map((event) => event.kind)).toEqual(['lineChanged']);
    expect(publishedIn(filter.effects).map((event) => event.kind)).toEqual(['lineChanged']);
    expect(bench.recorder.events.length).toBe(before + 2);
    expect(bench.basket.totalPaise).toBe(114_000 + 16_000 + 26_000);
  });
});
