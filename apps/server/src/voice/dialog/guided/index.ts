import { MAX_QUANTITY, type LineId, type Quantity } from '@hear-my-cart/contracts';
import type { Proposal } from '@hear-my-cart/domain/requests';

import type { BasketFacts, LineFacts, SpokenItem } from '../../../services/facade.js';
import type { CollectedDigits, FlowSession, Utterance } from '../../session/types.js';
import { GUIDED_QUANTITY_ENTRY } from '../keypad/index.js';
import { REMOVAL, proposalForTarget } from '../resolve/relative.js';
import {
  GUIDED_ACTIONS,
  type CreateGuidedMenu,
  type DialogDeps,
  type GuidedAction,
  type GuidedContext,
  type GuidedKeyAction,
  type GuidedMenu,
  type GuidedStep,
} from '../types.js';
import {
  BILL_UNAVAILABLE,
  MENU_LEFT,
  NO_ITEMS,
  actionLine,
  countSaid,
  itemLine,
  quantityPrompt,
  quantityRangePrompt,
  type ItemLead,
} from './spoken.js';

export {
  ACTION_KEYS,
  BILL_UNAVAILABLE,
  ITEM_ADDED_AGAIN,
  ITEM_GONE,
  ITEM_KEYS,
  ITEM_LEADS,
  LAST_ITEM,
  MENU_LEFT,
  MENU_OPENED,
  NO_ITEMS,
  QUANTITY_RANGE,
  actionLine,
  itemLine,
  quantityPrompt,
  quantityRangePrompt,
  type ItemLead,
} from './spoken.js';

/*
 * The guided request menu: the keypad path to a change (docs/FEATURES.md, sections 6.2 and 6.4).
 * It works with no model at all.
 *
 * `#` opens it at the first item on the bill. In the item list 1 chooses the item, 2 moves to the
 * next one in register order (from the last, back to the first, saying so) and 0 leaves the menu.
 * In the action menu 1 asks for a quantity, 2 removes the item, 3 asks for a price review, 4 for a
 * discount review, and 0 goes back to the item list. A quantity ends with `#`: 0 is a removal, 1 to
 * 99 is that quantity, and an empty entry, a value above 99 or more than two digits gives the
 * prompt again.
 *
 * Every change is handed back as a step for the readback, like any other: the menu never makes a
 * draft, opens a confirmation, sends or withdraws anything, or asks the model. It reads the bill
 * through the query facade's view alone, and finds the item it stands on again by its line ID at
 * every step, so an item that has left the bill is never acted on, nor is the new line of an item
 * that was scanned again: the list starts again from the first item, and says which of the two it
 * was by the bill as the line is sent. When the bill cannot be read then, it says that the item was
 * removed and added again if the bill showed that at the key, which stays true; otherwise it names
 * the first item plainly, as the item may be on the bill again by then. It never changes the input
 * mode: whoever routes the keys applies the input of the context each step names.
 *
 * Opening the menu while a confirmation is pending ends that confirmation as cancelled, the same
 * as a 2: nothing is sent or withdrawn. The consent gate leaves `#` to the call while a
 * confirmation is pending only once its replays have stopped (EC-CONS-23 in docs/EDGE_CASES.md).
 *
 * Every word is said at the `answer` priority and rendered when it is sent. No method throws: an
 * action that does not fit where the menu stands does nothing, and anything unexpected closes the
 * menu. Log lines carry fixed words only, never a key, a digit or an item.
 *
 * Keys pressed before a line is sent. Whoever routes the keys may withdraw a line of the menu that
 * was not sent yet once the menu has moved on from the place it was queued for (the conversation
 * does: `controller/conversation.ts`, "Lines that name keys"). So the lead of an item line that
 * says that the list went back to the first item, or that the item the menu stood on left the
 * bill or was removed and added again, is worded as the line is sent, by the menu's line queued
 * just before it, of whatever kind: when that line was not sent, the item is named plainly, as 2
 * names it, since that line may be the one the lead speaks of. The lead is plain then even when
 * the caller heard the item in an earlier line: with the item line sent, then 1 and 0 before the
 * action menu's line is sent, and the item gone from the bill in between, the first item is named
 * plainly. A line counts as sent once the speech queue has rendered it to words, which it does as
 * it sends it, before the socket takes them: a send that fails or is refused after the line was
 * rendered leaves it counted as sent.
 */

const CLOSED: GuidedStep = Object.freeze({ kind: 'closed' });

const MENU: Readonly<Record<GuidedContext, GuidedStep>> = Object.freeze({
  guidedItems: Object.freeze({ kind: 'menu', context: 'guidedItems' }),
  guidedAction: Object.freeze({ kind: 'menu', context: 'guidedAction' }),
  guidedQuantity: Object.freeze({ kind: 'menu', context: 'guidedQuantity' }),
});

const PRICE_REVIEW: Proposal = Object.freeze({ kind: 'priceReview' });
const DISCOUNT_REVIEW: Proposal = Object.freeze({ kind: 'discountReview' });

/** Where the menu stands: the context, and the line of the item it stands on. */
interface Position {
  readonly context: GuidedContext;
  readonly lineId: LineId;
}

/** One line the menu queued: whether the speech queue has rendered it to words, to send them. */
interface Queued {
  sent: boolean;
}

/**
 * The lead an item line is said with: the lead it was queued with, but plainly in place of a lead
 * that speaks of an item named in an earlier line (`wrapped`: the last item; `gone` and
 * `addedAgain`: the item the menu stood on) whenever the menu's line queued just before it
 * (`before`) was not sent.
 */
function leadAsSent(lead: ItemLead, before: Queued | null): ItemLead {
  if (lead === 'opened' || lead === 'plain') return lead;
  return before?.sent === true ? lead : 'plain';
}

/** An item the menu stood on that left the bill: its line, and what the bill showed of it then. */
interface Left {
  readonly lineId: LineId;
  readonly lead: Extract<ItemLead, 'gone' | 'addedAgain'>;
}

/** The item the menu stands on, as the bill shows it now. */
type Lookup =
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'gone'; readonly lines: readonly LineFacts[]; readonly left: Left }
  | {
      readonly kind: 'found';
      readonly lines: readonly LineFacts[];
      readonly line: LineFacts;
      readonly index: number;
    };

/** A completed entry, as the quantity entry reads it. */
type Entry =
  | { readonly kind: 'notQuantity' }
  | { readonly kind: 'malformed' }
  | { readonly kind: 'digits'; readonly digits: string };

const DIGITS_ONLY = /^[0-9]+$/;

/** The lines on the bill, in register order. A removed line is never offered (EC-DATA-29). */
function onBill(facts: BasketFacts): readonly LineFacts[] {
  return facts.lines.filter((line) => line.quantity > 0);
}

/**
 * How the list starts again after this line left the bill: `addedAgain` when its item is on the
 * bill as another line, `gone` otherwise, also when the bill does not hold the line at all.
 */
function leadAfter(facts: BasketFacts, lineId: LineId): Left['lead'] {
  const held = (line: LineFacts): boolean => line.lineId === lineId;
  const left = facts.lines.find(held) ?? facts.removed.find(held);
  if (left === undefined || left.quantity > 0) return 'gone';
  const { sku, variant } = left.item;
  const again = onBill(facts).some(({ item }) => item.sku === sku && item.variant === variant);
  return again ? 'addedAgain' : 'gone';
}

/** What kind of key action a value is, read without trusting its shape. */
function kindOf(action: unknown): string | null {
  if (typeof action !== 'object' || action === null) return null;
  const { kind } = action as { readonly kind?: unknown };
  return typeof kind === 'string' ? kind : null;
}

/** The action a `chooseAction` names, or null when it names none of the four. */
function chosenAction(action: unknown): GuidedAction | null {
  if (typeof action !== 'object' || action === null) return null;
  const { action: chosen } = action as { readonly action?: unknown };
  return GUIDED_ACTIONS.find((known) => known === chosen) ?? null;
}

/** A completed entry, read without trusting its shape. */
function entryOf(entry: unknown): Entry {
  if (typeof entry !== 'object' || entry === null) return { kind: 'notQuantity' };
  const { mode, digits } = entry as { readonly mode?: unknown; readonly digits?: unknown };
  if (mode !== 'quantityDigits') return { kind: 'notQuantity' };
  return typeof digits === 'string' ? { kind: 'digits', digits } : { kind: 'malformed' };
}

/**
 * The quantity an entry gives, or null when it gives none from 0 to 99: no digits, a character
 * that is not a digit, more digits than a quantity has, or a value above 99. Leading zeros count
 * as digits: `05` is five, and `007` is too long.
 */
function quantityOf(digits: string): Quantity | null {
  if (!DIGITS_ONLY.test(digits) || digits.length > GUIDED_QUANTITY_ENTRY.maxDigits) return null;
  const value = Number(digits);
  return Number.isSafeInteger(value) && value <= MAX_QUANTITY ? value : null;
}

export const createGuidedMenu: CreateGuidedMenu = (deps: DialogDeps): GuidedMenu => {
  let position: Position | null = null;
  /** The line the menu queued last since it was opened; null before the first. */
  let lastQueued: Queued | null = null;

  const log = (level: 'info' | 'warn', fields: object, message: string): void => {
    try {
      deps.logger[level](fields, message);
    } catch {
      // A broken log destination never stops the menu.
    }
  };

  /** The bill, or null when it cannot be read now: unavailable, or a view that fails. */
  const readBill = (): BasketFacts | null => {
    try {
      const view = deps.facades.query.view();
      return view.available ? view : null;
    } catch {
      return null;
    }
  };

  /** The item the menu stands on, found again on the bill as it is now. */
  const lookUp = (lineId: LineId): Lookup => {
    const facts = readBill();
    if (facts === null) return { kind: 'unavailable' };
    const lines = onBill(facts);
    const index = lines.findIndex((line) => line.lineId === lineId);
    const line = lines[index];
    return line === undefined
      ? { kind: 'gone', lines, left: { lineId, lead: leadAfter(facts, lineId) } }
      : { kind: 'found', lines, line, index };
  };

  /**
   * Queues a line. It counts as sent (`leadAsSent`) once the speech queue has rendered it to words,
   * which it does as it sends the line, before the socket takes them: a send that fails or is
   * refused after that leaves the line counted as sent. `states` says what the words state of the
   * bill (`Utterance.states`), for a line that says so.
   */
  const say = (session: FlowSession, render: () => string, states?: Utterance['states']): void => {
    const line: Queued = { sent: false };
    lastQueued = line;
    session.speech.say({
      priority: 'answer',
      render: () => {
        const words = render();
        if (words.length > 0) line.sent = true;
        return words;
      },
      ...(states === undefined ? {} : { states }),
    });
  };

  const current = (): GuidedStep => (position === null ? CLOSED : MENU[position.context]);

  /** Closes the menu with one line. */
  const closeWith = (session: FlowSession, words: string, reason: string): GuidedStep => {
    position = null;
    say(session, () => words);
    log('info', { event: 'guidedMenuClosed', reason }, 'the guided menu closed');
    return CLOSED;
  };

  /**
   * Offers one item of the list, with the list's keys. The lead is worded as the line is sent, by
   * whether the menu's line queued before it was sent (`leadAsSent`), and after an item that left
   * the bill (`Left`) by what the bill shows of that item then (`leadAfter`). When the bill cannot
   * be read then, `addedAgain` from the key is kept, and `gone` gives way to `plain`: that the item
   * is off the bill may no longer be true. The quantity is the bill's as the line is sent, from the
   * same read. The line says that its words state the offered item's quantity, when they say it
   * (`countSaid`); the lead states nothing.
   */
  const offer = (
    session: FlowSession,
    after: Exclude<ItemLead, Left['lead']> | Left,
    line: LineFacts,
  ): GuidedStep => {
    const { lineId, item } = line;
    position = { context: 'guidedItems', lineId };
    const before = lastQueued;
    let shown: Quantity | null = null;
    const leadNow = (facts: BasketFacts | null): ItemLead => {
      if (typeof after === 'string') return after;
      if (facts !== null) return leadAfter(facts, after.lineId);
      return after.lead === 'addedAgain' ? 'addedAgain' : 'plain';
    };
    say(
      session,
      () => {
        const facts = readBill();
        const onBillNow = facts === null ? [] : onBill(facts);
        shown = onBillNow.find((each) => each.lineId === lineId)?.quantity ?? null;
        return itemLine(leadAsSent(leadNow(facts), before), item, shown);
      },
      () => (countSaid(item, shown) === null ? [] : [{ field: 'quantity', lineId }]),
    );
    return MENU.guidedItems;
  };

  /** The item the menu stood on has left the bill: the list starts again from the first item. */
  const startAgain = (
    session: FlowSession,
    { lines, left }: Extract<Lookup, { kind: 'gone' }>,
  ): GuidedStep => {
    log('info', { event: 'guidedMenuItemGone' }, 'the guided menu item left the bill');
    const [first] = lines;
    return first === undefined
      ? closeWith(session, NO_ITEMS, 'noItems')
      : offer(session, left, first);
  };

  /** Closes the menu with a change for the readback. */
  const propose = (lineId: LineId, proposal: Proposal): GuidedStep => {
    position = null;
    log(
      'info',
      { event: 'guidedMenuChange', proposal: proposal.kind },
      'the guided menu proposed a change',
    );
    return Object.freeze({ kind: 'change', change: Object.freeze({ lineId, proposal }) });
  };

  /** Runs one step. Anything unexpected closes the menu: it never throws. */
  const guarded = (step: () => GuidedStep): GuidedStep => {
    try {
      return step();
    } catch {
      position = null;
      log('warn', { event: 'guidedMenuFailed' }, 'the guided menu failed and closed');
      return CLOSED;
    }
  };

  /** Ends a pending confirmation as cancelled, the same as a 2. Nothing is sent or withdrawn. */
  const endPending = (session: FlowSession): void => {
    if (session.gate.pending() === null) return;
    session.gate.end('cancelled');
    log(
      'info',
      { event: 'guidedMenuEndedConfirmation' },
      'opening the guided menu ended a pending confirmation as cancelled',
    );
  };

  const chooseItem = (session: FlowSession, at: Position): GuidedStep => {
    const found = lookUp(at.lineId);
    if (found.kind === 'unavailable') return closeWith(session, BILL_UNAVAILABLE, 'unavailable');
    if (found.kind === 'gone') return startAgain(session, found);
    const { item } = found.line;
    position = { context: 'guidedAction', lineId: at.lineId };
    say(session, () => actionLine(item));
    return MENU.guidedAction;
  };

  const nextItem = (session: FlowSession, at: Position): GuidedStep => {
    const found = lookUp(at.lineId);
    if (found.kind === 'unavailable') return closeWith(session, BILL_UNAVAILABLE, 'unavailable');
    if (found.kind === 'gone') return startAgain(session, found);
    const next = found.lines[found.index + 1];
    if (next !== undefined) return offer(session, 'plain', next);
    // 2 at the last item: back to the first, saying so (EC-PAUSE-24).
    return offer(session, 'wrapped', found.lines[0] ?? found.line);
  };

  /** 0 in the action menu: the item list again, at the same item. */
  const backToItems = (session: FlowSession, at: Position): GuidedStep => {
    const found = lookUp(at.lineId);
    if (found.kind === 'unavailable') return closeWith(session, BILL_UNAVAILABLE, 'unavailable');
    if (found.kind === 'gone') return startAgain(session, found);
    return offer(session, 'plain', found.line);
  };

  const chooseAction = (session: FlowSession, at: Position, action: GuidedAction): GuidedStep => {
    const found = lookUp(at.lineId);
    if (found.kind === 'unavailable') return closeWith(session, BILL_UNAVAILABLE, 'unavailable');
    if (found.kind === 'gone') return startAgain(session, found);
    switch (action) {
      case 'quantity': {
        const { item } = found.line;
        position = { context: 'guidedQuantity', lineId: at.lineId };
        say(session, () => quantityPrompt(item));
        return MENU.guidedQuantity;
      }
      case 'remove':
        return propose(at.lineId, REMOVAL);
      case 'priceReview':
        return propose(at.lineId, PRICE_REVIEW);
      case 'discountReview':
        return propose(at.lineId, DISCOUNT_REVIEW);
    }
  };

  /** A quantity entry while the menu stands in it. */
  const enterQuantity = (session: FlowSession, at: Position, digits: string | null): GuidedStep => {
    const found = lookUp(at.lineId);
    if (found.kind === 'unavailable') return closeWith(session, BILL_UNAVAILABLE, 'unavailable');
    if (found.kind === 'gone') return startAgain(session, found);
    const item: SpokenItem = found.line.item;
    if (digits === '') {
      // `#` alone: the prompt again (EC-PAUSE-17).
      say(session, () => quantityPrompt(item));
      log(
        'info',
        { event: 'guidedMenuPromptAgain', reason: 'empty' },
        'the guided menu queued its prompt again',
      );
      return current();
    }
    const quantity = digits === null ? null : quantityOf(digits);
    if (quantity === null) {
      // Above 99, or more digits than a quantity has (EC-PAUSE-16).
      say(session, () => quantityRangePrompt(item));
      log(
        'info',
        { event: 'guidedMenuPromptAgain', reason: 'range' },
        'the guided menu queued its prompt again',
      );
      return current();
    }
    // 0 is a removal (EC-PAUSE-14). The line's current quantity is handed on as well: the readback
    // refuses it as no change, with no card (EC-PAUSE-15).
    return propose(at.lineId, proposalForTarget(quantity));
  };

  return Object.freeze({
    open(session: FlowSession): GuidedStep {
      return guarded(() => {
        endPending(session);
        position = null;
        lastQueued = null;
        const facts = readBill();
        if (facts === null) return closeWith(session, BILL_UNAVAILABLE, 'unavailable');
        const [first] = onBill(facts);
        if (first === undefined) return closeWith(session, NO_ITEMS, 'noItems');
        log('info', { event: 'guidedMenuOpened' }, 'the guided menu opened');
        return offer(session, 'opened', first);
      });
    },

    act(action: GuidedKeyAction, session: FlowSession): GuidedStep {
      return guarded(() => {
        const at = position;
        if (at === null) return CLOSED;
        const kind = kindOf(action);
        switch (at.context) {
          case 'guidedItems':
            if (kind === 'chooseItem') return chooseItem(session, at);
            if (kind === 'nextItem') return nextItem(session, at);
            if (kind === 'back') {
              // 0 from the item list leaves the menu (EC-PAUSE-20).
              return closeWith(session, MENU_LEFT, 'left');
            }
            return current();
          case 'guidedAction': {
            if (kind === 'back') return backToItems(session, at);
            const chosen = kind === 'chooseAction' ? chosenAction(action) : null;
            return chosen === null ? current() : chooseAction(session, at, chosen);
          }
          case 'guidedQuantity':
            // The quantity entry takes every key until `#`: no key action reaches it.
            return current();
        }
      });
    },

    quantity(entry: CollectedDigits, session: FlowSession): GuidedStep {
      return guarded(() => {
        const at = position;
        if (at === null || at.context !== 'guidedQuantity') return current();
        const read = entryOf(entry);
        if (read.kind === 'notQuantity') return current();
        return enterQuantity(session, at, read.kind === 'digits' ? read.digits : null);
      });
    },

    close(): void {
      position = null;
      lastQueued = null;
    },
  });
};
