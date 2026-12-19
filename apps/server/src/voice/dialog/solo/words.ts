/*
 * The lines that a call says only in a solo demo, beside the fixed lines of the conversation
 * (`controller/words.ts`) and the simulated cashier's receipt (docs/FEATURES.md, F06, "Solo mode").
 * Neither states a fact about the bill, and neither says paid or payment.
 */

/** After a resolved request: what the caller can do next. Said whole, or not at all. */
export const ASK_ANOTHER = 'Ask about another item, or press 8 for a review total.';

/** The closing words, once the quiet after the review total is over. */
export const SOLO_FINISHED =
  'The solo demo is finished, so this call will end now. Thank you, and goodbye.';
