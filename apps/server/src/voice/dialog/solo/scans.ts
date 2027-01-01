import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type { SoloSignal, SoloSignalRefusal } from '../../../services/facade.js';
import { WORDS_AWAITED_MS } from '../controller/wordless-sound.js';
import type { DialogDeps } from '../types.js';
import type { SoloCall } from './index.js';

/*
 * When the simulated cashier of a solo demo scans the next item (docs/FEATURES.md, F06, "Solo
 * mode"). The demo begins with an empty bill, and the caller is to hear about each item as it comes.
 * So the simulated cashier scans nothing by itself: this part of the solo dialog gives it the signal
 * (`scanNext`), one item for each, when the caller can hear about the next one. Which item it is,
 * and when the list is at its end, only the simulated cashier knows. No words of the caller are read
 * here, and no model is asked.
 *
 * The next scan comes `SCAN_AFTER_MS` after the last of these has ended:
 * - the lines said so far are over (`SoloCall.heardBy`), and none waits to be sent;
 * - the reading of the bill has nothing left to say (`SoloCall.readingOver`);
 * - nothing that the caller said is being worked out (`SoloCall.workingOut`);
 * - the caller has been quiet. A key or words count from when they came. A sign of the caller that
 *   may still become words, such as speech that has begun, counts until no words can be expected of
 *   it any more (`WORDS_AWAITED_MS`), so that no item is scanned into a sentence. While speech is
 *   paused the caller has said that such sounds are not for the call, so they hold back nothing;
 * - no confirmation waits for its answer, no request is open, and neither the keypad menu nor a digit
 *   entry is open.
 * What has no time of its own is looked at again every `SCAN_HELD_MS`.
 *
 * Noise near the phone cannot stop the scans for ever. A sound may come to nothing: no words follow it,
 * or none that the call can take up. `SCAN_AT_LATEST_MS` after the first such sound since the last
 * scan, or after the lines said by then are over, only two of the points above still hold a scan back.
 * One is the last: a confirmation, a request and the keypad menu are the caller's own steps. The other
 * is words that are still being worked out, since nobody knows yet that they are noise: no item is
 * scanned before the caller who spoke for so long has the answer. Noise whose words are worked out
 * again and again, each in place of the one before, could hold the scans by that without an end, so
 * it does so for `WORKED_OUT_AT_LATEST_MS` more at most, however often the words change. An input that
 * the call took up was no noise (`takenUp`), nor was any before one of those steps was over, and that
 * time is then counted afresh from the next one, so a caller who asks one thing after the other is
 * always waited for, and hears the outcome of a request to its end, however long the request was
 * open. The time is shorter than the one a request waits for its review at most
 * (`REVIEW_AT_LATEST_MS` of the solo dialog), since nothing is decided here: an item that is scanned
 * too early is still on the bill to be asked about. Only the review total of a caller who is
 * finished, below, waits for the reading of the bill also after that time: it never comes before the
 * items were read.
 *
 * A caller who is finished before the last scan (`finishWanted`) has heard that the rest is scanned
 * first. The rest is then scanned one after the other, every `SCAN_REST_MS`, with no wait for a line,
 * the reading or a pause. Once nothing is left to scan, and the lines and the reading are over, the
 * signal for the review total is given here (`reviewTotal`), once.
 * - What the caller does meanwhile comes first: the scans, and the review total, then wait as they do
 *   for a caller who is not finished, and the rest follows promptly after that.
 * - The wish still stands after a question, a repeat, help, the keypad menu or a pause. It ends when a
 *   change is asked for, or a confirmation waits (`notFinished`): a caller who still changes the bill
 *   is not finished. Then the scans go on in their own time, and the caller says it again.
 * - Said twice, it is the same wish: there is one review total.
 * - It is never waited for in vain because of an item that the register does not take: the simulated
 *   cashier leaves that item out after a few signals (`SimulatedCashier` in `solo/types.ts`), and the
 *   review total is that of what is on the bill.
 *
 * When it cannot be told whether to scan, because a read failed, nothing is scanned and it is looked
 * at again after another `SCAN_AFTER_MS`; so it is when a signal fails. Each of the two is logged once
 * for a demo, in fixed words. The simulated cashier judges each signal again as it takes it: the
 * caller asked for nothing, so nothing is said and nothing is logged for a refusal. Nothing is
 * scanned any more once nothing is left to scan, once the checkout is marked ready, or once the call
 * or its basket is over.
 */

/** The moment between what the caller heard last and the next scan. */
export const SCAN_AFTER_MS = 1_000;
/** How soon a scan that is held back is looked at again. */
export const SCAN_HELD_MS = 250;
/** How long sounds that the call takes up as nothing can hold back a scan. */
export const SCAN_AT_LATEST_MS = 20_000;
/**
 * How long after that words that are still being worked out hold it back at most. One utterance is
 * worked out well before this, as the model has three seconds for it unless it is configured otherwise.
 */
export const WORKED_OUT_AT_LATEST_MS = 10_000;
/** The time between two scans once the caller is finished. */
export const SCAN_REST_MS = 250;

export interface Scans {
  /** The call is in its demo, and its first line there is queued. */
  begin(call: SoloCall): void;
  /** The caller did something; `wordsToCome` for a sign that may still become words. */
  input(wordsToCome: boolean): void;
  /** The call took up what the caller did last: it was no noise. */
  takenUp(): void;
  /** `SoloCall.heardBy` counts from a report of the playback tracker by now. */
  lineFinished(): void;
  /** The caller is finished, and was told that the rest is scanned first. */
  finishWanted(): void;
  /** The caller asked for a change, or a confirmation waits: a wish to finish is over. */
  notFinished(): void;
  /** Nothing is scanned any more. */
  stop(): void;
}

/** The scans of one demo, from its start until nothing is left to do. */
interface Scanning {
  readonly call: SoloCall;
  timer: TimerHandle | null;
  /** Since when no step of the caller holds a scan back, as the looks found; null while one does. */
  callerFreeSince: number | null;
  /** The same of what the call itself is still at. */
  callFreeSince: number | null;
  /** From when the caller counts as quiet; in the future while words may still come. */
  quietFrom: number;
  /** Until when sounds that came to nothing hold a scan back; null when there was none. */
  noiseUntil: number | null;
  /** The simulated cashier has nothing left to scan. */
  allScanned: boolean;
  /**
   * Whether the caller is finished: `prompt` while the rest is scanned without a pause, and
   * `afterCaller` once the caller did something since, until the next scan.
   */
  wish: 'none' | 'prompt' | 'afterCaller';
  readFailed: boolean;
  signalFailed: boolean;
}

/** When the lines said so far are over for the caller. */
const heardBy = (call: SoloCall): number => call.heardBy?.() ?? call.spokenBy();

/** Refusals after which there is nothing left to do for a demo. */
const OVER: ReadonlySet<SoloSignalRefusal> = new Set<SoloSignalRefusal>([
  'notSolo',
  'basketClosed',
  'alreadyReady',
]);

export function createScans(
  deps: Pick<DialogDeps, 'clock' | 'scheduler' | 'facades'>,
  warn: (event: string, message: string) => void,
): Scans {
  const { clock, scheduler, facades } = deps;
  let running: Scanning | null = null;

  const stop = (): void => {
    const was = running;
    running = null;
    was?.timer?.cancel();
  };

  const lookIn = (scans: Scanning, ms: number): void => {
    scans.timer?.cancel();
    scans.timer = scheduler.schedule(Math.max(0, ms), look);
  };

  /** What the caller has begun and will end: it always holds a scan back. Throws what a read throws. */
  const callersStep = ({ session }: SoloCall): boolean =>
    session.gate.pending() !== null ||
    facades.request.open() !== null ||
    session.input.mode() !== 'conversation';

  /** What the call itself is still at. Throws what a read throws. */
  const callsStep = ({ session, workingOut, readingOver }: SoloCall): boolean =>
    workingOut() || readingOver?.() === false || session.speech.waiting() > 0;

  /** How long until the next signal, by the rules above; nothing or less when it is due. */
  const waitOf = (scans: Scanning): number => {
    const { call, allScanned } = scans;
    const now = clock.now();
    const callers = callersStep(call);
    // What the caller did in a step of their own was no noise, and what it led to is heard out.
    if (callers) scans.noiseUntil = null;
    // The review total never comes before the bill was read, whatever is heard near the phone.
    if (callers || (allScanned && call.readingOver?.() === false)) {
      scans.callerFreeSince = null;
      return SCAN_HELD_MS;
    }
    scans.callerFreeSince ??= now;
    if (scans.wish === 'prompt' && !allScanned) return 0;
    // The review total of a caller who is finished needs no moment of its own.
    const moment = allScanned ? 0 : SCAN_AFTER_MS;
    const untilLatest = scans.noiseUntil === null ? Infinity : scans.noiseUntil - now;
    if (untilLatest <= 0) {
      const wordsLeft = untilLatest + WORKED_OUT_AT_LATEST_MS;
      if (wordsLeft > 0 && call.workingOut()) return Math.min(SCAN_HELD_MS, wordsLeft);
      return scans.callerFreeSince + moment - now;
    }
    if (callsStep(call)) {
      scans.callFreeSince = null;
      return Math.min(SCAN_HELD_MS, untilLatest);
    }
    scans.callFreeSince ??= now;
    const from = Math.max(
      scans.callerFreeSince,
      scans.callFreeSince,
      scans.quietFrom,
      heardBy(call),
    );
    return Math.min(from + moment - now, untilLatest);
  };

  /** A scan was asked for: the next one has waits of its own. */
  const scanAsked = (scans: Scanning): void => {
    const now = clock.now();
    scans.callerFreeSince = now;
    scans.callFreeSince = now;
    scans.noiseUntil = null;
    if (scans.wish === 'afterCaller') scans.wish = 'prompt';
    lookIn(scans, scans.wish === 'none' ? SCAN_AFTER_MS : SCAN_REST_MS);
  };

  /** Gives the signal that is due, and follows its answer. */
  const signal = (scans: Scanning): void => {
    const asked: SoloSignal = scans.allScanned ? 'reviewTotal' : 'scanNext';
    let refusal: SoloSignalRefusal | null;
    try {
      const result = facades.session.soloSignal(asked);
      refusal = result.ok ? null : result.error;
    } catch {
      if (!scans.signalFailed) {
        warn('soloScanFailed', 'the simulated cashier could not be asked to go on');
      }
      scans.signalFailed = true;
      if (running === scans) lookIn(scans, SCAN_AFTER_MS);
      return;
    }
    // What the simulated cashier did may already have ended the scans.
    if (running !== scans) return;
    if (refusal === null) {
      if (asked === 'reviewTotal') stop();
      else scanAsked(scans);
      return;
    }
    if (OVER.has(refusal) || (refusal === 'allScanned' && scans.wish === 'none')) {
      stop();
      return;
    }
    if (refusal === 'allScanned') scans.allScanned = true;
    if (refusal === 'stillScanning') scans.allScanned = false;
    lookIn(scans, refusal === 'allScanned' ? 0 : SCAN_AFTER_MS);
  };

  /** Gives the next signal once nothing holds it back. Never throws. */
  function look(): void {
    const scans = running;
    if (scans === null) return;
    scans.timer = null;
    try {
      if (scans.call.session.ended) {
        stop();
        return;
      }
      const wait = waitOf(scans);
      if (wait > 0) {
        lookIn(scans, wait);
        return;
      }
    } catch {
      if (!scans.readFailed) {
        warn('soloScanUnclear', 'the solo dialog could not tell whether to go on with the scans');
      }
      scans.readFailed = true;
      lookIn(scans, SCAN_AFTER_MS);
      return;
    }
    signal(scans);
  }

  /** Whether speech is paused; not so when that cannot be read. */
  const paused = ({ session }: SoloCall): boolean => {
    try {
      return session.paused();
    } catch {
      return false;
    }
  };

  return Object.freeze({
    begin(call: SoloCall): void {
      stop();
      const now = clock.now();
      running = {
        call,
        timer: null,
        callerFreeSince: now,
        callFreeSince: now,
        quietFrom: now,
        noiseUntil: null,
        allScanned: false,
        wish: 'none',
        readFailed: false,
        signalFailed: false,
      };
      lookIn(running, SCAN_AFTER_MS);
    },

    input(wordsToCome: boolean): void {
      if (running === null || (wordsToCome && paused(running.call))) return;
      const now = clock.now();
      running.quietFrom = now + (wordsToCome ? WORDS_AWAITED_MS : 0);
      running.noiseUntil ??= Math.max(now, heardBy(running.call)) + SCAN_AT_LATEST_MS;
      if (running.wish === 'prompt') running.wish = 'afterCaller';
      // Looked at once the input was handled, when it is known what came of it.
      lookIn(running, 0);
    },

    takenUp(): void {
      if (running !== null) running.noiseUntil = null;
    },

    lineFinished(): void {
      if (running !== null) lookIn(running, 0);
    },

    finishWanted(): void {
      if (running === null) return;
      running.wish = 'prompt';
      running.noiseUntil = null;
      lookIn(running, SCAN_REST_MS);
    },

    notFinished(): void {
      if (running === null) return;
      running.wish = 'none';
      if (running.allScanned) stop();
    },

    stop,
  });
}
