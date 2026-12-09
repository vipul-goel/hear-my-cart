import { RegisterCatalogItemSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { INITIAL_VIEW } from '../../state/view.js';
import { BasketPanel } from './index.js';
import { parseQuantity, removeLineCommand, setQuantityCommand, shownLines } from './lines.js';
import {
  BREAD,
  BREAD_LINE,
  COFFEE_LINE,
  GENERATION,
  PHASES_NOT_LIVE,
  RICE,
  RICE_LINE,
  SAMPLE_BASKET,
  TEA_LINE,
  asSent,
  basketOf,
  click,
  controlNamed,
  controlsIn,
  elementsIn,
  lineOf,
  liveView,
  markup,
  recorder,
  renderPanel,
  sampleBasketIn,
  submit,
  textOf,
  type Control,
} from './test-support.js';

const LINE_LABELS = ['Instant coffee, 200 g', 'Rice, 5 kg', 'Bread, 400 g', 'Tea, 250 g'];

/** The names of a line's three controls, in order. */
const lineControlNames = (label: string) => [
  `New quantity of ${label}`,
  `Set quantity of ${label}`,
  `Remove ${label}`,
];

/** A button that acts on its own when pressed; a submit button sends its form instead. */
const isPlainButton = (control: Control) =>
  control.kind === 'button' && control.element.props.type === 'button';

/** The text of each cell of each body row. */
function bodyRows(html: string): string[][] {
  const body = /<tbody>([\s\S]*)<\/tbody>/.exec(html)?.[1] ?? '';
  return [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map((row) =>
    [...(row[1] ?? '').matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map((cell) =>
      textOf(cell[1] ?? ''),
    ),
  );
}

describe('BasketPanel', () => {
  it('[F09] shows the basket as a table with a caption and column headers', () => {
    const html = markup(BasketPanel, liveView());
    expect(html).toMatch(/^<table[^>]*><caption>Items in the basket<\/caption><thead>/);
    const headers = [...html.matchAll(/<th scope="col">([^<]*)<\/th>/g)].map((match) => match[1]);
    expect(headers).toEqual(['Item', 'Size', 'Unit price', 'Quantity', 'Discount', 'Line amount']);
  });

  it('[F09] gives each line a row headed by its item name, from the catalog by SKU and variant', () => {
    const html = markup(BasketPanel, liveView());
    const rowHeaders = [...html.matchAll(/<th scope="row">([^<]*)<\/th>/g)].map(
      (match) => match[1],
    );
    expect(rowHeaders).toEqual(['Instant coffee', 'Rice', 'Bread', 'Tea']);
    const rows = bodyRows(html);
    expect(rows[0]).toEqual([
      'Instant coffee',
      '200 g',
      '₹240.00',
      '2New quantity of Instant coffee, 200 gSet quantity of Instant coffee, 200 gRemove Instant coffee, 200 g',
      'None',
      '₹480.00',
    ]);
  });

  it('[F09] shows a line discount and the line amount after it', () => {
    const discounted = lineOf(RICE, {
      lineId: 'line-rice',
      version: 3,
      quantity: 1,
      discountPaise: 4000,
    });
    const view = liveView({ basket: basketOf({ lines: [discounted] }) });
    const [row] = bodyRows(markup(BasketPanel, view));
    expect(row?.[0]).toBe('Rice');
    expect(row?.[4]).toBe('₹40.00');
    expect(row?.[5]).toBe('₹360.00');
  });

  it('[F09] names a line the catalog does not list by its SKU', () => {
    const view = liveView({ catalog: [] });
    const rowHeaders = [...markup(BasketPanel, view).matchAll(/<th scope="row">([^<]*)<\/th>/g)];
    expect(rowHeaders.map((match) => match[1])).toEqual(['COF-I', 'RIC', 'BRD', 'TEA']);
  });

  it('[F09] leaves a removed line out of the table, with no control', () => {
    const removedBread = lineOf(BREAD, { lineId: 'line-bread', version: 2, quantity: 0 });
    const basket = basketOf({ lines: [COFFEE_LINE, RICE_LINE, removedBread, TEA_LINE] });
    expect(shownLines(basket).map((line) => line.lineId)).toEqual([
      'line-coffee',
      'line-rice',
      'line-tea',
    ]);
    const view = liveView({ basket });
    const html = markup(BasketPanel, view);
    expect(html).not.toContain('Bread');
    expect(bodyRows(html)).toHaveLength(3);
    expect(removeLineCommand(view, removedBread.lineId)).toBeNull();
    expect(setQuantityCommand(view, removedBread.lineId, 1)).toBeNull();
  });

  it('[T16] labels each quantity field and button with the item name and size, in row order', () => {
    const controls = controlsIn(renderPanel(BasketPanel, liveView(), recorder().actions));
    expect(controls.map((control) => control.name)).toEqual(LINE_LABELS.flatMap(lineControlNames));
    expect(controls.map((control) => control.kind)).toEqual(
      LINE_LABELS.flatMap(() => ['input', 'button', 'button']),
    );
  });

  it('[T16] uses a native number field from 0 to 99 inside a form with native buttons', () => {
    const html = markup(BasketPanel, liveView());
    const inputs = html.match(/<input [^>]*>/g) ?? [];
    expect(inputs).toHaveLength(4);
    for (const input of inputs) {
      expect(input).toContain('type="number"');
      expect(input).toContain('min="0"');
      expect(input).toContain('max="99"');
      expect(input).toContain('step="1"');
      expect(input).toContain('required=""');
    }
    expect(inputs[0]).toContain('value="2"');
    expect(html.match(/<form /g)).toHaveLength(4);
    expect(html.match(/<button type="submit"/g)).toHaveLength(4);
    expect(html.match(/<button type="button"/g)).toHaveLength(4);
    expect(html).not.toMatch(/role=|tabindex|autofocus/i);
  });

  it('[F09] reads a typed quantity only as a whole number from 0 to 99', () => {
    expect(parseQuantity('0')).toBe(0);
    expect(parseQuantity('1')).toBe(1);
    expect(parseQuantity(' 12 ')).toBe(12);
    expect(parseQuantity('99')).toBe(99);
    expect(parseQuantity('07')).toBe(7);
    expect(parseQuantity('2.0')).toBe(2);
    expect(parseQuantity('1e1')).toBe(10);
    expect(Object.is(parseQuantity('-0'), 0)).toBe(true);
    for (const text of ['', ' ', '100', '-1', '1.5', 'one', '0x10', '1,0', 'Infinity', '2 3']) {
      expect(parseQuantity(text), JSON.stringify(text)).toBeNull();
    }
  });

  it("[F09] Set quantity sends the absolute quantity with the line's ID and current version on the current generation", () => {
    const view = liveView();
    expect(setQuantityCommand(view, COFFEE_LINE.lineId, 1)).toEqual({
      type: 'SetQuantity',
      generation: GENERATION,
      lineId: 'line-coffee',
      expectedLineVersion: 5,
      absoluteQuantity: 1,
    });

    const { actions, sent } = recorder();
    const forms = elementsIn(renderPanel(BasketPanel, view, actions)).filter(
      (element) => element.type === 'form',
    );
    expect(forms).toHaveLength(4);
    const [coffeeForm, riceForm] = forms;
    if (coffeeForm === undefined || riceForm === undefined) throw new Error('missing forms');
    submit(coffeeForm, { quantity: '1' });
    submit(riceForm, { quantity: '3' });
    expect(sent).toEqual([
      {
        type: 'SetQuantity',
        generation: GENERATION,
        lineId: 'line-coffee',
        expectedLineVersion: 5,
        absoluteQuantity: 1,
      },
      {
        type: 'SetQuantity',
        generation: GENERATION,
        lineId: 'line-rice',
        expectedLineVersion: 2,
        absoluteQuantity: 3,
      },
    ]);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[F09] Set quantity binds to the version the view holds now', () => {
    const newer = lineOf(BREAD, { lineId: 'line-bread', version: 9, quantity: 4 });
    const view = liveView({
      basket: basketOf({ lines: [COFFEE_LINE, RICE_LINE, newer, TEA_LINE] }),
    });
    expect(setQuantityCommand(view, BREAD_LINE.lineId, 2)).toMatchObject({
      lineId: 'line-bread',
      expectedLineVersion: 9,
      absoluteQuantity: 2,
    });
  });

  it('[F09] sends nothing for a typed value that is not a quantity from 0 to 99', () => {
    const { actions, sent } = recorder();
    const [form] = elementsIn(renderPanel(BasketPanel, liveView(), actions)).filter(
      (element) => element.type === 'form',
    );
    if (form === undefined) throw new Error('missing form');
    for (const quantity of ['', '100', '-1', '1.5', 'two']) submit(form, { quantity });
    submit(form, {});
    expect(sent).toEqual([]);
    expect(setQuantityCommand(liveView(), COFFEE_LINE.lineId, 100)).toBeNull();
    expect(setQuantityCommand(liveView(), COFFEE_LINE.lineId, -1)).toBeNull();
    expect(setQuantityCommand(liveView(), COFFEE_LINE.lineId, 1.5)).toBeNull();
  });

  it('[F09] Remove sends quantity zero for its own line', () => {
    const view = liveView();
    expect(removeLineCommand(view, RICE_LINE.lineId)).toEqual({
      type: 'SetQuantity',
      generation: GENERATION,
      lineId: 'line-rice',
      expectedLineVersion: 2,
      absoluteQuantity: 0,
    });

    const { actions, sent } = recorder();
    const controls = controlsIn(renderPanel(BasketPanel, view, actions));
    click(controlNamed(controls, 'Remove Tea, 250 g'));
    expect(sent).toEqual([
      {
        type: 'SetQuantity',
        generation: GENERATION,
        lineId: 'line-tea',
        expectedLineVersion: 3,
        absoluteQuantity: 0,
      },
    ]);
    for (const command of sent) expect(() => asSent(command)).not.toThrow();
  });

  it('[F09] quantities can change while the basket is READY', () => {
    const view = liveView({ basket: sampleBasketIn('READY') });
    expect(removeLineCommand(view, COFFEE_LINE.lineId)).not.toBeNull();
    const controls = controlsIn(renderPanel(BasketPanel, view, recorder().actions));
    expect(controls.every((control) => !control.disabled)).toBe(true);
  });

  it('[F09] a closed basket turns every quantity control off', () => {
    const view = liveView({ basket: sampleBasketIn('CLOSED') });
    expect(setQuantityCommand(view, COFFEE_LINE.lineId, 1)).toBeNull();
    expect(removeLineCommand(view, COFFEE_LINE.lineId)).toBeNull();
    const { actions, sent } = recorder();
    const tree = renderPanel(BasketPanel, view, actions);
    const controls = controlsIn(tree);
    expect(controls).toHaveLength(12);
    expect(controls.every((control) => control.disabled)).toBe(true);
    controls.filter(isPlainButton).forEach(click);
    elementsIn(tree)
      .filter((element) => element.type === 'form')
      .forEach((form) => submit(form, { quantity: '1' }));
    expect(sent).toEqual([]);
  });

  it('[T16] keeps the last basket visible with every control off unless the lane is live', () => {
    for (const phase of PHASES_NOT_LIVE) {
      const view = liveView({ phase });
      const { actions, sent } = recorder();
      const tree = renderPanel(BasketPanel, view, actions);
      const controls = controlsIn(tree);
      expect(
        controls.map((control) => control.name),
        phase,
      ).toEqual(LINE_LABELS.flatMap(lineControlNames));
      expect(
        controls.every((control) => control.disabled),
        phase,
      ).toBe(true);
      controls.filter(isPlainButton).forEach(click);
      elementsIn(tree)
        .filter((element) => element.type === 'form')
        .forEach((form) => submit(form, { quantity: '1' }));
      expect(sent, phase).toEqual([]);
      expect(bodyRows(markup(BasketPanel, view)), phase).toHaveLength(4);
    }
  });

  it('[F09] shows item names and sizes as text, never as markup', () => {
    const hostile = RegisterCatalogItemSchema.parse({
      sku: 'RIC',
      variant: 'std',
      name: '<img src=x onerror=alert(1)>Rice',
      size: '5 kg',
      unitPricePaise: 40000,
      offerDiscountPaise: 4000,
    });
    const line = lineOf(hostile, { lineId: 'line-rice', version: 2, quantity: 1 });
    const html = markup(
      BasketPanel,
      liveView({ catalog: [hostile], basket: basketOf({ lines: [line] }) }),
    );
    expect(html).not.toContain('<img');
    expect(textOf(html)).toContain('Remove <img src=x onerror=alert(1)>Rice, 5 kg');
  });

  it('[F09] says when the basket is empty, and when no basket has arrived yet', () => {
    const empty = liveView({ basket: basketOf({ lines: [], revision: 0 }) });
    expect(textOf(markup(BasketPanel, empty))).toBe('The basket is empty.');
    const allRemoved = basketOf({
      lines: [lineOf(BREAD, { lineId: 'line-bread', version: 2, quantity: 0 })],
    });
    expect(textOf(markup(BasketPanel, liveView({ basket: allRemoved })))).toBe(
      'The basket is empty.',
    );
    expect(textOf(markup(BasketPanel, INITIAL_VIEW))).toBe(
      'No basket yet. It arrives when the lane connects.',
    );
  });

  it('[F09] the sample basket adds up to its line amounts', () => {
    const rows = bodyRows(markup(BasketPanel, liveView()));
    expect(rows.map((row) => row[5])).toEqual(['₹480.00', '₹400.00', '₹100.00', '₹160.00']);
    expect(SAMPLE_BASKET.totalPaise).toBe(114000);
  });
});
