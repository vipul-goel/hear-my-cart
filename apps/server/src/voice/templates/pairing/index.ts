/**
 * The words of the staffed path of a phone call before the link (docs/FEATURES.md, F01 and section
 * 8 "Pairing codes"; docs/TRD.md, section 6.7): the prompt for the six-digit code, the store and
 * lane read back after a correct code, the wait for the cashier, the lines for caller speech on the
 * path, and the reasons the path leads back to the welcome menu.
 *
 * Rules the words keep:
 * - No line says anything about a basket: no item, quantity, price, amount or total. The store and
 *   the lane are said only in the readback, with its keys or without them, which the call hears
 *   after a correct code of its own.
 * - A refused code gets the same words whatever made the code fail, so no line says whether a code
 *   exists, has expired or is held by another call.
 * - Keys are said as digits and "star". A line that names keys is for the place where they act:
 *   the code entry (the digits and star) or the readback (1 and 2). The reasons the path leads back
 *   to the welcome name no key: the welcome menu says its choices after them.
 * - Nothing the caller typed or said is ever part of a line.
 */

/** The keys of the store and lane readback. */
const READBACK_KEYS = 'Press 1 to connect, or 2 to cancel.';

/** The first sentence of every line for a refused code. It gives no reason. */
const NOT_ACCEPTED = 'That code was not accepted.';

/**
 * The prompt for the code: as the code entry begins, and again after a partial code was cleared
 * because no digit came for a while.
 */
export const CODE_PROMPT = 'Enter the six-digit code from the cashier. Press star to start again.';

/** A refused code while the call has attempts left: no reason, then the prompt again. */
export const CODE_NOT_ACCEPTED = `${NOT_ACCEPTED} ${CODE_PROMPT}`;

/**
 * Why the path leads back to the welcome when the call cannot pair: it has used its attempts, or it
 * cannot take the staffed path.
 */
export const PAIRING_UNAVAILABLE = 'Pairing is not available on this call.';

/** Why the path leads back to the welcome after the call's last attempt was refused. */
export const CODE_ATTEMPTS_USED = `${NOT_ACCEPTED} ${PAIRING_UNAVAILABLE}`;

/**
 * Why the path leads back to the welcome when the caller is over the limit of codes for now. It says
 * nothing about the code, which was not checked.
 */
export const TOO_MANY_CODES = 'Too many codes have been tried. Please try again later.';

/** What the store and lane are read back from. */
export interface ReadbackPlace {
  readonly lane: string;
  readonly store: string;
}

/**
 * The readback without its keys, for a call that has confirmed before the readback was sent: "The
 * code is for Lane A at Hear My Cart Demo Store."
 */
export function laneWithoutKeys(place: ReadbackPlace): string {
  return `The code is for ${place.lane.trim()} at ${place.store.trim()}.`;
}

/**
 * After a correct code: the lane and the store the code is for, then the keys. "The code is for
 * Lane A at Hear My Cart Demo Store. Press 1 to connect, or 2 to cancel."
 */
export function laneReadback(place: ReadbackPlace): string {
  return `${laneWithoutKeys(place)} ${READBACK_KEYS}`;
}

/** After the shopper's 1, until the cashier accepts the call or the pairing ends. */
export const WAITING_FOR_CASHIER = 'Waiting for the cashier to accept.';

/** Why the path leads back to the welcome after 2 at the readback. */
export const NOT_CONNECTED = 'Not connected. Ask the cashier for a new code to try again.';

/**
 * Why the path leads back to the welcome when the pairing ended after the shopper's 1, or the 1
 * itself was refused.
 */
export const PAIRING_NOT_COMPLETED =
  'Pairing did not complete. Ask the cashier for a new code to try again.';

/** Said to caller speech in the code entry. The speech never reaches the model. */
export const SPEECH_IN_CODE_ENTRY = 'Please use the keypad to enter the code.';

/** Said to caller speech at the readback, with its keys. The speech never reaches the model. */
export const SPEECH_AT_READBACK = `Please use the keypad. ${READBACK_KEYS}`;
