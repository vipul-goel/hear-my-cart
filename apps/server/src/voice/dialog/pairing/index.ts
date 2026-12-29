import type { TimerHandle } from '@hear-my-cart/domain/kernel';
import { MAX_PAIRING_ATTEMPTS, PAIRING_REFUSALS } from '@hear-my-cart/domain/pairing';

import { SILENCE_MS } from '../../session/call/silence.js';
import { estimatedSpeakingMs } from '../../session/speaking-time.js';
import type { FlowSession, UtteranceId } from '../../session/types.js';
import {
  GOING_BACK,
  HELP_IN_CODE_ENTRY,
  KEYS_IN_CODE_ENTRY,
  NOT_ACCEPTED,
  NOT_CONNECTED,
  NOT_UNDERSTOOD,
  PAIRING_NOT_COMPLETED,
  PAIRING_UNAVAILABLE,
  SAY_YES_OR_NO,
  START_AGAIN,
  TOO_MANY_CODES,
  WAITING_FOR_CASHIER,
  allSixPrompt,
  codePrompt,
  digitsHeard,
  digitsSoFar,
  laneAlone,
  laneReadback,
  tooManyDigits,
  type ReadbackPlace,
} from '../../templates/pairing/index.js';
import { SPOKEN_CODE_LENGTH, type CodeReply, type LaneReply } from '../spoken/index.js';
import type {
  CreatePairingDialog,
  PairingAnnouncement,
  PairingDialog,
  PairingKeyAction,
  PairingStart,
  PairingStep,
} from './types.js';

export type {
  CreatePairingDialog,
  PairingAnnouncement,
  PairingDialog,
  PairingKeyAction,
  PairingStart,
  PairingStep,
} from './types.js';

/*
 * The pairing dialog (docs/FEATURES.md, F01 and section 8 "Pairing codes"; docs/TRD.md, section
 * 6.7): the staffed path of a phone call, from the choice at the welcome to the linked call, as the
 * contract in `types.ts` gives it. Where the dialog stands follows the steps it gives back: off the
 * path (not on it yet, or back at the welcome), the code entry, the store and lane readback, the
 * wait for the cashier, the linked call, or stopped once the call is over.
 *
 * - The staffed path chosen at the welcome (`start`) goes where the call's standing says. A call
 *   already linked, which is so only after both confirmations, goes to the linked call, which the
 *   conversation connects. An unpaired call with attempts left goes to the code entry, with the
 *   prompt for the code, or has the code that the caller said at the welcome entered at once, with
 *   no prompt before it; one that has used its attempts goes back to the welcome with the reason
 *   that pairing is not available on this call, with no code entry and no code looked up
 *   (EC-PAIR-11 in docs/EDGE_CASES.md). A call holding its own reservation goes to the readback, and
 *   one holding its own confirmation to the wait. A solo demo, or a standing that cannot be read,
 *   goes back to the welcome with the same reason as attempts used up.
 * - A full code, typed (`code`) or said, is entered once through the session facade. A match
 *   reserves the code for this call alone: the call goes to the readback, which says the lane and
 *   the store and asks whether to connect. A refused code gets the same words whatever made it
 *   fail, so nothing tells whether a code exists, has expired or is held by another call: the prompt
 *   again while the call has attempts left, and after the last one, back to the welcome. A spoken
 *   code that was refused is also said back, digit by digit. A caller over the limit of codes goes
 *   back to the welcome with the reason that too many codes have been tried; that code used no
 *   attempt. Any other refusal, a facade that throws or an answer of the wrong shape reveals
 *   nothing: the call goes where its standing says, as from the welcome, so a store and lane are
 *   read back only to a call that holds its own reservation.
 * - A partial code that the code entry cleared after its idle time (`cleared`) gets the prompt
 *   again. It is no attempt, and nothing reaches the pairing.
 * - At the readback, 1 (`act`) confirms through the session facade, and the call waits for the
 *   cashier and says so. A refused confirmation, as when the code expired while the readback waited,
 *   which nothing announces, goes back to the welcome with the reason that pairing did not complete.
 *   2 rejects through the session facade, whatever it answers, and goes back to the welcome with the
 *   reason that the call is not connected. A key anywhere else changes nothing. A spoken yes does
 *   what 1 does, and a spoken no what 2 does (see "The spoken answer").
 * - In the wait, the cashier's accept (`pairingLinked`), with the standing read as linked, leads to
 *   the linked call, and the end of the pairing (`pairingNotCompleted`) back to the welcome with the
 *   reason that pairing did not complete. Either announcement anywhere else changes nothing. An
 *   announcement arrives inside a delivery of the bus, so there the dialog only reads the standing:
 *   it takes no pairing step. Speech there (`speech`) gets the line about the wait.
 * - Once the call is over (`stop`), every method changes nothing and says nothing, and so does a step
 *   that was under way as the call ended, as inside a facade step.
 *
 * The spoken code (`spokenCode`). Digits are held until there are six, which are entered at once. An
 * utterance of exactly six digits is the whole code, whatever was held. Whenever the call asks for the
 * whole code, nothing said before counts.
 * - It asks when more than six digits were heard, when the caller takes back what was said, when an
 *   utterance is not certain (a digit may be missing in the middle, or the caller may have begun
 *   again), and when nothing was added for the idle time of the code entry. An utterance without a
 *   digit leaves the digits held.
 * - A caller who begins again without saying so is noticed by a group of two digits or more that
 *   begins with all that is held: the same group once more, or a longer one that goes on from it
 *   (`mayBeginAgain`). It is taken as speech that was not understood. A single digit always adds
 *   up, so that a code with a doubled digit can be said one digit at a time. One who begins again in
 *   any other way is not noticed: the digits add up, and a wrong code made of both can be entered,
 *   which uses an attempt.
 * - Star takes back what was said as words do (`restarted`), since it starts the entry again. With no
 *   digit held it says nothing: what was typed is gone, and the caller who types goes on.
 * - Fewer than six get no answer at once: after `SO_FAR_AFTER_MS` in which the caller does nothing,
 *   the call says once how many it has heard. Anything the caller does starts both times again
 *   (`callerActive`), so that nobody is cut short. A noisy place must not put them off for ever, so
 *   each has a latest time, counted from the last digits said and moved by nothing else, not by an
 *   utterance without a digit either: the call says how many it has heard `SO_FAR_AT_LATEST_MS`
 *   after them at the latest, and drops them and asks for all six `DROP_AT_LATEST_MS` after them at
 *   the latest.
 * - Typed and spoken digits never make one code. A code typed in full, and a partial one cleared
 *   after its idle time, drop what was said. A spoken code that is entered, and every line that asks
 *   for the whole code, empty what was typed too (the step `code`), but for the line to speech that
 *   was not understood: a voice beside the caller must not undo what the caller types. Nor must it
 *   while no spoken digit is held: words that take something back are then answered as speech that
 *   was not understood, and words that ask for the prompt get the prompt, and what was typed stays.
 * - Failures are counted from the start of the code entry: a refused code, speech not understood, a
 *   wrong number of digits, and digits dropped. From the second on, each line that asks for the code
 *   also offers typing (`FAILURES_TO_OFFER_TYPING`). No other line of the code entry names a key,
 *   but the one for a caller who asks for the keys. A caller who asks for help hears what can be
 *   said there, and what was said of the code stays as it was.
 * - "Go back", or that the caller has no code (`back`), leads out of the code entry to the welcome,
 *   which says "Going back." and then its choices. The digits held are dropped, with what was
 *   typed, no code is looked up and no attempt is used. No key does this.
 *
 * The spoken answer (`spokenAnswer`). A yes counts only once the platform has taken the question
 * asked last, and not when the session is certain that the caller's voice cut that question off
 * before any of it was heard (`FlowSpeechQueue.cutUnheard`); a no always counts. After any other
 * answer the question is asked again, unless it is still waiting to be sent, which answers the
 * caller too. A yes that does not count is an answer that was not understood: the question asked
 * again for it begins with a short line that says so. The question names 1 and 2 to a caller who
 * asks for the keys, and from the second time in a row that the answer was not understood. A
 * question whose send failed was not taken, whatever other line of the call is sent after it. To a
 * caller who asks for help the question is asked again and ends with "Please say yes or no."; that
 * is no answer that was not understood.
 *
 * Silence at the question. Once a question has been sent and is over, by the estimate of the time
 * it takes to say or by the report that it finished, and the caller has given no sign for
 * `SILENCE_MS`, the call says "Please say yes or no.", once for each time the question was asked.
 * Every key and every sound of the caller is a sign (`callerActive`), also a key that does nothing.
 * The line asks nothing new and counts as no failure, and a yes after it counts as after the
 * question. Its timer stops when the call leaves the question, and when the call is over.
 *
 * What is said. Every line is a template of `templates/pairing`, queued at once as an answer on the
 * session the method was handed. A line for the code entry or the readback is queued for the place
 * the step leads to: the conversation withdraws it if the call has left that place before it is
 * sent, but for the first readback, so that no call is connected to a store and a lane it was not
 * told: that one stays through the wait and into the linked call, and is withdrawn only on a way
 * back to the welcome. Lines are worded as the speech queue sends them:
 * - the readback with its question while the dialog stands there, and without it once the call has
 *   confirmed. It comes before the line about the wait, so it is said first, and never again for the
 *   1;
 * - a line that asks for the code says how many digits it has heard instead, when some are held as it
 *   is sent, so that what it asks for is always what the call needs.
 * A step back to the welcome queues no line: its words are its reason, which the welcome menu says
 * before the choices. Nothing about a basket is said here. The dialog never reads the query facade,
 * and says the store and the lane only in the readback. The link, and with it any word about the
 * basket, comes only from the cashier's accept after the shopper's 1 or yes.
 *
 * Timers run in the code entry while spoken digits are held, and at the store and lane question for
 * its silence. A step that a timer asks for is taken by the conversation, as every other step is
 * (`PairingStart.byTimer`).
 *
 * No method throws: a facade or a speech queue that throws, and an answer of the wrong shape, are
 * caught, and reveal nothing. The dialog is never given the caller's words, but for the digits of a
 * code. It never calls the model, and logs fixed words only: never a digit, a code, the store or the
 * lane, nor a line of its own for digits that were held, dropped or too many, which would tell of
 * them by being there.
 */

/** Without a sign of the caller for this long, the call says how many digits it has heard. */
export const SO_FAR_AFTER_MS = 3_000;

/** However active the caller is, the call says so at the latest this long after the last digits. */
export const SO_FAR_AT_LATEST_MS = 10_000;

/** However active the caller is, digits held are dropped at the latest this long after the last. */
export const DROP_AT_LATEST_MS = 30_000;

/** From this failure of the code entry on, the call offers typing as well. */
const FAILURES_TO_OFFER_TYPING = 2;

/** From this answer in a row that was not understood on, the store and lane question names its keys. */
const UNCLEAR_TO_NAME_KEYS = 2;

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
const RATE_LIMITED = backToWelcome(TOO_MANY_CODES);
const REJECTED = backToWelcome(NOT_CONNECTED);
const NOT_COMPLETED = backToWelcome(PAIRING_NOT_COMPLETED);
const WENT_BACK = backToWelcome(GOING_BACK);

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

/** A code to enter: how a refusal of it begins, and where it leaves the code entry. */
interface CodeToEnter {
  readonly code: string;
  readonly refusal: string;
  readonly refusedStep: PairingStep;
}

/** A typed code: the code entry has already emptied itself. */
function asTyped(code: string): CodeToEnter {
  return { code, refusal: NOT_ACCEPTED, refusedStep: STAY };
}

/** A spoken code: its digits are said back, and what was typed beside it goes. */
function asSpoken(code: string): CodeToEnter {
  return { code, refusal: `${NOT_ACCEPTED} ${digitsHeard(code)}`, refusedStep: CODE };
}

/** The store and lane question as it was asked last. */
interface AskedQuestion {
  /** Null while it is being queued, and when the queue threw. */
  id: UtteranceId | null;
  withKeys: boolean;
  /** It ends with how to answer by voice, for a caller who asked for help. */
  sayHow: boolean;
  /** Its words as the queue rendered it to send it; null while it waits. */
  words: string | null;
  /** The platform took it. */
  sent: boolean;
  /** The session it was asked on, for the line after a silence. */
  readonly on: FlowSession;
  /**
   * It has been said to its end: the estimate of its speaking time has passed since the platform
   * took it at the question, or it was reported as finished.
   */
  over: boolean;
  /** True once the caller was asked, after a silence, to say yes or no. */
  reminded: boolean;
}

export const createPairingDialog: CreatePairingDialog = (deps) => {
  let phase: Phase = 'off';

  /* The code entry. */

  /** The digits said and not entered yet: fewer than a code has. Caller input: never logged. */
  let held = '';
  /** The session they were said on, for the lines that their timers say. */
  let heldOn: FlowSession | null = null;
  /** True once the caller was told how many digits are held, until more is said. */
  let toldSoFar = false;
  /** The failures since the code entry began. */
  let failures = 0;
  /** The times that anything the caller does starts again. */
  const timers: TimerHandle[] = [];
  /** The latest times, which count from the last digits said and are never put off. */
  const latest: TimerHandle[] = [];
  let byTimer: NonNullable<PairingStart['byTimer']> = (work) => {
    work();
  };

  /* The readback. */

  let place: ReadbackPlace | null = null;
  let asked: AskedQuestion | null = null;
  /** How many times in a row the answer was not understood. */
  let unclear = 0;
  /** The time that the question asked last takes to say, by the estimate. */
  const speaking: TimerHandle[] = [];
  /**
   * The time until the call asks for a yes or a no after a silence at the question. It starts once
   * the question is over, and again with every sign of the caller: a key or a sound, whatever it
   * was.
   */
  const quiet: TimerHandle[] = [];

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
   * Queues a line on the session the method was handed, and gives its id: fixed words, or words
   * worked out as the line is sent. A queue that throws is logged and the step goes on; a call that
   * ended while the step was under way gets no line.
   */
  const say = (session: FlowSession, words: string | (() => string)): UtteranceId | null => {
    if (phase === 'stopped') return null;
    const render = typeof words === 'string' ? (): string => words : words;
    try {
      return session.speech.say({ priority: 'answer', render });
    } catch {
      failed('say');
      return null;
    }
  };

  /**
   * Queues a line that asks for the code: `lead`, when there is one, then the prompt, which offers
   * typing from the second failure on. With digits held as it is sent, it says how many instead.
   */
  const askForCode = (session: FlowSession, lead: string | null, prompt = codePrompt): void => {
    say(session, () => {
      if (held !== '') toldSoFar = true;
      const words =
        held === '' ? prompt(failures >= FAILURES_TO_OFFER_TYPING) : digitsSoFar(held.length);
      return lead === null ? words : `${lead} ${words}`;
    });
  };

  /**
   * Asks the store and lane question, after `lead` when there is one, or says the store and the
   * lane alone once the dialog has left the readback as the line is sent.
   */
  const askToConnect = (
    session: FlowSession,
    at: ReadbackPlace,
    withKeys = false,
    lead: string | null = null,
    sayHow = false,
  ): void => {
    const question: AskedQuestion = {
      id: null,
      withKeys,
      sayHow,
      words: null,
      sent: false,
      on: session,
      over: false,
      reminded: false,
    };
    asked = question;
    // The silence after the question before counts no more: this one has its own.
    cancelAll(speaking);
    cancelAll(quiet);
    question.id = say(session, () => {
      if (phase !== 'readback') question.words = laneAlone(at);
      else {
        const words = laneReadback(at, question.withKeys, question.sayHow);
        question.words = lead === null ? words : `${lead} ${words}`;
      }
      return question.words;
    });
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

  /*
   * The digits held, and their timers. A timer that fails is passed by and not logged: the line
   * would tell that a part of a code was held.
   */

  const cancelAll = (set: TimerHandle[]): void => {
    for (const timer of set.splice(0)) {
      try {
        timer.cancel();
      } catch {
        // Passed by.
      }
    }
  };

  /** Drops the digits held: nothing said before counts any more. */
  const dropHeld = (): void => {
    held = '';
    toldSoFar = false;
    cancelAll(timers);
    cancelAll(latest);
  };

  /** Takes one step after a time, unless its timer, kept in `set`, is stopped before. */
  const after = (set: TimerHandle[], delayMs: number, work: () => PairingStep): void => {
    try {
      const timer = deps.scheduler.schedule(delayMs, () => {
        try {
          byTimer(work);
        } catch {
          // Passed by.
        }
      });
      set.push(timer);
    } catch {
      // Passed by: the digits stay held until the caller says more.
    }
  };

  /**
   * Starts the silence after the question asked last again: once that question is over and the
   * caller has given no sign for `SILENCE_MS`, the call asks for a yes or a no, once for this
   * question. Nothing is timed away from the question, before it is over, or once that line was
   * said for it. A sign while the question is still being said starts nothing: its silence counts
   * from its end.
   */
  const awaitAnswer = (): void => {
    cancelAll(quiet);
    const question = asked;
    if (phase !== 'readback' || question === null) return;
    if (!question.over || question.reminded) return;
    after(quiet, SILENCE_MS, () => {
      if (phase !== 'readback' || asked !== question || question.reminded) return STAY;
      question.reminded = true;
      say(question.on, SAY_YES_OR_NO);
      return STAY;
    });
  };

  /** The question was said to its end, by the estimate or by a report: its silence starts. */
  const questionOver = (question: AskedQuestion): void => {
    if (asked !== question || question.over || phase !== 'readback') return;
    cancelAll(speaking);
    question.over = true;
    awaitAnswer();
  };

  /**
   * Says once how many digits are held. It counts as told from here on, so that the two times that
   * lead here never say it twice.
   */
  const saySoFar = (session: FlowSession): PairingStep => {
    if (!toldSoFar) {
      toldSoFar = true;
      askForCode(session, null);
    }
    return STAY;
  };

  /** Drops the digits held after too long a time, and asks for all six. */
  const dropAfterTime = (session: FlowSession): PairingStep => {
    failures += 1;
    dropHeld();
    askForCode(session, null, allSixPrompt);
    return CODE;
  };

  /**
   * Starts the two times again while digits are held: until the call says how many it has heard,
   * unless it has said so, and until it drops them and asks for all six.
   */
  const waitForMore = (session: FlowSession): void => {
    cancelAll(timers);
    if (held === '') return;
    heldOn = session;
    if (!toldSoFar) after(timers, SO_FAR_AFTER_MS, () => saySoFar(session));
    after(timers, deps.config.timing.codeEntryIdleMs, () => dropAfterTime(session));
  };

  /**
   * Starts the two latest times, from digits just said. Nothing but more digits starts them again,
   * so a caller in a noisy place hears where the call stands, and is asked again, all the same.
   */
  const waitAtLatest = (session: FlowSession): void => {
    cancelAll(latest);
    after(latest, SO_FAR_AT_LATEST_MS, () => saySoFar(session));
    after(latest, DROP_AT_LATEST_MS, () => dropAfterTime(session));
  };

  /* Where a step leads. */

  /**
   * Moves the dialog where a step leads. A call that ended while the step was under way, as inside
   * a facade step, stays stopped: the step moves nothing. No digit is held outside the code entry,
   * and no silence is timed away from the store and lane question.
   */
  const move = (next: Exclude<Phase, 'stopped'>, step: PairingStep): PairingStep => {
    if (phase === 'stopped') return STAY;
    if (next !== 'code') dropHeld();
    if (next !== 'readback') {
      cancelAll(speaking);
      cancelAll(quiet);
    }
    phase = next;
    return step;
  };

  const toWelcome = (step: PairingStep): PairingStep => move('off', step);

  const toCodeEntry = (session: FlowSession, lead: string | null): PairingStep => {
    const step = move('code', CODE);
    askForCode(session, lead);
    return step;
  };

  const toReadback = (session: FlowSession, at: ReadbackPlace): PairingStep => {
    const step = move('readback', READBACK);
    place = at;
    unclear = 0;
    askToConnect(session, at);
    return step;
  };

  const toWait = (session: FlowSession): PairingStep => {
    const step = move('wait', WAIT);
    say(session, WAITING_FOR_CASHIER);
    return step;
  };

  const toLinked = (): PairingStep => move('linked', LINKED);

  /**
   * Where the call's standing leads, as from the welcome. The lane and the store are read back only
   * to a call that holds its own reservation. A call that may enter a code gets the prompt, after
   * `lead` when there is one, or has `said`, the code said at the welcome, entered.
   */
  const byStanding = (session: FlowSession, lead: string | null, said?: string): PairingStep => {
    const standing = readStanding();
    if (standing !== null) {
      switch (standing.state) {
        case 'linked':
          return toLinked();
        case 'unpaired':
          if (standing.failedAttempts >= MAX_PAIRING_ATTEMPTS) break;
          if (said === undefined) return toCodeEntry(session, lead);
          move('code', CODE);
          return enter(session, asSpoken(said));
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
  const notAccepted = (session: FlowSession, entered: CodeToEnter): PairingStep => {
    const standing = readStanding();
    if (
      standing !== null &&
      standing.state === 'unpaired' &&
      standing.failedAttempts < MAX_PAIRING_ATTEMPTS
    ) {
      askForCode(session, entered.refusal);
      return entered.refusedStep;
    }
    log({ event: 'pairingAttemptsUsed' }, 'the call has used its pairing attempts');
    return toWelcome(backToWelcome(`${entered.refusal} ${PAIRING_UNAVAILABLE}`));
  };

  /** Enters a full code, once, through the session facade. */
  function enter(session: FlowSession, entered: CodeToEnter): PairingStep {
    dropHeld();
    const answer = take('enterCode', () => deps.facades.session.enterCode(entered.code));
    if (answer.kind === 'ok') {
      const at = readbackOf(answer.value);
      if (at !== null) {
        log({ event: 'pairingCodeAccepted' }, 'a pairing code was accepted');
        return toReadback(session, at);
      }
      // An answer of the wrong shape: the readback comes from the standing, or not at all.
      failed('readback');
    } else {
      log(
        { event: 'pairingCodeRefused', refusal: refusalForLog(answer) },
        'a pairing code was not accepted',
      );
    }
    failures += 1;
    if (answer.kind === 'refused') {
      switch (answer.refusal) {
        case 'codeNotAccepted':
          return notAccepted(session, entered);
        case 'attemptsExhausted':
          return toWelcome(UNAVAILABLE);
        case 'rateLimited':
          return toWelcome(RATE_LIMITED);
        default:
          break;
      }
    }
    // A typed code gets the prompt alone here; what a spoken one was heard as is always said.
    return byStanding(session, entered.refusedStep === CODE ? entered.refusal : null);
  }

  /** The caller took back what was said before, in words or with star. */
  const takenBack = (session: FlowSession): PairingStep => {
    failures += 1;
    dropHeld();
    askForCode(session, START_AGAIN, allSixPrompt);
    return CODE;
  };

  /**
   * Speech in the code entry that the call did not understand. What was typed stays: the voice may
   * be another one, beside a caller who types.
   */
  const notUnderstood = (session: FlowSession): PairingStep => {
    const prompt = held === '' ? codePrompt : allSixPrompt;
    failures += 1;
    dropHeld();
    askForCode(session, NOT_UNDERSTOOD, prompt);
    return STAY;
  };

  /**
   * Whether a group of digits may be the code begun again: two digits or more that begin with all
   * that is held, so the same group once more, or a longer one that goes on from it. A single digit
   * is never one, so that a code with a doubled digit can be said one digit at a time, and six
   * digits are a code of their own.
   */
  const mayBeginAgain = (digits: string): boolean =>
    held !== '' &&
    digits.length >= 2 &&
    digits.length < SPOKEN_CODE_LENGTH &&
    digits.startsWith(held);

  /** Digits said in the code entry: held until there are six, which are entered at once. */
  const digitsSaid = (session: FlowSession, digits: string): PairingStep => {
    if (mayBeginAgain(digits)) return notUnderstood(session);
    const code = digits.length === SPOKEN_CODE_LENGTH ? digits : held + digits;
    if (code.length < SPOKEN_CODE_LENGTH) {
      held = code;
      toldSoFar = false;
      waitForMore(session);
      waitAtLatest(session);
      return STAY;
    }
    if (code.length === SPOKEN_CODE_LENGTH) return enter(session, asSpoken(code));
    failures += 1;
    dropHeld();
    askForCode(session, tooManyDigits(code.length), allSixPrompt);
    return CODE;
  };

  /** Whether the question asked last was handed to the platform and not cut off unheard. */
  const questionHeard = (session: FlowSession): boolean => {
    if (asked === null || asked.id === null || !asked.sent) return false;
    try {
      return session.speech.cutUnheard?.(asked.id) !== true;
    } catch {
      failed('cutUnheard');
      return false;
    }
  };

  /**
   * Asks the store and lane question again, after `lead` when there is one. One still waiting to be
   * sent is that question, as it is, with its keys or with how to answer by voice (`sayHow`) when
   * this asks for either.
   */
  const askAgain = (
    session: FlowSession,
    withKeys: boolean,
    lead: string | null = null,
    sayHow = false,
  ): PairingStep => {
    if (asked !== null && asked.id !== null && asked.words === null) {
      asked.withKeys ||= withKeys;
      asked.sayHow ||= sayHow;
    } else if (place !== null) {
      askToConnect(session, place, withKeys, lead, sayHow);
    }
    return STAY;
  };

  /** 1 or yes at the readback: the shopper confirms, and the call waits for the cashier. */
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

  /** 2 or no at the readback: nothing is linked, whatever the facade answers. */
  const reject = (): PairingStep => {
    take('rejectLane', () => deps.facades.session.rejectLane());
    log({ event: 'pairingRejected' }, 'the caller rejected the readback');
    return toWelcome(REJECTED);
  };

  const dialog: PairingDialog = {
    start(session: FlowSession, begun: PairingStart = {}): PairingStep {
      if (phase === 'stopped') return STAY;
      if (begun.byTimer !== undefined) byTimer = begun.byTimer;
      failures = 0;
      dropHeld();
      return byStanding(session, null, begun.code);
    },

    code(digits: string, session: FlowSession): PairingStep {
      return phase === 'code' ? enter(session, asTyped(digits)) : STAY;
    },

    cleared(session: FlowSession): PairingStep {
      if (phase !== 'code') return STAY;
      failures += 1;
      dropHeld();
      askForCode(session, null);
      return STAY;
    },

    restarted(session: FlowSession): PairingStep {
      return phase === 'code' && held !== '' ? takenBack(session) : STAY;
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

    spokenCode(reply: CodeReply, session: FlowSession): PairingStep {
      if (phase !== 'code') return STAY;
      switch (reply.kind) {
        case 'digits':
          return digitsSaid(session, reply.digits);
        case 'none':
          if (held === '') return notUnderstood(session);
          // The digits held are what the caller hears of next.
          toldSoFar = false;
          waitForMore(session);
          return STAY;
        case 'unclear':
          return notUnderstood(session);
        case 'correction':
          // With nothing said to take back, the words may be another voice's: what was typed stays.
          return held === '' ? notUnderstood(session) : takenBack(session);
        case 'repeat':
          if (held === '') {
            askForCode(session, null);
            return STAY;
          }
          dropHeld();
          askForCode(session, null);
          return CODE;
        case 'keys':
          say(session, KEYS_IN_CODE_ENTRY);
          return STAY;
        case 'help':
          // What can be said there. What was said of the code stays as it was.
          say(session, HELP_IN_CODE_ENTRY);
          return STAY;
        case 'back':
          // Out of the code entry: the digits held go, nothing is looked up and no attempt is used.
          log({ event: 'pairingCodeEntryLeft' }, 'the caller left the code entry');
          return toWelcome(WENT_BACK);
      }
    },

    spokenAnswer(reply: LaneReply, session: FlowSession): PairingStep {
      if (phase !== 'readback') return STAY;
      switch (reply) {
        case 'no':
          return reject();
        case 'yes':
          if (questionHeard(session)) return connect(session);
          // A yes to a question that the caller may not have heard is an answer that does not
          // count: a short line says so before the question, and it counts as not understood.
          unclear += 1;
          return askAgain(session, unclear >= UNCLEAR_TO_NAME_KEYS, NOT_UNDERSTOOD);
        case 'unclear':
          unclear += 1;
          return askAgain(session, unclear >= UNCLEAR_TO_NAME_KEYS);
        case 'repeat':
        case 'keys':
          unclear = 0;
          return askAgain(session, reply === 'keys');
        case 'help':
          // The question again, with how to answer it by voice. It is no answer that failed.
          return askAgain(session, false, null, true);
      }
    },

    speech(session: FlowSession): PairingStep {
      if (phase === 'wait') say(session, WAITING_FOR_CASHIER);
      return STAY;
    },

    callerActive(): void {
      if (heldOn !== null) waitForMore(heldOn);
      // A sign of the caller at the question: its silence counts from here.
      if (phase === 'readback') awaitAnswer();
    },

    lineSent(words: string): (() => void) | undefined {
      const question = asked;
      if (question === null || question.words !== words) return undefined;
      question.sent = true;
      if (phase !== 'readback' || question.over) return undefined;
      // Over once the time it takes to say has passed, or when it is reported as finished.
      cancelAll(speaking);
      after(speaking, estimatedSpeakingMs(words), () => {
        questionOver(question);
        return STAY;
      });
      return () => {
        questionOver(question);
      };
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
      dropHeld();
      cancelAll(speaking);
      cancelAll(quiet);
      phase = 'stopped';
    },
  };
  return Object.freeze(dialog);
};
