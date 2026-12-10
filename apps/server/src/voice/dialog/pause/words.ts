/*
 * The words of pause mode (docs/FEATURES.md, section 6.7; EC-PAUSE-01 and EC-PAUSE-08 in
 * docs/EDGE_CASES.md). The pause message says that the microphone may still send audio to the
 * speech providers, that keys still work, that alerts cannot be changed while speech is paused,
 * and how to resume.
 */

/** Said when star pauses speech interpretation. */
export const SPEECH_PAUSED =
  'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused. Press star to resume.';

/** Said when star resumes speech interpretation. */
export const SPEECH_RESUMED = 'Speech is on again.';
