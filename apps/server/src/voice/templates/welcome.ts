/** The keys that choose as the two words do. Said only once speech has not been enough. */
export const WELCOME_CHOICE_KEYS = 'You can also press 1 for the demo, or 2 if you have a code.';

/**
 * The choices offered at the start of the call, and again on 0, when the caller asks for them and
 * after a silence. They name no key, but `withKeys`, for a call that has understood nothing so far.
 */
export function welcomeChoices(withKeys = false): string {
  const choices = 'To try the demo, say demo. If you have a code from the cashier, say code.';
  return withKeys ? `${choices} ${WELCOME_CHOICE_KEYS}` : choices;
}

/**
 * The first thing the caller hears: who is speaking, that the store is a simulation, then the
 * choices. With `withChoices` false, for a welcome sent once the welcome menu no longer waits for
 * a choice, its first three sentences alone, word for word.
 */
export function welcome(withChoices = true): string {
  const disclosure =
    'Welcome to Hear My Cart. I am an automated AI assistant, and this store is a simulation. ' +
    'Please do not say personal or payment details on this call.';
  return withChoices ? `${disclosure} ${welcomeChoices()}` : disclosure;
}
