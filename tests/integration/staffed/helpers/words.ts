/*
 * What a staffed call says, word for word. Every sentence is written out here or in
 * tests/e2e/staffed/words.ts, and none is imported from the server, so that a changed sentence is
 * seen. Each group names the section of docs/FEATURES.md that fixes its wording. "As built" marks
 * wording that no section fixes: it is what the call says now.
 */

export {
  ALREADY_ONE,
  APPROVED_WAITING,
  BREAD_READBACK,
  CODE_PROMPT,
  COFFEE_READBACK,
  NOTHING_HERE,
  ON_SCREEN,
  RICE_READBACK,
  SENDING,
  TOO_EARLY,
  WAITING_FOR_CASHIER,
  WELCOME,
  laneReadback,
  menuActions,
  menuItem,
  menuOpened,
} from '../../../e2e/staffed/words.js';

/* ------------------------------------------------------------------------------------------ *
 * Amounts (section 6.1), each written out by hand
 * ------------------------------------------------------------------------------------------ */

export const SPOKEN_AMOUNTS: ReadonlyMap<number, string> = new Map([
  [0, 'zero rupees'],
  [4_000, 'forty rupees'],
  [10_000, 'one hundred rupees'],
  [16_000, 'one hundred sixty rupees'],
  [20_000, 'two hundred rupees'],
  [24_000, 'two hundred forty rupees'],
  [26_000, 'two hundred sixty rupees'],
  [32_000, 'three hundred twenty rupees'],
  [34_000, 'three hundred forty rupees'],
  [36_000, 'three hundred sixty rupees'],
  [40_000, 'four hundred rupees'],
  [42_000, 'four hundred twenty rupees'],
  [44_000, 'four hundred forty rupees'],
  [48_000, 'four hundred eighty rupees'],
  [52_000, 'five hundred twenty rupees'],
  [62_000, 'six hundred twenty rupees'],
  [64_000, 'six hundred forty rupees'],
  [66_000, 'six hundred sixty rupees'],
  [68_000, 'six hundred eighty rupees'],
  [72_000, 'seven hundred twenty rupees'],
  [76_000, 'seven hundred sixty rupees'],
  [78_000, 'seven hundred eighty rupees'],
  [80_000, 'eight hundred rupees'],
  [86_000, 'eight hundred sixty rupees'],
  [88_000, 'eight hundred eighty rupees'],
  [90_000, 'nine hundred rupees'],
  [92_000, 'nine hundred twenty rupees'],
  [98_000, 'nine hundred eighty rupees'],
  [100_000, 'one thousand rupees'],
  [104_000, 'one thousand forty rupees'],
  [106_000, 'one thousand sixty rupees'],
  [110_000, 'one thousand one hundred rupees'],
  [114_000, 'one thousand one hundred forty rupees'],
  [124_000, 'one thousand two hundred forty rupees'],
  [130_000, 'one thousand three hundred rupees'],
  [138_000, 'one thousand three hundred eighty rupees'],
  [140_000, 'one thousand four hundred rupees'],
  [146_000, 'one thousand four hundred sixty rupees'],
  [154_000, 'one thousand five hundred forty rupees'],
]);

/** An amount of paise as the call says it. An amount with no words written out above throws. */
export function inWords(paise: number): string {
  const words = SPOKEN_AMOUNTS.get(paise);
  if (words === undefined) throw new Error(`No words are written out for ${String(paise)} paise.`);
  return words;
}

/** "Your current total is nine hundred rupees." (section 7.4). */
export function totalLine(paise: number): string {
  return `Your current total is ${inWords(paise)}.`;
}

/* ------------------------------------------------------------------------------------------ *
 * What a call reads of its bill by itself (F03). As built.
 * ------------------------------------------------------------------------------------------ */

/** The first line once a call is linked to a lane. What is on the bill follows, read by itself. */
export const CONNECTED = 'Connected.';
/** Once in a call, after the first total: how a caller says that they want to hear less. */
export const HOW_TO_CHANGE =
  'You can ask me anything about it, or say only totals, or stop reading.';
/** The total of the sample bill with the store's one offer. */
export const SAMPLE_TOTAL_READ =
  'Your current total is one thousand one hundred forty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.';
/** The sample bill at the link: every item, the total, and how to hear less. */
export const SAMPLE_READ: readonly string[] = [
  'Instant coffee, two packets, four hundred eighty rupees. Rice, one bag, four hundred rupees. Bread, one loaf, one hundred rupees.',
  'Tea, one box, one hundred sixty rupees.',
  SAMPLE_TOTAL_READ,
  HOW_TO_CHANGE,
];
/** Two filter coffees at the link, the bill of lane B in `openTwoLanes`. */
export const BILL_B_READ: readonly string[] = [
  'Filter coffee, two packets, five hundred twenty rupees.',
  'Your current total is five hundred twenty rupees.',
  HOW_TO_CHANGE,
];
/** An empty bill at the link. */
export const NOTHING_SCANNED = 'Nothing is scanned yet. I will read each item as it is scanned.';

/* ------------------------------------------------------------------------------------------ *
 * Pairing (F01 and section 8)
 * ------------------------------------------------------------------------------------------ */

/** A wrong, old or expired code, as the first failure of a code entry. */
export const CODE_NOT_ACCEPTED =
  'That code was not accepted. Please say the six-digit code from the cashier.';
/** The same from the second failure of a code entry on: the prompt also offers typing. */
export const CODE_NOT_ACCEPTED_OR_TYPE =
  'That code was not accepted. Please say the six-digit code from the cashier, or type it on the keypad.';
/** After the third wrong code; the welcome choices follow. The second sentence is as built. */
export const CODE_ATTEMPTS_USED =
  'That code was not accepted. Pairing is not available on this call.';
/** The caller's number has used the attempts of its window (`PAIR_ATTEMPTS_PER_WINDOW`). */
export const TOO_MANY_CODES = 'Too many codes have been tried. Please try again later.';
/** 2 at the lane readback; the welcome choices follow. */
export const NOT_CONNECTED = 'Not connected. Ask the cashier for a new code to try again.';
/** The cashier rejected the caller or did not accept in time; the welcome choices follow. */
export const PAIRING_NOT_COMPLETED =
  'Pairing did not complete. Ask the cashier for a new code to try again.';
/** Speech that holds no code, as the first failure of a code entry. As built. */
export const SPEECH_IN_CODE_ENTRY =
  'I did not catch that. Please say the six-digit code from the cashier.';
/** The welcome menu's choices alone, as built: they follow the reason a pairing led back to it. */
export const WELCOME_CHOICES =
  'To try the demo, say demo. If you have a code from the cashier, say code.';

/* ------------------------------------------------------------------------------------------ *
 * Readbacks and their keys (F05 and section 6.5)
 * ------------------------------------------------------------------------------------------ */

/** The readback of "make the filter coffee one", with two packets on the bill. */
export const FILTER_COFFEE_READBACK =
  'Filter coffee, 200 g packet. Ask the cashier to change two packets to one? Please say yes to send it, or no to cancel it.';
/** The readback of a price review of the bread. */
export const BREAD_PRICE_READBACK =
  'Bread, 400 g loaf. Ask the cashier for a price review of this item? Please say yes to send it, or no to cancel it.';
/** A discount review of an item the store has no offer for. */
export const TEA_DISCOUNT_READBACK =
  'Tea, 250 g box. Ask the cashier for a discount review of this item? Please say yes to send it, or no to cancel it.';

/** Part of every line that says a key or a request came to nothing. */
export const NOTHING_SENT = 'Nothing was sent.';
/** 2 after a readback. As built. */
export const REQUEST_CANCELLED = 'Request cancelled. Nothing was sent.';
/** A draft nobody confirmed within 45 seconds. As built. */
export const DRAFT_TIMED_OUT =
  'That request timed out. Nothing was sent. You can ask for it again to hear a fresh readback.';
/** A key while an interrupted readback waits to be read again. As built. */
export const KEY_AFTER_INTERRUPTION =
  'The message was interrupted, so that key did not count. Nothing was sent.';
/** The fail-closed tracker could not tell that a readback finished. As built. */
export const PLAYBACK_UNCERTAIN =
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.';
/** The same of an offer to withdraw, and a key before that offer can be answered (section 6.8). */
export const OFFER_PLAYBACK_UNCERTAIN =
  'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.';
export const OFFER_TOO_EARLY =
  'That key came too early, so it did not count. Your request was not withdrawn.';
/** After the third interrupted readback, and after the third interrupted offer to withdraw. */
export const READBACK_STOPPED =
  'The message was interrupted three times, so nothing was sent. Say repeat or press 7 to hear the request again, say no or press 2 to cancel it, or press the hash key for the keypad menu.';
export const OFFER_STOPPED =
  'The message was interrupted three times, so your request was not withdrawn. Say repeat or press 7 to hear the offer again, say no or press 2 to keep your request, or press the hash key for the keypad menu.';
/** In place of a readback while the bill cannot be checked, in answer to speech and to 7 alike. */
export const READBACK_WITHHELD =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat to try again, or say no to cancel it.';
/** The same in answer to a key that did nothing: the keys stand beside the words. */
export const READBACK_WITHHELD_WITH_KEYS =
  'I cannot check the bill right now, so I cannot read your request back. Nothing was sent. Say repeat or press 7 to try again, or say no or press 2 to cancel it.';

/** The offer to withdraw the open request, with how to answer it. */
export function withdrawOffer(item: string): string {
  return `Do you want to withdraw your request for ${item}? Please say yes to withdraw it, or no to keep it.`;
}

/** "Instant coffee changed on the bill. Nothing was sent. ...": the draft's line changed. As built. */
export function draftLineChanged(itemAtStart: string): string {
  return `${itemAtStart} changed on the bill. Nothing was sent. You can ask for the change again to hear a new readback.`;
}

/* ------------------------------------------------------------------------------------------ *
 * The open request (F06 and section 7.4)
 * ------------------------------------------------------------------------------------------ */

/** 6 with no request sent on this call. As built. */
export const NO_REQUEST_SENT = 'You have not sent a request on this call.';
/** A second request while one is open: asked for in speech, and with a key or while paused. */
export const REQUEST_ALREADY_OPEN = 'A request is already open. You can ask for its status.';
export const REQUEST_ALREADY_OPEN_FOR_KEY = 'A request is already open. Press 6 for its status.';
/** Five seconds after a request was sent with no receipt from the screen. As built. */
export const RECEIPT_OUTSTANDING =
  'The register has not yet confirmed that your request is on the cashier’s screen.';
/** The cashier chose to check with the shopper. */
export const DISCUSS_LINE = 'The cashier would like to check the item with you.';
/** Ten seconds after an approval with no verified result. */
export const UNCERTAIN_LINE = 'I can’t confirm the change yet. Please check with the cashier.';

/* ------------------------------------------------------------------------------------------ *
 * How a request ended (F06, F07, sections 7.4 and 7.7). The call gives the item and the count
 * from the bill as it is then.
 * ------------------------------------------------------------------------------------------ */

/** "Your bill now shows one packet. Your current total is nine hundred rupees." */
export function billNowShows(quantity: string, totalPaise: number): string {
  return `Your bill now shows ${quantity}. ${totalLine(totalPaise)}`;
}

/**
 * "The register confirmed your request. Two packets are on the register. ...": the count has changed
 * since the request was met. The total is given for an approved change, and not for one made by hand.
 */
export function confirmedSince(shown: string, totalPaise?: number): string {
  const confirmed = `The register confirmed your request. ${shown}`;
  return totalPaise === undefined ? confirmed : `${confirmed} ${totalLine(totalPaise)}`;
}

/** "Bread is no longer on your bill. ...": an approved removal. As built. */
export function removedFromBill(itemAtStart: string, totalPaise: number): string {
  return `${itemAtStart} is no longer on your bill. ${totalLine(totalPaise)}`;
}

/** The cashier removed the item by hand before approving. As built. */
export function alreadyRemoved(itemAtStart: string): string {
  return `${itemAtStart} was already removed from your bill.`;
}

/** An approved rice offer. As built. */
export function riceDiscountApplied(totalPaise: number): string {
  return `Your bill now shows a discount of forty rupees on rice. ${totalLine(totalPaise)}`;
}

/** The rice offer was applied by hand before the cashier approved the request. As built. */
export const RICE_DISCOUNT_ALREADY = 'Your bill already shows a discount of forty rupees on rice.';

/** The change is verified while the bill cannot be read to the caller. As built. */
export const CONFIRMED_BILL_UNAVAILABLE =
  'The register confirmed your request. Current bill details are unavailable right now.';

/** "The cashier reviewed the rice offer. No discount was added.": a review closed with no change. */
export function offerReviewed(item: string): string {
  return `The cashier reviewed the ${item} offer. No discount was added.`;
}

/** A price review of bread closed with no change. As built. */
export const BREAD_PRICE_REVIEWED =
  'The cashier reviewed the price of bread and made no change. The unit price of bread is one hundred rupees, for one loaf.';

/** "The cashier declined your request for instant coffee. Two packets are on the register." As built. */
export function declined(item: string, shown: string): string {
  return `The cashier declined your request for ${item}. ${shown}`;
}

/** A decline while the bill cannot be read to the caller. As built. */
export const DECLINED_BILL_UNAVAILABLE = 'The cashier declined your request.';

/** "You withdrew your request for instant coffee. Two packets are on the register." As built. */
export function withdrawn(item: string, shown: string): string {
  return `You withdrew your request for ${item}. ${shown}`;
}

/** The item changed some other way, so the request no longer fits the bill. As built. */
export function closedAsStale(item: string): string {
  return `Your request for ${item} was closed, because the item changed on the bill. You can make a new request.`;
}

/** Two minutes passed with no decision. As built. */
export function expired(item: string): string {
  return `Your request for ${item} expired before the cashier acted on it. You can make a new request.`;
}

/** The register refused the approved change. As built. */
export function registerRejected(item: string): string {
  return `The register rejected the change to ${item}. You can make a new request.`;
}

/* ------------------------------------------------------------------------------------------ *
 * Bill facts (F02, F07)
 * ------------------------------------------------------------------------------------------ */

/** "Two packets are on the register." (section 6.1). */
export const TWO_PACKETS_SHOWN = 'Two packets are on the register.';
/** The same for one packet. */
export const ONE_PACKET_SHOWN = 'One packet is on the register.';

/** The notice once, 15 seconds after the last heartbeat of the caller's register. As built. */
export const FEED_LOST =
  'There is a connection problem. I cannot give current bill details right now.';
/** The total while the register sends nothing. As built. */
export const TOTAL_STALE =
  'The total is unavailable right now, because the register has stopped sending updates.';
/** The total after missed register events, until a fresh snapshot. As built. */
export const TOTAL_AFTER_GAP =
  'The total is unavailable right now, because some updates from the register were missed.';
/** The total on a call with no lane. As built. */
export const TOTAL_NOT_LINKED =
  'The total is unavailable right now, because this call is not connected to a bill.';

/* ------------------------------------------------------------------------------------------ *
 * Ready, End, Reset and the end of a lane (F06, F08, section 7.6). As built.
 * ------------------------------------------------------------------------------------------ */

/** The cashier pressed Ready while the request is open. */
export function readyBlocked(item: string): string {
  return `Your basket cannot be marked ready yet, because your request for ${item} is still open. You can ask for its status.`;
}

/**
 * The cashier pressed End on a basket marked ready while the request is open. Before Ready, End
 * cancels the checkout and the request with it.
 */
export function endBlocked(item: string): string {
  return `The checkout cannot be finished yet, because your request for ${item} is still open. You can ask for its status.`;
}

/**
 * How many items are said to be on the bill at Ready, by the total of the bills that the tests mark
 * ready. They are the sample bill, with one or two units more or fewer, and, at 660 rupees, a bill of
 * tea, bread and rice.
 */
const ITEMS_AT_READY: ReadonlyMap<number, string> = new Map([
  [66_000, 'Three different items are on your bill, one of each.'],
  [86_000, 'Four different items are on your bill, one of each.'],
  [90_000, 'Four different items are on your bill, one of each.'],
  [114_000, 'Four different items are on your bill, five units in all.'],
  [124_000, 'Four different items are on your bill, six units in all.'],
  [130_000, 'Four different items are on your bill, six units in all.'],
]);

function readyWith(totalPaise: number): string {
  const items = ITEMS_AT_READY.get(totalPaise);
  if (items === undefined) {
    throw new Error(`No bill of ${String(totalPaise)} paise is written out as marked ready.`);
  }
  return `Your basket is marked ready for checkout. ${items} ${totalLine(totalPaise)}`;
}

/** The review total after Ready, with the offer to read the whole bill (F03). */
export function reviewTotal(totalPaise: number): string {
  return `${readyWith(totalPaise)} Shall I read every item?`;
}

/** The same while speech is paused, when words cannot work. */
export function reviewTotalPaused(totalPaise: number): string {
  return `${readyWith(totalPaise)} Press 7 to hear it again.`;
}

/** The bill changed while it was marked ready, and the outcome said next gives the new total. */
export const REVIEW_WITHDRAWN =
  'Your basket changed after it was marked ready, so the earlier review total no longer stands.';

/** The new total after the bill changed while it was marked ready, when no line after it gives it. */
export function reviewWithdrawn(totalPaise: number): string {
  return `${REVIEW_WITHDRAWN} ${totalLine(totalPaise)}`;
}

/** 7 for the review total once the basket is no longer marked ready, with the same offer. */
export function noLongerReady(totalPaise: number): string {
  return `Your basket is no longer marked ready. ${totalLine(totalPaise)} Shall I read every item?`;
}

/** Ready, while the total cannot be given because the register sends nothing. */
export const READY_TOTAL_STALE = `Your basket was marked ready for checkout. ${TOTAL_STALE} Say repeat to hear it again.`;

/** End on a basket marked ready. The call ends after it. */
export const CHECKOUT_COMPLETED =
  'The cashier has finished reviewing your bill, so this call will end now. Thank you, and goodbye.';
const PAIR_AGAIN = 'To carry on, call again and ask the cashier for a new code.';
/** Reset. The call ends after it. */
export const LANE_RESET = `The cashier reset this checkout, so this call will end now. ${PAIR_AGAIN}`;
/** End on a basket not marked ready. The call ends after it. */
export const LANE_CANCELLED = `The cashier cancelled this checkout, so this call will end now. ${PAIR_AGAIN}`;
/** The cashier's session ended under the call. Idleness never ends it while a call is linked. */
export const SESSION_ENDED = `The checkout session has ended, so this call will end now. ${PAIR_AGAIN}`;

/** Reset or End reached the lane while an approved change was not yet confirmed. */
export function unconfirmedAtLaneEnd(item: string): string {
  return `Your request for ${item} was approved, but the register has not confirmed the change. Please check with the cashier.`;
}

/** In the platform's own voice, in the answer to its callback after a dropped relay socket (F08). */
export const CONNECTION_LOST = `This call lost its connection to the service, so it will end now. ${PAIR_AGAIN}`;

/* ------------------------------------------------------------------------------------------ *
 * Recovery and pause (F08, section 6.7). As built.
 * ------------------------------------------------------------------------------------------ */

/**
 * After a model timeout, a malformed answer or words nobody could place, with nothing waiting: as the
 * first failure, and from the second in a row on, whatever the first was.
 */
export const RECOVERY_PROMPT = "Sorry, I didn't catch that. Please say it again.";
export const RECOVERY_PROMPT_WITH_KEYS =
  "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.";
/** A sound that ended a question still being worked out, with no words after it. The first failure. */
export const DID_NOT_CATCH = 'I did not catch that. Please say it again.';
/**
 * What the call cannot do, with nothing waiting: the same two. The first also says what it can do now,
 * here with items on the bill and no request open.
 */
export const CANNOT_HELP =
  "I can't help with that. I can tell you what is on your bill, the prices and the discounts, and ask the cashier for a change. Say help for examples.";
export const CANNOT_HELP_WITH_KEY = "I can't help with that. Press 0 for help.";
/** After a second question back on the same task. */
export const USE_THE_KEYPAD =
  'You can use the keypad instead. Press the hash key for the keypad menu, or 0 for help.';
/** The question back when a change names no quantity that can be sent. */
export const HOW_MANY_REMAIN = 'How many should remain?';
/** Star while speech is on. */
export const SPEECH_PAUSED =
  'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused. Press star to resume.';
/** Star while speech is paused. */
export const SPEECH_RESUMED = 'Speech is on again.';
