/*
 * Whether a caller utterance began before the call flow said that speech starts afresh
 * (`InputModes.speechStartsAfresh`), as it does when the call reaches its basket. Such an utterance
 * was meant for the part of the call before: the flow is handed it marked
 * (`SpeechTurn.begunBefore`), and decides what becomes of it.
 *
 * The platform gives no time at which an utterance began. So every sign that the caller is speaking
 * counts as one of an utterance that is open, from the first such sign after a final prompt until
 * the next final prompt: a partial prompt, an interruption by the caller's voice, and the platform's
 * event about the caller's speech, whatever it says. Speech interpretation being paused changes
 * none of it. A key is no sign.
 *
 * Only the order of what arrived is kept, as two facts: never a word, a time or a count. The answer
 * errs to one side: a sign that belonged to no utterance, such as noise, marks the next utterance
 * as begun before, and the caller is asked for it once more. An utterance of which no sign came
 * before its words is not marked.
 */

/** The signs of one call's open utterance, and the point the flow marked. */
export interface OpenSpeech {
  /** A sign that the caller is speaking came in. */
  sign(): void;
  /** The flow said that speech starts afresh: an utterance open now began before that. */
  startsAfresh(): void;
  /**
   * A final prompt came in, so the utterance is over, used or dropped. True when it was open as the
   * flow said that speech starts afresh. The next utterance starts from nothing.
   */
  ended(): boolean;
}

export function createOpenSpeech(): OpenSpeech {
  /** A sign came in since the last final prompt. */
  let open = false;
  /** An utterance was open as the flow said that speech starts afresh, and has not ended yet. */
  let begunBefore = false;

  return Object.freeze({
    sign(): void {
      open = true;
    },
    startsAfresh(): void {
      if (open) begunBefore = true;
    },
    ended(): boolean {
      const was = begunBefore;
      open = false;
      begunBefore = false;
      return was;
    },
  });
}
