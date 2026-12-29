/**
 * The words of the staffed path of a phone call before the link (docs/FEATURES.md, F01 and section
 * 8 "Pairing codes"; docs/TRD.md, section 6.7): the prompt for the six-digit code and the other
 * lines of the code entry, the store and lane question after a correct code, the wait for the
 * cashier, and the reasons the path leads back to the welcome menu.
 *
 * Rules the words keep:
 * - No line says anything about a basket: no item, quantity, price, amount or total. The store and
 *   the lane are said only in the store and lane question, or without its question, to a call whose
 *   own code was correct.
 * - A refused code gets the same words whatever made the code fail, so no line says whether a code
 *   exists, has expired or is held by another call.
 * - A line names a key only for a caller whom the call has not understood twice, or who asks for the
 *   keys: the ones that say so. Keys are said as digits and "star". Help says what can be said.
 * - Of what the caller did, a line says only how many digits it heard, and the digits of a spoken
 *   code that was refused, so that the caller can tell a misheard code from an old one.
 */

/** The first sentence of every line for a refused code. It gives no reason. */
export const NOT_ACCEPTED = 'That code was not accepted.';

/** Said to speech that holds no code, before the call asks for the code again. */
export const NOT_UNDERSTOOD = 'I did not catch that.';

/** Said when the caller takes back the digits said before, before the call asks for all six. */
export const START_AGAIN = 'Let us start again.';

/**
 * The prompt for the code: as the code entry begins, and whenever the call asks for the code
 * again. `orTyped` also offers typing.
 */
export function codePrompt(orTyped = false): string {
  return orTyped
    ? 'Please say the six-digit code from the cashier, or type it on the keypad.'
    : 'Please say the six-digit code from the cashier.';
}

/** The prompt after digits that no longer count. `orTyped` also offers typing. */
export function allSixPrompt(orTyped = false): string {
  return orTyped
    ? 'Please say all six digits of the code, or type them on the keypad.'
    : 'Please say all six digits of the code.';
}

const DIGITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const COUNTS = [
  ...DIGITS,
  ...['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen'],
  ...['eighteen', 'nineteen', 'twenty'],
];

/** "three digits": in words up to twenty, and "more than twenty digits" from there. */
function digitCount(count: number): string {
  if (count === 1) return 'one digit';
  return `${COUNTS[count] ?? 'more than twenty'} digits`;
}

/** While fewer than six digits are held: how many there are. It asks for nothing. */
export function digitsSoFar(count: number): string {
  return `I heard ${digitCount(count)} so far.`;
}

/** More than six digits: how many there were, before the call asks for all six. */
export function tooManyDigits(count: number): string {
  return `I heard ${digitCount(count)}.`;
}

/** The digits of a spoken code that was refused, one by one: "I heard four, eight, two, ...". */
export function digitsHeard(digits: string): string {
  return `I heard ${Array.from(digits, (digit) => DIGITS[Number(digit)] ?? '').join(', ')}.`;
}

/** Said to a caller who asks for the keys in the code entry. */
export const KEYS_IN_CODE_ENTRY =
  'You can also type the code on the keypad. When you type, press star to start again.';

/** Said to a caller who asks for help in the code entry: what can be said there. It names no key. */
export const HELP_IN_CODE_ENTRY =
  'Say the six-digit code from the cashier, or say, go back. To hear the keys, say, which keys.';

/** Why the path leads back to the welcome for a caller who says "go back" in the code entry. */
export const GOING_BACK = 'Going back.';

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
 * The store and the lane without the question, for a call that has confirmed before the question
 * was sent: "That is Lane A at Hear My Cart Demo Store."
 */
export function laneAlone(place: ReadbackPlace): string {
  return `That is ${place.lane.trim()} at ${place.store.trim()}.`;
}

/**
 * How the store and lane question is answered by voice. Said after the question to a caller who asks
 * for help there, and alone, once, to one who says nothing after it.
 */
export const SAY_YES_OR_NO = 'Please say yes or no.';

/**
 * After a correct code: the lane and the store the code is for, then the question. "That is Lane A
 * at Hear My Cart Demo Store. Shall I connect you?" `withKeys` also names the two keys that answer.
 * `sayHow` adds how to answer by voice, "Please say yes or no.", unless the keys are named, since
 * that sentence says it too.
 */
export function laneReadback(place: ReadbackPlace, withKeys = false, sayHow = false): string {
  const question = `${laneAlone(place)} Shall I connect you?`;
  if (withKeys) return `${question} Say yes or no, or press 1 for yes, 2 for no.`;
  return sayHow ? `${question} ${SAY_YES_OR_NO}` : question;
}

/** After the shopper's yes, until the cashier accepts the call or the pairing ends. */
export const WAITING_FOR_CASHIER = 'Waiting for the cashier to accept.';

/** Why the path leads back to the welcome after a no at the store and lane question. */
export const NOT_CONNECTED = 'Not connected. Ask the cashier for a new code to try again.';

/**
 * Why the path leads back to the welcome when the pairing ended after the shopper's yes, or the yes
 * itself was refused.
 */
export const PAIRING_NOT_COMPLETED =
  'Pairing did not complete. Ask the cashier for a new code to try again.';
