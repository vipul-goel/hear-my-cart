import { describe, expect, it } from 'vitest';

import type { CallStanding } from '../../../services/facade.js';
import { PAIRING_UNAVAILABLE, TOO_MANY_CODES } from '../../templates/pairing/index.js';
import { SO_FAR_AFTER_MS } from './index.js';
import {
  ALL_SIX,
  ALL_SIX_OR_TYPE,
  CODE,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  CODE_PROMPT_OR_TYPE,
  CODE_STEP,
  LINKED_STEP,
  QUESTION,
  READBACK,
  READBACK_STEP,
  REJECT,
  SPOKEN_CODE,
  STAY,
  WAIT_STEP,
  atCodeEntry,
  pairingRig,
  refused,
  welcomeStep,
  type PairingRig,
} from './test-support.js';

/*
 * The code said instead of typed (docs/FEATURES.md, F01 and section 8 "Pairing codes"), in the
 * pairing dialog alone: at once, in groups, with the welcome, with too many digits, taken back, not
 * understood, and beside typed digits. Each test checks the step, the lines, and what reached the
 * session facade, where nothing but a full code of six digits may arrive.
 */

/** Two codes that do not match, as a caller says them, and how the call says them back. */
const WRONG = 'Four eight two, one five six.';
const WRONG_DIGITS = '482156';
const WRONG_BACK = 'That code was not accepted. I heard four, eight, two, one, five, six.';
const OTHER = 'Nine nine zero, two two four.';
const OTHER_DIGITS = '990224';
const OTHER_BACK = 'That code was not accepted. I heard nine, nine, zero, two, two, four.';

const MISSED = 'I did not catch that.';
const NOT_A_CODE = 'Is this the right checkout?';

/** The idle time of the code entry, typed or spoken. */
const IDLE_MS = 10_000;

function unpaired(failedAttempts: number): CallStanding {
  return { state: 'unpaired', failedAttempts };
}

/** Moves time on and gives the lines said meanwhile. */
function after(rig: PairingRig, ms: number): string[] {
  rig.scheduler.advanceBy(ms);
  return rig.heard();
}

describe('[T01] a spoken code is entered once, when it has six digits', () => {
  it('[T01][F01] six digits at once: entered at once, and the store and the lane are read back', () => {
    const rig = atCodeEntry();
    expect(rig.says(SPOKEN_CODE)).toEqual(READBACK_STEP);
    expect(rig.codes).toEqual([CODE]);
    expect(rig.calls()).toEqual(['enterCode']);
    expect(rig.heard()).toEqual([QUESTION]);
    expect(rig.scheduler.pendingCount(), 'timers').toBe(0);
    expect(rig.misuse).toEqual([]);
  });

  it('[T01][F01] in groups, the digits add up: nothing is entered and nothing said until the sixth', () => {
    for (const groups of [
      ['Five zero seven.', 'Three eight one.'],
      ['Five zero.', 'Seven three.', 'Eight one.'],
      ['Five.', 'Zero.', 'Seven.', 'Three.', 'Eight.', 'One.'],
      ['Five zero seven three eight.', 'One.'],
    ]) {
      const rig = atCodeEntry();
      for (const group of groups.slice(0, -1)) {
        expect(rig.says(group), group).toEqual(STAY);
        expect(rig.heard(), group).toEqual([]);
        expect(rig.calls(), group).toEqual([]);
      }
      expect(rig.says(groups.at(-1) ?? '')).toEqual(READBACK_STEP);
      expect(rig.codes).toEqual([CODE]);
      expect(rig.heard()).toEqual([QUESTION]);
    }
  });

  it('[T01][F01] an utterance of exactly six digits is the whole code, whatever was held before it', () => {
    const rig = atCodeEntry();
    rig.says('Four eight two.');
    expect(rig.says(SPOKEN_CODE)).toEqual(READBACK_STEP);
    expect(rig.codes).toEqual([CODE]);
  });

  it('[T01][F01] more than six together: nothing is entered, all are dropped, and the call says how many it heard and asks for all six', () => {
    const rig = atCodeEntry();
    rig.says('Four eight two.');
    expect(rig.says('One five six seven.')).toEqual(CODE_STEP);
    expect(rig.heard()).toEqual([`I heard seven digits. ${ALL_SIX}`]);
    expect(rig.calls()).toEqual([]);
    // Nothing of them is left: three more digits are three, not a code.
    expect(rig.says('Five zero seven.')).toEqual(STAY);
    expect(rig.calls()).toEqual([]);
    expect(after(rig, SO_FAR_AFTER_MS)).toEqual(['I heard three digits so far.']);

    const atOnce = atCodeEntry();
    expect(atOnce.says('Four eight two one five six seven.')).toEqual(CODE_STEP);
    expect(atOnce.heard()).toEqual([`I heard seven digits. ${ALL_SIX}`]);
    expect(atOnce.calls()).toEqual([]);
  });

  it('[T01][F01] only full codes reach the session facade: no other speech in the code entry uses it at all, and none is an attempt', () => {
    const rig = atCodeEntry();
    for (const words of [
      'Four eight.',
      NOT_A_CODE,
      'Sorry.',
      'Four eight two one five six seven.',
      'Say that again.',
      'Which keys can I use?',
      'Um.',
    ]) {
      rig.says(words);
    }
    after(rig, 60_000);
    expect(rig.calls()).toEqual([]);
    expect(rig.codes).toEqual([]);
    expect(rig.fakes.session.standing()).toEqual(unpaired(0));
  });
});

describe('[T01] fewer than six digits are held', () => {
  it('[T01][F01] after three seconds without a sign of the caller the call says once how many it has heard, and asks for nothing', () => {
    const rig = atCodeEntry();
    rig.says('Five zero seven.');
    expect(after(rig, SO_FAR_AFTER_MS - 1)).toEqual([]);
    expect(after(rig, 1)).toEqual(['I heard three digits so far.']);
    expect(rig.timed).toEqual([STAY]);
    expect(after(rig, IDLE_MS - SO_FAR_AFTER_MS - 1), 'said once').toEqual([]);
    // They still count.
    expect(rig.says('Three eight one.')).toEqual(READBACK_STEP);
    expect(rig.codes).toEqual([CODE]);
  });

  it('[T01][F01] ten seconds after the last digits they are dropped, and the call asks for all six; the code entry begins afresh', () => {
    expect(SO_FAR_AFTER_MS).toBe(3_000);
    const rig = atCodeEntry();
    rig.says('Five zero seven.');
    after(rig, IDLE_MS - 1);
    expect(after(rig, 1)).toEqual([ALL_SIX]);
    expect(rig.timed).toEqual([STAY, CODE_STEP]);
    expect(rig.scheduler.pendingCount(), 'timers').toBe(0);
    expect(rig.says('Three eight one.')).toEqual(STAY);
    expect(rig.calls()).toEqual([]);
  });

  it('[T01][F01] anything the caller does starts both times again, and more digits have the count said again', () => {
    const rig = atCodeEntry();
    rig.says('Five zero.');
    for (let step = 0; step < 10; step += 1) {
      expect(after(rig, SO_FAR_AFTER_MS - 1)).toEqual([]);
      rig.dialog.callerActive();
    }
    expect(after(rig, SO_FAR_AFTER_MS)).toEqual(['I heard two digits so far.']);
    // Told once: only the drop is put off from here.
    after(rig, IDLE_MS - SO_FAR_AFTER_MS - 1);
    rig.dialog.callerActive();
    expect(after(rig, IDLE_MS - 1)).toEqual([]);
    rig.says('Seven.');
    expect(after(rig, SO_FAR_AFTER_MS)).toEqual(['I heard three digits so far.']);
    expect(after(rig, IDLE_MS - SO_FAR_AFTER_MS)).toEqual([ALL_SIX]);
  });

  it('[T01][F01] speech without a digit leaves them held and gets no line of its own; the count follows', () => {
    const rig = atCodeEntry();
    rig.says('Five zero seven.');
    after(rig, SO_FAR_AFTER_MS);
    expect(rig.says('Um.')).toEqual(STAY);
    expect(rig.heard()).toEqual([]);
    expect(after(rig, SO_FAR_AFTER_MS)).toEqual(['I heard three digits so far.']);
    expect(rig.says('Three eight one.')).toEqual(READBACK_STEP);
    expect(rig.codes).toEqual([CODE]);
  });

  it('[T01][F01] every way out of the code entry, and the end of the call, stops the times: nothing more is said', () => {
    const ways: readonly [string, (rig: PairingRig) => void][] = [
      ['a typed code', (rig) => rig.dialog.code(CODE, rig.session)],
      ['a spoken code', (rig) => rig.says(SPOKEN_CODE)],
      [
        'too many codes',
        (rig) => {
          rig.script.enterCode = () => refused('rateLimited');
          rig.says(SPOKEN_CODE);
        },
      ],
      [
        'the end of the call',
        (rig) => {
          rig.dialog.stop();
        },
      ],
    ];
    for (const [name, leave] of ways) {
      const rig = atCodeEntry();
      rig.says('Four eight two.');
      expect(rig.scheduler.pendingCount(), name).toBe(2);
      leave(rig);
      rig.heard();
      expect(rig.scheduler.pendingCount(), name).toBe(0);
      rig.dialog.callerActive();
      expect(after(rig, 60_000), name).toEqual([]);
      expect(rig.timed, name).toEqual([]);
    }
  });
});

describe('[T01] digits taken back, and speech that is not understood', () => {
  it('[T01][F01] a correction between groups drops what was held, and the call asks for the whole code again', () => {
    for (const words of [
      'No.',
      'Sorry.',
      'No, wait.',
      "That isn't right.",
      'Actually, start over.',
    ]) {
      const rig = atCodeEntry();
      rig.says('Four eight two.');
      expect(rig.says(words), words).toEqual(CODE_STEP);
      expect(rig.heard(), words).toEqual([`Let us start again. ${ALL_SIX}`]);
      expect(rig.scheduler.pendingCount(), words).toBe(0);
      expect(rig.says('Five zero seven.')).toEqual(STAY);
      expect(rig.says('Three eight one.')).toEqual(READBACK_STEP);
      expect(rig.codes, words).toEqual([CODE]);
    }
  });

  it('[T01][F01] star drops what was held, with the line of a correction, and counts as a failure as one does', () => {
    const rig = atCodeEntry();
    rig.says('Two three one.');
    expect(rig.dialog.restarted(rig.session)).toEqual(CODE_STEP);
    expect(rig.heard()).toEqual([`Let us start again. ${ALL_SIX}`]);
    expect(rig.scheduler.pendingCount(), 'timers').toBe(0);
    expect(rig.says('Two zero one.')).toEqual(STAY);
    expect(rig.calls(), 'the two halves are no code').toEqual([]);
    expect(after(rig, SO_FAR_AFTER_MS)).toEqual(['I heard three digits so far.']);
    expect(rig.dialog.restarted(rig.session)).toEqual(CODE_STEP);
    expect(rig.heard()).toEqual([`Let us start again. ${ALL_SIX_OR_TYPE}`]);
    expect(rig.says(SPOKEN_CODE)).toEqual(READBACK_STEP);
    expect(rig.codes).toEqual([CODE]);
  });

  it('[T01][F01] star with nothing held says nothing, is no failure and uses no facade; nor does it anywhere else on the path', () => {
    const rig = atCodeEntry();
    for (let time = 0; time < 3; time += 1) {
      expect(rig.dialog.restarted(rig.session)).toEqual(STAY);
    }
    expect(rig.heard()).toEqual([]);
    expect(rig.calls()).toEqual([]);
    rig.says(NOT_A_CODE);
    expect(rig.heard(), 'the first failure').toEqual([`${MISSED} ${CODE_PROMPT}`]);

    rig.says('Two three one.');
    rig.says(SPOKEN_CODE);
    rig.heard();
    expect(rig.dialog.restarted(rig.session), 'at the readback').toEqual(STAY);
    rig.dialog.stop();
    expect(rig.dialog.restarted(rig.session), 'once the call is over').toEqual(STAY);
    expect(rig.heard()).toEqual([]);
  });

  it('[T01][F01] speech that is not certain drops what was held, since a digit may be missing in the middle', () => {
    const rig = atCodeEntry();
    rig.says('Four eight two.');
    expect(rig.says('Four apples and eight.')).toEqual(STAY);
    expect(rig.heard()).toEqual([`${MISSED} ${ALL_SIX}`]);
    expect(rig.says('Five zero seven.')).toEqual(STAY);
    expect(rig.calls()).toEqual([]);
  });

  it('[T01][F01] a longer group that begins with the two or more digits held may be the code begun again: nothing is entered, all is dropped, and the call asks for all six', () => {
    for (const groups of [
      // Together six digits, fewer than six, and more than six.
      ['Four eight.', 'Four eight two one.'],
      ['Four eight.', 'Four eight two.'],
      ['Four eight two.', 'Four eight two one.'],
      ['Four eight two one.', 'Four eight two one five.'],
      // The digits held came one by one.
      ['Four.', 'Eight.', 'Four eight two one.'],
    ]) {
      const name = groups.join(' ');
      const rig = atCodeEntry();
      for (const group of groups.slice(0, -1)) rig.says(group);
      expect(rig.heard(), name).toEqual([]);
      expect(rig.says(groups.at(-1) ?? ''), name).toEqual(STAY);
      expect(rig.heard(), name).toEqual([`${MISSED} ${ALL_SIX}`]);
      expect(rig.scheduler.pendingCount(), name).toBe(0);
      expect(rig.calls(), name).toEqual([]);
      expect(rig.fakes.session.standing(), name).toEqual(unpaired(0));
      // Nothing of it is left, and it was a failure: the next one offers typing.
      expect(rig.says('Five zero.'), name).toEqual(STAY);
      expect(rig.says('Five zero seven.'), name).toEqual(STAY);
      expect(rig.heard(), name).toEqual([`${MISSED} ${ALL_SIX_OR_TYPE}`]);
      expect(rig.says(SPOKEN_CODE), name).toEqual(READBACK_STEP);
      expect(rig.codes, name).toEqual([CODE]);
    }
  });

  it('[T01][F01] equal groups, one digit held, and a longer group that begins otherwise add up', () => {
    for (const [groups, code] of [
      [['Four eight.', 'Four eight.', 'Two one.'], '484821'],
      [['Four eight two.', 'Four eight two.'], '482482'],
      [['Four.', 'Four eight two one five.'], '448215'],
      [['Four eight.', 'Four two one five.'], '484215'],
      [['Four eight two one.', 'Four eight.'], '482148'],
    ] as const) {
      const rig = atCodeEntry();
      for (const group of groups) {
        expect(rig.codes, group).toEqual([]);
        rig.says(group);
      }
      expect(rig.codes).toEqual([code]);
    }
  });

  it('[T01][F01] six digits at once that begin with the digits held are still the whole code', () => {
    for (const part of ['Five zero.', 'Five zero seven.', 'Five zero seven three eight.']) {
      const rig = atCodeEntry();
      rig.says(part);
      expect(rig.says(SPOKEN_CODE), part).toEqual(READBACK_STEP);
      expect(rig.codes, part).toEqual([CODE]);
      expect(rig.heard(), part).toEqual([QUESTION]);
    }
  });

  it('[T01][F01] with nothing held, speech without a code gets the prompt again', () => {
    const rig = atCodeEntry();
    expect(rig.says(NOT_A_CODE)).toEqual(STAY);
    expect(rig.heard()).toEqual([`${MISSED} ${CODE_PROMPT}`]);
  });

  it('[T01][F01] whenever the call asks for the whole code, nothing said before counts', () => {
    const asks: readonly [string, (rig: PairingRig) => unknown][] = [
      ['taken back', (rig) => rig.says('Sorry.')],
      ['star', (rig) => rig.dialog.restarted(rig.session)],
      ['not certain', (rig) => rig.says('Four apples and eight.')],
      ['too many', (rig) => rig.says('One five six seven.')],
      ['begun again', (rig) => rig.says('Four eight two one five.')],
      ['asked again', (rig) => rig.says('Say that again.')],
      ['a typed code', (rig) => rig.dialog.code(WRONG_DIGITS, rig.session)],
      ['a typed part cleared', (rig) => rig.dialog.cleared(rig.session)],
      [
        'the idle time',
        (rig) => {
          rig.scheduler.advanceBy(IDLE_MS);
        },
      ],
    ];
    for (const [name, ask] of asks) {
      const rig = atCodeEntry();
      rig.says('Four eight two.');
      ask(rig);
      const line = rig.heard().at(-1);
      expect(line, name).toMatch(/Please say (?:the six-digit code|all six digits)/);
      const before = rig.codes.length;
      rig.says('Five zero seven.');
      expect(rig.codes.length, name).toBe(before);
      rig.says('Three eight one.');
      expect(rig.codes.at(-1), name).toBe(CODE);
    }
  });

  it('[T01][F01] a line that asks for the code, still waiting while digits come, says how many were heard instead', () => {
    const rig = atCodeEntry();
    rig.queueHolds = true;
    rig.says(NOT_A_CODE);
    rig.says('Five zero seven.');
    expect(rig.heard()).toEqual([`${MISSED} I heard three digits so far.`]);
    rig.queueHolds = false;
    expect(after(rig, SO_FAR_AFTER_MS), 'and not twice').toEqual([]);
    expect(rig.says('Three eight one.')).toEqual(READBACK_STEP);
  });

  it('[T01][F01] the count, still waiting while the digits are taken back, asks for the code instead', () => {
    const rig = atCodeEntry();
    rig.says('Five zero seven.');
    rig.queueHolds = true;
    rig.scheduler.advanceBy(SO_FAR_AFTER_MS);
    rig.says('Sorry.');
    expect(rig.heard()).toEqual([CODE_PROMPT, `Let us start again. ${ALL_SIX}`]);
  });
});

describe('[T01] a spoken code that is refused', () => {
  it('[T01][F01] the digits are said back, then the prompt; the call has not left the code entry, and what was typed is emptied', () => {
    const rig = atCodeEntry();
    expect(rig.says(WRONG)).toEqual(CODE_STEP);
    expect(rig.heard()).toEqual([`${WRONG_BACK} ${CODE_PROMPT}`]);
    expect(rig.codes).toEqual([WRONG_DIGITS]);
    expect(rig.calls()).toEqual(['enterCode', 'standing']);
    // From the second failure on the call offers typing too.
    expect(rig.says(OTHER)).toEqual(CODE_STEP);
    expect(rig.heard()).toEqual([`${OTHER_BACK} ${CODE_PROMPT_OR_TYPE}`]);
  });

  it('[T01][F01] the third refusal says the digits too, then why, on the way back to the welcome', () => {
    const rig = atCodeEntry();
    rig.says(WRONG);
    rig.says(WRONG);
    rig.heard();
    expect(rig.says(OTHER)).toEqual(welcomeStep(`${OTHER_BACK} ${PAIRING_UNAVAILABLE}`));
    expect(rig.heard()).toEqual([]);
    expect(rig.codes).toEqual([WRONG_DIGITS, WRONG_DIGITS, OTHER_DIGITS]);
  });

  it('[T01][F01] a refusal that names no code leads where a typed one does, and says the digits where the code is asked for again', () => {
    const limited = atCodeEntry();
    limited.script.enterCode = () => refused('rateLimited');
    expect(limited.says(WRONG)).toEqual(welcomeStep(TOO_MANY_CODES));
    const used = atCodeEntry();
    used.script.enterCode = () => refused('attemptsExhausted');
    expect(used.says(WRONG)).toEqual(welcomeStep(PAIRING_UNAVAILABLE));

    const busy = atCodeEntry();
    busy.script.enterCode = () => refused('callBusy');
    expect(busy.says(WRONG)).toEqual(CODE_STEP);
    expect(busy.heard()).toEqual([`${WRONG_BACK} ${CODE_PROMPT}`]);
    const failing = atCodeEntry();
    failing.script.enterCode = () => {
      throw new Error('The facade failed.');
    };
    expect(failing.says(WRONG)).toEqual(CODE_STEP);
    expect(failing.heard()).toEqual([`${WRONG_BACK} ${CODE_PROMPT}`]);
  });

  it('[T01][F01] a typed code that is refused gets no digits said back', () => {
    const rig = atCodeEntry();
    rig.says(NOT_A_CODE);
    rig.heard();
    expect(rig.dialog.code(WRONG_DIGITS, rig.session)).toEqual(STAY);
    expect(rig.heard()).toEqual([CODE_NOT_ACCEPTED_OR_TYPE]);
  });
});

describe('[T01] typing is offered from the second failure on', () => {
  it('[T01][F01] whatever the failures were: a refused code, speech not understood, a wrong number of digits, digits dropped', () => {
    const fail: readonly [string, (rig: PairingRig) => void][] = [
      ['refused, spoken', (rig) => rig.says(WRONG)],
      ['refused, typed', (rig) => rig.dialog.code(WRONG_DIGITS, rig.session)],
      ['not understood', (rig) => rig.says(NOT_A_CODE)],
      ['too many', (rig) => rig.says('Four eight two one five six seven.')],
      ['taken back', (rig) => rig.says('Sorry.')],
      ['a typed part cleared', (rig) => rig.dialog.cleared(rig.session)],
      [
        'digits dropped',
        (rig) => {
          rig.says('Four.');
          rig.scheduler.advanceBy(IDLE_MS);
        },
      ],
    ];
    for (const [first, one] of fail) {
      for (const [second, two] of fail) {
        const rig = atCodeEntry();
        one(rig);
        expect(rig.heard().at(-1), first).not.toMatch(/keypad/);
        two(rig);
        expect(rig.heard().at(-1), `${first}, then ${second}`).toMatch(
          /, or type (?:it|them) on the keypad\.$/,
        );
      }
    }
  });

  it('[T01][F01] asking for the prompt or for the keys is no failure', () => {
    const rig = atCodeEntry();
    for (let time = 0; time < 3; time += 1) {
      expect(rig.says('Say that again.')).toEqual(CODE_STEP);
      expect(rig.heard()).toEqual([CODE_PROMPT]);
      for (const words of ['Which keys can I use?', 'Help.']) {
        expect(rig.says(words)).toEqual(STAY);
        expect(rig.heard(), words).toEqual([
          'You can also type the code on the keypad. When you type, press star to start again.',
        ]);
      }
    }
    rig.says(NOT_A_CODE);
    expect(rig.heard()).toEqual([`${MISSED} ${CODE_PROMPT}`]);
    rig.says('Say that again.');
    expect(rig.heard(), 'one failure').toEqual([CODE_PROMPT]);
    rig.says(NOT_A_CODE);
    rig.heard();
    rig.says('Say that again.');
    expect(rig.heard(), 'two failures').toEqual([CODE_PROMPT_OR_TYPE]);
  });

  it('[T01][F01] the count starts anew when the staffed path is chosen again', () => {
    const rig = atCodeEntry();
    rig.says(NOT_A_CODE);
    rig.says(NOT_A_CODE);
    rig.says(SPOKEN_CODE);
    rig.dialog.act(REJECT, rig.session);
    rig.heard();
    expect(rig.begin()).toEqual(CODE_STEP);
    expect(rig.heard()).toEqual([CODE_PROMPT]);
    rig.says(NOT_A_CODE);
    expect(rig.heard()).toEqual([`${MISSED} ${CODE_PROMPT}`]);
    rig.says('Four apples.');
    expect(rig.heard()).toEqual([`${MISSED} ${CODE_PROMPT_OR_TYPE}`]);
  });

  it('[T01][F01] the prompt for all six digits offers typing the same way', () => {
    const rig = atCodeEntry();
    rig.says('Four.');
    rig.says('Sorry.');
    rig.says('Four.');
    rig.says('Sorry.');
    expect(rig.heard()).toEqual([
      `Let us start again. ${ALL_SIX}`,
      `Let us start again. ${ALL_SIX_OR_TYPE}`,
    ]);
  });
});

describe('[T01] typed and spoken digits never make one code', () => {
  it('[T01][F01] a code typed in full is entered as typed, and drops what was said', () => {
    const rig = atCodeEntry();
    rig.says('Four eight two.');
    expect(rig.dialog.code(WRONG_DIGITS, rig.session)).toEqual(STAY);
    expect(rig.codes).toEqual([WRONG_DIGITS]);
    rig.says('Five zero seven.');
    expect(rig.codes).toEqual([WRONG_DIGITS]);
    rig.says('Three eight one.');
    expect(rig.codes).toEqual([WRONG_DIGITS, CODE]);
  });

  it('[T01][F01] a typed part cleared after its idle time drops what was said too', () => {
    const rig = atCodeEntry();
    rig.says('Four eight two.');
    expect(rig.dialog.cleared(rig.session)).toEqual(STAY);
    expect(rig.heard()).toEqual([CODE_PROMPT]);
    expect(rig.scheduler.pendingCount(), 'timers').toBe(0);
    rig.says('Five zero seven.');
    expect(rig.codes).toEqual([]);
  });
});

describe('[T01] a code said at the welcome', () => {
  it('[T01][F01] is entered at once, with no prompt before it', () => {
    const rig = pairingRig();
    expect(rig.begin(CODE)).toEqual(READBACK_STEP);
    expect(rig.codes).toEqual([CODE]);
    expect(rig.heard()).toEqual([QUESTION]);
  });

  it('[T01][F01] refused, it leads into the code entry, as a spoken code there; the third refusal leads back', () => {
    const rig = pairingRig();
    expect(rig.begin(WRONG_DIGITS)).toEqual(CODE_STEP);
    expect(rig.heard()).toEqual([`${WRONG_BACK} ${CODE_PROMPT}`]);
    // It was the first failure of the code entry, which goes on from there.
    expect(rig.says(NOT_A_CODE)).toEqual(STAY);
    expect(rig.heard()).toEqual([`${MISSED} ${CODE_PROMPT_OR_TYPE}`]);
    expect(rig.says(SPOKEN_CODE)).toEqual(READBACK_STEP);

    const last = pairingRig();
    last.script.standing = () => unpaired(last.codes.length === 0 ? 2 : 3);
    expect(last.begin(WRONG_DIGITS)).toEqual(welcomeStep(`${WRONG_BACK} ${PAIRING_UNAVAILABLE}`));
  });

  it('[T01][F01] is looked up only for a call that may enter a code; any other goes where its standing says', () => {
    const cases: readonly [CallStanding, unknown][] = [
      [unpaired(3), welcomeStep(PAIRING_UNAVAILABLE)],
      [{ state: 'reserved', readback: READBACK }, READBACK_STEP],
      [{ state: 'confirmed', readback: READBACK }, WAIT_STEP],
      [{ state: 'linked', lane: READBACK.lane }, LINKED_STEP],
      [{ state: 'solo' }, welcomeStep(PAIRING_UNAVAILABLE)],
    ];
    for (const [standing, step] of cases) {
      const rig = pairingRig();
      rig.script.standing = () => standing;
      expect(rig.begin(CODE), standing.state).toEqual(step);
      expect(rig.codes, standing.state).toEqual([]);
    }
  });
});
