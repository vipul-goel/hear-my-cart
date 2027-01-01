import {
  LANE_PAIRING_STATUSES,
  OPEN_REQUEST_STATUSES,
  LINE_REQUEST_KINDS,
  REQUEST_STATUSES,
  TERMINAL_REQUEST_STATUSES,
  TOPIC_REQUEST_STATUSES,
  type RequestCard,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW, type RegisterView, type SessionPhase } from '../state/view.js';
import {
  GENERATION,
  PHASES_NOT_LIVE,
  basketOf,
  liveView,
  sampleBasketIn,
} from './basket/test-support.js';
import { endCommand, readyCommand } from './controls/checkout.js';
import { canOpenLane, loadSampleCommand, showsLaneStart } from './lane/session.js';
import { nextStep, type NextStep } from './next-step.js';
import { acceptPairCommand, issueCodeCommand } from './pairing/pairing.js';
import { offerOf, pairingOf } from './pairing/test-support.js';
import { cardControls, isOpen } from './requests/cards.js';
import {
  ADDITION_STATUSES,
  additionCardOf,
  lineTopicCardOf,
  plainTopicCardOf,
  requestCardOf,
} from './requests/test-support.js';

const PHASES: readonly SessionPhase[] = ['live', ...PHASES_NOT_LIVE];

const READY = sampleBasketIn('READY');
const CLOSED = sampleBasketIn('CLOSED');
/** A new empty basket, which the other Load sample button can still fill. */
const NEW_BASKET = basketOf({ lines: [], revision: 0 });

const ACCEPT: NextStep = { control: 'acceptCaller' };
const LOAD_SAMPLE: NextStep = { control: 'loadSample' };
const ISSUE: NextStep = { control: 'issueCode' };
const END: NextStep = { control: 'end' };
const MARK_READY: NextStep = { control: 'ready' };

/** A live lane with a pending caller. */
const PENDING_CALLER = { pairing: pairingOf('confirmed'), pairingOffer: offerOf() } as const;
/** An approved request: open, with every control off. */
const APPROVED = requestCardOf({ requestId: 'request-approved', status: 'APPROVED_PENDING' });

const cardStep = (card: RequestCard, action: 'ApplyRequest' | 'CloseReview'): NextStep => ({
  control: 'card',
  requestId: card.requestId,
  action,
});

describe('nextStep: each control', () => {
  it('[F09] Accept caller while a caller is pending', () => {
    expect(nextStep(liveView(PENDING_CALLER))).toEqual(ACCEPT);
  });

  it.each([
    ['setQuantity', 'ApplyRequest'],
    ['remove', 'ApplyRequest'],
    ['priceReview', 'CloseReview'],
    ['discountReview', 'ApplyRequest'],
  ] as const)('[F09] the first control of an open %s card: %s', (kind, action) => {
    const card = requestCardOf({ kind });
    const view = liveView({ pairing: pairingOf('linked'), cards: [card] });
    expect(nextStep(view)).toEqual(cardStep(card, action));
  });

  it('[F09] Reviewed, no change for a discount review without an offer', () => {
    const card = requestCardOf({ kind: 'discountReview', offerDiscountPaise: null });
    expect(nextStep(liveView({ cards: [card] }))).toEqual(cardStep(card, 'CloseReview'));
  });

  it.each(['noLane', 'ended'] as const)('[F09] Load sample in phase %s', (phase) => {
    expect(nextStep({ ...INITIAL_VIEW, phase })).toEqual(LOAD_SAMPLE);
  });

  it.each(LANE_PAIRING_STATUSES)(
    '[F09] pairing %s: Issue code only while no code is open and no call is linked',
    (status) => {
      const step = nextStep(liveView({ pairing: pairingOf(status) }));
      const expected = { idle: ISSUE, void: ISSUE, linked: MARK_READY } as const;
      expect(step).toEqual(status in expected ? expected[status as keyof typeof expected] : null);
    },
  );

  it.each<readonly [string, Partial<RegisterView>, NextStep | null]>([
    ['no pairing state yet', { pairing: null }, null],
    ['idle', { pairing: pairingOf('idle') }, END],
    ['void', { pairing: pairingOf('void') }, ISSUE],
    ['issued', { pairing: pairingOf('issued') }, null],
    ['reserved', { pairing: pairingOf('reserved') }, null],
    ['confirmed without an offer', { pairing: pairingOf('confirmed') }, null],
    ['confirmed with an offer', PENDING_CALLER, ACCEPT],
    ['linked', { pairing: pairingOf('linked') }, END],
  ])('[F09] on a READY basket with no open request: %s', (_name, fields, step) => {
    const view = liveView({ ...fields, basket: READY });
    expect(endCommand(view), 'End is on').not.toBeNull();
    expect(nextStep(view)).toEqual(step);
  });

  it('[F09] Ready for review while a call is linked and the basket is SCANNING', () => {
    expect(nextStep(liveView({ pairing: pairingOf('linked') }))).toEqual(MARK_READY);
  });

  it('[F09] nothing on a CLOSED basket, even while a caller or a request has not ended yet', () => {
    for (const status of LANE_PAIRING_STATUSES) {
      expect(nextStep(liveView({ basket: CLOSED, pairing: pairingOf(status) })), status).toBeNull();
    }
    const offered = liveView({ ...PENDING_CALLER, basket: CLOSED });
    expect(acceptPairCommand(offered), 'Accept caller is on').not.toBeNull();
    expect(nextStep(offered)).toBeNull();
    const cards: readonly RequestCard[] = [
      ...LINE_REQUEST_KINDS.map((kind) => requestCardOf({ kind })),
      additionCardOf(),
      lineTopicCardOf('itemQuestion'),
      plainTopicCardOf('bag'),
    ];
    for (const card of cards) {
      const { kind } = card;
      const view = liveView({ basket: CLOSED, pairing: pairingOf('linked'), cards: [card] });
      expect(cardControls(card, view.phase)[0]?.command, `${kind} is on`).not.toBeNull();
      expect(nextStep(view), kind).toBeNull();
    }
  });

  it('[F09] Load sample after the session ended, though the basket still shown is CLOSED', () => {
    expect(nextStep(liveView({ phase: 'ended', basket: CLOSED }))).toEqual(LOAD_SAMPLE);
  });

  it('[F09] nothing while a caller uses the code, or before the pairing state', () => {
    expect(nextStep(liveView({ pairing: pairingOf('issued') }))).toBeNull();
    expect(nextStep(liveView({ pairing: pairingOf('reserved') }))).toBeNull();
    expect(nextStep(liveView())).toBeNull();
  });

  it('[F09] the Load sample button of a new empty basket is on but is never the next step', () => {
    const view = liveView({ basket: NEW_BASKET });
    expect(loadSampleCommand(view)).not.toBeNull();
    expect(nextStep(view)).toBeNull();
    expect(nextStep({ ...view, pairing: pairingOf('idle') })).toEqual(ISSUE);
    expect(nextStep({ ...view, pairing: pairingOf('linked') })).toEqual(MARK_READY);
  });
});

describe('nextStep: which comes first', () => {
  const card = requestCardOf();

  it('[F09] Accept caller before an open card, Issue code and End', () => {
    expect(nextStep(liveView({ ...PENDING_CALLER, cards: [card] }))).toEqual(ACCEPT);
    const issueToo = liveView({ pairing: pairingOf('void'), pairingOffer: offerOf() });
    expect(issueCodeCommand(issueToo)).not.toBeNull();
    expect(nextStep(issueToo)).toEqual(ACCEPT);
    expect(nextStep(liveView({ ...PENDING_CALLER, basket: READY }))).toEqual(ACCEPT);
  });

  it('[F09] an open card before Issue code, End and Ready for review', () => {
    const step = cardStep(card, 'ApplyRequest');
    for (const basket of [sampleBasketIn('SCANNING'), READY]) {
      for (const status of ['idle', 'void', 'linked'] as const) {
        const view = liveView({ basket, pairing: pairingOf(status), cards: [card] });
        expect(nextStep(view), `${basket.state} ${status}`).toEqual(step);
      }
    }
  });

  it('[F09] opening a lane comes before all that a lane still shown would offer', () => {
    for (const phase of ['noLane', 'ended'] as const) {
      const view = liveView({ ...PENDING_CALLER, phase, basket: READY, cards: [card] });
      expect(nextStep(view), phase).toEqual(LOAD_SAMPLE);
      expect(nextStep({ ...view, pairing: pairingOf('void') }), phase).toEqual(LOAD_SAMPLE);
    }
  });

  it('[F09] on a READY basket Issue new code before End after a void, and End before Issue code while idle', () => {
    const voided = liveView({ basket: READY, pairing: pairingOf('void') });
    expect(endCommand(voided)).not.toBeNull();
    expect(nextStep(voided)).toEqual(ISSUE);
    const idle = liveView({ basket: READY, pairing: pairingOf('idle') });
    expect(issueCodeCommand(idle)).not.toBeNull();
    expect(nextStep(idle)).toEqual(END);
  });

  it('[F09] End and not Ready for review on a READY basket, though both are on', () => {
    const view = liveView({ basket: READY, pairing: pairingOf('linked') });
    expect(readyCommand(view)).not.toBeNull();
    expect(nextStep(view)).toEqual(END);
  });
});

describe('nextStep: request cards', () => {
  it('[F09] the oldest open card, whatever closed before it', () => {
    const closed = requestCardOf({ requestId: 'request-closed', status: 'DECLINED' });
    const older = requestCardOf({ requestId: 'request-older', kind: 'priceReview' });
    const newer = requestCardOf({ requestId: 'request-newer' });
    const view = liveView({ cards: [closed, older, newer] });
    expect(nextStep(view)).toEqual(cardStep(older, 'CloseReview'));
  });

  it('[F09] the oldest open card alone counts: while its control is off, no newer card is the next step', () => {
    const newer = requestCardOf({ requestId: 'request-newer' });
    const view = liveView({ pairing: pairingOf('linked'), cards: [APPROVED, newer] });
    expect(nextStep(view)).toBeNull();
  });

  it('[F09] no second control stands in for a first one that is off', () => {
    const card = requestCardOf({ actions: ['Discuss', 'Decline'] });
    const view = liveView({ pairing: pairingOf('linked'), cards: [card] });
    expect(nextStep(view)).toBeNull();
  });

  it.each(['QUEUED', 'DELIVERED', 'DISCUSS'] as const)('[F09] a %s card is acted on', (status) => {
    const card = requestCardOf({ status });
    expect(nextStep(liveView({ cards: [card] }))).toEqual(cardStep(card, 'ApplyRequest'));
  });

  it.each(['APPROVED_PENDING', 'UNCERTAIN'] as const)(
    '[F09] a %s request keeps Issue code, End and Ready for review from being the next step',
    (status) => {
      const cards = [requestCardOf({ status })];
      const linked = pairingOf('linked');
      const ready = liveView({ basket: READY, pairing: linked, cards });
      expect(endCommand(ready)).not.toBeNull();
      expect(nextStep(ready)).toBeNull();
      expect(nextStep(liveView({ pairing: linked, cards }))).toBeNull();
      for (const basket of [sampleBasketIn('SCANNING'), READY]) {
        for (const pairing of [pairingOf('idle'), pairingOf('void')]) {
          const view = liveView({ basket, pairing, cards });
          expect(issueCodeCommand(view)).not.toBeNull();
          expect(nextStep(view), `${basket.state} ${pairing.status}`).toBeNull();
        }
      }
    },
  );

  it('[F09] a request being settled holds Issue code back behind another open card too', () => {
    const older = requestCardOf({ requestId: 'request-older', actions: [] });
    const view = liveView({ pairing: pairingOf('void'), cards: [older, APPROVED] });
    expect(nextStep(view)).toBeNull();
  });

  it.each(OPEN_REQUEST_STATUSES)(
    '[F09] a %s card of an earlier basket neither takes the emphasis nor holds it back',
    (status) => {
      const earlier = requestCardOf({
        requestId: 'request-earlier',
        generation: GENERATION - 1,
        status,
      });
      const linked = pairingOf('linked');
      const cards = [earlier];
      expect(nextStep(liveView({ cards }))).toBeNull();
      expect(nextStep(liveView({ pairing: pairingOf('idle'), cards }))).toEqual(ISSUE);
      expect(nextStep(liveView({ pairing: linked, cards }))).toEqual(MARK_READY);
      expect(nextStep(liveView({ basket: READY, pairing: linked, cards }))).toEqual(END);
      const card = requestCardOf();
      expect(nextStep(liveView({ pairing: linked, cards: [earlier, card] }))).toEqual(
        cardStep(card, 'ApplyRequest'),
      );
    },
  );

  it.each(TERMINAL_REQUEST_STATUSES)('[F09] a %s request holds nothing back', (status) => {
    const cards = [requestCardOf({ status })];
    const pairing = pairingOf('linked');
    expect(nextStep(liveView({ pairing, cards }))).toEqual(MARK_READY);
    expect(nextStep(liveView({ basket: READY, pairing, cards }))).toEqual(END);
  });
});

describe('nextStep: phases that are not live', () => {
  it.each(PHASES_NOT_LIVE)(
    '[F09] in phase %s only opening a lane can be the next step',
    (phase) => {
      const expected = phase === 'noLane' || phase === 'ended' ? LOAD_SAMPLE : null;
      const held: readonly Partial<RegisterView>[] = [
        {},
        PENDING_CALLER,
        { cards: [requestCardOf()] },
        { pairing: pairingOf('idle') },
        { basket: READY },
        { pairing: pairingOf('linked') },
        { basket: NEW_BASKET },
        { basket: null },
      ];
      for (const fields of held) expect(nextStep(liveView({ ...fields, phase }))).toEqual(expected);
    },
  );
});

/** Views of every phase, basket, pairing state and offer, with no card, one of each kind, or two. */
function* variedViews(): Generator<RegisterView> {
  const baskets = [null, NEW_BASKET, sampleBasketIn('SCANNING'), READY, CLOSED];
  const pairings = [null, ...LANE_PAIRING_STATUSES.map((status) => pairingOf(status))];
  const cardSets: (readonly RequestCard[])[] = [
    [],
    ...LINE_REQUEST_KINDS.flatMap((kind) =>
      REQUEST_STATUSES.map((status) => [requestCardOf({ kind, status })]),
    ),
    ...ADDITION_STATUSES.map((status) => [additionCardOf({ status })]),
    ...TOPIC_REQUEST_STATUSES.flatMap((status) => [
      [lineTopicCardOf('itemQuestion', { status })],
      [plainTopicCardOf('bag', { status })],
    ]),
    [requestCardOf({ kind: 'discountReview', actions: ['Decline'] })],
    [requestCardOf({ actions: [] })],
    [additionCardOf({ actions: ['Decline'] })],
    [lineTopicCardOf('itemQuestion', { actions: ['Decline'] })],
    [plainTopicCardOf('bag', { actions: ['Decline'] })],
    ...OPEN_REQUEST_STATUSES.flatMap((status) => {
      const earlier = requestCardOf({
        requestId: 'request-earlier',
        generation: GENERATION - 1,
        status,
      });
      return [[earlier], [earlier, requestCardOf()]];
    }),
  ];
  for (const phase of PHASES)
    for (const basket of baskets)
      for (const pairing of pairings)
        for (const pairingOffer of [null, offerOf()])
          for (const cards of cardSets)
            yield liveView({ phase, basket, pairing, pairingOffer, cards });
}

/** Whether the button of this step is shown and on, by the function its panel uses. */
function isOn(view: RegisterView, step: NextStep): boolean {
  switch (step.control) {
    case 'acceptCaller':
      return acceptPairCommand(view) !== null;
    case 'card': {
      const card = view.cards.find((each) => each.requestId === step.requestId);
      if (card === undefined) return false;
      const control = cardControls(card, view.phase).find((each) => each.action === step.action);
      return control !== undefined && control.command !== null;
    }
    case 'loadSample':
      return showsLaneStart(view.phase) && canOpenLane(view.phase);
    case 'issueCode':
      return issueCodeCommand(view) !== null;
    case 'end':
      return endCommand(view) !== null;
    case 'ready':
      return readyCommand(view) !== null;
  }
}

describe('nextStep: over varied views', () => {
  it('[F09] on a live lane there is none until everything sent on connecting has arrived; in other phases that changes nothing', () => {
    const wrong: string[] = [];
    let heldBack = 0;
    for (const view of variedViews()) {
      const complete = nextStep(view);
      const waiting = nextStep({ ...view, connectStateReceived: false });
      if (view.phase === 'live') {
        if (complete !== null) heldBack += 1;
        if (waiting !== null) wrong.push(`${waiting.control} on a live lane`);
      } else if (waiting?.control !== complete?.control) {
        wrong.push(`${waiting?.control ?? 'none'} in ${view.phase}`);
      }
    }
    expect(wrong).toEqual([]);
    expect(heldBack).toBeGreaterThan(0);
    for (const phase of ['noLane', 'ended'] as const) {
      const view = liveView({ phase, connectStateReceived: false });
      expect(nextStep(view), phase).toEqual(LOAD_SAMPLE);
    }
  });

  it('[F09] a button that is off is never the next step, and every kind of step occurs', () => {
    const seen = new Set<string>();
    const wrong: string[] = [];
    for (const view of variedViews()) {
      const step = nextStep(view);
      seen.add(step?.control ?? 'none');
      if (step !== null && !isOn(view, step)) {
        wrong.push(`${step.control} in ${view.phase}, ${view.basket?.state ?? 'no basket'}`);
      }
    }
    expect(wrong).toEqual([]);
    expect([...seen].sort()).toEqual(
      ['acceptCaller', 'card', 'end', 'issueCode', 'loadSample', 'none', 'ready'].sort(),
    );
  });

  it('[F09] on a CLOSED basket of a live lane there is never a next step', () => {
    const wrong: string[] = [];
    let views = 0;
    for (const view of variedViews()) {
      if (view.phase !== 'live' || view.basket?.state !== 'CLOSED') continue;
      views += 1;
      const step = nextStep(view);
      if (step !== null) wrong.push(`${step.control}, pairing ${view.pairing?.status ?? 'none'}`);
    }
    expect(wrong).toEqual([]);
    expect(views).toBeGreaterThan(0);
  });

  it('[F09] a button the register would refuse for an open request of the basket is never the next step', () => {
    const wrong: string[] = [];
    for (const view of variedViews()) {
      const control = nextStep(view)?.control;
      const open = view.cards.filter(
        (card) => isOpen(card) && card.generation === view.basket?.generation,
      );
      const settling = open.some(
        ({ status }) => status === 'APPROVED_PENDING' || status === 'UNCERTAIN',
      );
      if (
        ((control === 'end' || control === 'ready') && open.length > 0) ||
        (control === 'issueCode' && settling)
      ) {
        wrong.push(`${control} in ${view.basket?.state ?? 'no basket'}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});
