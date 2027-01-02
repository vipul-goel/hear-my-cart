import {
  IntentSchema,
  MAX_QUANTITY,
  MIN_QUANTITY,
  type Intent,
  type IntentRef,
  type QueryField,
} from '@hear-my-cart/contracts';
import type { Proposal } from '@hear-my-cart/domain/requests';

import type { LineFacts } from '../../../services/facade.js';
import type { ResolveRefusal } from '../types.js';
import type { ItemId } from './items.js';
import { REMOVAL, absoluteTarget, proposalForTarget } from './relative.js';

/*
 * The checks of a proposed intent after the provider's own. The provider has already parsed the
 * reply and checked its references, and nothing here relies on that. In this order:
 *
 *   1. the strict parse again: a kind outside the intent schema, a property it does not name or a
 *      value of the wrong type is refused, whichever provider answered;
 *   2. the requirements of each kind: an item question, a watch, every change and an item to add
 *      name a reference, the total never does. What a listed question needs, its number included,
 *      is part of the intent schema (step 1);
 *   3. the quantity range: an absolute quantity is a whole number from 0 to 99, a relative change a
 *      whole number from -99 to 99 other than zero, and the count of an item to add from 1 to 99;
 *   4. membership: every reference, wherever the intent holds it, must be one that this request
 *      sent, so an invented reference never becomes a line, even when a provider calls it valid;
 * and then, once the application has checked the caller's own words, against the view as it is
 * when the reply is used:
 *   5. the line's current state: on the bill (not removed, not only in the catalog), a quantity
 *      other than the current one, and a relative change whose target is from 0 to 99.
 *
 * A failure of steps 1 to 4 means the reply cannot be used at all. A failure of step 5 is a
 * refusal that the caller is told about. Nothing here reads the caller's words or the model's text.
 */

/** Query fields about one item: they need a reference. */
export const ITEM_QUERY_FIELDS: ReadonlySet<QueryField> = new Set([
  'quantity',
  'unitPrice',
  'linePrice',
  'size',
]);

/** Query fields about the whole bill that never name an item. */
export const BILL_QUERY_FIELDS: ReadonlySet<QueryField> = new Set(['total']);

/** The reference an intent names, if its kind carries one. */
export function referenceOf(intent: Intent): IntentRef | undefined {
  return 'ref' in intent ? intent.ref : undefined;
}

/** Every reference an intent holds: its own, and those of the questions and requests it lists. */
export function referencesOf(intent: Intent): readonly IntentRef[] {
  switch (intent.kind) {
    case 'questions':
      return intent.questions.flatMap(({ refs }) => refs);
    case 'several':
      return [
        ...intent.questions.flatMap(({ refs }) => refs),
        ...intent.requests.flatMap(referencesOf),
      ];
    default: {
      const ref = referenceOf(intent);
      return ref === undefined ? [] : [ref];
    }
  }
}

const named = (ref: IntentRef | undefined): boolean => typeof ref === 'string' && ref.length > 0;

/** Step 2: the fields each kind needs, and none it must not have. */
export function meetsKindRequirements(intent: Intent): boolean {
  switch (intent.kind) {
    case 'query':
      if (ITEM_QUERY_FIELDS.has(intent.field)) return named(intent.ref);
      if (BILL_QUERY_FIELDS.has(intent.field)) return intent.ref === undefined;
      return intent.ref === undefined || named(intent.ref);
    case 'watch':
    case 'quantityDraft':
    case 'relativeQuantityDraft':
    case 'removeDraft':
    case 'addDraft':
      return named(intent.ref);
    case 'topicDraft':
      // Only the two topics that can be about an item carry a reference (the schema, step 1).
      return intent.ref === undefined || named(intent.ref);
    case 'reviewDraft':
      return named(intent.ref) && (intent.subject === 'price' || intent.subject === 'discount');
    case 'several':
      return intent.requests.every(meetsKindRequirements);
    default:
      // An alerts intent with neither setting is valid; the alerts dialog decides what it means.
      return true;
  }
}

/** Step 3: an absolute quantity from 0 to 99; a relative change from -99 to 99 other than zero. */
export function quantityInRange(intent: Intent): boolean {
  switch (intent.kind) {
    case 'quantityDraft':
      return (
        Number.isSafeInteger(intent.absoluteQuantity) &&
        intent.absoluteQuantity >= MIN_QUANTITY &&
        intent.absoluteQuantity <= MAX_QUANTITY
      );
    case 'relativeQuantityDraft':
      return (
        Number.isSafeInteger(intent.delta) &&
        intent.delta !== 0 &&
        Math.abs(intent.delta) <= MAX_QUANTITY
      );
    case 'addDraft':
      // An addition of none is none: 1 to 99.
      return (
        Number.isSafeInteger(intent.quantity) &&
        intent.quantity > MIN_QUANTITY &&
        intent.quantity <= MAX_QUANTITY
      );
    case 'several':
      return intent.requests.every(quantityInRange);
    default:
      return true;
  }
}

/** The outcome of steps 1 to 4. */
export type ShapeCheck =
  /**
   * The intent, and the item its own reference stands for, or null when it has none. The items that
   * listed questions and requests name are looked up with the same `keyFor`: each has one.
   */
  | { readonly ok: true; readonly intent: Intent; readonly target: ItemId | null }
  /** The reply cannot be used. */
  | { readonly ok: false };

const UNUSABLE: ShapeCheck = Object.freeze({ ok: false });

/**
 * Steps 1 to 4 for one reply. `keyFor` gives the item of a reference sent with this request, and
 * undefined for any other reference. Never throws.
 */
export function checkShape(
  reply: unknown,
  keyFor: (ref: IntentRef) => ItemId | undefined,
): ShapeCheck {
  let intent: Intent;
  try {
    const parsed = IntentSchema.safeParse(reply);
    if (!parsed.success) return UNUSABLE;
    intent = parsed.data;
  } catch {
    // A value whose properties cannot be read.
    return UNUSABLE;
  }
  if (!meetsKindRequirements(intent)) return UNUSABLE;
  if (!quantityInRange(intent)) return UNUSABLE;
  const items: ItemId[] = [];
  try {
    for (const ref of referencesOf(intent)) {
      const item = keyFor(ref);
      if (item === undefined) return UNUSABLE;
      items.push(item);
    }
  } catch {
    return UNUSABLE;
  }
  const target = referenceOf(intent) === undefined ? null : (items[0] ?? null);
  return { ok: true, intent, target };
}

/** Why a line cannot take what an intent asks: each is said to the caller. */
export type LineRefusal = Extract<ResolveRefusal, 'notOnBill' | 'noChange' | 'quantityOutOfRange'>;

/** The outcome of step 5. */
export type LineCheck =
  /**
   * The line as it is now, and for a change the absolute proposal to read back: a relative change
   * has already become the quantity that should remain.
   */
  | { readonly ok: true; readonly line: LineFacts; readonly proposal: Proposal | null }
  | { readonly ok: false; readonly refusal: LineRefusal };

const PRICE_REVIEW: Proposal = Object.freeze({ kind: 'priceReview' });
const DISCOUNT_REVIEW: Proposal = Object.freeze({ kind: 'discountReview' });

const refused = (refusal: LineRefusal): LineCheck => Object.freeze({ ok: false, refusal });

/**
 * Step 5: whether the line the intent names, as the view shows it now, can take it. `line` is the
 * item's line on the bill, or undefined when the item is not on the bill. A review never carries a
 * price: there is nothing in it but the kind of review.
 */
export function checkLine(intent: Intent, line: LineFacts | undefined): LineCheck {
  if (line === undefined || line.quantity <= MIN_QUANTITY) return refused('notOnBill');
  switch (intent.kind) {
    case 'quantityDraft':
      if (intent.absoluteQuantity === line.quantity) return refused('noChange');
      return { ok: true, line, proposal: proposalForTarget(intent.absoluteQuantity) };
    case 'relativeQuantityDraft': {
      const target = absoluteTarget(line.quantity, intent.delta);
      if (target === null) return refused('quantityOutOfRange');
      if (target === line.quantity) return refused('noChange');
      return { ok: true, line, proposal: proposalForTarget(target) };
    }
    case 'removeDraft':
      return { ok: true, line, proposal: REMOVAL };
    case 'reviewDraft':
      return {
        ok: true,
        line,
        proposal: intent.subject === 'price' ? PRICE_REVIEW : DISCOUNT_REVIEW,
      };
    default:
      return { ok: true, line, proposal: null };
  }
}
