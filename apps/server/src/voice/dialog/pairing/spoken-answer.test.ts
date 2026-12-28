import { describe, expect, it } from 'vitest';

import {
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
  WAITING_FOR_CASHIER,
} from '../../templates/pairing/index.js';
import {
  CODE_STEP,
  CONNECT,
  LANE_ALONE,
  QUESTION,
  QUESTION_WITH_KEYS,
  READBACK,
  READBACK_STEP,
  SPOKEN_CODE,
  STAY,
  WAIT_STEP,
  atCodeEntry,
  atReadback,
  inWait,
  refused,
  welcomeStep,
  type PairingRig,
} from './test-support.js';

/*
 * The spoken answer to the store and lane question (docs/FEATURES.md, F01), in the pairing dialog
 * alone. A yes takes the same step as 1, but only once the question reached the platform; a no
 * takes the same step as 2; anything else asks the question again.
 */

const UNCLEAR = 'Which shop is that?';

/** The short line before a question asked again for a yes that did not count. */
const MISSED = 'I did not catch that.';

/** A rig at the readback whose question still waits in the speech queue. */
function beforeTheQuestion(): PairingRig {
  const rig = atCodeEntry();
  rig.queueHolds = true;
  expect(rig.says(SPOKEN_CODE)).toEqual(READBACK_STEP);
  rig.calls();
  return rig;
}

describe('[T01] yes and no at the store and lane question', () => {
  it('[T01][F01] yes confirms as 1 does, and the call waits for the cashier', () => {
    for (const words of ['Yes.', 'Yes, please.', 'Yes, connect me.']) {
      const rig = atReadback();
      expect(rig.answers(words), words).toEqual(WAIT_STEP);
      expect(rig.calls()).toEqual(['confirmLane']);
      expect(rig.heard()).toEqual([WAITING_FOR_CASHIER]);
      expect(rig.fakes.session.standing().state).toBe('confirmed');
    }
  });

  it('[T01][F01] no rejects as 2 does, and the call goes back to the welcome, not connected', () => {
    for (const words of ['No.', 'No, thank you.']) {
      const rig = atReadback();
      expect(rig.answers(words), words).toEqual(welcomeStep(NOT_CONNECTED));
      expect(rig.calls()).toEqual(['rejectLane']);
      expect(rig.heard()).toEqual([]);
    }
  });

  it('[T01][F01] a yes whose confirmation is refused goes back to the welcome: pairing did not complete', () => {
    const rig = atReadback();
    rig.script.confirmLane = () => refused('notReserved');
    expect(rig.answers('Yes.')).toEqual(welcomeStep(PAIRING_NOT_COMPLETED));
    expect(rig.heard()).toEqual([]);
  });

  it('[T01][F01] in the wait nothing said does anything but have the line about the wait said again', () => {
    const rig = inWait();
    for (const words of ['Yes.', 'No.']) {
      expect(rig.answers(words)).toEqual(STAY);
      expect(rig.heard()).toEqual([]);
    }
    expect(rig.dialog.speech(rig.session)).toEqual(STAY);
    expect(rig.heard()).toEqual([WAITING_FOR_CASHIER]);
    expect(rig.calls()).toEqual([]);
  });
});

describe('[T01] a yes counts only once the question was asked', () => {
  it('[T01][F01] before the platform took the question it connects nothing, and the question is still asked, once', () => {
    const rig = beforeTheQuestion();
    expect(rig.answers('Yes.')).toEqual(STAY);
    expect(rig.answers('Yes.')).toEqual(STAY);
    expect(rig.calls()).toEqual([]);
    // Each yes that did not count is an answer not understood: after two, the keys are named.
    expect(rig.heard()).toEqual([QUESTION_WITH_KEYS]);
    expect(rig.fakes.session.standing().state).toBe('reserved');
    // Asked now: the next yes counts.
    expect(rig.answers('Yes.')).toEqual(WAIT_STEP);
  });

  it('[T01][F01] a question whose send failed was not asked, whatever else was sent since: it is asked again, and the next yes counts', () => {
    const rig = atCodeEntry();
    rig.sendFails = true;
    rig.says(SPOKEN_CODE);
    rig.heard();
    rig.calls();
    rig.sendFails = false;
    rig.dialog.lineSent('That key does nothing here.');
    expect(rig.answers('Yes.')).toEqual(STAY);
    expect(rig.calls()).toEqual([]);
    expect(rig.heard()).toEqual([`${MISSED} ${QUESTION}`]);
    expect(rig.answers('Yes.')).toEqual(WAIT_STEP);
  });

  it('[T01][F01] a question the queue did not take was not asked either', () => {
    const rig = atCodeEntry();
    rig.sayThrows = true;
    rig.says(SPOKEN_CODE);
    rig.sayThrows = false;
    rig.calls();
    expect(rig.answers('Yes.')).toEqual(STAY);
    expect(rig.calls()).toEqual([]);
    expect(rig.heard()).toEqual([`${MISSED} ${QUESTION}`]);
  });

  it('[T01][F01] a question certainly cut off before any of it was heard is asked again', () => {
    const rig = atReadback();
    rig.cutUnheard = true;
    expect(rig.answers('Yes.')).toEqual(STAY);
    expect(rig.calls()).toEqual([]);
    expect(rig.heard()).toEqual([`${MISSED} ${QUESTION}`]);
    rig.cutUnheard = false;
    expect(rig.answers('Yes.')).toEqual(WAIT_STEP);
  });

  it('[T01][F01] a yes that does not count gets a short line before the question, and counts as not understood: from the second in a row the question names 1 and 2', () => {
    const rig = atReadback();
    rig.cutUnheard = true;
    for (const line of [QUESTION, QUESTION_WITH_KEYS, QUESTION_WITH_KEYS]) {
      expect(rig.answers('Yes.')).toEqual(STAY);
      expect(rig.heard()).toEqual([`${MISSED} ${line}`]);
    }
    expect(rig.calls(), 'nothing is confirmed').toEqual([]);
    expect(rig.fakes.session.standing().state).toBe('reserved');

    // It counts with the answers that were not understood, either way round.
    const mixed = atReadback();
    mixed.answers(UNCLEAR);
    expect(mixed.heard()).toEqual([QUESTION]);
    mixed.cutUnheard = true;
    expect(mixed.answers('Yes.')).toEqual(STAY);
    expect(mixed.heard()).toEqual([`${MISSED} ${QUESTION_WITH_KEYS}`]);
    const other = atReadback();
    other.cutUnheard = true;
    other.answers('Yes.');
    other.heard();
    other.cutUnheard = false;
    other.answers(UNCLEAR);
    expect(other.heard()).toEqual([QUESTION_WITH_KEYS]);
  });

  it('[T01][F01] the short line goes with the question only: once the call has confirmed by key, the store and the lane are said alone', () => {
    const rig = atReadback();
    rig.cutUnheard = true;
    rig.queueHolds = true;
    expect(rig.answers('Yes.')).toEqual(STAY);
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    expect(rig.heard()).toEqual([LANE_ALONE, WAITING_FOR_CASHIER]);
  });

  it('[T01][F01] with the question asked again, a yes counts for the question asked last', () => {
    const rig = atReadback();
    rig.answers(UNCLEAR);
    expect(rig.heard()).toEqual([QUESTION]);
    rig.queueHolds = true;
    rig.answers(UNCLEAR);
    expect(rig.answers('Yes.'), 'before it was sent').toEqual(STAY);
    expect(rig.calls()).toEqual([]);
    expect(rig.heard()).toEqual([QUESTION_WITH_KEYS]);
    expect(rig.answers('Yes.')).toEqual(WAIT_STEP);
  });

  it('[T01][F01] an early no counts, and so does an early 1, which still has the store and the lane said', () => {
    expect(beforeTheQuestion().answers('No.')).toEqual(welcomeStep(NOT_CONNECTED));
    const rig = beforeTheQuestion();
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    expect(rig.heard()).toEqual([LANE_ALONE, WAITING_FOR_CASHIER]);
  });
});

describe('[T01] an answer that is not understood', () => {
  it('[T01][F01] the same question the first time, and with its keys from the second time in a row on', () => {
    const rig = atReadback();
    for (const line of [QUESTION, QUESTION_WITH_KEYS, QUESTION_WITH_KEYS]) {
      expect(rig.answers(UNCLEAR)).toEqual(STAY);
      expect(rig.heard()).toEqual([line]);
    }
    expect(rig.calls()).toEqual([]);
    expect(rig.answers('Yes.')).toEqual(WAIT_STEP);
  });

  it('[T01][F01] asking to hear it again, or for the keys, is understood: the question, and the question with its keys; neither counts, and both end the row', () => {
    const rig = atReadback();
    rig.answers(UNCLEAR);
    rig.heard();
    expect(rig.answers('Say that again.')).toEqual(STAY);
    expect(rig.heard()).toEqual([QUESTION]);
    rig.answers(UNCLEAR);
    expect(rig.heard()).toEqual([QUESTION]);
    expect(rig.answers('Which keys can I use?')).toEqual(STAY);
    expect(rig.heard()).toEqual([QUESTION_WITH_KEYS]);
    rig.answers(UNCLEAR);
    expect(rig.heard()).toEqual([QUESTION]);
    expect(rig.calls()).toEqual([]);
  });

  it('[T01][F01] while the question still waits, it is the answer: said once, with its keys when they are due', () => {
    const once = beforeTheQuestion();
    once.answers(UNCLEAR);
    expect(once.heard()).toEqual([QUESTION]);
    const twice = beforeTheQuestion();
    twice.answers(UNCLEAR);
    twice.answers(UNCLEAR);
    expect(twice.heard()).toEqual([QUESTION_WITH_KEYS]);
    const keys = beforeTheQuestion();
    keys.answers('Which keys can I use?');
    expect(keys.heard()).toEqual([QUESTION_WITH_KEYS]);
  });

  it('[T01][F01] the row starts anew at the next question for a code', () => {
    const rig = atReadback();
    rig.answers(UNCLEAR);
    rig.answers('No.');
    expect(rig.begin()).toEqual(CODE_STEP);
    rig.script.enterCode = () => ({ ok: true, value: READBACK });
    expect(rig.says(SPOKEN_CODE)).toEqual(READBACK_STEP);
    rig.heard();
    rig.answers(UNCLEAR);
    expect(rig.heard()).toEqual([QUESTION]);
  });
});
