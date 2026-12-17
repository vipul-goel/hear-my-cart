import { welcomeChoices } from '../../templates/welcome.js';

/*
 * The welcome menu's own lines (docs/FEATURES.md, F01). The welcome itself and its choices are the
 * templates in templates/welcome.ts; the welcome is worded as it is sent, without its choices once
 * the menu no longer waits for one (`index.ts`). Keys are said as digits. Nothing the caller said
 * is ever repeated.
 */

/** Said to caller speech at the welcome, before the choices. The speech never reaches the model. */
export const CHOOSE_WITH_KEYPAD = 'Please choose with the keypad.';

/** Said once the choices have been repeated twice with no answer, just before the call ends. */
export const WELCOME_GOODBYE = 'No choice was made, so this call will end now. Goodbye.';

/** The fixed prompt for speech at the welcome: choose with the keypad, then the choices. */
export function speechAtWelcome(): string {
  return `${CHOOSE_WITH_KEYPAD} ${welcomeChoices()}`;
}
