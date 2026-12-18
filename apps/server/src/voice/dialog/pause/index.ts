import type { FlowSession } from '../../session/types.js';
import type { CreatePauseDialog, DialogDeps, PauseDialog } from '../types.js';
import { SPEECH_RESUMED, pauseMessage } from './words.js';

/*
 * Star: pause or resume speech interpretation (docs/FEATURES.md, F03 and section 6.7).
 *
 * The call session does the pausing: from then on it discards new caller speech, invalidates the
 * turn in flight so that no model result is spoken or acted on, ends a pending confirmation as
 * `paused`, holds optional alerts and keeps keys and request outcomes working. This dialog asks
 * for it, ends the call's unsent draft with it, and says what changed. When the session did not
 * change, because the call is over, nothing is said and nothing else is done.
 *
 * The pause message ends with "Press star to resume.", true only while speech is paused and the
 * call is outside the keypad menu. Built with the call's other dialog modules
 * (`controller/index.ts`), the dialog is handed the call's key places (`PauseKeys`,
 * `controller/key-places.ts`): it tells them of each star that changed the session, and the
 * message is said with that sentence only while the call is still in that place as the message is
 * sent, and otherwise without it. Built alone, it says the whole message.
 *
 * It never calls the intent provider.
 */

/** What the pause dialog tells and asks the call's key places (`controller/key-places.ts`). */
export interface PauseKeys {
  /** Star changed the session: speech is now paused (true) or on again (false). */
  toggled(paused: boolean): void;
  /**
   * The check of a pause message queued now, run each time the message is rendered: true when it
   * is said with "Press star to resume.".
   */
  message(): () => boolean;
}

export const createPauseDialog = ((deps: DialogDeps, keys?: PauseKeys): PauseDialog => {
  const { facades } = deps;

  /** Tells the key places of a star that changed the session; a fault there is caught. */
  const told = (paused: boolean): void => {
    try {
      keys?.toggled(paused);
    } catch {
      // The star has taken effect, and the dialog goes on.
    }
  };

  /**
   * The check of a pause message queued now; always true, for the whole message, without key places.
   * When the key places fail, as the message is queued or as it is sent, it is said without its
   * sentence that names star.
   */
  const messageCheck = (): (() => boolean) => {
    if (keys === undefined) return () => true;
    let check: () => boolean;
    try {
      check = keys.message();
    } catch {
      return () => false;
    }
    return () => {
      try {
        return check();
      } catch {
        return false;
      }
    };
  };

  const dialog: PauseDialog = {
    toggle(session: FlowSession): void {
      const pausing = !session.paused();
      session.setPaused(pausing);
      if (session.paused() !== pausing) return;
      told(pausing);
      if (pausing) {
        // Entering pause cancels any unsent draft (EC-PAUSE-05, EC-PAUSE-06).
        const current = facades.draft.current();
        if (current !== null) facades.draft.discard(current.draft.draftId, 'paused');
      }
      if (!pausing) {
        session.speech.say({ priority: 'answer', render: () => SPEECH_RESUMED });
        return;
      }
      const namesStar = messageCheck();
      session.speech.say({
        priority: 'answer',
        render: () => pauseMessage(namesStar()),
      });
    },
  };
  return Object.freeze(dialog);
}) satisfies CreatePauseDialog;
