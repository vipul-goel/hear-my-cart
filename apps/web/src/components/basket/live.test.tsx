import { ActionIdSchema, type Line } from '@hear-my-cart/contracts';
import { useState, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { RegisterInput, RegisterState } from '../../state/reducer.js';
import {
  COFFEE,
  CONNECTING,
  LOST,
  RICE,
  ackOf,
  after,
  basketOf,
  deltaOn,
  lineOf,
  liveOnBasket,
  received,
  sending,
  snapshotOf,
} from '../../state/test-support.js';
import type { CommandDraft, RegisterActions } from '../../state/view.js';
import { BasketPanel, type BasketPanelProps } from './index.js';
import { LiveBasketPanel } from './live.js';
import {
  click,
  controlNamed,
  controlsIn,
  elementsIn,
  renderPanel,
  submit,
} from './test-support.js';

/*
 * The "New quantity" fields of the basket panel the register shows: a field follows its line until
 * the cashier types in it, and what was typed stays until the register accepts it. There is no DOM
 * here, so the panel runs inside React's server renderer, one step per render, and each step sees
 * what the panel then renders. The views come from the register's own reducer.
 */

const COFFEE_FIELD = 'Instant coffee, 200 g';
const RICE_FIELD = 'Rice, 5 kg';

const coffee = (quantity: number, version: number, lineId = 'line-coffee'): Line =>
  lineOf(COFFEE, lineId, quantity, version);
const rice = (quantity: number, version: number, lineId = 'line-rice'): Line =>
  lineOf(RICE, lineId, quantity, version);

const START = basketOf({ revision: 3, lines: [coffee(2, 1), rice(1, 1)] });

/** What one step of a script can see and do on the page. */
interface Page {
  /** The text in the item's "New quantity" field. */
  text(item: string): string;
  /** The cashier changes the field's text, which may be to nothing. */
  type(item: string, text: string): void;
  /** The cashier presses the line's Set quantity button. */
  set(item: string): void;
  /** The cashier presses the line's Remove button. */
  remove(item: string): void;
  /** Something arrives from the server, or the connection changes. */
  receive(...inputs: readonly RegisterInput[]): void;
  /** The register's answer to the last command sent. */
  answer(outcome: 'applied' | 'rejected'): void;
  /** A change of the basket's lines, as the server sends it. */
  change(...lines: Line[]): void;
}

type Step = (page: Page) => void;

/** Runs the steps on one mounted panel and returns the commands the page sent. */
function onPage(...steps: readonly Step[]): readonly CommandDraft[] {
  let state: RegisterState = liveOnBasket(START);
  const sent: CommandDraft[] = [];
  const actionIds: string[] = [];
  let done = 0;

  const actions: RegisterActions = {
    openLane: () => undefined,
    send: (command) => {
      const actionId = `act-${String(sent.length + 1)}`;
      sent.push(command);
      actionIds.push(actionId);
      state = after(state, sending(actionId, command));
      return ActionIdSchema.parse(actionId);
    },
  };

  const pageOf = (props: BasketPanelProps): Page => {
    const tree = renderPanel(() => BasketPanel(props), props.view, props.actions);
    const field = (item: string) => controlNamed(controlsIn(tree), `New quantity of ${item}`);
    const formOf = (item: string) => {
      const form = elementsIn(tree).find(
        (element) =>
          element.type === 'form' &&
          controlsIn([element]).some((control) => control.name === `New quantity of ${item}`),
      );
      if (form === undefined) throw new Error(`no form for ${item}`);
      return form;
    };
    const receive = (...inputs: readonly RegisterInput[]) => {
      state = after(state, ...inputs);
    };
    return {
      receive,
      text: (item) => String(field(item).element.props.value),
      type: (item, text) => {
        const onChange = field(item).element.props.onChange as (event: unknown) => void;
        onChange({ currentTarget: { value: text } });
      },
      set: (item) => submit(formOf(item), { quantity: String(field(item).element.props.value) }),
      remove: (item) => click(controlNamed(controlsIn(tree), `Remove ${item}`)),
      answer: (outcome) => {
        const actionId = actionIds.at(-1);
        if (actionId === undefined) throw new Error('nothing was sent');
        const result =
          outcome === 'applied'
            ? { outcome }
            : ({ outcome: 'rejected', reason: 'staleVersion' } as const);
        receive(received(ackOf(actionId, result)));
      },
      change: (...lines) => {
        const basket = state.view.basket;
        if (basket === null) throw new Error('no basket');
        receive(received(deltaOn(basket, lines)));
      },
    };
  };

  function Harness() {
    const [index, setIndex] = useState(0);
    const panel = LiveBasketPanel({ view: state.view, actions }) as ReactElement<{
      readonly children: ReactElement<BasketPanelProps>;
    }>;
    const step = steps[index];
    if (step !== undefined) {
      step(pageOf(panel.props.children.props));
      done = index + 1;
      setIndex(index + 1);
    }
    return null;
  }

  renderToStaticMarkup(<Harness />);
  expect(done, 'every step ran').toBe(steps.length);
  return sent;
}

/** A step that reads the two fields. */
const shows =
  (coffeeText: string, riceText: string): Step =>
  (page) => {
    expect([page.text(COFFEE_FIELD), page.text(RICE_FIELD)]).toEqual([coffeeText, riceText]);
  };

describe('[F09] the New quantity field of the register screen', () => {
  it('[F09] follows its line while the cashier has not typed in it, and sends nothing for it', () => {
    const sent = onPage(
      shows('2', '1'),
      (page) => page.change(coffee(3, 2)),
      shows('3', '1'),
      (page) => page.change(coffee(5, 3), rice(4, 2)),
      shows('5', '4'),
    );
    expect(sent).toEqual([]);
  });

  it('[F09] keeps what was typed and not sent through a change of the line, a feed change and a reconnect', () => {
    const stale = basketOf({
      revision: 5,
      lines: [coffee(3, 2), rice(2, 2)],
      sourceHealth: 'stale',
    });
    const returned = basketOf({ revision: 8, lines: [coffee(6, 3), rice(3, 3)] });
    const sent = onPage(
      (page) => page.type(COFFEE_FIELD, '7'),
      shows('7', '1'),
      (page) => page.change(coffee(3, 2)),
      shows('7', '1'),
      // The control: the field nothing was typed in does follow.
      (page) => page.change(rice(2, 2)),
      shows('7', '2'),
      (page) => page.receive(received(snapshotOf(stale))),
      shows('7', '2'),
      (page) => page.receive(LOST),
      shows('7', '2'),
      (page) => page.receive(CONNECTING, received(snapshotOf(returned))),
      shows('7', '3'),
    );
    expect(sent).toEqual([]);
  });

  it('[F09] keeps what was typed when the line is removed and the item scanned again', () => {
    const sent = onPage(
      (page) => page.type(COFFEE_FIELD, '7'),
      (page) => page.change(coffee(0, 2)),
      (page) => page.change(coffee(1, 1, 'line-coffee-again')),
      shows('7', '1'),
    );
    expect(sent).toEqual([]);
  });

  it('[F09] an accepted Remove also clears what was typed in the field of that line', () => {
    const sent = onPage(
      (page) => page.type(COFFEE_FIELD, '7'),
      (page) => page.type(RICE_FIELD, '4'),
      (page) => page.remove(COFFEE_FIELD),
      // No answer yet: the typed text is still there.
      shows('7', '4'),
      (page) => page.change(coffee(0, 2)),
      (page) => page.answer('applied'),
      (page) => page.change(coffee(3, 1, 'line-coffee-again')),
      // The other line's typed text is not touched.
      shows('3', '4'),
    );
    expect(sent).toMatchObject([
      { type: 'SetQuantity', lineId: 'line-coffee', absoluteQuantity: 0 },
    ]);
  });

  it('[F09] a refused Remove leaves what was typed', () => {
    const sent = onPage(
      (page) => page.type(COFFEE_FIELD, '7'),
      (page) => page.remove(COFFEE_FIELD),
      (page) => page.answer('rejected'),
      shows('7', '1'),
      (page) => page.change(coffee(3, 2)),
      shows('7', '1'),
    );
    expect(sent).toMatchObject([{ type: 'SetQuantity', absoluteQuantity: 0 }]);
  });

  it('[F09] counts an emptied field as typed', () => {
    const sent = onPage(
      (page) => page.type(COFFEE_FIELD, ''),
      (page) => page.change(coffee(3, 2)),
      shows('', '1'),
      (page) => page.change(coffee(4, 3)),
      shows('', '1'),
    );
    expect(sent).toEqual([]);
  });

  it('[F09] follows the line again once what was typed is sent and accepted', () => {
    const sent = onPage(
      (page) => page.type(COFFEE_FIELD, '5'),
      (page) => page.set(COFFEE_FIELD),
      // No answer yet: the typed text is still there.
      shows('5', '1'),
      (page) => page.change(coffee(5, 2)),
      (page) => page.answer('applied'),
      shows('5', '1'),
      (page) => page.change(coffee(4, 3)),
      shows('4', '1'),
    );
    expect(sent).toEqual([
      {
        type: 'SetQuantity',
        generation: 0,
        lineId: 'line-coffee',
        expectedLineVersion: 1,
        absoluteQuantity: 5,
      },
    ]);
  });

  it('[F09] keeps the text after the register refuses it', () => {
    const sent = onPage(
      (page) => page.type(COFFEE_FIELD, '5'),
      (page) => page.set(COFFEE_FIELD),
      (page) => page.answer('rejected'),
      shows('5', '1'),
      (page) => page.change(coffee(3, 2)),
      shows('5', '1'),
    );
    expect(sent).toHaveLength(1);
  });

  it('[F09] keeps what was typed after sending, even when the sent quantity is then accepted', () => {
    const sent = onPage(
      (page) => page.type(COFFEE_FIELD, '5'),
      (page) => page.set(COFFEE_FIELD),
      (page) => page.type(COFFEE_FIELD, '8'),
      (page) => page.change(coffee(5, 2)),
      (page) => page.answer('applied'),
      shows('8', '1'),
      (page) => page.change(coffee(4, 3)),
      shows('8', '1'),
    );
    expect(sent).toHaveLength(1);
  });

  it('[F09] keeps the text when the connection is lost before the answer', () => {
    const sent = onPage(
      (page) => page.type(COFFEE_FIELD, '5'),
      (page) => page.set(COFFEE_FIELD),
      (page) => page.receive(LOST),
      (page) => page.receive(CONNECTING, received(snapshotOf(START))),
      (page) => page.change(coffee(3, 2)),
      shows('5', '1'),
    );
    expect(sent).toHaveLength(1);
  });
});
