import type { TimerHandle } from '@hear-my-cart/domain/kernel';

import type { FlowSession, UtteranceId } from '../../session/types.js';
import { welcome, welcomeChoices } from '../../templates/welcome.js';
import type {
  CallMode,
  CreateWelcomeDialog,
  DialogDeps,
  KeyAction,
  WelcomeDialog,
  WelcomeStep,
} from '../types.js';
import { WELCOME_GOODBYE, speechAtWelcome } from './words.js';

export { CHOOSE_WITH_KEYPAD, WELCOME_GOODBYE, speechAtWelcome } from './words.js';

/*
 * The welcome menu (docs/FEATURES.md, F01): the first thing the caller hears, and the choice of a
 * solo demo (1) or a staffed checkout (2). 0 says the choices again.
 *
 * The welcome is the template `welcome()`: it says the call is an automated AI assistant and the
 * store a simulation, asks the caller not to say personal or payment details, and offers the
 * choices. It is ordinary tracked speech, queued like every other line, and worded as it is sent:
 * with the choices while the menu has not been stopped and has not said goodbye and the call is not
 * on the staffed path, and without them while the call is on that path, once a mode has been taken
 * up, or once the call is over (below).
 *
 * With no choice, the choices are said again after `WELCOME_REPEAT_MS` of silence (8 seconds by
 * default), twice; after the second unanswered repeat the call says goodbye and ends.
 *
 * What is measured. The silence runs from the end of the menu's speech to the next line, on the
 * call's scheduler. The menu's speech is every line queued while the menu waits: the welcome, the
 * choices said again, the prompt for caller speech, and the controller's own lines said at the
 * welcome (the prompt for a key with no action, and the line saying that the mode chosen could not
 * be taken up or why the staffed path led back), which the controller hands to the menu to say for
 * this reason (`otherKey`, `offerAgain`). The goodbye follows the second repeat by the same rule.
 *
 * Why it is estimated. The call flow cannot measure when a line has finished playing: its view of
 * the session gives it no playback answer for any line (its view of the playback tracker is the
 * shapes the tracker recorded, nothing more), and a line sent to the platform is not a line heard.
 * So the end of the menu's speech is an estimate. Each line takes `estimatedSpeakingMs` of its text,
 * counted from the moment the line is queued or, when a line queued before it is still estimated to
 * be playing, from the estimated end of that line.
 *
 * The estimate errs long. It allows `ESTIMATED_MS_PER_WORD` for every word, slower than the call's
 * voice is expected to speak, pauses included, and `ESTIMATED_START_MS` more for each line to reach
 * the platform and start. A silence longer than the setting is the safe side; saying the choices
 * again over the welcome, or ending the call before the caller has heard the choices once, is not.
 * On a live call the caller hears more silence than the setting by however much the estimate was
 * long. With the fake scheduler of the tests, time moves by exactly the estimate.
 *
 * Any input at the welcome that does not choose (0, speech, a key with no action) shows that the
 * caller is there: the wait starts again from the estimated end of the line said for it, and so
 * does the count of unanswered repeats. When the prompt for a key with no action is not said this
 * time (it is said at most once in ten seconds), the wait starts again from the estimated end of
 * the line still playing, or from the key when none is. 1 and 2 choose a mode and stop the wait.
 * When the call cannot take up the mode chosen, the controller has the menu say why and say the
 * choices again (`offerAgain`), and the menu waits as before.
 *
 * The staffed path. When the call leaves the welcome for the staffed path before the link (the code
 * entry, the store and lane readback or the wait for the cashier), the controller tells the menu
 * (`staffedPathEntered`), and the menu is not stopped. The wait for a choice ends: no repeat and no
 * goodbye follow while the call is on the path, and the menu says nothing there. Its steps for the
 * welcome's own inputs, which the controller does not take on the path, change nothing there: a
 * key action and a key with no action give back the staffed mode as chosen and say nothing, and
 * speech and a second start say nothing either. Told of the path again while the call is on it,
 * the menu changes nothing more. When the path leads back to the welcome, the controller has the
 * menu say why and say the choices again (`offerAgain`), and the menu waits for a choice as before,
 * with its repeats and its goodbye; when it leads to the linked call, or the call ends, the
 * controller stops the menu (`stop`). Before the welcome was started, after the goodbye, or once
 * the menu was stopped, entering the path changes nothing.
 *
 * Lines that name the welcome's keys. The choices and the line for speech say what 0, 1 and 2 do
 * at the welcome. Each is queued, and sent by the speech queue a moment later; a mode taken up in
 * between (a key pressed before the line was sent) would leave it naming keys that no longer act
 * so. So when the controller stops the menu (`stop`), as the call takes up a mode, and when the
 * call enters the staffed path (`staffedPathEntered`), each of those lines still waiting is
 * withdrawn, on the session it was queued on, unless the call is over; one that cannot be
 * withdrawn is logged, and may still be said. A withdrawn line is never said. The menu withdraws
 * no other line. The welcome itself carries the call's disclosure and is always said, worded as it
 * is sent (`sayWelcome`): with its last two sentences, the choices, while the menu has not been
 * stopped and has not said goodbye and the call is not on the staffed path, and otherwise with its
 * first three sentences alone, word for word. A copy that the speech queue sends again after a
 * platform error is worded the same way, as it is sent. A 1 or a 2 whose mode could not be taken
 * up leaves the menu waiting, and the welcome whole. The reason a mode could not be taken up or
 * the staffed path led back, and the goodbye, are said as they were queued, and the controller's
 * prompt for a key with no action, which the menu says for it, is the controller's to withdraw
 * (`controller/conversation.ts`, "Lines that name keys"). A line is counted in the estimate as it
 * is queued, the welcome with its choices; a withdrawn one counts too. That is harmless: once
 * stopped the menu waits for nothing, and after the staffed path leads back to the welcome a line
 * still counted can only make the wait longer, which is the safe side.
 *
 * The menu asks the session to end the call as soon as the goodbye is queued, and does nothing to
 * delay it: when the goodbye plays relative to the end of the call is the session's to decide.
 *
 * Speech at the welcome gets a fixed prompt and never reaches the language model. Nothing here
 * calls the facades or the model. No method throws. Log lines carry fixed words only.
 */

/**
 * Milliseconds allowed for each word when the time a line takes to say is estimated: about 133
 * words a minute, pauses at commas and full stops included. The call's voice is expected to speak
 * faster than that, so the estimate errs long.
 */
export const ESTIMATED_MS_PER_WORD = 450;

/** Milliseconds added to the estimate of every line: the time for it to reach the platform and start. */
export const ESTIMATED_START_MS = 1_000;

/** A word: a run of characters between spaces with at least one letter or digit in it. */
const WORD = /[\p{L}\p{N}]/u;

/**
 * The estimated time it takes to say a line, in milliseconds, from its text alone:
 * `ESTIMATED_MS_PER_WORD` for every word, plus `ESTIMATED_START_MS`. A text with no word takes no
 * time. A pure function: the same text always gives the same estimate.
 */
export function estimatedSpeakingMs(text: string): number {
  if (typeof text !== 'string') return 0;
  const words = text.split(/\s+/u).filter((part) => WORD.test(part)).length;
  return words === 0 ? 0 : ESTIMATED_START_MS + words * ESTIMATED_MS_PER_WORD;
}

/** How many times the choices are said again with no answer before the call says goodbye. */
export const UNANSWERED_REPEATS = 2;

/** The welcome's key actions: 1 and 2 choose a mode, 0 says the choices again. */
export type WelcomeAction = Extract<KeyAction, { readonly kind: 'chooseMode' | 'repeatChoices' }>;

/** The welcome menu as the conversation drives it: the welcome dialog, and three more steps. */
export interface WelcomeMenu extends WelcomeDialog {
  /**
   * A key with no action at the welcome. `prompt` is the controller's fixed prompt for such a key,
   * or null when the controller does not say it this time. The menu says the prompt, so that the
   * time it takes to say counts. The caller is there: the wait for a choice starts again from the
   * estimated end of the prompt, or of the line still playing, and so does the count of unanswered
   * repeats. Returns where the welcome stands: after the goodbye nothing is said.
   */
  otherKey(prompt: string | null, session: FlowSession): WelcomeStep;
  /**
   * The mode chosen could not be taken up, or the staffed path led back to the welcome. The menu
   * says `reason`, then the choices again, and waits as before, from the estimated end of the
   * choices. Returns where the welcome stands: after the goodbye, or once the menu was stopped,
   * nothing is said.
   */
  offerAgain(reason: string, session: FlowSession): WelcomeStep;
  /**
   * The staffed path was entered: the call left the welcome for the code entry, the store and lane
   * readback or the wait for the cashier, and the menu is not stopped, so that it can still offer
   * the choices again if the path leads back. The choices and the lines for speech still waiting
   * are withdrawn, a welcome still waiting is said without its choices, and no repeat and no
   * goodbye follow while the call is on the path. `offerAgain` then says its reason and the choices,
   * and the menu waits for a choice as before. After the goodbye, or once the menu was stopped,
   * this changes nothing.
   */
  staffedPathEntered(): void;
}

/**
 * - `idle`: not started yet;
 * - `waiting`: waiting for a choice, with the silence timer running;
 * - `chosen`: a mode was chosen; the controller either goes on with it or offers the choices again;
 * - `staffed`: the call is on the staffed path before the link (`staffedPathEntered`): no timer
 *   runs and the menu says nothing until the controller offers the choices again or stops it;
 * - `ended`: no choice came, the goodbye was said and the call is ending;
 * - `stopped`: the controller stopped the menu: the mode was taken up, or the call is over.
 */
type Phase = 'idle' | 'waiting' | 'chosen' | 'staffed' | 'ended' | 'stopped';

const WAITING: WelcomeStep = Object.freeze({ kind: 'waiting' });
const ENDED: WelcomeStep = Object.freeze({ kind: 'ended' });

/** What kind of key action a value is, read without trusting its shape. */
function kindOf(action: unknown): string | null {
  if (typeof action !== 'object' || action === null) return null;
  const { kind } = action as { readonly kind?: unknown };
  return typeof kind === 'string' ? kind : null;
}

/** The mode a `chooseMode` names, or null when it names neither. */
function modeOf(action: unknown): CallMode | null {
  if (typeof action !== 'object' || action === null) return null;
  const { mode } = action as { readonly mode?: unknown };
  return mode === 'solo' || mode === 'staffed' ? mode : null;
}

/** The welcome menu of one call. */
export function createWelcomeMenu(deps: DialogDeps): WelcomeMenu {
  const { clock, scheduler, logger } = deps;
  const silenceMs = deps.config.timing.welcomeRepeatMs;

  let phase: Phase = 'idle';
  let chosen: CallMode | null = null;
  /** How many times the choices have been said again with no input since. */
  let unanswered = 0;
  let timer: TimerHandle | null = null;
  /** When the lines queued so far are estimated to have been said; null before the first. */
  let speakingUntil: number | null = null;
  /**
   * The choices and the lines for speech queued since the last withdrawal, each with the session
   * it was queued on: the lines withdrawn, if still waiting, when the menu is stopped or the call
   * enters the staffed path.
   */
  let keyLines: { readonly session: FlowSession; readonly id: UtteranceId }[] = [];

  const log = (event: string, message: string): void => {
    try {
      logger.info({ event }, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  const failed = (step: string): void => {
    try {
      logger.warn({ event: 'welcomeFailed', step }, 'the welcome menu failed at a step');
    } catch {
      // A failing log line never stops the call.
    }
  };

  /** From now, or from the estimated end of the line still playing. */
  const quietFrom = (now: number): number =>
    speakingUntil === null ? now : Math.max(now, speakingUntil);

  /**
   * Queues a line, and counts the time it takes to say after the lines queued before it. A line
   * that names the welcome's keys (`namesKeys`: the choices, the line for speech) is kept, to be
   * withdrawn when the menu is stopped. `render` gives the words as the line is sent: `words`
   * unless it is given; the estimate counts `words`.
   */
  const say = (
    session: FlowSession,
    words: string,
    namesKeys = false,
    render: () => string = () => words,
  ): void => {
    let id: unknown;
    try {
      id = session.speech.say({ priority: 'answer', render });
    } catch {
      // A line that was not queued is not heard: it adds no speaking time.
      failed('say');
      return;
    }
    if (namesKeys && typeof id === 'string') {
      keyLines.push({ session, id: id as UtteranceId });
    }
    try {
      speakingUntil = quietFrom(clock.now()) + estimatedSpeakingMs(words);
    } catch {
      failed('estimate');
    }
  };

  /**
   * Withdraws the choices and the lines for speech that are still waiting, unless the call is over.
   * One that cannot be withdrawn is logged, and may still be said.
   */
  const withdrawKeyLines = (): void => {
    const lines = keyLines;
    keyLines = [];
    for (const { session, id } of lines) {
      try {
        if (!session.ended) session.speech.cancel(id);
      } catch {
        failed('cancel');
      }
    }
  };

  const cancelTimer = (): void => {
    const running = timer;
    timer = null;
    try {
      running?.cancel();
    } catch {
      failed('timer');
    }
  };

  const stepNow = (): WelcomeStep => {
    switch (phase) {
      case 'chosen':
      case 'staffed':
      case 'stopped':
        return chosen === null ? ENDED : Object.freeze({ kind: 'chosen', mode: chosen });
      case 'ended':
        return ENDED;
      default:
        return WAITING;
    }
  };

  /** The silence ran out with no input: the choices again, or after two repeats, the goodbye. */
  function silence(session: FlowSession): void {
    if (phase !== 'waiting' || session.ended) return;
    if (unanswered < UNANSWERED_REPEATS) {
      unanswered += 1;
      say(session, welcomeChoices(), true);
      log('welcomeRepeated', 'the welcome choices were queued again');
      arm(session);
      return;
    }
    phase = 'ended';
    say(session, WELCOME_GOODBYE);
    log('welcomeUnanswered', 'no choice was made at the welcome');
    try {
      session.end();
    } catch {
      failed('end');
    }
  }

  /** Starts the wait again: the silence, from the estimated end of the menu's speech. */
  function arm(session: FlowSession): void {
    cancelTimer();
    try {
      const now = clock.now();
      timer = scheduler.schedule(quietFrom(now) - now + silenceMs, () => {
        timer = null;
        try {
          silence(session);
        } catch {
          failed('silence');
        }
      });
    } catch {
      failed('timer');
    }
  }

  /**
   * Whether the welcome's choices hold now: not while the call is on the staffed path, nor once the
   * menu has said goodbye or been stopped.
   */
  const choicesHold = (): boolean =>
    phase !== 'staffed' && phase !== 'ended' && phase !== 'stopped';

  /**
   * Queues the welcome, worded as it is sent: with the choices while they hold (`choicesHold`), and
   * otherwise its first three sentences alone. The estimate counts the whole welcome.
   */
  const sayWelcome = (session: FlowSession): void => {
    say(session, welcome(), false, () => welcome(choicesHold()));
  };

  /**
   * Waits for a choice again: the wait starts over, and so does the count of repeats. A mode chosen
   * before and not taken up no longer counts.
   */
  const listen = (session: FlowSession): void => {
    phase = 'waiting';
    chosen = null;
    unanswered = 0;
    arm(session);
  };

  const menu: WelcomeMenu = {
    start(session: FlowSession): void {
      if (phase !== 'idle') return;
      sayWelcome(session);
      listen(session);
    },

    act(action: WelcomeAction, session: FlowSession): WelcomeStep {
      if (phase === 'staffed' || phase === 'ended' || phase === 'stopped') return stepNow();
      switch (kindOf(action)) {
        case 'repeatChoices':
          say(session, welcomeChoices(), true);
          listen(session);
          return WAITING;
        case 'chooseMode': {
          const mode = modeOf(action);
          if (mode === null) return stepNow();
          cancelTimer();
          phase = 'chosen';
          chosen = mode;
          log('welcomeChosen', 'a mode was chosen at the welcome');
          return Object.freeze({ kind: 'chosen', mode });
        }
        default:
          return stepNow();
      }
    },

    speech(session: FlowSession): void {
      if (phase !== 'waiting') return;
      say(session, speechAtWelcome(), true);
      listen(session);
    },

    otherKey(prompt: string | null, session: FlowSession): WelcomeStep {
      if (phase !== 'waiting') return stepNow();
      if (typeof prompt === 'string') say(session, prompt);
      listen(session);
      return WAITING;
    },

    offerAgain(reason: string, session: FlowSession): WelcomeStep {
      if (phase !== 'waiting' && phase !== 'chosen' && phase !== 'staffed') return stepNow();
      if (typeof reason === 'string') say(session, reason);
      say(session, welcomeChoices(), true);
      listen(session);
      return WAITING;
    },

    staffedPathEntered(): void {
      if (phase !== 'waiting' && phase !== 'chosen' && phase !== 'staffed') return;
      cancelTimer();
      // Set before the lines are withdrawn: a welcome sent from here on is worded without its
      // choices.
      phase = 'staffed';
      chosen = 'staffed';
      withdrawKeyLines();
    },

    stop(): void {
      cancelTimer();
      if (phase !== 'ended') phase = 'stopped';
      withdrawKeyLines();
    },
  };
  return Object.freeze(menu);
}

/** The welcome dialog of the contract: the welcome menu. */
export const createWelcomeDialog: CreateWelcomeDialog = createWelcomeMenu;
