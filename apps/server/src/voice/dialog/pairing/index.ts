import { STAFFED_NOT_AVAILABLE } from '../controller/words.js';
import type { CreatePairingDialog, PairingDialog, PairingStep } from './types.js';

export type {
  CreatePairingDialog,
  PairingAnnouncement,
  PairingDialog,
  PairingKeyAction,
  PairingStep,
} from './types.js';

/*
 * The pairing dialog (docs/FEATURES.md, F01), as built now: it takes no pairing step and reveals
 * nothing. 2 at the welcome connects a call whose facades already hold a link to its lane's basket
 * (a new call never does), and otherwise leads back to the welcome menu, which says that the
 * staffed checkout is not available on this call yet, then the choices again. It never leads into
 * the code entry, the readback or the wait, so no other input of the staffed path reaches it; one
 * that does, and either pairing announcement, changes nothing. It queues no line, never calls the
 * model, holds no timer, and logs fixed words only.
 */

const STAY: PairingStep = Object.freeze({ kind: 'stay' });
const LINKED: PairingStep = Object.freeze({ kind: 'linked' });
const NOT_AVAILABLE: PairingStep = Object.freeze({
  kind: 'welcome',
  reason: STAFFED_NOT_AVAILABLE,
});

export const createPairingDialog: CreatePairingDialog = (deps) => {
  const { facades, logger } = deps;

  /**
   * True when the call's facades hold a link to its lane's basket; a standing that fails is none.
   */
  const linked = (): boolean => {
    try {
      return facades.session.standing().state === 'linked';
    } catch {
      return false;
    }
  };

  const dialog: PairingDialog = {
    start(): PairingStep {
      if (linked()) return LINKED;
      try {
        logger.info({ event: 'staffedNotAvailable' }, 'the staffed checkout is not available');
      } catch {
        // A failing log line never stops the call.
      }
      return NOT_AVAILABLE;
    },
    code: (): PairingStep => STAY,
    cleared: (): PairingStep => STAY,
    act: (): PairingStep => STAY,
    speech: (): PairingStep => STAY,
    heard: (): PairingStep => STAY,
    stop(): void {
      // Nothing to stop: the dialog holds no timer.
    },
  };
  return Object.freeze(dialog);
};
