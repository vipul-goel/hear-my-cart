import { WELCOME_CHOICE_KEYS } from '../../templates/welcome.js';

/*
 * The welcome menu's own lines (docs/FEATURES.md, F01). The welcome itself and its choices are the
 * templates in templates/welcome.ts. Keys are said as digits. Nothing the caller said is ever
 * repeated.
 */

/** Said to speech that chose nothing: the two words to choose from, and `withKeys` the keys too. */
export function notUnderstoodAtWelcome(withKeys = false): string {
  const words = 'Please say demo to try the demo, or code if you have a code from the cashier.';
  return withKeys ? `${words} ${WELCOME_CHOICE_KEYS}` : words;
}

/** Said to a caller who asks which keys there are. */
export const KEYS_AT_WELCOME =
  'Press 1 for the demo, 2 if you have a code from the cashier, or 0 to hear the choices again.';

/** Said once the choices have been repeated twice with no answer, just before the call ends. */
export const WELCOME_GOODBYE = 'No choice was made, so this call will end now. Goodbye.';
