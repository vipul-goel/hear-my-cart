/*
 * The lines that a call says only in a solo demo, beside the fixed lines of the conversation
 * (`controller/words.ts`) and the simulated cashier's receipt (docs/FEATURES.md, F06, "Solo mode").
 * None states a fact about the bill, and none says paid or payment. Only the line for a call whose
 * speech is paused names keys.
 */

/** After a resolved request: what the caller can say next. Said whole, or not at all. */
export const ASK_ANOTHER = "Ask about another item, or say, I'm finished.";

/**
 * The same while speech is paused, when nothing the caller says is taken: the keys that go on. Said
 * whole, or not at all.
 */
export const ASK_ANOTHER_PAUSED =
  'Speech is paused. Press star to resume, or 8 for the review total.';

/**
 * To a caller who is finished, by voice or with 8, while the simulated cashier still has items to
 * scan: the review total comes by itself after the last one.
 */
export const SCANS_FIRST =
  'The simulated cashier scans the rest first. Then you will hear the review total.';

/** The closing words, once the quiet after the review total is over. */
export const SOLO_FINISHED =
  'The solo demo is finished, so this call will end now. Thank you, and goodbye.';
