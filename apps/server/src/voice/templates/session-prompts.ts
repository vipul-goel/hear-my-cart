import type { SessionPrompts } from '../session/types.js';

/** The three lines the call session speaks itself. */
export const sessionPrompts: SessionPrompts = {
  consentUncertain: () =>
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  readbackStopped: () =>
    'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  feedLoss: () => 'There is a connection problem. I cannot give current bill details right now.',
};
