import { Component, useState, type ReactNode } from 'react';

import type { Panel } from '../../state/view.js';
import { BasketPanel } from './index.js';
import {
  NOTHING_TYPED,
  quantityFieldText,
  quantitySent,
  quantityTyped,
  settleQuantities,
} from './quantities.js';

/** The number field that has focus with its whole text selected, and that text; otherwise null. */
interface SelectedField {
  readonly field: HTMLInputElement;
  readonly text: string;
}

function selectedField(): SelectedField | null {
  const field = document.activeElement;
  if (!(field instanceof HTMLInputElement) || field.type !== 'number' || field.value === '') {
    return null;
  }
  // A number field does not tell its selection; the document tells the selected text.
  return String(document.getSelection()) === field.value ? { field, text: field.value } : null;
}

/**
 * Tab selects the whole text of a field, so that typing replaces it. When the line gives such a
 * field a new number, the browser drops the selection, and the next digit would be added to that
 * number. This selects the whole text again. It moves no focus. One limit stays, because a number
 * field neither tells nor takes a caret position: in a field the cashier has not typed in, with the
 * caret moved to the start, the browser puts the caret at the end when the line changes.
 */
class KeepFieldSelected extends Component<{ readonly children: ReactNode }> {
  override getSnapshotBeforeUpdate(): SelectedField | null {
    return selectedField();
  }

  override componentDidUpdate(_props: unknown, _state: unknown, before: SelectedField | null) {
    if (before === null || document.activeElement !== before.field) return;
    if (before.field.value !== before.text) before.field.select();
  }

  override render(): ReactNode {
    return this.props.children;
  }
}

/**
 * The basket panel as the register screen shows it: `BasketPanel`, with what the cashier types in
 * the quantity fields kept until the register accepts it.
 */
export const LiveBasketPanel: Panel = ({ view, actions }) => {
  const [typed, setTyped] = useState(NOTHING_TYPED);
  const settled = settleQuantities(typed, view);
  if (settled !== typed) setTyped(settled);
  const basketId = view.basket?.id;
  return (
    <KeepFieldSelected>
      <BasketPanel
        view={view}
        actions={actions}
        fields={{
          textOf: (line) => quantityFieldText(settled, line),
          typed: (line, text) => {
            if (basketId === undefined) return;
            setTyped((held) => quantityTyped(held, basketId, line, text));
          },
          sent: (line, actionId) => setTyped((held) => quantitySent(held, line, actionId)),
        }}
      />
    </KeepFieldSelected>
  );
};
