/*
 * The words of pause mode (docs/FEATURES.md, section 6.7; EC-PAUSE-01 and EC-PAUSE-08 in
 * docs/EDGE_CASES.md). The pause message says that the microphone may still send audio to the
 * speech providers, that keys still work, that alerts cannot be changed while speech is paused,
 * and how to resume. The last sentence, "Press star to resume.", is left out of a message sent
 * once the call has left the place where star resumes speech (`pauseMessage`).
 */

/** The pause message's first four sentences, said in every case. */
const PAUSE_NOTICE =
  'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused.';

/** Said when star pauses speech interpretation. */
export const SPEECH_PAUSED = `${PAUSE_NOTICE} Press star to resume.`;

/** Said when star resumes speech interpretation. */
export const SPEECH_RESUMED = 'Speech is on again.';

/** The pause message: whole, or without "Press star to resume." when `namesStar` is false. */
export function pauseMessage(namesStar: boolean): string {
  return namesStar ? SPEECH_PAUSED : PAUSE_NOTICE;
}
