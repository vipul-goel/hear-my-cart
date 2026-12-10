import type { FlowSession } from '../../session/types.js';
import type { CreatePauseDialog, PauseDialog } from '../types.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from './words.js';

/*
 * Star: pause or resume speech interpretation (docs/FEATURES.md, F03 and section 6.7).
 *
 * The call session does the pausing: from then on it discards new caller speech, invalidates the
 * turn in flight so that no model result is spoken or acted on, ends a pending confirmation as
 * `paused`, holds optional alerts and keeps keys and request outcomes working. This dialog asks
 * for it, ends the call's unsent draft with it, and says what changed. When the session did not
 * change, because the call is over, nothing is said and nothing else is done.
 *
 * It never calls the intent provider.
 */
export const createPauseDialog: CreatePauseDialog = (deps) => {
  const { facades } = deps;

  const dialog: PauseDialog = {
    toggle(session: FlowSession): void {
      const pausing = !session.paused();
      session.setPaused(pausing);
      if (session.paused() !== pausing) return;
      if (pausing) {
        // Entering pause cancels any unsent draft (EC-PAUSE-05, EC-PAUSE-06).
        const current = facades.draft.current();
        if (current !== null) facades.draft.discard(current.draft.draftId, 'paused');
      }
      const words = pausing ? SPEECH_PAUSED : SPEECH_RESUMED;
      session.speech.say({ priority: 'answer', render: () => words });
    },
  };
  return Object.freeze(dialog);
};
