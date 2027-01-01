import type { SessionFacade, VoiceFacades } from '../../../services/facade.js';

/*
 * Whether the simulated cashier of a solo demo still has items to scan (docs/FEATURES.md, F06, "Solo
 * mode"), for help, which offers how to hear less of the bill while more comes, and how to end the
 * demo once nothing does.
 *
 * Only the simulated cashier knows where its list ends, and it says so in its answer to a signal: to
 * the next scan that there was one, or `allScanned`. So the solo dialog, which gives those signals, is
 * handed facades whose answers are also heard here. Nothing else about them is changed, and nothing is
 * asked that the dialog does not ask by itself.
 *
 * So the end of the list is known only from the signal after the last item, which the dialog gives
 * once the lines said so far are over and a moment has passed (`solo/scans.ts`):
 * - with a playback tracker that reports the end of a line, about a second after the last item was
 *   read, and before the total;
 * - with one that never does, a second after the time that the lines are estimated to take, which is
 *   longer than they take. A demo whose lines follow each other without a pause, as one that has its
 *   whole bill from the start, then learns it only some time after the caller has heard the total.
 * Until then help says how to hear less, and not yet how the demo is ended.
 */

/** The scans of the demo of one call. */
export interface SoloScans {
  /** The facades for the solo dialog. */
  readonly facades: VoiceFacades;
  /** True until the simulated cashier has answered that nothing is left to scan. */
  readonly moreToCome: () => boolean;
}

export function watchScans(facades: VoiceFacades): SoloScans {
  let more = true;
  const { session } = facades;
  const heard: SessionFacade = Object.freeze({
    standing: () => session.standing(),
    enterCode: (code) => session.enterCode(code),
    confirmLane: () => session.confirmLane(),
    rejectLane: () => session.rejectLane(),
    startSolo: () => session.startSolo(),
    soloSignal: (signal) => {
      const answer = session.soloSignal(signal);
      if (signal === 'scanNext') more = answer.ok || answer.error !== 'allScanned';
      return answer;
    },
    onMessage: (listener) => session.onMessage(listener),
  } satisfies SessionFacade);
  return Object.freeze({
    facades: Object.freeze({ ...facades, session: heard }),
    moreToCome: () => more,
  });
}
