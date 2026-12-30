import {
  ActionIdSchema,
  BasketSchema,
  CashierCommandSchema,
  LaneLabelSchema,
  LineSchema,
  RegisterCatalogItemSchema,
  type Basket,
  type BasketState,
  type CashierCommand,
  type CommandResult,
  type Line,
  type RegisterCatalogItem,
  type SourceHealth,
} from '@hear-my-cart/contracts';
import { Fragment, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  INITIAL_VIEW,
  type CommandDraft,
  type LaneStart,
  type Panel,
  type RegisterActions,
  type RegisterView,
  type SentCommand,
} from '../../state/view.js';

/*
 * Fixtures and helpers for the register panels' tests. The data follows the demo catalog and its
 * sample basket (docs/FEATURES.md section 4); every record is parsed with the protocol's own
 * schemas, so it is one the server could send.
 */

export const LANE = LaneLabelSchema.parse('Lane 4B');

function catalogItem(fields: {
  sku: string;
  name: string;
  size: string;
  unitPricePaise: number;
  offerDiscountPaise?: number;
}): RegisterCatalogItem {
  return RegisterCatalogItemSchema.parse({
    variant: 'std',
    offerDiscountPaise: null,
    ...fields,
  });
}

export const INSTANT_COFFEE = catalogItem({
  sku: 'COF-I',
  name: 'Instant coffee',
  size: '200 g',
  unitPricePaise: 24000,
});
export const RICE = catalogItem({
  sku: 'RIC',
  name: 'Rice',
  size: '5 kg',
  unitPricePaise: 40000,
  offerDiscountPaise: 4000,
});
export const BREAD = catalogItem({
  sku: 'BRD',
  name: 'Bread',
  size: '400 g',
  unitPricePaise: 10000,
});
export const TEA = catalogItem({ sku: 'TEA', name: 'Tea', size: '250 g', unitPricePaise: 16000 });
export const FILTER_COFFEE = catalogItem({
  sku: 'COF-F',
  name: 'Filter coffee',
  size: '200 g',
  unitPricePaise: 26000,
});

export const CATALOG: readonly RegisterCatalogItem[] = [
  INSTANT_COFFEE,
  RICE,
  BREAD,
  TEA,
  FILTER_COFFEE,
];

/** A line of the item as the server sends it; its amount follows from quantity, price and discount. */
export function lineOf(
  item: RegisterCatalogItem,
  fields: { lineId: string; version: number; quantity: number; discountPaise?: number },
): Line {
  const discountPaise = fields.discountPaise ?? 0;
  return LineSchema.parse({
    lineId: fields.lineId,
    sku: item.sku,
    variant: item.variant,
    version: fields.version,
    size: item.size,
    quantity: fields.quantity,
    unitPricePaise: item.unitPricePaise,
    discountPaise,
    extendedNetPaise: fields.quantity * item.unitPricePaise - discountPaise,
  });
}

// Versions differ from line to line, so that a test can tell which line a command is bound to.
export const COFFEE_LINE = lineOf(INSTANT_COFFEE, {
  lineId: 'line-coffee',
  version: 5,
  quantity: 2,
});
export const RICE_LINE = lineOf(RICE, { lineId: 'line-rice', version: 2, quantity: 1 });
export const BREAD_LINE = lineOf(BREAD, { lineId: 'line-bread', version: 1, quantity: 1 });
export const TEA_LINE = lineOf(TEA, { lineId: 'line-tea', version: 3, quantity: 1 });

/** The generation of the baskets below: not the first, so a command must take it from the basket. */
export const GENERATION = 3;

/** A basket as the server sends it; its total follows from its lines. */
export function basketOf(fields: {
  lines: readonly Line[];
  state?: BasketState;
  revision?: number;
  generation?: number;
  sourceHealth?: SourceHealth;
}): Basket {
  return BasketSchema.parse({
    id: 'basket-under-test',
    generation: fields.generation ?? GENERATION,
    mode: 'staffed',
    lane: LANE,
    revision: fields.revision ?? 7,
    state: fields.state ?? 'SCANNING',
    lines: fields.lines,
    totalPaise: fields.lines.reduce((total, line) => total + line.extendedNetPaise, 0),
    sourceHealth: fields.sourceHealth ?? 'live',
  });
}

/** The sample basket: instant coffee x2, rice, bread and tea, 114000 paise. */
export const SAMPLE_BASKET = basketOf({ lines: [COFFEE_LINE, RICE_LINE, BREAD_LINE, TEA_LINE] });

/** A basket in the given state with the sample lines. */
export function sampleBasketIn(state: BasketState): Basket {
  return basketOf({ lines: SAMPLE_BASKET.lines, state });
}

/**
 * A live lane holding the sample basket, once everything sent on connecting has arrived, with any
 * fields replaced.
 */
export function liveView(fields: Partial<RegisterView> = {}): RegisterView {
  return {
    ...INITIAL_VIEW,
    phase: 'live',
    lane: LANE,
    basket: SAMPLE_BASKET,
    catalog: CATALOG,
    connectStateReceived: true,
    ...fields,
  };
}

/** Every phase but live. */
export const PHASES_NOT_LIVE = [
  'noLane',
  'opening',
  'connecting',
  'reconnecting',
  'ended',
] as const;

let actionCount = 0;

/** A command this browser sent, as `RegisterView.recent` lists it. */
export function sentCommand(command: CommandDraft, result: CommandResult | null): SentCommand {
  actionCount += 1;
  return { actionId: ActionIdSchema.parse(`action-${actionCount}`), command, result };
}

/** The command as the client sends it, with an action ID; throws unless the protocol accepts it as is. */
export function asSent(command: CommandDraft): CashierCommand {
  return CashierCommandSchema.parse({ ...command, actionId: 'action-under-test' });
}

/** Actions that record what the panels ask for. */
export interface Recorder {
  readonly actions: RegisterActions;
  readonly sent: CommandDraft[];
  readonly opened: LaneStart[];
}

export function recorder(): Recorder {
  const sent: CommandDraft[] = [];
  const opened: LaneStart[] = [];
  return {
    sent,
    opened,
    actions: {
      openLane: (start) => {
        opened.push(start);
      },
      send: (command) => {
        sent.push(command);
        return null;
      },
    },
  };
}

/** The panel as HTML, as the server would render it. */
export function markup(panel: Panel, view: RegisterView, actions = recorder().actions): string {
  return renderToStaticMarkup(createElement(panel, { view, actions }));
}

/** The text of some HTML: its tags removed and its character references read. */
export function textOf(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&');
}

/*
 * Rendering without a DOM. The panels use no hooks, so each function component can be called with
 * its props; what is left is host elements and text, with the handlers the panel set on them.
 */

/** A host element the panel rendered, with its props and its rendered children. */
export interface Rendered {
  readonly type: string;
  readonly props: Readonly<Record<string, unknown>>;
  readonly children: readonly RenderedNode[];
}

export type RenderedNode = Rendered | string;

function renderNode(node: ReactNode): RenderedNode[] {
  if (node === null || node === undefined || typeof node === 'boolean') return [];
  if (typeof node === 'string') return [node];
  if (typeof node === 'number' || typeof node === 'bigint') return [String(node)];
  if (isValidElement(node)) return renderElement(node);
  if (Symbol.iterator in node) return Array.from(node as Iterable<ReactNode>).flatMap(renderNode);
  throw new Error('A panel rendered something other than elements and text.');
}

function renderElement(element: ReactElement): RenderedNode[] {
  const props = (element.props ?? {}) as Readonly<Record<string, unknown>>;
  const type: unknown = element.type;
  const children = props.children as ReactNode;
  if (type === Fragment) return renderNode(children);
  if (typeof type === 'function') {
    const component = type as (props: Readonly<Record<string, unknown>>) => ReactNode;
    return renderNode(component(props));
  }
  if (typeof type === 'string') return [{ type, props, children: renderNode(children) }];
  throw new Error('A panel rendered an element these tests cannot render.');
}

/** The panel's rendered tree. */
export function renderPanel(panel: Panel, view: RegisterView, actions: RegisterActions) {
  return renderNode(panel({ view, actions }));
}

/** Every host element in the tree, in document order. */
export function elementsIn(nodes: readonly RenderedNode[]): Rendered[] {
  return nodes.flatMap((node) =>
    typeof node === 'string' ? [] : [node, ...elementsIn(node.children)],
  );
}

/** The text a rendered node holds. */
export function renderedText(node: RenderedNode): string {
  return typeof node === 'string' ? node : node.children.map(renderedText).join('');
}

/** A button or field, with the name a screen reader gives it. */
export interface Control {
  readonly element: Rendered;
  readonly kind: 'button' | 'input';
  /** A button's text, or the text of the label around a field. */
  readonly name: string;
  readonly disabled: boolean;
}

/** The buttons and fields in the tree, in document order, which is their keyboard order. */
export function controlsIn(nodes: readonly RenderedNode[]): Control[] {
  const controls: Control[] = [];
  const visit = (node: RenderedNode, label: Rendered | null): void => {
    if (typeof node === 'string') return;
    const disabled = node.props.disabled === true;
    if (node.type === 'button') {
      controls.push({ element: node, kind: 'button', name: renderedText(node).trim(), disabled });
    } else if (node.type === 'input') {
      const name = label === null ? '' : renderedText(label).trim();
      controls.push({ element: node, kind: 'input', name, disabled });
    }
    const around = node.type === 'label' ? node : label;
    node.children.forEach((child) => visit(child, around));
  };
  nodes.forEach((node) => visit(node, null));
  return controls;
}

/** The control with exactly this name; throws unless there is one. */
export function controlNamed(controls: readonly Control[], name: string): Control {
  const found = controls.filter((control) => control.name === name);
  if (found.length !== 1)
    throw new Error(`Expected one control named "${name}", found ${found.length}.`);
  const [control] = found;
  if (control === undefined) throw new Error(`No control named "${name}".`);
  return control;
}

/** Presses a button as a click would. */
export function click(control: Control): void {
  const onClick = control.element.props.onClick as (() => void) | undefined;
  if (onClick === undefined) throw new Error(`"${control.name}" has no click handler.`);
  onClick();
}

/** Sends a form with these field values, as pressing its submit button would. */
export function submit(form: Rendered, fields: Readonly<Record<string, string>>): void {
  const onSubmit = form.props.onSubmit as ((event: unknown) => void) | undefined;
  if (onSubmit === undefined) throw new Error('The form has no submit handler.');
  onSubmit({
    preventDefault: () => undefined,
    currentTarget: {
      elements: {
        namedItem: (name: string) => {
          const value = fields[name];
          return value === undefined ? null : { value };
        },
      },
    },
  });
}
