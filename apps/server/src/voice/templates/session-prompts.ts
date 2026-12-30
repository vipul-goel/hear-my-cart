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
 * Said in its place for a yes that may have been begun before the question was over: it says besides
 * why the yes did not count, so that the caller knows to wait before the next one.
 */
const TOO_EARLY: Readonly<Record<Subject, string>> = {
  draft: 'That may have come too early, so nothing was sent. Let me ask again.',
  withdrawal:
    'That may have come too early, so your request was not withdrawn yet. Let me ask again.',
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

/**
 * Said when it cannot be told whether the message finished playing, before it is read again. Of an
 * offer to withdraw it says that the request was not withdrawn, since that request was sent.
 */
const UNCERTAIN: Readonly<Record<Subject, string>> = {
  draft:
    'I could not confirm that the message finished playing, so nothing was sent. I will read it again.',
  withdrawal:
    'I could not confirm that the message finished playing, so your request was not withdrawn. I will read it again.',
};

/**
 * The first sentence of the line that stops the replays of a readback, by what waits: nothing was
 * sent, or the request was not withdrawn. What follows it says what acts from then on: the keys
 * alone here, and in a full conversation what to say and the keys.
 */
export const READBACK_STOPPED: Readonly<Record<Subject, string>> = {
  draft: 'The message was interrupted three times, so nothing was sent.',
  withdrawal: 'The message was interrupted three times, so your request was not withdrawn.',
};

const STOPPED_KEYS: Readonly<Record<Subject, string>> = {
  draft: 'Press 7 to hear the request again, 2 to cancel it, or the hash key for the keypad menu.',
  withdrawal:
    'Press 7 to hear the offer again, 2 to keep your request, or the hash key for the keypad menu.',
};

/**
 * The lines the call session speaks itself: the consent gate's, and the feed-loss notice. The line
 * that stops the replays names the keys alone: so a full conversation says it while speech is
 * paused. The keypad test flow has no keypad menu, and says a line of its own in its place
 * (`probeReadbackStopped` in `./probe.ts`). With no subject given, a line is worded for a request
 * that waits to be sent.
 */
export const sessionPrompts = {
  consentUncertain: (subject: Subject = 'draft') => UNCERTAIN[subject],
  answerNotCounted: (subject: Subject) => NOT_COUNTED[subject],
  answerTooEarly: (subject: Subject) => TOO_EARLY[subject],
  yesOrNo: () => 'Please say yes or no.',
  stillUncertain: (subject: Subject) => STILL_UNCERTAIN[subject],
  readbackStopped: (subject: Subject = 'draft') =>
    `${READBACK_STOPPED[subject]} ${STOPPED_KEYS[subject]}`,
  feedLoss: () => 'There is a connection problem. I cannot give current bill details right now.',
} satisfies SessionPrompts;

/**
 * The line that stops the replays of a draft's readback with the keys alone, for while the call
 * cannot check the bill as it is sent: a 7 then gets the line said in place of the readback, not
 * the readback, so the line says "7 to try again" where `readbackStopped` says "7 to hear the
 * request again", and nothing else in it differs. A full conversation says it while speech is
 * paused; while speech is on it words its own line, with what to say before the keys.
 */
export const readbackStoppedTryAgain = (): string =>
  `${READBACK_STOPPED.draft} Press 7 to try again, 2 to cancel it, or the hash key for the keypad menu.`;
