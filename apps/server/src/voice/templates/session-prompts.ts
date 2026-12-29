import type { ConfirmationSubject, SessionPrompts } from '../session/types.js';

type Subject = ConfirmationSubject['kind'];

/**
 * Said for a clear yes that did not count, before the question is read again: nothing came of it yet,
 * and the question follows. A withdrawal is spoken of as such, since the request itself was sent.
 */
const NOT_COUNTED: Readonly<Record<Subject, string>> = {
  draft: 'Nothing was sent yet. Let me ask again.',
  withdrawal: 'Your request was not withdrawn yet. Let me ask again.',
};

/**
 * Said once the call has read the question again as often as it does of its own accord, and still
 * cannot tell whether the caller heard it to its end. It names no key, since a 1 could not count
 * either.
 */
const STILL_UNCERTAIN: Readonly<Record<Subject, string>> = {
  draft:
    'I still cannot tell whether you heard the whole question, so I cannot send this request. Nothing was sent. You can still ask about your bill.',
  withdrawal:
    'I still cannot tell whether you heard the whole question, so I cannot withdraw your request. You can still ask about your bill.',
};

/** The lines the call session speaks itself: the consent gate's, and the feed-loss notice. */
export const sessionPrompts = {
  consentUncertain: () =>
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  answerNotCounted: (subject: Subject) => NOT_COUNTED[subject],
  yesOrNo: () => 'Please say yes or no.',
  stillUncertain: (subject: Subject) => STILL_UNCERTAIN[subject],
  readbackStopped: () =>
    'The message was interrupted three times, so nothing was sent. Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  feedLoss: () => 'There is a connection problem. I cannot give current bill details right now.',
} satisfies SessionPrompts;

/**
 * The line that stops the replays of a draft's readback, for while the call cannot check the bill
 * as it is sent: a 7 then gets the line said in place of the readback, not the readback, so the
 * line says "7 to try again" where `readbackStopped` says "7 to hear the request again", and
 * nothing else in it differs. The call flow chooses between the two as the line is sent.
 */
export const readbackStoppedTryAgain = (): string =>
  'The message was interrupted three times, so nothing was sent. Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.';
