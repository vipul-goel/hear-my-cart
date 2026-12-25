import {
  RequestIdSchema,
  type CommandRejectReason,
  type CommandResult,
  type RequestCard,
} from '@hear-my-cart/contracts';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { createAnnouncements } from '../../a11y/announcements.js';
import { RegisterScreen } from '../../App.js';
import {
  COFFEE,
  RICE,
  ackOf,
  after,
  basketOf,
  cardEvent,
  cardOf,
  lineOf,
  liveOnBasket,
  received,
  sending,
  snapshotOf,
} from '../../state/test-support.js';
import { INITIAL_VIEW, type CommandDraft, type RefusalKind } from '../../state/view.js';
import type { RegisterView } from '../../state/view.js';
import { PHASES_NOT_LIVE, liveView, textOf } from '../basket/test-support.js';
import { RefusalStatus } from './index.js';

/*
 * A refused scan, quantity, removal, discount or card command in words, in a status region of the
 * section that sends it (docs/TEST_PLAN.md T16: status is announced without focus theft).
 */

const coffee2 = lineOf(COFFEE, 'line-coffee', 2, 2);
const rice1 = lineOf(RICE, 'line-rice', 1, 1);
const CARD: RequestCard = cardOf('req-a', 2, { status: 'DELIVERED' });
const CARD_TARGET = {
  generation: 0,
  requestId: RequestIdSchema.parse('req-a'),
  requestVersion: 2,
} as const;

const KINDS: readonly RefusalKind[] = ['scan', 'quantity', 'removal', 'discount', 'card'];

/** The section of each kind of command. */
const SECTION: Readonly<Record<RefusalKind, string>> = {
  scan: 'catalog',
  quantity: 'basket',
  removal: 'basket',
  discount: 'discounts',
  card: 'requests',
};

interface Case {
  readonly command: CommandDraft;
  readonly reason: CommandRejectReason;
  readonly sentence: string;
}

const CASES: Readonly<Record<RefusalKind, Case>> = {
  scan: {
    command: { type: 'Scan', generation: 0, sku: 'TEA' },
    reason: 'unknownItem',
    sentence: 'Scan Tea, 250 g was refused: the item is not in the catalog.',
  },
  quantity: {
    command: {
      type: 'SetQuantity',
      generation: 0,
      lineId: coffee2.lineId,
      expectedLineVersion: 2,
      absoluteQuantity: 5,
    },
    reason: 'staleVersion',
    sentence:
      'Set quantity of Instant coffee, 200 g to 5 was refused: the basket changed before the register received it.',
  },
  removal: {
    command: {
      type: 'SetQuantity',
      generation: 0,
      lineId: rice1.lineId,
      expectedLineVersion: 1,
      absoluteQuantity: 0,
    },
    reason: 'sessionExpired',
    sentence: 'Remove Rice, 5 kg was refused: the session has expired.',
  },
  discount: {
    command: {
      type: 'ApplyRiceOffer',
      generation: 0,
      lineId: rice1.lineId,
      expectedLineVersion: 1,
    },
    reason: 'notAllowed',
    sentence: 'Apply discount to Rice, 5 kg was refused: the register does not allow it now.',
  },
  card: {
    command: { type: 'ApplyRequest', ...CARD_TARGET },
    reason: 'rateLimited',
    sentence:
      'Change to 1 for Instant coffee, 200 g was refused: too many actions came in a short time; wait a moment and try again.',
  },
};

/** The view after the commands of these kinds were each answered with this result. */
function viewAfter(
  kinds: readonly RefusalKind[],
  result: (kind: RefusalKind) => CommandResult = (kind) => ({
    outcome: 'rejected',
    reason: CASES[kind].reason,
  }),
): RegisterView {
  let state = after(
    liveOnBasket(basketOf({ revision: 3, lines: [coffee2, rice1] })),
    received(cardEvent(CARD)),
  );
  for (const kind of kinds) {
    state = after(
      state,
      sending(`act-${kind}`, CASES[kind].command),
      received(ackOf(`act-${kind}`, result(kind))),
    );
  }
  return state.view;
}

const region = (view: RegisterView, kind: RefusalKind): string =>
  renderToStaticMarkup(<RefusalStatus view={view} kind={kind} />);

const EMPTY_REGION = '<p role="status" class="register-status"></p>';

const actions = { openLane: () => undefined, send: () => null };

/** The HTML of the register screen's section with this ID. */
function sectionOf(view: RegisterView, id: string): string {
  const html = renderToStaticMarkup(<RegisterScreen view={view} actions={actions} />);
  const section = new RegExp(`<section id="panel-${id}"[\\s\\S]*?</section>`).exec(html)?.[0];
  if (section === undefined) throw new Error(`no section ${id}`);
  return section;
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;

describe('[F09] refused commands in words', () => {
  it('[T16] is a polite status region, there and empty in every phase while nothing is refused', () => {
    const views = [
      INITIAL_VIEW,
      liveView(),
      ...PHASES_NOT_LIVE.map((phase) => liveView({ phase })),
    ];
    for (const view of views) {
      for (const kind of KINDS) expect(region(view, kind), view.phase).toBe(EMPTY_REGION);
    }
  });

  it('[F09] says which command was refused and why, for each of the five kinds', () => {
    for (const kind of KINDS) {
      const view = viewAfter([kind]);
      expect(textOf(region(view, kind)), kind).toBe(CASES[kind].sentence);
      expect(region(view, kind), kind).toContain('role="status"');
      // The other regions stay empty.
      for (const other of KINDS.filter((each) => each !== kind)) {
        expect(region(view, other), `${kind} in ${other}`).toBe(EMPTY_REGION);
      }
    }
  });

  it('[F09] names a card command as its button does, whichever button it was', () => {
    const names = {
      Discuss: 'Check with shopper about Instant coffee, 200 g',
      Decline: 'Decline the request for Instant coffee, 200 g',
    } as const;
    for (const [type, name] of Object.entries(names)) {
      const command: CommandDraft = { type: type as 'Discuss' | 'Decline', ...CARD_TARGET };
      const view = after(
        liveOnBasket(basketOf({ lines: [coffee2] })),
        received(cardEvent(CARD)),
        sending('act-1', command),
        received(ackOf('act-1', { outcome: 'rejected', reason: 'notFound' })),
      ).view;
      expect(textOf(region(view, 'card'))).toBe(
        `${name} was refused: the register could not find what it named.`,
      );
    }
  });

  it('[F09] tells of a stale card as the request or its line having changed', () => {
    const view = viewAfter(['card'], () => ({ outcome: 'rejected', reason: 'staleVersion' }));
    expect(textOf(region(view, 'card'))).toBe(
      'Change to 1 for Instant coffee, 200 g was refused: the request or its line changed before the register received it.',
    );
  });

  it('[F09] tells that the line already has the quantity asked for, not that the command was applied before', () => {
    const state = after(
      liveOnBasket(basketOf({ revision: 3, lines: [coffee2, rice1] })),
      sending('act-1', {
        type: 'SetQuantity',
        generation: 0,
        lineId: coffee2.lineId,
        expectedLineVersion: coffee2.version,
        absoluteQuantity: coffee2.quantity,
      }),
      received(ackOf('act-1', { outcome: 'rejected', reason: 'alreadyApplied' })),
    );
    const sentence = textOf(region(state.view, 'quantity'));
    expect(sentence).toBe(
      'Set quantity of Instant coffee, 200 g to 2 was refused: the line already has that quantity.',
    );
    expect(sentence).not.toMatch(/applied|already done/);
  });

  it('[F09] tells of a scan refused because its basket closed as replaced once the new basket is on the screen, and as closed before', () => {
    const closed = received(ackOf('act-1', { outcome: 'rejected', reason: 'basketClosed' }));
    const sent = after(
      liveOnBasket(basketOf({ lines: [coffee2] })),
      sending('act-1', CASES.scan.command),
    );
    const newBasket = received(snapshotOf(basketOf({ id: 'basket-b', generation: 1 })));
    expect(textOf(region(after(sent, newBasket, closed).view, 'scan'))).toBe(
      'Scan Tea, 250 g was refused: this basket was already replaced by a new one.',
    );
    expect(textOf(region(after(sent, closed).view, 'scan'))).toBe(
      'Scan Tea, 250 g was refused: the basket is closed, and Reset starts a new one.',
    );
  });

  it('[T16] empties the region as soon as the next command of its kind is sent, and not for another kind', () => {
    for (const kind of KINDS) {
      const refusedOnce = after(
        liveOnBasket(basketOf({ revision: 3, lines: [coffee2, rice1] })),
        received(cardEvent(CARD)),
        sending('act-1', CASES[kind].command),
        received(ackOf('act-1', { outcome: 'rejected', reason: CASES[kind].reason })),
      );
      expect(textOf(region(refusedOnce.view, kind)), kind).toBe(CASES[kind].sentence);
      for (const other of KINDS.filter((each) => each !== kind)) {
        const view = after(refusedOnce, sending('act-2', CASES[other].command)).view;
        expect(textOf(region(view, kind)), `${kind}, ${other} sent`).toBe(CASES[kind].sentence);
      }
      const onItsWay = after(refusedOnce, sending('act-2', CASES[kind].command));
      expect(region(onItsWay.view, kind), `${kind}, sent`).toBe(EMPTY_REGION);
      const unknown = after(onItsWay, received(ackOf('act-2', { outcome: 'unknown' })));
      expect(region(unknown.view, kind), `${kind}, unknown`).toBe(EMPTY_REGION);
    }
  });

  it('[F09] does not call an unknown outcome a refusal', () => {
    for (const kind of KINDS) {
      const view = viewAfter([kind], () => ({ outcome: 'unknown' }));
      expect(region(view, kind), kind).toBe(EMPTY_REGION);
    }
  });

  it('[T16] is said once on the screen, in the section of its command, and not by the announcer', () => {
    const view = viewAfter(KINDS);
    const screen = renderToStaticMarkup(<RegisterScreen view={view} actions={actions} />);
    for (const kind of KINDS) {
      const { sentence } = CASES[kind];
      expect(occurrences(textOf(screen), sentence), kind).toBe(1);
      const section = sectionOf(view, SECTION[kind]);
      expect(section, kind).toContain(`<span>${sentence}</span></p>`);
      expect(section, kind).toContain('<p role="status" class="register-status"><span>');
    }
    const announcements = createAnnouncements();
    const text = announcements.next(view) ?? '';
    expect(text).not.toContain('refused');
  });

  it('[F09] has a region for each kind in its section before anything is refused', () => {
    const view = viewAfter([]);
    const counts = { catalog: 1, basket: 2, discounts: 1, requests: 1 };
    for (const [id, count] of Object.entries(counts)) {
      expect(occurrences(sectionOf(view, id), EMPTY_REGION), id).toBe(count);
    }
  });
});
