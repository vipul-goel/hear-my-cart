import { MAX_PAIRING_ATTEMPTS, PAIRING_REFUSALS } from '@hear-my-cart/domain/pairing';

import type { FlowSession } from '../../session/types.js';
import {
  CODE_ATTEMPTS_USED,
  CODE_NOT_ACCEPTED,
  CODE_PROMPT,
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
  PAIRING_UNAVAILABLE,
  SPEECH_AT_READBACK,
  SPEECH_IN_CODE_ENTRY,
  TOO_MANY_CODES,
  WAITING_FOR_CASHIER,
  laneReadback,
  laneWithoutKeys,
  type ReadbackPlace,
} from '../../templates/pairing/index.js';
import type {
  CreatePairingDialog,
  PairingAnnouncement,
  PairingDialog,
  PairingKeyAction,
  PairingStep,
} from './types.js';

export type {
  CreatePairingDialog,
  PairingAnnouncement,
  PairingDialog,
  PairingKeyAction,
  PairingStep,
} from './types.js';

/*
 * The pairing dialog (docs/FEATURES.md, F01 and section 8 "Pairing codes"; docs/TRD.md, section
 * 6.7): the staffed path of a phone call, from 2 at the welcome to the linked call, as the contract
 * in `types.ts` gives it. Where the dialog stands follows the steps it gives back: off the path (not
 * on it yet, or back at the welcome), the code entry, the store and lane readback, the wait for the
 * cashier, the linked call, or stopped once the call is over.
 *
 * - 2 at the welcome (`start`) goes where the call's standing says. A call already linked, which is
 *   so only after both confirmations, goes to the linked call, which the conversation connects. An
 *   unpaired call with attempts left goes to the code entry, with the prompt for the code; one that
 *   has used its attempts goes back to the welcome with the reason that pairing is not available on
 *   this call, with no code entry and no code looked up (EC-PAIR-11 in docs/EDGE_CASES.md). A call
 *   holding its own reservation goes to the readback, and one holding its own confirmation to the
 *   wait. A solo demo, or a standing that cannot be read, goes back to the welcome with the same
 *   reason as attempts used up.
 * - A full code (`code`) is entered once through the session facade. A match reserves the code for
 *   this call alone: the lane and the store are read back, and the call goes to the readback. A
 *   refused code gets the same words whatever made it fail, so nothing tells whether a code exists,
 *   has expired or is held by another call: the prompt again while the call has attempts left, and
 *   after the last one, back to the welcome. A caller over the limit of codes goes back to the
 *   welcome with the reason that too many codes have been tried; that code used no attempt. Any
 *   other refusal, a facade that throws or an answer of the wrong shape reveals nothing: the call
 *   goes where its standing says, as on 2 at the welcome, so a store and lane are read back only to
 *   a call that holds its own reservation.
 * - A partial code that the code entry cleared after its idle time (`cleared`) gets the prompt
 *   again. It is no attempt, and nothing reaches the pairing.
 * - At the readback, 1 (`act`) confirms through the session facade, and the call waits for the
 *   cashier and says so. A refused confirmation, as when the code expired while the readback waited,
 *   which nothing announces, goes back to the welcome with the reason that pairing did not complete.
 *   2 rejects through the session facade, whatever it answers, and goes back to the welcome with the
 *   reason that the call is not connected. A key anywhere else changes nothing.
 * - In the wait, the cashier's accept (`pairingLinked`), with the standing read as linked, leads to
 *   the linked call, and the end of the pairing (`pairingNotCompleted`) back to the welcome with the
 *   reason that pairing did not complete. Either announcement anywhere else changes nothing. An
 *   announcement arrives inside a delivery of the bus, so there the dialog only reads the standing:
 *   it takes no pairing step.
 * - Caller speech on the path (`speech`) gets a fixed line for where the dialog stands and never
 *   reaches the model. It changes nothing else: the digits typed so far stay with the code entry.
 * - Once the call is over (`stop`), every method changes nothing and says nothing, and so does a step
 *   that was under way as the call ended, as inside a facade step.
 *
 * What is said. Every line is a template of `templates/pairing`, queued at once as an answer on the
 * session the method was handed. A line that names keys is queued for the place the step leads to,
 * where its keys act: the code entry (the digits and star) or the readback (1 and 2). The
 * conversation withdraws such a line if the call has left that place before it is sent, but for the
 * readback itself, so that no call is connected to a store and a lane it was not told: the readback
 * stays through the wait and into the linked call, and is withdrawn only on a way back to the
 * welcome. It is worded as the speech queue sends it: with its keys while the dialog stands at the
 * readback, and as its first sentence alone once 1 was accepted. It is one line, queued once and
 * before the line about the wait, so it is said first, and never again for the 1. A step back to the
 * welcome queues no line: its words are its reason, which the welcome menu says before the choices.
 * Nothing about a basket is said here. The dialog never reads the query facade, and says the store
 * and the lane only in the readback. The link, and with it any word about the basket, comes only
 * from the cashier's accept after the shopper's 1.
 *
 * No method throws: a facade or a speech queue that throws, and an answer of the wrong shape, are
 * caught, and reveal nothing. The dialog holds no timer, never calls the model, and logs fixed words
 * only: never a digit, a code, the store, the lane or anything the caller said.
 */

/** Where the dialog stands, as the steps it gave back lead. */
type Phase = 'off' | 'code' | 'readback' | 'wait' | 'linked' | 'stopped';

const STAY: PairingStep = Object.freeze({ kind: 'stay' });
const CODE: PairingStep = Object.freeze({ kind: 'code' });
const READBACK: PairingStep = Object.freeze({ kind: 'readback' });
const WAIT: PairingStep = Object.freeze({ kind: 'wait' });
const LINKED: PairingStep = Object.freeze({ kind: 'linked' });

/** A step back to the welcome menu, which says the reason, then the choices. */
function backToWelcome(reason: string): PairingStep {
  return Object.freeze({ kind: 'welcome', reason });
}

const UNAVAILABLE = backToWelcome(PAIRING_UNAVAILABLE);
const ATTEMPTS_USED = backToWelcome(CODE_ATTEMPTS_USED);
const RATE_LIMITED = backToWelcome(TOO_MANY_CODES);
const REJECTED = backToWelcome(NOT_CONNECTED);
const NOT_COMPLETED = backToWelcome(PAIRING_NOT_COMPLETED);

/** The call's standing, as far as the dialog uses it. */
type Standing =
  | { readonly state: 'unpaired'; readonly failedAttempts: number }
  /** `readback` is null when the facade gave none that can be said. */
  | { readonly state: 'reserved'; readonly readback: ReadbackPlace | null }
  | { readonly state: 'confirmed' }
  | { readonly state: 'linked' }
  | { readonly state: 'solo' };

/** What a pairing step of the session facade gave back, read without trusting its shape. */
type Answer =
  | { readonly kind: 'ok'; readonly value: unknown }
  | { readonly kind: 'refused'; readonly refusal: string }
  | { readonly kind: 'unexpected' };

const UNEXPECTED: Answer = Object.freeze({ kind: 'unexpected' });

/** The refusals a pairing step can give, which a log line may name. */
const KNOWN_REFUSALS: ReadonlySet<string> = new Set<string>([
  ...PAIRING_REFUSALS,
  'rateLimited',
  'solo',
]);

/**
 * A property of a value that may not be the object it should be. Undefined for anything but an
 * object, and for a property that cannot be read.
 */
function field(value: unknown, name: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  try {
    return (value as Readonly<Record<string, unknown>>)[name];
  } catch {
    return undefined;
  }
}

/** Words that can be said: a string with something in it besides spaces; null otherwise. */
function wordsOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** The lane and the store to read back, or null when either cannot be said. */
function readbackOf(value: unknown): ReadbackPlace | null {
  const lane = wordsOf(field(value, 'lane'));
  const store = wordsOf(field(value, 'store'));
  return lane === null || store === null ? null : Object.freeze({ lane, store });
}

/** The standing the session facade gave, or null when it is not one. */
function standingOf(value: unknown): Standing | null {
  switch (field(value, 'state')) {
    case 'unpaired': {
      const failedAttempts = field(value, 'failedAttempts');
      return typeof failedAttempts === 'number' &&
        Number.isSafeInteger(failedAttempts) &&
        failedAttempts >= 0
        ? { state: 'unpaired', failedAttempts }
        : null;
    }
    case 'reserved':
      return { state: 'reserved', readback: readbackOf(field(value, 'readback')) };
    case 'confirmed':
      return { state: 'confirmed' };
    case 'linked':
      return { state: 'linked' };
    case 'solo':
      return { state: 'solo' };
    default:
      return null;
  }
}

/** A result of the session facade, read without trusting its shape. */
function answerOf(result: unknown): Answer {
  const ok = field(result, 'ok');
  if (ok === true) return { kind: 'ok', value: field(result, 'value') };
  if (ok !== false) return UNEXPECTED;
  const refusal = field(result, 'error');
  return typeof refusal === 'string' ? { kind: 'refused', refusal } : UNEXPECTED;
}

/** A refusal as a log line names it: one of the known kinds, or `unexpected`. */
function refusalForLog(answer: Answer): string {
  return answer.kind === 'refused' && KNOWN_REFUSALS.has(answer.refusal)
    ? answer.refusal
    : 'unexpected';
}

/** The kind of a key action or an announcement, or null when it has none. */
function kindOf(value: unknown): string | null {
  const kind = field(value, 'kind');
  return typeof kind === 'string' ? kind : null;
}

export const createPairingDialog: CreatePairingDialog = (deps) => {
  let phase: Phase = 'off';

  /* Logging: fixed words and fixed values only. */

  const log = (fields: Readonly<Record<string, string>>, message: string): void => {
    try {
      deps.logger.info(fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  const failed = (step: string): void => {
    try {
      deps.logger.warn(
        { event: 'pairingDialogFailed', step },
        'the pairing dialog failed at a step',
      );
    } catch {
      // A failing log line never stops the call.
    }
  };

  /* Speech and the session facade. */

  /**
   * Queues a line on the session the method was handed: fixed words, or words worked out as the
   * line is sent. A queue that throws is logged and the step goes on; a call that ended while the
   * step was under way gets no line.
   */
  const say = (session: FlowSession, words: string | (() => string)): void => {
    if (phase === 'stopped') return;
    const render = typeof words === 'string' ? (): string => words : words;
    try {
      session.speech.say({ priority: 'answer', render });
    } catch {
      failed('say');
    }
  };

  /** The call's standing now, or null when it cannot be read. */
  const readStanding = (): Standing | null => {
    try {
      return standingOf(deps.facades.session.standing());
    } catch {
      failed('standing');
      return null;
    }
  };

  /** One pairing step through the session facade. One that throws is an unexpected answer. */
  const take = (step: 'enterCode' | 'confirmLane' | 'rejectLane', work: () => unknown): Answer => {
    try {
      return answerOf(work());
    } catch {
      failed(step);
      return UNEXPECTED;
    }
  };

  /* Where a step leads. */

  /**
   * Moves the dialog where a step leads. A call that ended while the step was under way, as inside
   * a facade step, stays stopped: the step moves nothing.
   */
  const move = (next: Exclude<Phase, 'stopped'>, step: PairingStep): PairingStep => {
    if (phase === 'stopped') return STAY;
    phase = next;
    return step;
  };

  const toWelcome = (step: PairingStep): PairingStep => move('off', step);

  const toCodeEntry = (session: FlowSession): PairingStep => {
    const step = move('code', CODE);
    say(session, CODE_PROMPT);
    return step;
  };

  /** The readback names its keys only if the dialog still stands there as the line is sent. */
  const toReadback = (session: FlowSession, place: ReadbackPlace): PairingStep => {
    const step = move('readback', READBACK);
    say(session, () => (phase === 'readback' ? laneReadback(place) : laneWithoutKeys(place)));
    return step;
  };

  const toWait = (session: FlowSession): PairingStep => {
    const step = move('wait', WAIT);
    say(session, WAITING_FOR_CASHIER);
    return step;
  };

  const toLinked = (): PairingStep => move('linked', LINKED);

  /**
   * Where the call's standing leads, as on 2 at the welcome. The lane and the store are read back
   * only to a call that holds its own reservation.
   */
  const byStanding = (session: FlowSession): PairingStep => {
    const standing = readStanding();
    if (standing !== null) {
      switch (standing.state) {
        case 'linked':
          return toLinked();
        case 'unpaired':
          if (standing.failedAttempts < MAX_PAIRING_ATTEMPTS) return toCodeEntry(session);
          break;
        case 'reserved':
          if (standing.readback !== null) return toReadback(session, standing.readback);
          break;
        case 'confirmed':
          return toWait(session);
        case 'solo':
          break;
      }
    }
    log({ event: 'pairingUnavailable' }, 'pairing is not available on this call');
    return toWelcome(UNAVAILABLE);
  };

  /**
   * A code the facade refused as not accepted: the prompt again while the call has attempts left;
   * after the last one, or when the standing cannot be read, back to the welcome.
   */
  const notAccepted = (session: FlowSession): PairingStep => {
    const standing = readStanding();
    if (
      standing !== null &&
      standing.state === 'unpaired' &&
      standing.failedAttempts < MAX_PAIRING_ATTEMPTS
    ) {
      say(session, CODE_NOT_ACCEPTED);
      return STAY;
    }
    log({ event: 'pairingAttemptsUsed' }, 'the call has used its pairing attempts');
    return toWelcome(ATTEMPTS_USED);
  };

  /** 1 at the readback: the shopper confirms, and the call waits for the cashier. */
  const connect = (session: FlowSession): PairingStep => {
    const answer = take('confirmLane', () => deps.facades.session.confirmLane());
    if (answer.kind === 'ok') {
      log({ event: 'pairingConfirmed' }, 'the caller confirmed the readback');
      return toWait(session);
    }
    log(
      { event: 'pairingConfirmRefused', refusal: refusalForLog(answer) },
      'the caller could not confirm the readback',
    );
    return toWelcome(NOT_COMPLETED);
  };

  /** 2 at the readback: nothing is linked, whatever the facade answers. */
  const reject = (): PairingStep => {
    take('rejectLane', () => deps.facades.session.rejectLane());
    log({ event: 'pairingRejected' }, 'the caller rejected the readback');
    return toWelcome(REJECTED);
  };

  const dialog: PairingDialog = {
    start(session: FlowSession): PairingStep {
      if (phase === 'stopped') return STAY;
      return byStanding(session);
    },

    code(digits: string, session: FlowSession): PairingStep {
      if (phase !== 'code') return STAY;
      const answer = take('enterCode', () => deps.facades.session.enterCode(digits));
      if (answer.kind === 'ok') {
        const place = readbackOf(answer.value);
        if (place !== null) {
          log({ event: 'pairingCodeAccepted' }, 'a pairing code was accepted');
          return toReadback(session, place);
        }
        // An answer of the wrong shape: the readback comes from the standing, or not at all.
        failed('readback');
        return byStanding(session);
      }
      log(
        { event: 'pairingCodeRefused', refusal: refusalForLog(answer) },
        'a pairing code was not accepted',
      );
      if (answer.kind === 'refused') {
        switch (answer.refusal) {
          case 'codeNotAccepted':
            return notAccepted(session);
          case 'attemptsExhausted':
            return toWelcome(UNAVAILABLE);
          case 'rateLimited':
            return toWelcome(RATE_LIMITED);
          default:
            break;
        }
      }
      return byStanding(session);
    },

    cleared(session: FlowSession): PairingStep {
      if (phase === 'code') say(session, CODE_PROMPT);
      return STAY;
    },

    act(action: PairingKeyAction, session: FlowSession): PairingStep {
      if (phase !== 'readback') return STAY;
      switch (kindOf(action)) {
        case 'connect':
          return connect(session);
        case 'reject':
          return reject();
        default:
          return STAY;
      }
    },

    speech(session: FlowSession): PairingStep {
      switch (phase) {
        case 'code':
          say(session, SPEECH_IN_CODE_ENTRY);
          break;
        case 'readback':
          say(session, SPEECH_AT_READBACK);
          break;
        case 'wait':
          say(session, WAITING_FOR_CASHIER);
          break;
        default:
          break;
      }
      return STAY;
    },

    heard(announcement: PairingAnnouncement): PairingStep {
      if (phase !== 'wait') return STAY;
      switch (kindOf(announcement)) {
        case 'pairingLinked': {
          const standing = readStanding();
          if (standing === null || standing.state !== 'linked') return STAY;
          log({ event: 'pairingLinked' }, 'the cashier accepted the caller');
          return toLinked();
        }
        case 'pairingNotCompleted':
          log({ event: 'pairingNotCompleted' }, 'the pairing did not complete');
          return toWelcome(NOT_COMPLETED);
        default:
          return STAY;
      }
    },

    stop(): void {
      phase = 'stopped';
    },
  };
  return Object.freeze(dialog);
};
