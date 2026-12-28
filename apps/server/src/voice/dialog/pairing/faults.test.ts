import { describe, expect, it } from 'vitest';

import { KEYPAD_CHARACTER } from '../../../logging/index.js';
import type { CallStanding } from '../../../services/facade.js';
import type { FlowSession } from '../../session/types.js';
import {
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
  PAIRING_UNAVAILABLE,
} from '../../templates/pairing/index.js';
import { codeReply } from '../spoken/index.js';
import type { PairingAnnouncement, PairingKeyAction } from './index.js';
import {
  ACCEPTED,
  CODE,
  CODE_NOT_ACCEPTED,
  CODE_PROMPT,
  CODE_STEP,
  CONNECT,
  LANE,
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
  inWait,
  pairingRig,
  refused,
  welcomeStep,
  type PairingRig,
  type SessionScript,
} from './test-support.js';

/*
 * The pairing dialog when what it relies on fails: a session facade whose methods throw or answer
 * in a shape they should not, a speech queue that throws, a logger, a facade set or a session that
 * throws, and arguments of the wrong shape. No method throws, and none says anything it would not
 * say otherwise: a store and a lane are read back only to a call whose standing holds its own
 * reservation. Then what the dialog logs: fixed words only.
 */

const UNAVAILABLE = welcomeStep(PAIRING_UNAVAILABLE);

const SAID_READBACK = QUESTION;

function fails(): never {
  throw new Error('The facade failed.');
}

/** An object whose every property read throws. */
function throwingObject(): object {
  return new Proxy(
    {},
    {
      get(): never {
        throw new Error('The object cannot be read.');
      },
    },
  );
}

/** A script answer that gives back a value of any shape. */
function answering<K extends keyof SessionScript>(value: unknown): SessionScript[K] {
  return (() => value) as SessionScript[K];
}

/** The steps the dialog logged as failed, oldest first. */
function failedSteps(rig: PairingRig): unknown[] {
  return rig.capture
    .records()
    .filter((record) => record.event === 'pairingDialogFailed')
    .map((record) => record.step);
}

describe('[F01] no method of the pairing dialog throws', () => {
  it('[F01] a session facade whose methods throw: each method gives back a step, nothing is said, and the failed step is logged in fixed words', () => {
    const rig = pairingRig();
    rig.script.standing = fails;
    expect(rig.dialog.start(rig.session)).toEqual(UNAVAILABLE);
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual(['standing']);
    expect(failedSteps(rig)).toEqual(['standing']);

    const entering = atCodeEntry();
    entering.script.enterCode = fails;
    entering.script.standing = fails;
    expect(entering.dialog.code(CODE, entering.session)).toEqual(UNAVAILABLE);
    expect(entering.heard()).toEqual([]);
    expect(entering.calls()).toEqual(['enterCode', 'standing']);
    expect(failedSteps(entering)).toEqual(['enterCode', 'standing']);

    const confirming = atReadback();
    confirming.script.confirmLane = fails;
    expect(confirming.dialog.act(CONNECT, confirming.session)).toEqual(
      welcomeStep(PAIRING_NOT_COMPLETED),
    );
    expect(confirming.heard()).toEqual([]);
    expect(confirming.calls()).toEqual(['confirmLane']);
    expect(failedSteps(confirming)).toEqual(['confirmLane']);

    const rejecting = atReadback();
    rejecting.script.rejectLane = fails;
    expect(rejecting.dialog.act(REJECT, rejecting.session)).toEqual(welcomeStep(NOT_CONNECTED));
    expect(rejecting.heard()).toEqual([]);
    expect(rejecting.calls()).toEqual(['rejectLane']);
    expect(failedSteps(rejecting)).toEqual(['rejectLane']);

    const waiting = inWait();
    waiting.script.standing = fails;
    expect(waiting.dialog.heard(ACCEPTED, waiting.session)).toEqual(STAY);
    expect(waiting.heard()).toEqual([]);
    expect(waiting.calls()).toEqual(['standing']);
    expect(failedSteps(waiting)).toEqual(['standing']);
  });

  it('[F01] a code entered that makes the facade throw goes where the standing says, and a lane and store are read back only to a call holding its own reservation', () => {
    const cases: readonly {
      readonly standing: () => CallStanding;
      readonly step: unknown;
      readonly lines: readonly string[];
    }[] = [
      {
        standing: () => ({ state: 'unpaired', failedAttempts: 2 }),
        step: CODE_STEP,
        lines: [CODE_PROMPT],
      },
      { standing: () => ({ state: 'unpaired', failedAttempts: 3 }), step: UNAVAILABLE, lines: [] },
      {
        standing: () => ({ state: 'reserved', readback: READBACK }),
        step: READBACK_STEP,
        lines: [SAID_READBACK],
      },
      { standing: () => ({ state: 'solo' }), step: UNAVAILABLE, lines: [] },
      { standing: fails, step: UNAVAILABLE, lines: [] },
    ];
    for (const { standing, step, lines } of cases) {
      const rig = atCodeEntry();
      rig.script.enterCode = fails;
      rig.script.standing = standing;
      expect(rig.dialog.code(CODE, rig.session)).toEqual(step);
      expect(rig.heard()).toEqual(lines);
      expect(rig.calls()).toEqual(['enterCode', 'standing']);
    }
  });

  it('[F01] a speech queue that throws: each method gives back the step it would give, nothing is queued, and each failure is logged in fixed words', () => {
    const rig = pairingRig();
    rig.sayThrows = true;
    expect(rig.dialog.start(rig.session)).toEqual(CODE_STEP);
    expect(rig.dialog.code('111111', rig.session)).toEqual(STAY);
    expect(rig.dialog.cleared(rig.session)).toEqual(STAY);
    expect(rig.says('Hello?')).toEqual(STAY);
    expect(rig.dialog.code(CODE, rig.session)).toEqual(READBACK_STEP);
    expect(rig.answers('Hello?')).toEqual(STAY);
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    expect(rig.dialog.speech(rig.session)).toEqual(STAY);
    rig.fakes.pairing.accept();
    expect(rig.dialog.heard(ACCEPTED, rig.session)).toEqual(LINKED_STEP);
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual([
      'standing',
      'enterCode',
      'standing',
      'enterCode',
      'confirmLane',
      'standing',
    ]);
    expect(failedSteps(rig)).toEqual(Array.from({ length: 8 }, () => 'say'));
  });

  it('[F01] a session that cannot be used at all: the step is the one it would be, and nothing is queued', () => {
    const rig = pairingRig();
    const broken = throwingObject() as FlowSession;
    expect(rig.dialog.start(broken)).toEqual(CODE_STEP);
    const nobody = null as unknown as FlowSession;
    expect(rig.dialog.spokenCode(codeReply('Hello?'), nobody)).toEqual(STAY);
    expect(rig.dialog.code(CODE, broken)).toEqual(READBACK_STEP);
    expect(rig.dialog.act(CONNECT, broken)).toEqual(WAIT_STEP);
    expect(rig.heard()).toEqual([]);
    expect(failedSteps(rig)).toEqual(['say', 'say', 'say', 'say']);
  });

  it('[F01] answers of the wrong shape to a code entered reveal nothing: the call goes where its standing says', () => {
    const answers: readonly unknown[] = [
      null,
      undefined,
      {},
      'ok',
      { ok: 'yes', value: READBACK },
      { ok: true },
      { ok: true, value: null },
      { ok: true, value: { store: STORE } },
      { ok: true, value: { store: 7, lane: LANE } },
      { ok: true, value: { store: STORE, lane: '   ' } },
      { ok: true, value: throwingObject() },
      { ok: false },
      { ok: false, error: 42 },
      { ok: false, error: 'somethingNew' },
      throwingObject(),
    ];
    for (const answer of answers) {
      const rig = atCodeEntry();
      rig.script.enterCode = answering<'enterCode'>(answer);
      expect(rig.dialog.code(CODE, rig.session)).toEqual(CODE_STEP);
      expect(rig.heard()).toEqual([CODE_PROMPT]);
      expect(rig.calls()).toEqual(['enterCode', 'standing']);
    }
    // A wrong-shaped answer while the standing holds this call's reservation: read back from it.
    const reserved = atCodeEntry();
    reserved.script.enterCode = answering<'enterCode'>({ ok: true, value: {} });
    reserved.script.standing = () => ({ state: 'reserved', readback: READBACK });
    expect(reserved.dialog.code(CODE, reserved.session)).toEqual(READBACK_STEP);
    expect(reserved.heard()).toEqual([SAID_READBACK]);
  });

  it('[F01] answers of the wrong shape to 1 at the readback lead back to the welcome; to 2, the same as any answer', () => {
    for (const answer of [null, {}, { ok: 'true' }, { ok: false, error: 3 }, throwingObject()]) {
      const confirming = atReadback();
      confirming.script.confirmLane = answering<'confirmLane'>(answer);
      expect(confirming.dialog.act(CONNECT, confirming.session)).toEqual(
        welcomeStep(PAIRING_NOT_COMPLETED),
      );
      expect(confirming.heard()).toEqual([]);

      const rejecting = atReadback();
      rejecting.script.rejectLane = answering<'rejectLane'>(answer);
      expect(rejecting.dialog.act(REJECT, rejecting.session)).toEqual(welcomeStep(NOT_CONNECTED));
      expect(rejecting.heard()).toEqual([]);
    }
  });

  it('[F01] a key action or an announcement of the wrong shape changes nothing and uses no facade', () => {
    const rig = atReadback();
    const actions: readonly unknown[] = [
      null,
      undefined,
      {},
      { kind: 'other' },
      'connect',
      throwingObject(),
    ];
    for (const action of actions) {
      expect(rig.dialog.act(action as PairingKeyAction, rig.session)).toEqual(STAY);
    }
    expect(rig.calls()).toEqual([]);
    expect(rig.heard()).toEqual([]);
    // Still at the readback.
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(WAIT_STEP);
    rig.heard();
    rig.calls();

    const announcements: readonly unknown[] = [
      null,
      {},
      { kind: 'pairingLinkedSoon' },
      throwingObject(),
    ];
    for (const announcement of announcements) {
      expect(rig.dialog.heard(announcement as PairingAnnouncement, rig.session)).toEqual(STAY);
    }
    expect(rig.calls()).toEqual([]);
    expect(rig.heard()).toEqual([]);
    // Still waiting for the cashier.
    expect(rig.dialog.heard(NOT_COMPLETED, rig.session)).toEqual(
      welcomeStep(PAIRING_NOT_COMPLETED),
    );
  });

  it('[F01] a logger that throws stops nothing, and a facade set that throws leads back to the welcome', () => {
    const rig = pairingRig({
      deps: (deps) => ({
        ...deps,
        logger: new Proxy(deps.logger, {
          get(): never {
            throw new Error('The logger failed.');
          },
        }),
      }),
    });
    expect(rig.dialog.start(rig.session)).toEqual(CODE_STEP);
    expect(rig.dialog.code('111111', rig.session)).toEqual(STAY);
    rig.script.confirmLane = fails;
    expect(rig.dialog.code(CODE, rig.session)).toEqual(READBACK_STEP);
    rig.sayThrows = true;
    expect(rig.answers('Hello?')).toEqual(STAY);
    rig.sayThrows = false;
    expect(rig.dialog.act(CONNECT, rig.session)).toEqual(welcomeStep(PAIRING_NOT_COMPLETED));
    expect(rig.heard()).toEqual([CODE_PROMPT, CODE_NOT_ACCEPTED, SAID_READBACK]);
    expect(rig.capture.lines).toEqual([]);

    const unreachable = pairingRig({
      deps: (deps) => ({
        ...deps,
        facades: new Proxy(deps.facades, {
          get(): never {
            throw new Error('The facades failed.');
          },
        }),
      }),
    });
    expect(unreachable.dialog.start(unreachable.session)).toEqual(UNAVAILABLE);
    expect(unreachable.heard()).toEqual([]);
    expect(unreachable.calls()).toEqual([]);
    expect(failedSteps(unreachable)).toEqual(['standing']);
  });
});

/** A digit, or a count of digits, in words. "One" is left out: no line here has a use for it. */
const DIGIT_WORDS = /\b(?:zero|two|three|four|five|six|seven|eight|nine|ten|digits?)\b/i;

describe('[F01] what the pairing dialog logs', () => {
  /** Each log line as its event, then its refusal or failed step when it has one. */
  function logged(rig: PairingRig): string[] {
    return rig.capture.records().map((record) => {
      for (const key of Object.keys(record)) {
        expect(['level', 'time', 'call', 'event', 'refusal', 'step', 'msg']).toContain(key);
      }
      const words: string[] = [];
      for (const value of [record.event, record.refusal, record.step]) {
        if (value === undefined) continue;
        if (typeof value !== 'string') throw new Error('A logged field is not a string.');
        words.push(value);
      }
      return words.join(' ');
    });
  }

  /** What the log lines of a rig must never hold. */
  function holdsNothingOfTheCall(rig: PairingRig): void {
    // The level is a number, so the keypad check leaves the logger's numbers out; a value of the
    // call is looked for in everything but the time, so that a numeric field cannot hold it.
    expect(rig.capture.textWithoutLoggerNumbers()).not.toMatch(KEYPAD_CHARACTER);
    const text = rig.capture.textWithoutTime();
    for (const words of [CODE, LANE, STORE, '111111']) expect(text).not.toContain(words);
    expect(text).not.toMatch(DIGIT_WORDS);
  }

  it('[F01] fixed words only: an event, and for a refusal its kind; never a digit, a code, the store or the lane', () => {
    const linked = pairingRig();
    linked.dialog.start(linked.session);
    linked.dialog.code('111111', linked.session);
    linked.dialog.cleared(linked.session);
    linked.says('Is this the right checkout?');
    linked.dialog.code(CODE, linked.session);
    linked.dialog.act(CONNECT, linked.session);
    linked.fakes.pairing.accept();
    linked.dialog.heard(ACCEPTED, linked.session);
    expect(logged(linked)).toEqual([
      'pairingCodeRefused codeNotAccepted',
      'pairingCodeAccepted',
      'pairingConfirmed',
      'pairingLinked',
    ]);

    const used = atCodeEntry();
    for (const code of ['111111', '222222', '333333']) used.dialog.code(code, used.session);
    used.dialog.start(used.session);
    expect(logged(used)).toEqual([
      'pairingCodeRefused codeNotAccepted',
      'pairingCodeRefused codeNotAccepted',
      'pairingCodeRefused codeNotAccepted',
      'pairingAttemptsUsed',
      'pairingUnavailable',
    ]);

    const limited = atCodeEntry();
    limited.script.enterCode = () => refused('rateLimited');
    limited.dialog.code(CODE, limited.session);
    expect(logged(limited)).toEqual(['pairingCodeRefused rateLimited']);

    const unknown = atCodeEntry();
    unknown.script.enterCode = answering<'enterCode'>({ ok: false, error: `x${CODE}` });
    unknown.dialog.code(CODE, unknown.session);
    expect(logged(unknown)).toEqual(['pairingCodeRefused unexpected']);

    const rejected = atReadback();
    rejected.dialog.act(REJECT, rejected.session);
    expect(logged(rejected)).toEqual(['pairingCodeAccepted', 'pairingRejected']);

    const expired = atReadback();
    expired.script.confirmLane = () => refused('notReserved');
    expired.dialog.act(CONNECT, expired.session);
    expect(logged(expired)).toEqual(['pairingCodeAccepted', 'pairingConfirmRefused notReserved']);

    const ended = inWait();
    ended.fakes.pairing.notCompleted();
    ended.dialog.heard(NOT_COMPLETED, ended.session);
    expect(logged(ended)).toEqual([
      'pairingCodeAccepted',
      'pairingConfirmed',
      'pairingNotCompleted',
    ]);

    for (const rig of [linked, used, limited, unknown, rejected, expired, ended]) {
      holdsNothingOfTheCall(rig);
    }
  });

  it('[T15][F01] a spoken code and a spoken answer leave the same lines as the keys do, and nothing of what was said', () => {
    const linked = pairingRig();
    linked.begin();
    linked.says('One one one, one one one.');
    linked.says(SPOKEN_CODE);
    linked.answers('Yes.');
    linked.fakes.pairing.accept();
    linked.dialog.heard(ACCEPTED, linked.session);
    expect(logged(linked)).toEqual([
      'pairingCodeRefused codeNotAccepted',
      'pairingCodeAccepted',
      'pairingConfirmed',
      'pairingLinked',
    ]);

    const rejected = pairingRig();
    rejected.begin(CODE);
    rejected.answers('No.');
    expect(logged(rejected)).toEqual(['pairingCodeAccepted', 'pairingRejected']);

    for (const rig of [linked, rejected]) holdsNothingOfTheCall(rig);
  });

  it('[T15][F01] digits held, counted, dropped, taken back or too many leave no line at all, and neither does speech that is not understood', () => {
    const rig = atCodeEntry();
    rig.says('Five zero seven.');
    rig.scheduler.advanceBy(60_000);
    rig.says('Five zero seven.');
    rig.says('Sorry.');
    rig.says('Five zero seven.');
    rig.says('Three eight one nine.');
    rig.says('Five zero seven.');
    rig.says('Is this the right checkout?');
    rig.says('Which keys can I use?');
    rig.says('Say that again.');
    expect(rig.heard().length, 'lines said').toBeGreaterThan(5);
    expect(rig.capture.lines).toEqual([]);

    const readback = atReadback();
    const before = readback.capture.lines.length;
    readback.answers('Which shop is that?');
    readback.answers('Say that again.');
    expect(readback.capture.lines.length).toBe(before);
  });

  it('[T15][F01] a scheduler that fails while digits are held stops nothing and leaves no line, which would tell of the digits', () => {
    const rig = pairingRig({
      deps: (deps) => ({
        ...deps,
        scheduler: {
          schedule(): never {
            throw new Error('The scheduler failed.');
          },
        },
      }),
    });
    rig.begin();
    expect(rig.says('Five zero seven.')).toEqual(STAY);
    rig.dialog.callerActive();
    expect(rig.says('Three eight one.')).toEqual(READBACK_STEP);
    expect(rig.codes).toEqual([CODE]);
    expect(logged(rig)).toEqual(['pairingCodeAccepted']);
  });
});
