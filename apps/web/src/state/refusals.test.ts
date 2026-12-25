import {
  CommandRejectReasonSchema,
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
 * command sent before it does not take it away. A new basket generation takes it away too, but for a
 * card command: the cards stay. Of the commands of the old basket answered after that, a quantity, a
 * removal and a discount show no refusal, and a scan and a card command still do.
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
  return refusal === undefined ? '' : commandRefusalText(CATALOG, refusal, state.view.basket);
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

/** The kinds that name a line of the basket: every kind but the scan and the card commands. */
const LINE_KINDS = KINDS.filter((kind) => kind !== 'scan' && kind !== 'card');

/** The basket Reset starts, once the sample is loaded again. */
const NEXT = { id: 'basket-b', generation: 1, revision: 1, lines: [coffee2, rice1] } as const;
const RESET = received(snapshotOf(basketOf(NEXT)));

/** The command of a kind for the basket Reset started. */
const onNext = (kind: RefusalKind): CommandDraft => {
  const command = COMMANDS[kind];
  return 'generation' in command ? { ...command, generation: NEXT.generation } : command;
};

/** The register refuses the scan sent as act-old, because its basket was replaced. */
const OLD_SCAN_REFUSED = received(ackOf('act-old', refused('staleGeneration')));
const OLD_SCAN_SENTENCE = `Scan ${TEA_NAMED} was refused: this basket was already replaced by a new one.`;

/** A scan of another item for the basket Reset started. */
const NEW_SCAN: CommandDraft = { type: 'Scan', generation: NEXT.generation, sku: COFFEE.sku };

/** Every kind refused on the page, each by its own command. */
const allRefused = (): RegisterState =>
  KINDS.reduce((state, kind) => answered(state, kind, `act-${kind}`, refused()), page());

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

describe('[F09] refused commands and a new basket', () => {
  it('[F09] a new basket generation takes away every refusal but the card command, on an open connection and after a reconnect', () => {
    const stood = allRefused();
    expect(standing(stood)).toEqual([...KINDS].sort());
    expect(standing(after(stood, RESET)), 'on an open connection').toEqual(['card']);
    expect(standing(after(stood, LOST, CONNECTING, RESET)), 'after a reconnect').toEqual(['card']);
  });

  it('[F09] a late answer to a quantity, a removal or a discount of the old basket shows no refusal and changes none of the new basket', () => {
    expect(LINE_KINDS).toEqual(['quantity', 'removal', 'discount']);
    for (const kind of LINE_KINDS) {
      const old = after(page(), sending('act-old', COMMANDS[kind]), RESET);
      const next = after(old, sending('act-new', onNext(kind)));
      const newRefused = received(ackOf('act-new', refused('notAllowed')));
      expect(standing(after(old, received(ackOf('act-old', refused())))), kind).toEqual([]);
      for (const result of [refused(), APPLIED, UNKNOWN]) {
        const oldAnswered = received(ackOf('act-old', result));
        const when = `${kind}, the old one ${result.outcome}`;
        // The old command is answered before the new one, and after it.
        for (const state of [
          after(next, oldAnswered, newRefused),
          after(next, newRefused, oldAnswered),
        ]) {
          expect(standing(state), when).toEqual([kind]);
          expect(state.view.refusals[kind], when).toMatchObject({
            actionId: 'act-new',
            reason: 'notAllowed',
          });
        }
      }
    }
  });

  it('[F09] a scan of the old basket refused after the new one arrived is shown in words, once', () => {
    const waiting = after(page(), sending('act-old', COMMANDS.scan), RESET);
    expect(standing(waiting)).toEqual([]);
    const late = after(waiting, OLD_SCAN_REFUSED);
    expect(standing(late)).toEqual(['scan']);
    expect(late.view.refusals.scan).toMatchObject({
      actionId: 'act-old',
      command: COMMANDS.scan,
      reason: 'staleGeneration',
    });
    expect(shown(late, 'scan')).toBe(OLD_SCAN_SENTENCE);
    // The answer repeated changes nothing, so nothing is said again.
    expect(after(late, OLD_SCAN_REFUSED)).toBe(late);
    // An old scan accepted, or with an outcome that is not known, is no refusal.
    for (const result of [APPLIED, UNKNOWN]) {
      const answeredLate = after(waiting, received(ackOf('act-old', result)));
      expect(standing(answeredLate), result.outcome).toEqual([]);
    }
    // Once shown, it goes as any refusal of a scan does: with a new basket and with the next scan.
    const again = received(snapshotOf(basketOf({ ...NEXT, id: 'basket-c', generation: 2 })));
    expect(standing(after(late, again))).toEqual([]);
    expect(standing(after(late, sending('act-new', NEW_SCAN)))).toEqual([]);
    // Two new baskets on, the answer still comes for a scan that waits.
    expect(shown(after(waiting, again, OLD_SCAN_REFUSED), 'scan')).toBe(OLD_SCAN_SENTENCE);
  });

  it('[F09] of two scans of the old basket, the refusal that stood goes with it and the one that comes later is shown', () => {
    const stood = after(twoSent('scan'), received(ackOf('act-2', refused())));
    expect(stood.view.refusals.scan).toMatchObject({ actionId: 'act-2' });
    const next = after(stood, RESET);
    expect(standing(next)).toEqual([]);
    const late = after(next, received(ackOf('act-1', refused('staleGeneration'))));
    expect(late.view.refusals.scan).toMatchObject({ actionId: 'act-1' });
    expect(shown(late, 'scan')).toBe(OLD_SCAN_SENTENCE);
  });

  it('[F09] a scan of the old basket and one of the new basket: each refusal is shown when it comes, and only the later scan accepted takes the earlier refusal away', () => {
    const both = after(
      page(),
      sending('act-old', COMMANDS.scan),
      RESET,
      sending('act-new', NEW_SCAN),
    );
    const old = (result: CommandResult) => received(ackOf('act-old', result));
    const next = (result: CommandResult) => received(ackOf('act-new', result));
    const OLD = refused('staleGeneration');
    const NEW = refused('notAllowed');
    const expectShown = (
      state: RegisterState,
      actionId: string,
      sentence: string,
      when: string,
    ) => {
      expect(standing(state), when).toEqual(['scan']);
      expect(state.view.refusals.scan, when).toMatchObject({ actionId });
      expect(shown(state, 'scan'), when).toBe(sentence);
    };
    const NEW_SENTENCE = `Scan ${COFFEE_NAMED} was refused: the register does not allow it now.`;

    // Both refused, in either order.
    expectShown(after(both, old(OLD)), 'act-old', OLD_SCAN_SENTENCE, 'the old one alone');
    expectShown(after(both, old(OLD), next(NEW)), 'act-new', NEW_SENTENCE, 'old, then new');
    expectShown(after(both, next(NEW)), 'act-new', NEW_SENTENCE, 'the new one alone');
    expectShown(after(both, next(NEW), old(OLD)), 'act-old', OLD_SCAN_SENTENCE, 'new, then old');

    // The new one accepted: it takes away the refusal that stands, and not one still to come.
    expect(standing(after(both, old(OLD), next(APPLIED)))).toEqual([]);
    expect(standing(after(both, next(APPLIED)))).toEqual([]);
    expectShown(
      after(both, next(APPLIED), old(OLD)),
      'act-old',
      OLD_SCAN_SENTENCE,
      'refused after the new one was accepted',
    );

    // The new one unknown: it changes no refusal.
    expectShown(after(both, old(OLD), next(UNKNOWN)), 'act-old', OLD_SCAN_SENTENCE, 'new unknown');

    // The old one accepted or unknown: the refusal of the new one is shown and stays.
    for (const result of [APPLIED, UNKNOWN]) {
      const when = `the old one ${result.outcome}`;
      expectShown(after(both, old(result), next(NEW)), 'act-new', NEW_SENTENCE, `${when}, first`);
      expectShown(after(both, next(NEW), old(result)), 'act-new', NEW_SENTENCE, `${when}, last`);
    }
  });

  it('[F09] a scan that waited when the connection was lost brings no refusal after the reconnect, with a new basket or without', () => {
    const sent = after(page(), sending('act-old', COMMANDS.scan));
    // The control: with the connection kept, the same answer is a refusal.
    expect(standing(after(sent, OLD_SCAN_REFUSED))).toEqual(['scan']);
    const returns = {
      'the same basket': after(sent, LOST, CONNECTING, received(snapshotOf(SAMPLE))),
      'a new basket': after(sent, LOST, CONNECTING, RESET),
      'a new basket before the loss': after(sent, RESET, LOST, CONNECTING, RESET),
    };
    for (const [name, state] of Object.entries(returns)) {
      expect(standing(state), name).toEqual([]);
      expect(standing(after(state, OLD_SCAN_REFUSED)), name).toEqual([]);
    }
  });

  it('[F09] the refusal of a card command stays on a new basket, and its late answer is still shown', () => {
    const stood = answered(page(), 'card', 'act-1', refused());
    const kept = after(stood, RESET);
    expect(kept.view.cards).toEqual([CARD]);
    expect(kept.view.refusals.card).toBe(stood.view.refusals.card);
    expect(shown(kept, 'card')).toContain(COFFEE_NAMED);

    const late = after(
      page(),
      sending('act-1', COMMANDS.card),
      RESET,
      received(ackOf('act-1', refused('staleGeneration'))),
    );
    expect(late.view.refusals.card).toMatchObject({
      actionId: 'act-1',
      reason: 'staleGeneration',
      card: CARD,
    });
    expect(shown(late, 'card')).toContain(COFFEE_NAMED);
  });

  it('[F09] a new basket leaves the list of sent commands and their results as they are, late answers included', () => {
    const answeredAll = after(
      allRefused(),
      sending('act-issue', { type: 'IssueCode', generation: 0 }),
      received(ackOf('act-issue', refused('callLinked'))),
      sending('act-ready', { type: 'Ready', generation: 0 }),
      received(ackOf('act-ready', refused('requestOpen'))),
    );
    const { recent } = answeredAll.view;
    expect(recent).toHaveLength(KINDS.length + 2);
    expect(after(answeredAll, RESET).view.recent).toEqual(recent);
    expect(after(answeredAll, LOST, CONNECTING, RESET).view.recent).toEqual(recent);

    const drafts: readonly CommandDraft[] = [
      ...KINDS.map((kind) => COMMANDS[kind]),
      { type: 'IssueCode', generation: 0 },
      { type: 'End', generation: 0, state: 'SCANNING' },
    ];
    for (const command of drafts) {
      const late = after(
        page(),
        sending('act-1', command),
        RESET,
        received(ackOf('act-1', refused('staleGeneration'))),
      );
      expect(late.view.recent, command.type).toEqual([
        { actionId: 'act-1', command, result: refused('staleGeneration') },
      ]);
    }
  });

  it('[F09] a snapshot of the same or an earlier generation changes no refusal and hides no answer', () => {
    const held = after(
      page(),
      RESET,
      ...KINDS.flatMap((kind) => [
        sending(`act-${kind}`, onNext(kind)),
        received(ackOf(`act-${kind}`, refused())),
      ]),
    );
    expect(standing(held)).toEqual([...KINDS].sort());
    const others = {
      'the health changed': basketOf({ ...NEXT, sourceHealth: 'stale' }),
      'an earlier generation': SAMPLE,
    };
    for (const [name, basket] of Object.entries(others)) {
      const snapshot = received(snapshotOf(basket));
      expect(after(held, snapshot).view.refusals, name).toBe(held.view.refusals);
      for (const kind of KINDS) {
        const late = after(
          page(),
          RESET,
          sending('act-1', onNext(kind)),
          snapshot,
          received(ackOf('act-1', refused())),
        );
        expect(standing(late), `${name}, ${kind}`).toEqual([kind]);
      }
    }
    // The control: the first of them is a snapshot the page takes something from.
    const stale = after(held, received(snapshotOf(others['the health changed'])));
    expect(stale.view.basket?.sourceHealth).toBe('stale');
  });
});

/*
 * A scan that waited behind a Reset is refused because the basket it named is closed. By then the
 * page shows the new basket, which is open, so the words say that the old one was replaced. The
 * register's own answer is what the page keeps.
 */
describe('[F09] a scan refused because its basket is closed', () => {
  const CLOSED = refused('basketClosed');
  const CLOSED_WORDS = 'was refused: the basket is closed, and Reset starts a new one.';
  const late = (kind: RefusalKind, result: CommandResult): RegisterState =>
    after(page(), sending('act-old', COMMANDS[kind]), RESET, received(ackOf('act-old', result)));

  it('[F09] once a new basket has arrived, it is said as replaced, once, and the reason the register gave is kept', () => {
    const state = late('scan', CLOSED);
    expect(state.view.basket).toMatchObject({ generation: 1, state: 'SCANNING' });
    expect(shown(state, 'scan')).toBe(OLD_SCAN_SENTENCE);
    expect(state.view.refusals.scan).toMatchObject({ actionId: 'act-old', reason: 'basketClosed' });
    expect(state.view.recent).toEqual([
      { actionId: 'act-old', command: COMMANDS.scan, result: CLOSED },
    ]);
    // The answer repeated changes nothing, so nothing is said again.
    expect(after(state, received(ackOf('act-old', CLOSED)))).toBe(state);
    // The same two new baskets on.
    const again = received(snapshotOf(basketOf({ ...NEXT, id: 'basket-c', generation: 2 })));
    const waiting = after(page(), sending('act-old', COMMANDS.scan), RESET, again);
    expect(shown(after(waiting, received(ackOf('act-old', CLOSED))), 'scan')).toBe(
      OLD_SCAN_SENTENCE,
    );
  });

  it('[F09] on the basket it named, it is said as closed, before a Reset and for a scan of the new basket after one', () => {
    const own = answered(page(), 'scan', 'act-1', CLOSED);
    expect(shown(own, 'scan')).toBe(`Scan ${TEA_NAMED} ${CLOSED_WORDS}`);
    const next = after(
      page(),
      RESET,
      sending('act-new', NEW_SCAN),
      received(ackOf('act-new', CLOSED)),
    );
    expect(shown(next, 'scan')).toBe(`Scan ${COFFEE_NAMED} ${CLOSED_WORDS}`);
  });

  it('[F09] a late scan refused for any other reason keeps the words of that reason', () => {
    expect(shown(late('scan', refused('outOfRange')), 'scan')).toBe(
      `Scan ${TEA_NAMED} was refused: a quantity would be outside 0 to 99.`,
    );
    expect(shown(late('scan', refused('rateLimited')), 'scan')).toBe(
      `Scan ${TEA_NAMED} was refused: too many actions came in a short time; wait a moment and try again.`,
    );
    const others = CommandRejectReasonSchema.options.filter((reason) => reason !== 'basketClosed');
    for (const reason of others) {
      const onItsBasket = answered(page(), 'scan', 'act-old', refused(reason));
      expect(shown(late('scan', refused(reason)), 'scan'), reason).toBe(shown(onItsBasket, 'scan'));
    }
  });

  it('[F09] a card command refused after a new basket arrived keeps the words of its reason, a closed basket among them', () => {
    const words = {
      basketClosed: 'the basket is closed, and Reset starts a new one',
      staleGeneration: 'this basket was already replaced by a new one',
      staleVersion: 'the request or its line changed before the register received it',
      outOfRange: 'a quantity would be outside 0 to 99',
    } as const;
    for (const [reason, said] of Object.entries(words)) {
      const state = late('card', refused(reason as keyof typeof words));
      expect(shown(state, 'card'), reason).toBe(
        `Decline the request for ${COFFEE_NAMED} was refused: ${said}.`,
      );
    }
  });
});
