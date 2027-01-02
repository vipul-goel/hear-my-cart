import {
  IntentSchema,
  type Intent,
  type IntentProposal,
  type IntentRef,
  type QueryField,
} from '@hear-my-cart/contracts';

import type { IntentContext } from '../types.js';

/*
 * The one validation path for every reply, from the fake or the live provider. A reply is
 * untrusted input. It becomes an intent only after, in this order:
 *
 *   1. a strict parse with the intent schema: an unknown property, a value of the wrong type, a
 *      quantity out of range, a zero change, an addition of none, a number or an item where a
 *      question or a topic takes none, or a request among several tasks that does not say what it
 *      lacks is `invalid`;
 *   2. the field requirements of a query, which its schema does not state;
 *   3. membership: every reference, wherever the intent holds it, must be one of the references sent
 *      with the question, of an item on the bill or of one that the store sells.
 *
 * Whether the named item is on the bill, and whether its line can take the change right now, is the
 * caller's check, against the current bill.
 */

/** Query fields about one item: they need a reference to a candidate. */
export const ITEM_QUERY_FIELDS: ReadonlySet<QueryField> = new Set([
  'quantity',
  'unitPrice',
  'linePrice',
  'size',
]);

/** Query fields about the whole bill: they never name an item. */
export const BILL_QUERY_FIELDS: ReadonlySet<QueryField> = new Set(['total']);

export const INVALID_PROPOSAL: IntentProposal = Object.freeze({ ok: false, failure: 'invalid' });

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
        ...intent.requests.flatMap((request) => referencesOf(request)),
      ];
    default: {
      const ref = referenceOf(intent);
      return ref === undefined ? [] : [ref];
    }
  }
}

/**
 * True when the intent has every field its kind needs and none it must not have. Only queries
 * carry such a rule here: an item field needs a reference and the bill total must not have one. The
 * kinds that list questions and requests state theirs in the schema. An alerts intent with neither
 * setting is valid here; what it means is the caller's decision.
 */
export function meetsKindRequirements(intent: Intent): boolean {
  if (intent.kind !== 'query') return true;
  if (ITEM_QUERY_FIELDS.has(intent.field)) return intent.ref !== undefined;
  if (BILL_QUERY_FIELDS.has(intent.field)) return intent.ref === undefined;
  return true;
}

/**
 * Turns an untrusted reply into a proposal: the intent when every check passes, otherwise the
 * `invalid` failure. Never throws.
 */
export function validateIntent(raw: unknown, context: IntentContext): IntentProposal {
  let intent: Intent;
  try {
    const parsed = IntentSchema.safeParse(raw);
    if (!parsed.success) return INVALID_PROPOSAL;
    intent = parsed.data;
  } catch {
    // A value whose properties cannot be read (a throwing getter, a revoked proxy).
    return INVALID_PROPOSAL;
  }
  if (!meetsKindRequirements(intent)) return INVALID_PROPOSAL;
  const sent = new Set(
    [...context.candidates, ...(context.storeItems ?? [])].map((item) => item.ref),
  );
  if (!referencesOf(intent).every((ref) => sent.has(ref))) return INVALID_PROPOSAL;
  return { ok: true, intent };
}
