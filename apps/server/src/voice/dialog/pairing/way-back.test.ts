import { describe, expect, it } from 'vitest';

import { SILENCE_MS } from '../../session/call/silence.js';
import { codeReply, laneReply } from '../spoken/index.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import {
  ALL_SIX,
  CODE,
  CODE_PROMPT,
  CODE_STEP,
  QUESTION,
  QUESTION_WITH_KEYS,
  READBACK_STEP,
  REJECT,
  SPOKEN_CODE,
  STAY,
  WAIT_STEP,
  atCodeEntry,
  atReadback,
  welcomeStep,
  type PairingRig,
} from './test-support.js';

/*
 * The staffed path by voice alone (docs/FEATURES.md, F01, and docs/TEST_PLAN.md, T01), in the
 * pairing dialog: the way back out of the code entry, help in the code entry and at the store and
 * lane question, and the line after a silence at that question.
 */

const GOING_BACK = 'Going back.';
const CODE_HELP =
  'Say the six-digit code from the cashier, or say, go back. To hear the keys, say, which keys.';
const SAY_YES_OR_NO = 'Please say yes or no.';
const QUESTION_WITH_HOW = `${QUESTION} ${SAY_YES_OR_NO}`;

/** Whole sentences that lead out of the code entry. */
const WAYS_BACK = [
  'Go back.',
  'Go back',
  'Take me back.',
  'Let me go back.',
  "I don't have a code.",
  'I do not have the code.',
  "No, I haven't got a code.",
  'I have no code.',
  'No, I have no code.',
] as const;

/** Moves time on and gives the lines said meanwhile. */
function after(rig: PairingRig, ms: number): string[] {
  rig.scheduler.advanceBy(ms);
  return rig.heard();
}

/** A time by which the question is over, in whichever of its forms it was just sent. */
const QUESTION_OVER_MS = estimatedSpeakingMs(QUESTION_WITH_KEYS) + 1;

describe('[T01] the way back out of the code entry', () => {
  it.each(WAYS_BACK)(
    '[T01][F01] "%s" leads to the welcome, which says that it goes back: no code is looked up and no attempt is used',
    (words) => {
      const rig = atCodeEntry();
      expect(rig.says(words)).toEqual(welcomeStep(GOING_BACK));
      expect(rig.heard(), 'no line of its own').toEqual([]);
      expect(rig.codes, 'codes looked up').toEqual([]);
      expect(rig.calls(), 'the session facade').not.toContain('enterCode');
      expect(rig.fakes.session.standing()).toEqual({ state: 'unpaired', failedAttempts: 0 });
    },
  );

  it('[T01][F01] the digits held are dropped with their times: the code entry, chosen again, begins afresh', () => {
    const rig = atCodeEntry();
    expect(rig.says('Five zero seven.')).toEqual(STAY);
    expect(rig.says('Go back.')).toEqual(welcomeStep(GOING_BACK));
    expect(rig.scheduler.pendingCount(), 'timers').toBe(0);
    expect(after(rig, 60_000), 'nothing more is said of the digits').toEqual([]);
    expect(rig.begin()).toEqual(CODE_STEP);
    expect(rig.heard()).toEqual([CODE_PROMPT]);
    // The second half alone is no code: nothing of the first try is left.
    expect(rig.says('Three eight one.')).toEqual(STAY);
    expect(rig.codes).toEqual([]);
    expect(rig.says('Sorry.')).toEqual(CODE_STEP);
    rig.heard();
    expect(rig.says(SPOKEN_CODE)).toEqual(READBACK_STEP);
    expect(rig.codes).toEqual([CODE]);
  });

  it('[T01][F01] going back is no failure: after it the code entry offers no typing, and the three attempts are whole', () => {
    const rig = atCodeEntry();
    for (let time = 0; time < 4; time += 1) {
      expect(rig.says('Go back.')).toEqual(welcomeStep(GOING_BACK));
      expect(rig.begin()).toEqual(CODE_STEP);
      expect(rig.heard(), 'the prompt, with no typing offered').toEqual([CODE_PROMPT]);
    }
    expect(rig.says(SPOKEN_CODE)).toEqual(READBACK_STEP);
  });

  it('[T01][F01] a bare "no", "back" or "sorry" between groups of digits takes back the first group, and leaves nothing', () => {
    for (const words of ['No.', 'Back.', 'Sorry.', 'No, sorry.']) {
      expect(codeReply(words), words).not.toEqual({ kind: 'back' });
    }
    for (const words of ['No.', 'Sorry.']) {
      const rig = atCodeEntry();
      rig.says('Four eight two.');
      expect(rig.says(words), words).toEqual(CODE_STEP);
      expect(rig.heard(), words).toEqual([`Let us start again. ${ALL_SIX}`]);
    }
  });

  it('[T01][F01] nothing with a digit in it, no question and no unfinished sentence leads back', () => {
    const not = [
      'Go back two.',
      'Go back to five zero seven.',
      'Five zero seven, go back.',
      'Go back?',
      'Should I go back?',
      'Go back, and',
      'Back.',
      'I have no code?',
      'I have no code, and',
      'I have no code for five zero seven.',
      'Going back to the shop.',
    ];
    for (const words of not) {
      expect(codeReply(words), words).not.toEqual({ kind: 'back' });
      const rig = atCodeEntry();
      const step = rig.says(words);
      expect(step.kind, words).not.toBe('welcome');
    }
  });

  it('[T01][F01] the words lead back only in the code entry: at the store and lane question they are an answer that was not understood', () => {
    expect(laneReply('Go back.')).toBe('unclear');
    const rig = atReadback();
    expect(rig.answers('Go back.')).toEqual(STAY);
    expect(rig.heard()).toEqual([QUESTION]);
    expect(rig.calls()).toEqual([]);
  });
});

describe('[T01] help on the staffed path', () => {
  it.each(['Help.', 'What can I say?', 'I need help.'])(
    '[T01][F01] in the code entry, "%s" gets what can be said there, with no key; the digits held stay, and it is no failure',
    (words) => {
      const rig = atCodeEntry();
      expect(rig.says('Five zero seven.')).toEqual(STAY);
      for (let time = 0; time < 3; time += 1) {
        expect(rig.says(words)).toEqual(STAY);
        expect(rig.heard()).toEqual([CODE_HELP]);
      }
      expect(CODE_HELP).not.toMatch(/\bpress\b|\btype\b|keypad/iu);
      expect(rig.says('Three eight one.')).toEqual(READBACK_STEP);
      expect(rig.codes).toEqual([CODE]);
    },
  );

  it.each(['Help.', 'What can I say?', 'I need help.'])(
    '[T01][F01] at the store and lane question, "%s" gets the question again with how to answer it by voice, and no key',
    (words) => {
      const rig = atReadback();
      expect(laneReply(words)).toBe('help');
      expect(rig.answers(words)).toEqual(STAY);
      expect(rig.heard()).toEqual([QUESTION_WITH_HOW]);
      expect(QUESTION_WITH_HOW).not.toMatch(/\bpress\b/iu);
      expect(rig.calls(), 'nothing is confirmed or rejected').toEqual([]);
      expect(rig.answers('Yes.')).toEqual(WAIT_STEP);
    },
  );

  it('[T01][F01] help at the question is no answer that was not understood: however often it is asked, the keys are not named for it', () => {
    const rig = atReadback();
    for (let time = 0; time < 3; time += 1) {
      expect(rig.answers('Help.')).toEqual(STAY);
      expect(rig.heard()).toEqual([QUESTION_WITH_HOW]);
    }
    // The first answer that is not understood is still a first one.
    expect(rig.answers('Which shop is that?')).toEqual(STAY);
    expect(rig.heard()).toEqual([QUESTION]);
    expect(rig.answers('Which shop is that?')).toEqual(STAY);
    expect(rig.heard()).toEqual([QUESTION_WITH_KEYS]);
  });
});

describe('[T01] silence at the store and lane question', () => {
  it('[T01][F01] once the question is over and the caller has given no sign for the time of a silence, the call says "Please say yes or no.", once', () => {
    const rig = atReadback();
    expect(after(rig, estimatedSpeakingMs(QUESTION) + SILENCE_MS - 1), 'before').toEqual([]);
    expect(after(rig, 1)).toEqual([SAY_YES_OR_NO]);
    expect(after(rig, 10 * SILENCE_MS), 'never again for this question').toEqual([]);
    expect(rig.scheduler.pendingCount(), 'timers').toBe(0);
    expect(rig.timed, 'no step is taken').toEqual([STAY, STAY]);
    expect(rig.calls(), 'nothing is confirmed or rejected').toEqual([]);
  });

  it('[T01][F01] the line asks nothing new and is no failure: a yes after it counts, and the first answer not understood after it gets the question without its keys', () => {
    const yes = atReadback();
    expect(after(yes, QUESTION_OVER_MS + SILENCE_MS)).toEqual([SAY_YES_OR_NO]);
    expect(yes.answers('Yes.')).toEqual(WAIT_STEP);

    const unclear = atReadback();
    expect(after(unclear, QUESTION_OVER_MS + SILENCE_MS)).toEqual([SAY_YES_OR_NO]);
    expect(unclear.answers('Which shop is that?')).toEqual(STAY);
    expect(unclear.heard()).toEqual([QUESTION]);
  });

  it('[T01][F01] it comes once for each time the question was asked', () => {
    const rig = atReadback();
    expect(after(rig, QUESTION_OVER_MS + SILENCE_MS)).toEqual([SAY_YES_OR_NO]);
    expect(rig.answers('Say that again.')).toEqual(STAY);
    expect(rig.heard()).toEqual([QUESTION]);
    expect(after(rig, QUESTION_OVER_MS + SILENCE_MS)).toEqual([SAY_YES_OR_NO]);
    expect(after(rig, 10 * SILENCE_MS)).toEqual([]);
    expect(rig.answers('Help.')).toEqual(STAY);
    expect(rig.heard()).toEqual([QUESTION_WITH_HOW]);
    expect(after(rig, QUESTION_OVER_MS + SILENCE_MS)).toEqual([SAY_YES_OR_NO]);
    expect(after(rig, 10 * SILENCE_MS)).toEqual([]);
  });

  it('[T01][F01] every sign of the caller starts the silence again, and a sign while the question is still said starts nothing', () => {
    const rig = atReadback();
    // During the question: its silence counts from its end.
    rig.dialog.callerActive();
    expect(after(rig, estimatedSpeakingMs(QUESTION))).toEqual([]);
    for (let sign = 0; sign < 5; sign += 1) {
      expect(after(rig, SILENCE_MS - 1), `before sign ${String(sign)}`).toEqual([]);
      rig.dialog.callerActive();
    }
    expect(after(rig, SILENCE_MS - 1)).toEqual([]);
    expect(after(rig, 1)).toEqual([SAY_YES_OR_NO]);
    rig.dialog.callerActive();
    expect(after(rig, 10 * SILENCE_MS), 'a sign after the line brings no second one').toEqual([]);
  });

  it('[T01][F01] the timer does not outlive the question: after a yes, a no, the end of the pairing or the end of the call, nothing is said', () => {
    const leaves: readonly [string, (rig: PairingRig) => void][] = [
      ['a yes', (rig) => rig.answers('Yes.')],
      ['a no', (rig) => rig.answers('No.')],
      ['2', (rig) => rig.dialog.act(REJECT, rig.session)],
      ['the end of the call', (rig) => rig.dialog.stop()],
    ];
    for (const [name, leave] of leaves) {
      // Left while the question is still said, and left during the silence after it.
      for (const before of [0, estimatedSpeakingMs(QUESTION) + 1]) {
        const rig = atReadback();
        expect(after(rig, before), name).toEqual([]);
        leave(rig);
        rig.heard();
        expect(rig.scheduler.pendingCount(), `${name}: timers`).toBe(0);
        expect(after(rig, 10 * SILENCE_MS), name).toEqual([]);
      }
    }
  });
});
