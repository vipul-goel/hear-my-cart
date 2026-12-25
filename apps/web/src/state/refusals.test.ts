import {
  RequestCardSchema,
  RequestIdSchema,
  type CommandRejectReason,
  type CommandResult,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { commandRefusalText } from '../components/refusals/refusals.js';
import type { RegisterState } from './reducer.js';
import {
  CATALOG,
  COFFEE,
  CONNECTING,
  LOST,
  RICE,
  SESSION_ENDED,
  TEA,
  ackOf,
  after,
  basketOf,
  cardEvent,
  cardOf,
  deltaOn,
  lineOf,
  liveOnBasket,
  received,
  sending,
  snapshotOf,
} from './test-support.js';
import type { CommandDraft, RefusalKind } from './view.js';

/*
 * A refused scan, quantity, removal, discount or card command is shown in its section when its
 * answer comes, and replaces the one of its kind that stands, whichever command was sent first. It
 * stays until the next command of the same kind is sent or the session ends, and the acceptance of a
 * command sent before it does not take it away.
 */

const coffee2 = lineOf(COFFEE, 'line-coffee', 2, 2);
const rice1 = lineOf(RICE, 'line-rice', 1, 1);
const SAMPLE = basketOf({ revision: 3, lines: [coffee2, rice1] });
const CARD = cardOf('req-a', 2, { status: 'DELIVERED' });
const CARD_TARGET = {
  generation: 0,
  requestId: RequestIdSchema.parse('req-a'),
  requestVersion: 2,
} as const;

const COMMANDS: Readonly<Record<RefusalKind, CommandDraft>> = {
  scan: { type: 'Scan', generation: 0, sku: 'TEA' },
  quantity: {
    type: 'SetQuantity',
    generation: 0,
    lineId: coffee2.lineId,
    expectedLineVersion: 2,
    absoluteQuantity: 5,
  },
  removal: {
    type: 'SetQuantity',
    generation: 0,
    lineId: rice1.lineId,
    expectedLineVersion: 1,
    absoluteQuantity: 0,
  },
  discount: {
    type: 'ApplyRiceOffer',
    generation: 0,
    lineId: rice1.lineId,
    expectedLineVersion: 1,
  },
  card: { type: 'Decline', ...CARD_TARGET },
};
const KINDS = Object.keys(COMMANDS) as RefusalKind[];

const COFFEE_NAMED = 'Instant coffee, 200 g';
const RICE_NAMED = 'Rice, 5 kg';
const TEA_NAMED = 'Tea, 250 g';

/** A second request, of another item than CARD. */
const TEA_CARD = RequestCardSchema.parse({
  ...CARD,
  requestId: 'req-b',
  itemName: TEA.name,
  size: TEA.size,
});

/** For each kind, the item its command in COMMANDS names, and a second command naming another. */
const PAIRS: Readonly<Record<RefusalKind, { first: string; other: CommandDraft; second: string }>> =
  {
    scan: {
      first: TEA_NAMED,
      other: { type: 'Scan', generation: 0, sku: 'COF-I' },
      second: COFFEE_NAMED,
    },
    quantity: {
      first: COFFEE_NAMED,
      other: {
        type: 'SetQuantity',
        generation: 0,
        lineId: rice1.lineId,
        expectedLineVersion: 1,
        absoluteQuantity: 3,
      },
      second: RICE_NAMED,
    },
    removal: {
      first: RICE_NAMED,
      other: {
        type: 'SetQuantity',
        generation: 0,
        lineId: coffee2.lineId,
        expectedLineVersion: 2,
        absoluteQuantity: 0,
      },
      second: COFFEE_NAMED,
    },
    discount: {
      first: RICE_NAMED,
      other: {
        type: 'ApplyRiceOffer',
        generation: 0,
        lineId: coffee2.lineId,
        expectedLineVersion: 2,
      },
      second: COFFEE_NAMED,
    },
    card: {
      first: COFFEE_NAMED,
      other: { type: 'Decline', ...CARD_TARGET, requestId: RequestIdSchema.parse('req-b') },
      second: TEA_NAMED,
    },
  };

const APPLIED: CommandResult = { outcome: 'applied' };
const UNKNOWN: CommandResult = { outcome: 'unknown' };
const refused = (reason: CommandRejectReason = 'staleVersion'): CommandResult => ({
  outcome: 'rejected',
  reason,
});

const page = (): RegisterState => after(liveOnBasket(SAMPLE), received(cardEvent(CARD)));

/** A page with both requests, and two commands of one kind on their way. */
const twoSent = (kind: RefusalKind): RegisterState =>
  after(
    page(),
    received(cardEvent(TEA_CARD)),
    sending('act-1', COMMANDS[kind]),
    sending('act-2', PAIRS[kind].other),
  );

/** The sentence of the refusal that stands for a kind, or nothing. */
const shown = (state: RegisterState, kind: RefusalKind): string => {
  const refusal = state.view.refusals[kind];
  return refusal === undefined ? '' : commandRefusalText(CATALOG, refusal);
};

/** Sends the command of a kind and answers it. */
const answered = (
  state: RegisterState,
  kind: RefusalKind,
  actionId: string,
  result: CommandResult,
): RegisterState =>
  after(state, sending(actionId, COMMANDS[kind]), received(ackOf(actionId, result)));

const standing = (state: RegisterState) => Object.keys(state.view.refusals).sort();

describe('[F09] refused commands', () => {
  it('[F09] keeps each of the five kinds apart, with the command, the reason and what it named', () => {
    let state = page();
    expect(standing(state)).toEqual([]);
    KINDS.forEach((kind, index) => {
      state = answered(state, kind, `act-${String(index)}`, refused());
    });
    expect(standing(state)).toEqual([...KINDS].sort());
    for (const kind of KINDS) {
      expect(state.view.refusals[kind]).toMatchObject({
        command: COMMANDS[kind],
        reason: 'staleVersion',
      });
    }
    expect(state.view.refusals.quantity?.line).toEqual(coffee2);
    expect(state.view.refusals.removal?.line).toEqual(rice1);
    expect(state.view.refusals.card?.card).toEqual(CARD);
  });

  it('[F09] a later accepted command of the same kind takes it away, and one of another kind does not', () => {
    for (const kind of KINDS) {
      const stood = answered(page(), kind, 'act-1', refused());
      expect(standing(stood)).toEqual([kind]);
      for (const other of KINDS.filter((each) => each !== kind)) {
        expect(standing(answered(stood, other, 'act-2', APPLIED)), `${kind}, ${other}`).toEqual([
          kind,
        ]);
      }
      expect(standing(answered(stood, kind, 'act-2', APPLIED)), kind).toEqual([]);
    }
  });

  it('[F09] a later refused command of the same kind stands in its place', () => {
    const state = answered(
      answered(page(), 'scan', 'act-1', refused('unknownItem')),
      'scan',
      'act-2',
      refused('sessionExpired'),
    );
    expect(state.view.refusals.scan).toMatchObject({
      actionId: 'act-2',
      reason: 'sessionExpired',
    });
  });

  it('[F09] two commands on their way together: only one sent after the refused one takes it away', () => {
    const both = after(page(), sending('act-1', COMMANDS.scan), sending('act-2', COMMANDS.scan));
    // The first is refused and the second accepted: the second came later.
    const taken = after(both, received(ackOf('act-1', refused())), received(ackOf('act-2')));
    expect(standing(taken)).toEqual([]);
    // The second is refused and the first accepted: the refusal is the later news and stays.
    const kept = after(both, received(ackOf('act-2', refused())), received(ackOf('act-1')));
    expect(standing(kept)).toEqual(['scan']);
  });

  it('[F09] goes as soon as the next command of its kind is sent, and does not come back with an unknown answer', () => {
    for (const kind of KINDS) {
      const stood = answered(page(), kind, 'act-1', refused());
      expect(standing(stood), kind).toEqual([kind]);
      const onItsWay = after(stood, sending('act-2', COMMANDS[kind]));
      expect(standing(onItsWay), `${kind}, sent`).toEqual([]);
      const unknown = after(onItsWay, received(ackOf('act-2', UNKNOWN)));
      expect(standing(unknown), `${kind}, unknown`).toEqual([]);
    }
  });

  it('[F09] stays when a command of another kind is sent', () => {
    for (const kind of KINDS) {
      const stood = answered(page(), kind, 'act-1', refused());
      for (const other of KINDS.filter((each) => each !== kind)) {
        const onItsWay = after(stood, sending('act-2', COMMANDS[other]));
        expect(standing(onItsWay), `${kind}, ${other} sent`).toEqual([kind]);
      }
    }
  });

  it('[F09] of two refused commands of one kind shows each when its answer comes, in either order', () => {
    const first = received(ackOf('act-1', refused('sessionExpired')));
    const second = received(ackOf('act-2', refused('notAllowed')));
    for (const kind of KINDS) {
      const { first: firstItem, second: secondItem } = PAIRS[kind];
      const expectShown = (state: RegisterState, actionId: string, item: string): void => {
        expect(state.view.refusals[kind], kind).toMatchObject({ actionId });
        expect(shown(state, kind), kind).toContain(item);
        expect(shown(state, kind), kind).not.toContain(item === firstItem ? secondItem : firstItem);
      };
      const both = twoSent(kind);
      // Answered in the order sent.
      expectShown(after(both, first), 'act-1', firstItem);
      expectShown(after(both, first, second), 'act-2', secondItem);
      // Answered in the other order.
      expectShown(after(both, second), 'act-2', secondItem);
      expectShown(after(both, second, first), 'act-1', firstItem);
    }
  });

  it('[F09] a command accepted after a later one was refused leaves that refusal', () => {
    for (const kind of KINDS) {
      const both = twoSent(kind);
      const kept = after(
        both,
        received(ackOf('act-2', refused())),
        received(ackOf('act-1', APPLIED)),
      );
      expect(kept.view.refusals[kind], kind).toMatchObject({ actionId: 'act-2' });
      expect(shown(kept, kind), kind).toContain(PAIRS[kind].second);
      // The other way about, the acceptance is the later command's and the refusal goes.
      const gone = after(
        both,
        received(ackOf('act-1', refused())),
        received(ackOf('act-2', APPLIED)),
      );
      expect(standing(gone), kind).toEqual([]);
    }
  });

  it('[F09] an outcome that is not known is not a refusal', () => {
    for (const kind of KINDS) {
      expect(standing(answered(page(), kind, 'act-1', UNKNOWN)), kind).toEqual([]);
      // The same command refused is one.
      expect(standing(answered(page(), kind, 'act-1', refused())), kind).toEqual([kind]);
    }
  });

  it('[F09] still names a line or card that has changed or gone by the time of the answer', () => {
    const removedRice = lineOf(RICE, 'line-rice', 0, 2);
    const state = after(
      page(),
      sending('act-1', COMMANDS.removal),
      sending('act-2', COMMANDS.card),
      received(deltaOn(SAMPLE, [removedRice])),
      received(cardEvent(cardOf('req-a', 3, { status: 'WITHDRAWN' }), 'CardUpdate')),
      received(ackOf('act-1', refused())),
      received(ackOf('act-2', refused())),
    );
    expect(state.view.refusals.removal?.line).toEqual(rice1);
    expect(state.view.refusals.card?.card).toEqual(CARD);
  });

  it('[F09] goes with the session, and stays through a reconnect to the same lane', () => {
    let state = page();
    KINDS.forEach((kind, index) => {
      state = answered(state, kind, `act-${String(index)}`, refused());
    });
    expect(standing(after(state, SESSION_ENDED))).toEqual([]);
    expect(standing(after(state, LOST, CONNECTING, SESSION_ENDED))).toEqual([]);
    const reconnected = after(state, LOST, CONNECTING, received(snapshotOf(SAMPLE)));
    expect(standing(reconnected)).toEqual([...KINDS].sort());
    const otherLane = basketOf({ id: 'basket-other', lane: 'Lane 2K' });
    expect(standing(after(state, LOST, CONNECTING, received(snapshotOf(otherLane))))).toEqual([]);
  });
});
