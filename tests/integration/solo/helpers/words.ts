/*
 * What a solo call says, word for word where docs/FEATURES.md gives the words (sections 3.2 and 7.4
 * and F06, "Solo mode"). Every sentence is written out here and none is imported from the server, so
 * that a changed sentence is seen. "As built" marks wording that no section fixes. What the
 * documents describe without giving words, such as the start of a demo or the closing words, is
 * checked by what it must and must not say (steps.ts and quiet.ts).
 */
import { TWO_PACKETS_SHOWN } from '../../staffed/helpers/words.js';

/** The answer to a question about the coffee: the item, then how many the sample bill shows. */
export const TWO_COFFEES = `Instant coffee. ${TWO_PACKETS_SHOWN}`;

/** The request is in the simulated cashier's own inbox. */
export const RECEIVED =
  'The simulated cashier received your request. Press 9 to have them review it.';
/**
 * The same where 9 would do nothing for the request: as the status that 6 gives before its offer to
 * withdraw, and once 9 was pressed for the request.
 */
export const RECEIVED_ALONE = 'The simulated cashier received your request.';
/** 2 at the offer to withdraw, on a staffed call or where 9 would do nothing for the request. */
export const KEPT_OPEN = 'Nothing was sent. Your request was not withdrawn and is still open.';
/** 2 at the offer to withdraw in a solo demo, while the request waits for 9. */
export const KEPT_OPEN_PRESS_9 =
  'Nothing was sent. Your request was not withdrawn and is still open. Press 9 to have them review it.';
/** After a resolved request. */
export const ASK_ANOTHER = 'Ask about another item, or press 8 for a review total.';
/** 9 with nothing waiting. The sentence is as built. */
export const NOTHING_WAITING = 'Nothing is waiting for the simulated cashier.';
/** 8 while a request is open. As built. */
export const REVIEW_TOTAL_WAITS =
  'A request is still open, so the review total cannot start yet. Press 6 for its status.';

/** Approved: five packets. No other test says this amount, 186000 paise. */
export const FIVE_PACKETS =
  'Your bill now shows five packets. Your current total is one thousand eight hundred sixty rupees.';

/** A discount review of an item the store has no offer on (section 7.4). */
export const TEA_REVIEWED =
  'The cashier reviewed your discount request for tea. No discount was added.';

/** The readback of "make the instant coffee five", with two packets on the bill. */
export const FIVE_READBACK =
  'Instant coffee, 200 g packet. Ask the cashier to change two packets to five? ' +
  'After this message, press 1 to send it, 2 to cancel, or 7 to hear it again.';

/** Every whole amount in some lines, in the order it is said. */
export function amountsIn(lines: readonly string[]): string[] {
  const number =
    'zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|' +
    'fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|' +
    'ninety|hundred|thousand';
  const amount = new RegExp(`\\b(?:${number})(?: (?:${number}))* rupees?\\b`, 'gi');
  return lines.flatMap((line) => line.match(amount) ?? []).map((said) => said.toLowerCase());
}
