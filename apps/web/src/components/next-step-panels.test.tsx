import {
  LANE_PAIRING_STATUSES,
  LINE_REQUEST_KINDS,
  REQUEST_STATUSES,
  type RequestCard,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { RegisterScreen } from '../App.js';
import { INITIAL_VIEW, type RegisterView, type SessionPhase } from '../state/view.js';
import {
  GENERATION,
  PHASES_NOT_LIVE,
  basketOf,
  liveView,
  markup,
  sampleBasketIn,
  textOf,
} from './basket/test-support.js';
import { END_TEXT, READY_TEXT } from './controls/checkout.js';
import { nextStep, type NextStep } from './next-step.js';
import { issueButton } from './pairing/pairing.js';
import { offerOf, pairingOf } from './pairing/test-support.js';
import { cardControls, controlName } from './requests/cards.js';
import {
  additionCardOf,
  lineTopicCardOf,
  plainTopicCardOf,
  requestCardOf,
} from './requests/test-support.js';

/*
 * The solid button on the whole register screen: which buttons carry its class, in every section at
 * once, since each panel works out the next step for itself.
 */

const NEW_BASKET = basketOf({ lines: [], revision: 0 });

/** A solid button: the section it is in, the place of its card in the list, and its name. */
interface SolidButton {
  readonly section: string;
  /** Which card of the request panel, counting from 0; null outside a card. */
  readonly card: number | null;
  readonly name: string;
}

/** Every element of the screen with the solid class; throws for one that is not a button that is on. */
function solidButtons(view: RegisterView): SolidButton[] {
  const html = markup(RegisterScreen, view);
  const marked = [...html.matchAll(/<([a-z0-9]+)([^>]*register-button-next[^>]*)>/g)];
  return marked.map((match) => {
    const [, tag, attributes = ''] = match;
    if (tag !== 'button') throw new Error(`A ${String(tag)} has the solid class.`);
    if (/\sdisabled/.test(attributes)) throw new Error('A button that is off has the solid class.');
    const before = html.slice(0, match.index);
    const section = before.slice(before.lastIndexOf('<section'));
    const after = html.slice(match.index + match[0].length);
    const cards = section.split('<li').length - 1;
    return {
      section: /id="panel-([a-z]+)"/.exec(section)?.[1] ?? '',
      card: cards === 0 ? null : cards - 1,
      name: textOf(after.slice(0, after.indexOf('</button>'))),
    };
  });
}

/** The button that a step names, as the screen shows it. */
function buttonOf(view: RegisterView, step: NextStep): SolidButton {
  switch (step.control) {
    case 'acceptCaller':
      return { section: 'pairing', card: null, name: 'Accept caller' };
    case 'card': {
      const index = view.cards.findIndex((card) => card.requestId === step.requestId);
      const card = view.cards[index];
      const control =
        card && cardControls(card, view.phase).find(({ action }) => action === step.action);
      if (control === undefined) throw new Error('The step names a control no card has.');
      return { section: 'requests', card: index, name: controlName(control) };
    }
    case 'loadSample':
      return { section: 'lane', card: null, name: 'Load sample' };
    case 'issueCode':
      return { section: 'pairing', card: null, name: issueButton(view)?.text ?? '' };
    case 'end':
      return { section: 'checkout', card: null, name: END_TEXT.READY };
    case 'ready':
      return { section: 'checkout', card: null, name: READY_TEXT };
  }
}

describe('the solid button on the screen', () => {
  const linked = pairingOf('linked');

  it.each<readonly [string, RegisterView, SolidButton]>([
    [
      'Load sample before a lane is open',
      INITIAL_VIEW,
      { section: 'lane', card: null, name: 'Load sample' },
    ],
    [
      'Issue code on a new empty basket, not its Load sample',
      liveView({ basket: NEW_BASKET, pairing: pairingOf('idle') }),
      { section: 'pairing', card: null, name: 'Issue code' },
    ],
    [
      'Issue new code after a void',
      liveView({ pairing: pairingOf('void') }),
      { section: 'pairing', card: null, name: 'Issue new code' },
    ],
    [
      'Accept caller while one is pending',
      liveView({ pairing: pairingOf('confirmed'), pairingOffer: offerOf() }),
      { section: 'pairing', card: null, name: 'Accept caller' },
    ],
    [
      'the first control of the open card, not that of the closed one before it',
      liveView({
        pairing: linked,
        cards: [
          requestCardOf({ requestId: 'request-closed', status: 'DECLINED' }),
          requestCardOf({ requestId: 'request-open' }),
        ],
      }),
      { section: 'requests', card: 0, name: 'Change to 1 for Instant coffee, 200 g' },
    ],
    [
      'Ready for review once a call is linked',
      liveView({ pairing: linked }),
      { section: 'checkout', card: null, name: 'Ready for review' },
    ],
    [
      'End once the basket is READY',
      liveView({ basket: sampleBasketIn('READY'), pairing: linked }),
      { section: 'checkout', card: null, name: 'End: complete the simulated checkout' },
    ],
  ])('[F09] %s', (_name, view, button) => {
    expect(solidButtons(view)).toEqual([button]);
  });

  it('[F09] no button is solid while a code waits for its caller, a change settles or the lane reconnects', () => {
    const approved = [requestCardOf({ status: 'APPROVED_PENDING' })];
    expect(solidButtons(liveView({ pairing: pairingOf('issued') }))).toEqual([]);
    expect(solidButtons(liveView({ pairing: linked, cards: approved }))).toEqual([]);
    expect(solidButtons(liveView({ phase: 'reconnecting', pairing: linked }))).toEqual([]);
  });

  it('[F09] no button is solid on a CLOSED basket, even while a caller or a request has not ended yet', () => {
    const basket = sampleBasketIn('CLOSED');
    const offered = { pairing: pairingOf('confirmed'), pairingOffer: offerOf() };
    expect(solidButtons(liveView({ basket, ...offered }))).toEqual([]);
    expect(solidButtons(liveView({ basket, pairing: linked, cards: [requestCardOf()] }))).toEqual(
      [],
    );
  });

  it('[F09] until everything sent on connecting has arrived no button is solid, and nothing else on the screen differs', () => {
    const pairings: readonly Partial<RegisterView>[] = [
      { pairing: null },
      { pairing: pairingOf('confirmed'), pairingOffer: offerOf() },
      ...LANE_PAIRING_STATUSES.map((status) => ({ pairing: pairingOf(status) })),
    ];
    let solid = 0;
    for (const state of ['SCANNING', 'READY', 'CLOSED'] as const)
      for (const pairing of pairings)
        for (const cards of [[], [requestCardOf()]]) {
          const complete = liveView({ ...pairing, basket: sampleBasketIn(state), cards });
          const waiting: RegisterView = { ...complete, connectStateReceived: false };
          solid += solidButtons(complete).length;
          expect(solidButtons(waiting)).toEqual([]);
          // Every word and every control, on or off, is the same: only the solid class is gone.
          expect(markup(RegisterScreen, waiting)).toBe(
            markup(RegisterScreen, complete).replaceAll(' register-button-next', ''),
          );
        }
    expect(solid).toBeGreaterThan(0);
  });

  it('[F09] over varied views at most one button is solid, it is on, and it is the next step; none on a CLOSED basket', () => {
    const phases: readonly SessionPhase[] = ['live', ...PHASES_NOT_LIVE];
    const baskets = [
      null,
      NEW_BASKET,
      sampleBasketIn('SCANNING'),
      sampleBasketIn('READY'),
      sampleBasketIn('CLOSED'),
    ];
    const pairings = [null, ...LANE_PAIRING_STATUSES.map((status) => pairingOf(status))];
    const earlier = requestCardOf({
      requestId: 'request-earlier',
      generation: GENERATION - 1,
      status: 'UNCERTAIN',
    });
    const cardSets: readonly (readonly RequestCard[])[] = [
      [],
      ...LINE_REQUEST_KINDS.map((kind) => [requestCardOf({ kind })]),
      [additionCardOf()],
      [lineTopicCardOf('itemQuestion')],
      [plainTopicCardOf('bag')],
      ...REQUEST_STATUSES.map((status) => [requestCardOf({ status })]),
      [earlier, requestCardOf()],
      [requestCardOf({ requestId: 'request-older' }), requestCardOf({ kind: 'remove' })],
    ];
    const seen = new Set<string>();
    for (const phase of phases)
      for (const basket of baskets)
        for (const pairing of pairings)
          for (const cards of cardSets) {
            const pairingOffer = pairing?.status === 'confirmed' ? offerOf() : null;
            const view = liveView({ phase, basket, pairing, pairingOffer, cards });
            const step = nextStep(view);
            seen.add(step?.control ?? 'none');
            const solid = solidButtons(view);
            expect(solid).toEqual(step === null ? [] : [buttonOf(view, step)]);
            if (phase === 'live' && basket?.state === 'CLOSED') expect(solid).toEqual([]);
          }
    expect(seen.size, 'every kind of step, and none').toBe(7);
  });
});
