import { LaneLabelSchema } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { CallStanding, PairingStepRefusal } from '../../../services/facade.js';
import {
  CODE_ATTEMPTS_USED,
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
  PAIRING_UNAVAILABLE,
  TOO_MANY_CODES,
  WAITING_FOR_CASHIER,
  laneReadback,
} from '../../templates/pairing/index.js';
import {
  ACCEPTED,
  CODE,
  CODE_NOT_ACCEPTED,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  CODE_PROMPT_OR_TYPE,
  CODE_STEP,
  CONNECT,
  DONE,
  LANE,
  LANE_ALONE,
  LINKED_STEP,
  NOT_COMPLETED,
  QUESTION,
  READBACK,
  READBACK_STEP,
  REJECT,
  SPOKEN_CODE,
  STAY,
  STORE,
  WAIT_STEP,
  atCodeEntry,
  atReadback,
  backAtWelcome,
  inWait,
  linkedRig,
  pairingRig,
  refused,
  welcomeStep,
  type PairingRig,
} from './test-support.js';

/*
 * The pairing dialog alone (docs/FEATURES.md, F01 and section 8 "Pairing codes"; docs/TRD.md,
 * section 6.7; docs/EDGE_CASES.md, EC-PAIR-04 to EC-PAIR-18 and EC-PAIR-34 to EC-PAIR-36), over a
 * recording session facade that answers as the fake facades of a call that has not paired, with
 * one code that matches, unless a test replaces an answer. Each test checks the exact step given
 * back, the exact lines queued, in order, and the exact calls made into the session facade. The
 * dialog takes a pairing step (`enterCode`, `confirmLane`, `rejectLane`) only for a full code and
 * for 1 or 2 at the readback, or the words that stand for them: never on 2 at the welcome, for a
 * cleared code, for any other speech or for an announcement, where it at most reads the standing.
 * The spoken code and the spoken answer have files of their own (`spoken-code.test.ts`,
 * `spoken-answer.test.ts`).
 */

/** The readback of the fake facades' lane and store. */
const SAID_READBACK = QUESTION;

const UNAVAILABLE = welcomeStep(PAIRING_UNAVAILABLE);

/** The refusals no line or step of their own answers. */
const OTHER_REFUSALS: readonly PairingStepRefusal[] = [
  'callBusy',
  'notReserved',
  'notConfirmed',
  'staleOffer',
  'solo',
  'unknownLane',
];

function unpaired(failedAttempts: number): CallStanding {
  return { state: 'unpaired', failedAttempts };
}

/** Nothing was used but the session facade and the session's speech queue. */
function usedNothingElse(rig: PairingRig): void {
  expect(rig.misuse, 'what the dialog has no use for').toEqual([]);
}

describe("[F01] 2 at the welcome goes where the call's standing says", () => {
  it('[F01] a call already linked to its lane goes to the linked call, with no line of its own and no pairing step', () => {
    const rig = pairingRig({ start: 'linked' });
    expect(rig.dialog.start(rig.session)).toEqual(LINKED_STEP);
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual(['standing']);
    usedNothingElse(rig);
  });

  it('[F01] an unpaired call with attempts left goes to the code entry with the prompt for the code; no pairing step, no timer, and nothing more is said before the first digit', () => {
    for (const failedAttempts of [0, 1, 2]) {
      const rig = pairingRig();
      rig.script.standing = () => unpaired(failedAttempts);
      expect(rig.dialog.start(rig.session)).toEqual(CODE_STEP);
      expect(rig.heard()).toEqual([CODE_PROMPT]);
      expect(rig.calls()).toEqual(['standing']);
      rig.scheduler.advanceBy(10 * 60_000);
      expect(rig.heard(), 'ten minutes later, with no digit').toEqual([]);
      expect(rig.scheduler.pendingCount(), 'timers').toBe(0);
      usedNothingElse(rig);
    }
  });

  it('[F01] an unpaired call that has used its attempts goes back to the welcome: pairing is not available on this call; no code entry, no line of its own, and no code looked up (EC-PAIR-11)', () => {
    for (const failedAttempts of [3, 4]) {
      const rig = pairingRig();
      rig.script.standing = () => unpaired(failedAttempts);
      expect(rig.dialog.start(rig.session)).toEqual(UNAVAILABLE);
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual(['standing']);
      // A full code that reaches the dialog anyway is not looked up.
      expect(rig.dialog.code(CODE, rig.session)).toEqual(STAY);
      expect(rig.calls()).toEqual([]);
      expect(rig.heard()).toEqual([]);
      usedNothingElse(rig);
    }
  });

  it('[F01] a call holding its own reservation hears its lane and store read back; one holding its own confirmation hears that it waits for the cashier', () => {
    const reserved = pairingRig();
    reserved.script.standing = () => ({ state: 'reserved', readback: READBACK });
    expect(reserved.dialog.start(reserved.session)).toEqual(READBACK_STEP);
    expect(reserved.heard()).toEqual([SAID_READBACK]);
    expect(reserved.calls()).toEqual(['standing']);

    const confirmed = pairingRig();
    confirmed.script.standing = () => ({ state: 'confirmed', readback: READBACK });
    expect(confirmed.dialog.start(confirmed.session)).toEqual(WAIT_STEP);
    expect(confirmed.heard()).toEqual([WAITING_FOR_CASHIER]);
    expect(confirmed.calls()).toEqual(['standing']);
    // The dialog waits for the cashier from there.
    confirmed.script.standing = () => ({ state: 'linked', lane: READBACK.lane });
    expect(confirmed.dialog.heard(ACCEPTED, confirmed.session)).toEqual(LINKED_STEP);
    usedNothingElse(reserved);
    usedNothingElse(confirmed);
  });

  it('[F01] a solo demo, or a standing that cannot be read, goes back to the welcome: pairing is not available on this call, and nothing is read back', () => {
    const standings: readonly (() => unknown)[] = [
      () => ({ state: 'solo' }),
      () => {
        throw new Error('The standing cannot be read.');
      },
      () => null,
      () => ({}),
      () => ({ state: 'unpaired', failedAttempts: -1 }),
      () => ({ state: 'unpaired', failedAttempts: 'none' }),
      () => ({ state: 'unpaired', failedAttempts: 0.5 }),
      () => ({ state: 'reserved', readback: null }),
      () => ({ state: 'reserved', readback: { store: STORE, lane: '  ' } }),
      () => ({ state: 'reserved', readback: { store: 7, lane: LANE } }),
      () => ({ state: 'elsewhere' }),
    ];
    for (const standing of standings) {
      const rig = pairingRig();
      rig.script.standing = standing as () => CallStanding;
      expect(rig.dialog.start(rig.session)).toEqual(UNAVAILABLE);
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual(['standing']);
      usedNothingElse(rig);
    }
  });
});

describe('[F01] a full code from the code entry', () => {
  it('[F01] a code that matches is entered once, as typed, and the lane and the store are read back; the call goes to the readback', () => {
    const rig = atCodeEntry();
    expect(rig.dialog.code(CODE, rig.session)).toEqual(READBACK_STEP);
    expect(rig.heard()).toEqual([SAID_READBACK]);
    expect(rig.calls()).toEqual(['enterCode']);
    expect(rig.codes).toEqual([CODE]);
    expect(rig.fakes.session.standing().state).toBe('reserved');
    usedNothingElse(rig);
  });

  it('[F01] a code not accepted while the call has attempts left gets the not-accepted line with the prompt again, and the call stays in the code entry (EC-PAIR-07)', () => {
    const rig = atCodeEntry();
    expect(rig.dialog.code('111111', rig.session)).toEqual(STAY);
    expect(rig.heard()).toEqual([CODE_NOT_ACCEPTED]);
    expect(rig.calls()).toEqual(['enterCode', 'standing']);
    expect(rig.dialog.code('222222', rig.session)).toEqual(STAY);
    expect(rig.heard()).toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
    expect(rig.calls()).toEqual(['enterCode', 'standing']);
    // The code that matches still works on the third attempt.
    expect(rig.dialog.code(CODE, rig.session)).toEqual(READBACK_STEP);
    expect(rig.heard()).toEqual([SAID_READBACK]);
    expect(rig.codes).toEqual(['111111', '222222', CODE]);
    usedNothingElse(rig);
  });

  it('[F01] the third code not accepted goes back to the welcome with the reason, and no line of its own; then 2 at the welcome looks up no fourth code (EC-PAIR-11)', () => {
    const rig = atCodeEntry();
    for (const code of ['111111', '222222']) {
      expect(rig.dialog.code(code, rig.session)).toEqual(STAY);
    }
    rig.heard();
    rig.calls();
    expect(rig.dialog.code('333333', rig.session)).toEqual(welcomeStep(CODE_ATTEMPTS_USED));
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual(['enterCode', 'standing']);

    expect(rig.dialog.start(rig.session)).toEqual(UNAVAILABLE);
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual(['standing']);
    expect(rig.dialog.code(CODE, rig.session)).toEqual(STAY);
    expect(rig.calls()).toEqual([]);
    expect(rig.codes).toEqual(['111111', '222222', '333333']);
    usedNothingElse(rig);
  });

  it('[F01] a code not accepted whose standing then cannot be read, or is no unpaired standing, goes back to the welcome as after the third', () => {
    const standings: readonly (() => unknown)[] = [
      () => {
        throw new Error('The standing cannot be read.');
      },
      () => undefined,
      () => ({ state: 'unpaired' }),
      () => ({ state: 'reserved', readback: READBACK }),
    ];
    for (const standing of standings) {
      const rig = atCodeEntry();
      rig.script.enterCode = () => refused('codeNotAccepted');
      rig.script.standing = standing as () => CallStanding;
      expect(rig.dialog.code('111111', rig.session)).toEqual(welcomeStep(CODE_ATTEMPTS_USED));
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual(['enterCode', 'standing']);
      usedNothingElse(rig);
    }
  });

  it('[F01] a call whose attempts are used up goes back to the welcome: pairing is not available on this call', () => {
    const rig = atCodeEntry();
    rig.script.enterCode = () => refused('attemptsExhausted');
    expect(rig.dialog.code(CODE, rig.session)).toEqual(UNAVAILABLE);
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual(['enterCode']);
    usedNothingElse(rig);
  });

  it('[F01] a caller over the limit of codes goes back to the welcome: too many codes have been tried; the code, even the one that matches, reveals nothing', () => {
    const rig = atCodeEntry();
    rig.script.enterCode = () => refused('rateLimited');
    expect(rig.dialog.code(CODE, rig.session)).toEqual(welcomeStep(TOO_MANY_CODES));
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual(['enterCode']);
    // 2 at the welcome again: the code entry, as the call still has its attempts.
    expect(rig.dialog.start(rig.session)).toEqual(CODE_STEP);
    expect(rig.heard()).toEqual([CODE_PROMPT]);
    usedNothingElse(rig);
  });

  it('[F01] any other refusal reveals nothing: the call goes where its standing says, as on 2 at the welcome, and a lane and store are read back only to a call holding its own reservation', () => {
    const cases: readonly {
      readonly standing: CallStanding;
      readonly step: unknown;
      readonly lines: readonly string[];
    }[] = [
      { standing: unpaired(1), step: CODE_STEP, lines: [CODE_PROMPT] },
      { standing: unpaired(3), step: UNAVAILABLE, lines: [] },
      {
        standing: { state: 'reserved', readback: READBACK },
        step: READBACK_STEP,
        lines: [SAID_READBACK],
      },
      {
        standing: { state: 'confirmed', readback: READBACK },
        step: WAIT_STEP,
        lines: [WAITING_FOR_CASHIER],
      },
      { standing: { state: 'linked', lane: READBACK.lane }, step: LINKED_STEP, lines: [] },
      { standing: { state: 'solo' }, step: UNAVAILABLE, lines: [] },
    ];
    for (const refusal of OTHER_REFUSALS) {
      for (const { standing, step, lines } of cases) {
        const rig = atCodeEntry();
        rig.script.enterCode = () => refused(refusal);
        rig.script.standing = () => standing;
        expect(rig.dialog.code(CODE, rig.session), `${refusal}, ${standing.state}`).toEqual(step);
        expect(rig.heard(), `${refusal}, ${standing.state}`).toEqual(lines);
        expect(rig.calls()).toEqual(['enterCode', 'standing']);
        usedNothingElse(rig);
      }
    }
  });

  it('[F01] the lane and store are read back from the facade’s answer, as it gives them', () => {
    const rig = atCodeEntry();
    rig.script.enterCode = () => ({
      ok: true,
      value: { store: 'Corner Store', lane: LaneLabelSchema.parse('Lane 3K') },
    });
    expect(rig.dialog.code('123456', rig.session)).toEqual(READBACK_STEP);
    expect(rig.heard()).toEqual([laneReadback({ lane: 'Lane 3K', store: 'Corner Store' })]);
  });
});

describe('[F01] a partial code cleared after the code entry’s idle time', () => {
  it('[F01] gets the prompt again, with no pairing step, and the call stays in the code entry; it counts no attempt (EC-PAIR-34)', () => {
    const rig = atCodeEntry();
    expect(rig.dialog.cleared(rig.session)).toEqual(STAY);
    expect(rig.heard()).toEqual([CODE_PROMPT]);
    expect(rig.calls()).toEqual([]);
    expect(rig.fakes.session.standing()).toEqual(unpaired(0));
    // The next full code is entered as usual.
    expect(rig.dialog.code(CODE, rig.session)).toEqual(READBACK_STEP);
    usedNothingElse(rig);
  });

  it('[F01] anywhere but the code entry it says nothing', () => {
    for (const rig of [pairingRig(), atReadback(), inWait(), linkedRig(), backAtWelcome()]) {
      expect(rig.dialog.cleared(rig.session)).toEqual(STAY);
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual([]);
    }
  });
});

describe('[F01] 1 at the readback', () => {
  it('[F01] confirms through the session facade, and the call waits for the cashier and hears so (EC-PAIR-13)', () => {
    const rig = atReadback();
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    expect(rig.heard()).toEqual([WAITING_FOR_CASHIER]);
    expect(rig.calls()).toEqual(['confirmLane']);
    expect(rig.fakes.session.standing().state).toBe('confirmed');
    usedNothingElse(rig);
  });

  it('[F01] a confirmation refused, as when the code expired while the readback waited, goes back to the welcome: pairing did not complete', () => {
    for (const refusal of ['notReserved', 'callBusy', 'staleOffer', 'solo'] as const) {
      const rig = atReadback();
      rig.script.confirmLane = () => refused(refusal);
      expect(rig.dialog.act(CONNECT, rig.session)).toEqual(welcomeStep(PAIRING_NOT_COMPLETED));
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual(['confirmLane']);
      // Back at the welcome, the cashier's accept changes nothing here.
      expect(rig.dialog.heard(ACCEPTED, rig.session)).toEqual(STAY);
      usedNothingElse(rig);
    }
  });
});

describe('[F01] the readback as the speech queue sends it', () => {
  it('[F01] not sent yet as 1 is accepted: the lane and the store are said without the question, then that the call waits; one line each', () => {
    const rig = atCodeEntry();
    rig.queueHolds = true;
    rig.dialog.code(CODE, rig.session);
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    expect(rig.heard()).toEqual([LANE_ALONE, WAITING_FOR_CASHIER]);
    usedNothingElse(rig);
  });

  it('[F01] not sent yet as 1 and the cashier’s accept have come: the lane and the store are still said without the question', () => {
    const rig = atCodeEntry();
    rig.queueHolds = true;
    rig.dialog.code(CODE, rig.session);
    rig.dialog.act(CONNECT, rig.session);
    rig.fakes.pairing.accept();
    expect(rig.dialog.heard(ACCEPTED, rig.session)).toEqual(LINKED_STEP);
    // The conversation withdraws the line about the wait, which holds for the wait alone.
    expect(rig.heard()).toEqual([LANE_ALONE, WAITING_FOR_CASHIER]);
    usedNothingElse(rig);
  });

  it('[F01] sent before 1: said with its question, and not again for the 1', () => {
    const rig = atCodeEntry();
    rig.dialog.code(CODE, rig.session);
    expect(rig.heard()).toEqual([SAID_READBACK]);
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    expect(rig.heard()).toEqual([WAITING_FOR_CASHIER]);
  });

  it('[F01] not sent yet, with speech or a key that does nothing in between: said once, with its question', () => {
    const rig = atCodeEntry();
    rig.queueHolds = true;
    rig.dialog.code(CODE, rig.session);
    expect(rig.answers('Which shop is that?')).toEqual(STAY);
    expect(rig.dialog.heard(ACCEPTED, rig.session)).toEqual(STAY);
    expect(rig.heard()).toEqual([SAID_READBACK]);
  });

  it('[F01] a readback asked for by 2 at the welcome, on a call that still holds its reservation, loses its question the same way', () => {
    const rig = pairingRig();
    rig.queueHolds = true;
    rig.script.standing = () => ({ state: 'reserved', readback: READBACK });
    rig.script.confirmLane = () => DONE;
    expect(rig.dialog.start(rig.session)).toEqual(READBACK_STEP);
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    expect(rig.heard()).toEqual([LANE_ALONE, WAITING_FOR_CASHIER]);
  });

  it('[F01] a queue that threw for the readback: the 1 is taken all the same, and the readback is not queued again', () => {
    const rig = atCodeEntry();
    rig.sayThrows = true;
    expect(rig.dialog.code(CODE, rig.session)).toEqual(READBACK_STEP);
    rig.sayThrows = false;
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    expect(rig.heard()).toEqual([WAITING_FOR_CASHIER]);
  });
});

describe('[F01] 2 at the readback', () => {
  it('[F01] rejects through the session facade and goes back to the welcome: not connected; nothing about the lane’s basket is said (EC-PAIR-12)', () => {
    const rig = atReadback();
    expect(rig.dialog.act(REJECT, rig.session)).toEqual(welcomeStep(NOT_CONNECTED));
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual(['rejectLane']);
    expect(rig.fakes.session.standing().state).toBe('unpaired');
    usedNothingElse(rig);
  });

  it('[F01] goes back to the welcome the same way whatever the facade answers', () => {
    const answers: readonly (() => unknown)[] = [
      () => DONE,
      () => refused('notReserved'),
      () => {
        throw new Error('The facade failed.');
      },
      () => null,
    ];
    for (const answer of answers) {
      const rig = atReadback();
      rig.script.rejectLane = answer as () => typeof DONE;
      expect(rig.dialog.act(REJECT, rig.session)).toEqual(welcomeStep(NOT_CONNECTED));
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual(['rejectLane']);
    }
  });

  it('[F01] 1 and 2 anywhere but the readback change nothing: no line and no pairing step', () => {
    for (const rig of [pairingRig(), atCodeEntry(), inWait(), linkedRig(), backAtWelcome()]) {
      for (const action of [CONNECT, REJECT]) {
        expect(rig.dialog.act(action, rig.session)).toEqual(STAY);
        expect(rig.heard()).toEqual([]);
        expect(rig.calls()).toEqual([]);
      }
    }
  });
});

describe('[F01] the pairing announcements', () => {
  it('[F01] the cashier’s accept while the call waits, with the standing linked, leads to the linked call; the dialog says nothing and takes no pairing step (EC-PAIR-18)', () => {
    const rig = inWait();
    rig.fakes.pairing.accept();
    expect(rig.dialog.heard(ACCEPTED, rig.session)).toEqual(LINKED_STEP);
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual(['standing']);
    usedNothingElse(rig);
  });

  it('[F01] the cashier’s accept while the standing does not read as linked changes nothing', () => {
    const standings: readonly (() => unknown)[] = [
      () => ({ state: 'confirmed', readback: READBACK }),
      () => unpaired(0),
      () => {
        throw new Error('The standing cannot be read.');
      },
      () => null,
    ];
    for (const standing of standings) {
      const rig = inWait();
      rig.script.standing = standing as () => CallStanding;
      expect(rig.dialog.heard(ACCEPTED, rig.session)).toEqual(STAY);
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual(['standing']);
      // Still waiting: the end of the pairing still leads back.
      expect(rig.dialog.heard(NOT_COMPLETED, rig.session)).toEqual(
        welcomeStep(PAIRING_NOT_COMPLETED),
      );
    }
  });

  it('[F01] the end of the pairing while the call waits goes back to the welcome: pairing did not complete; nothing is read and no line is queued (EC-PAIR-14, EC-PAIR-15)', () => {
    const rig = inWait();
    rig.fakes.pairing.notCompleted();
    expect(rig.dialog.heard(NOT_COMPLETED, rig.session)).toEqual(
      welcomeStep(PAIRING_NOT_COMPLETED),
    );
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual([]);
    // Back at the welcome, a late accept changes nothing (EC-PAIR-36).
    expect(rig.dialog.heard(ACCEPTED, rig.session)).toEqual(STAY);
    expect(rig.calls()).toEqual([]);
    usedNothingElse(rig);
  });

  it('[F01] either announcement anywhere but the wait changes nothing, and reads nothing', () => {
    for (const rig of [pairingRig(), atCodeEntry(), atReadback(), linkedRig(), backAtWelcome()]) {
      for (const announcement of [ACCEPTED, NOT_COMPLETED]) {
        expect(rig.dialog.heard(announcement, rig.session)).toEqual(STAY);
        expect(rig.heard()).toEqual([]);
        expect(rig.calls()).toEqual([]);
      }
    }
  });
});

describe('[F01] caller speech on the staffed path', () => {
  it('[F01] speech that is not understood gets a line for where the dialog stands, the call stays where it is, and no facade is used (EC-PAIR-04)', () => {
    const entry = atCodeEntry();
    const readback = atReadback();
    const wait = inWait();
    const places: readonly [PairingRig, () => unknown, string][] = [
      [
        entry,
        () => entry.says('Is this the right checkout?'),
        `I did not catch that. ${CODE_PROMPT}`,
      ],
      [readback, () => readback.answers('Which shop is that?'), SAID_READBACK],
      [wait, () => wait.dialog.speech(wait.session), WAITING_FOR_CASHIER],
    ];
    for (const [rig, speak, line] of places) {
      expect(speak()).toEqual(STAY);
      expect(rig.heard()).toEqual([line]);
      expect(rig.calls()).toEqual([]);
      usedNothingElse(rig);
    }
  });

  it('[F01] speech that is not understood changes nothing else: after it the next full typed code is entered, and 1 at the readback still connects', () => {
    const rig = atCodeEntry();
    rig.says('Is this the right checkout?');
    expect(rig.dialog.code(CODE, rig.session)).toEqual(READBACK_STEP);
    rig.answers('Which shop is that?');
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    expect(rig.heard()).toEqual([
      `I did not catch that. ${CODE_PROMPT}`,
      SAID_READBACK,
      SAID_READBACK,
      WAITING_FOR_CASHIER,
    ]);
  });

  it('[F01] off the path, or in another place of it, nothing said is taken: no line, no step and no facade', () => {
    for (const rig of [pairingRig(), linkedRig(), backAtWelcome()]) {
      expect(rig.dialog.speech(rig.session)).toEqual(STAY);
      expect(rig.says(SPOKEN_CODE)).toEqual(STAY);
      expect(rig.answers('Yes.')).toEqual(STAY);
      expect(rig.answers('No.')).toEqual(STAY);
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual([]);
    }
    for (const rig of [atCodeEntry(), inWait()]) {
      expect(rig.answers('Yes.')).toEqual(STAY);
      expect(rig.answers('No.')).toEqual(STAY);
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual([]);
    }
    for (const rig of [atReadback(), inWait()]) {
      expect(rig.says(SPOKEN_CODE)).toEqual(STAY);
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual([]);
    }
  });
});

describe('[F01] once the call is over', () => {
  it('[F01] every method changes nothing, says nothing and uses no facade, wherever the dialog stood', () => {
    for (const rig of [pairingRig(), atCodeEntry(), atReadback(), inWait(), backAtWelcome()]) {
      rig.dialog.stop();
      expect(rig.dialog.start(rig.session)).toEqual(STAY);
      expect(rig.dialog.code(CODE, rig.session)).toEqual(STAY);
      expect(rig.dialog.cleared(rig.session)).toEqual(STAY);
      expect(rig.dialog.act(CONNECT, rig.session)).toEqual(STAY);
      expect(rig.dialog.act(REJECT, rig.session)).toEqual(STAY);
      expect(rig.dialog.speech(rig.session)).toEqual(STAY);
      expect(rig.says(SPOKEN_CODE)).toEqual(STAY);
      expect(rig.answers('Yes.')).toEqual(STAY);
      expect(rig.answers('No.')).toEqual(STAY);
      rig.dialog.callerActive();
      expect(rig.dialog.heard(ACCEPTED, rig.session)).toEqual(STAY);
      expect(rig.dialog.heard(NOT_COMPLETED, rig.session)).toEqual(STAY);
      rig.dialog.stop();
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual([]);
      usedNothingElse(rig);
    }
  });

  it('[F01] a call that ends while a facade step is under way: that step moves nothing and says nothing, and the dialog stays stopped', () => {
    const starting = pairingRig();
    starting.script.standing = () => {
      starting.dialog.stop();
      return unpaired(0);
    };
    expect(starting.dialog.start(starting.session)).toEqual(STAY);

    const entering = atCodeEntry();
    entering.script.enterCode = (code) => {
      entering.dialog.stop();
      return entering.fakes.session.enterCode(code);
    };
    expect(entering.dialog.code(CODE, entering.session)).toEqual(STAY);

    const notAccepted = atCodeEntry();
    notAccepted.script.enterCode = () => {
      notAccepted.dialog.stop();
      return refused('codeNotAccepted');
    };
    expect(notAccepted.dialog.code('111111', notAccepted.session)).toEqual(STAY);

    const lastAttempt = atCodeEntry();
    lastAttempt.script.enterCode = () => {
      lastAttempt.dialog.stop();
      return refused('attemptsExhausted');
    };
    expect(lastAttempt.dialog.code('111111', lastAttempt.session)).toEqual(STAY);

    const connecting = atReadback();
    connecting.script.confirmLane = () => {
      connecting.dialog.stop();
      return DONE;
    };
    expect(connecting.dialog.act(CONNECT, connecting.session)).toEqual(STAY);

    const rejecting = atReadback();
    rejecting.script.rejectLane = () => {
      rejecting.dialog.stop();
      return DONE;
    };
    expect(rejecting.dialog.act(REJECT, rejecting.session)).toEqual(STAY);

    const waiting = inWait();
    waiting.fakes.pairing.accept();
    waiting.script.standing = () => {
      waiting.dialog.stop();
      return waiting.fakes.session.standing();
    };
    expect(waiting.dialog.heard(ACCEPTED, waiting.session)).toEqual(STAY);

    for (const rig of [
      starting,
      entering,
      notAccepted,
      lastAttempt,
      connecting,
      rejecting,
      waiting,
    ]) {
      expect(rig.heard()).toEqual([]);
      rig.calls();
      expect(rig.dialog.start(rig.session)).toEqual(STAY);
      expect(rig.dialog.speech(rig.session)).toEqual(STAY);
      expect(rig.dialog.heard(NOT_COMPLETED, rig.session)).toEqual(STAY);
      expect(rig.heard()).toEqual([]);
      expect(rig.calls()).toEqual([]);
      usedNothingElse(rig);
    }
  });
});

describe('[F01] nothing about a basket before the link', () => {
  /** Words that would tell the caller something about a basket. */
  const BASKET_WORDS =
    /\b(?:coffees?|instant|filter|rice|bread|tea|packets?|loaf|loaves|bags?|box(?:es)?|rupees?|paise|total|price|quantity|discount|amount|bill)\b|₹/i;

  it('[F01] no line on any path before the link holds an item, a quantity, a price, an amount or a total; the store and the lane are said only in the readback, and digits only as keys', () => {
    const lines: string[] = [];
    const listen = (rig: PairingRig): void => {
      lines.push(...rig.heard());
    };

    // Two codes refused, then the code that matches, speech, 1, and the cashier's accept.
    const linked = atCodeEntry();
    lines.push(CODE_PROMPT);
    linked.dialog.code('111111', linked.session);
    linked.dialog.cleared(linked.session);
    linked.says('Is this the right checkout?');
    linked.dialog.code('222222', linked.session);
    linked.dialog.code(CODE, linked.session);
    linked.answers('Which shop is that?');
    linked.dialog.act(CONNECT, linked.session);
    linked.dialog.speech(linked.session);
    linked.fakes.pairing.accept();
    expect(linked.dialog.heard(ACCEPTED, linked.session)).toEqual(LINKED_STEP);
    listen(linked);

    // 2 at the readback; the end of the pairing in the wait; three codes refused; too many codes.
    const reasons: string[] = [];
    const rejected = atReadback();
    reasons.push(welcomeReason(rejected.dialog.act(REJECT, rejected.session)));
    const ended = inWait();
    ended.fakes.pairing.notCompleted();
    reasons.push(welcomeReason(ended.dialog.heard(NOT_COMPLETED, ended.session)));
    const used = atCodeEntry();
    used.dialog.code('111111', used.session);
    used.dialog.code('222222', used.session);
    reasons.push(welcomeReason(used.dialog.code('333333', used.session)));
    reasons.push(welcomeReason(used.dialog.start(used.session)));
    listen(used);
    const limited = atCodeEntry();
    limited.script.enterCode = () => refused('rateLimited');
    reasons.push(welcomeReason(limited.dialog.code(CODE, limited.session)));

    expect(lines).toEqual([
      CODE_PROMPT,
      CODE_NOT_ACCEPTED,
      CODE_PROMPT_OR_TYPE,
      `I did not catch that. ${CODE_PROMPT_OR_TYPE}`,
      CODE_NOT_ACCEPTED_OR_TYPE,
      SAID_READBACK,
      SAID_READBACK,
      WAITING_FOR_CASHIER,
      WAITING_FOR_CASHIER,
      CODE_NOT_ACCEPTED,
      CODE_NOT_ACCEPTED_OR_TYPE,
    ]);
    expect(reasons).toEqual([
      NOT_CONNECTED,
      PAIRING_NOT_COMPLETED,
      CODE_ATTEMPTS_USED,
      PAIRING_UNAVAILABLE,
      TOO_MANY_CODES,
    ]);
    for (const line of [...lines, ...reasons]) {
      expect(line, line).not.toMatch(BASKET_WORDS);
      expect(line.replace(LANE, ''), line).not.toMatch(/\d/);
      if (line !== SAID_READBACK) {
        expect(line, line).not.toContain(LANE);
        expect(line, line).not.toContain(STORE);
        expect(line, line).not.toMatch(/\blane\b|\bstore\b/i);
      }
    }
  });
});

/** The reason of a step back to the welcome. */
function welcomeReason(step: unknown): string {
  expect(step).toMatchObject({ kind: 'welcome' });
  return (step as { readonly reason: string }).reason;
}
