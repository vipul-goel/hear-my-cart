import type { SessionPrompts } from '../session/types.js';

/** The three lines the call session speaks itself. */
export const sessionPrompts: SessionPrompts = {
  consentUncertain: () =>
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  readbackStopped: () =>
    'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  feedLoss: () => 'There is a connection problem. I cannot give current bill details right now.',
};

/**
 * The line that stops the replays of a draft's readback, for while the call cannot check the bill
 * as it is sent: a 7 then gets the line said in place of the readback, not the readback, so the
 * line says "7 to try again" where `readbackStopped` says "7 to hear the request again", and
 * nothing else in it differs. The call flow chooses between the two as the line is sent.
 */
export const readbackStoppedTryAgain = (): string =>
  'The message was interrupted three times, so nothing was sent. Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.';
