/*
 * What a solo call says, word for word where docs/FEATURES.md gives the words (sections 3.2 and 7.4
 * and F06, "Solo mode"). Every sentence is written out here and none is imported from the server, so
 * that a changed sentence is seen. "As built" marks wording that no section fixes. What the
 * documents describe without giving words, such as the start of a demo or the closing words, is
 * checked by what it must and must not say (steps.ts and quiet.ts).
 */
import {
  HOW_TO_CHANGE,
  NOTHING_SCANNED,
  SAMPLE_TOTAL_READ,
  TWO_PACKETS_SHOWN,
} from '../../staffed/helpers/words.js';

/**
 * What a caller who stays quiet hears of the bill of a demo, all of it read by itself (F03): that it
 * is empty, every item as the simulated cashier scans it, and then the total with the store's one
 * offer and, once, how to hear less. As built.
 */
export const DEMO_READ: readonly string[] = [
  NOTHING_SCANNED,
  'Instant coffee, two hundred grams, two hundred forty rupees.',
  'Rice, five kilos, four hundred rupees.',
  'Instant coffee again. Two packets now, four hundred eighty rupees.',
  'Bread, four hundred grams, one hundred rupees.',
  'Tea, two hundred fifty grams, one hundred sixty rupees.',
  SAMPLE_TOTAL_READ,
  HOW_TO_CHANGE,
];

/** The answer to a question about the coffee: the item, then how many the sample bill shows. */
export const TWO_COFFEES = `Instant coffee. ${TWO_PACKETS_SHOWN}`;

/** The request is in the simulated cashier's own inbox, which reviews it by itself. */
export const RECEIVED = 'The simulated cashier received your request and is checking it.';
/** The same, said for the first time once the review has begun or is over. As built. */
export const RECEIVED_ALONE = 'The simulated cashier received your request.';
/** 2 at the offer to withdraw, on a staffed call and in a solo demo. */
export const KEPT_OPEN = 'Your request was not withdrawn and is still open.';
/** After a resolved request. */
export const ASK_ANOTHER = "Ask about another item, or say, I'm finished.";
/** The same while speech is paused. As built. */
export const ASK_ANOTHER_PAUSED =
  'Speech is paused. Press star to resume, or 8 for the review total.';
/** 9 with nothing waiting. The sentence is as built. */
export const NOTHING_WAITING = 'Nothing is waiting for the simulated cashier.';
/** The review total asked for while a request is open: with 8, and with "I'm finished". */
export const REVIEW_TOTAL_WAITS =
  'A request is still open, so the review total cannot start yet. Press 6 for its status.';
export const REVIEW_TOTAL_WAITS_FOR_SPEECH =
  'A request is still open, so the review total cannot start yet. You can ask for its status.';
/** 8 or "I'm finished" while the simulated cashier still scans. As built. */
export const SCANS_FIRST =
  'The simulated cashier scans the rest first. Then you will hear the review total.';

/** Approved: five packets. No other test says this amount, 186000 paise. */
export const FIVE_PACKETS =
  'Your bill now shows five packets. Your current total is one thousand eight hundred sixty rupees.';

/** A discount review of an item the store has no offer on (section 7.4). */
export const TEA_REVIEWED =
  'The cashier reviewed your discount request for tea. No discount was added.';

/** The readback of "make the instant coffee five", with two packets on the bill. */
export const FIVE_READBACK =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to five? Please say yes to send it, or no to cancel it.';

/** Every whole amount in some lines, in the order it is said. */
export function amountsIn(lines: readonly string[]): string[] {
  const number =
    'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|' +
    'fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|' +
    'ninety|hundred|thousand';
  const amount = new RegExp(`\\b(?:${number})(?: (?:${number}))* rupees?\\b`, 'gi');
  return lines.flatMap((line) => line.match(amount) ?? []).map((said) => said.toLowerCase());
}
