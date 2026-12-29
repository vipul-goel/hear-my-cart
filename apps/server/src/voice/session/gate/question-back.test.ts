import { describe, expect, it } from 'vitest';

import { sessionPrompts } from '../../templates/session-prompts.js';
import { createTurnSerialiser } from '../turns/index.js';
import { MAX_INTERRUPTED_READBACKS, READ_AGAIN_REASONS, type Turn } from '../types.js';
import {
  GUARD_MS,
  LIFE_MS,
  QUESTION,
  QUIET_MS,
  SUBJECTS,
  WITHHELD,
  gateHarness,
  type GateHarness,
  type Subject,
} from './test-support.js';

/*
 * What the consent gate does when the call asks the caller something back about words that it took
 * very long over (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06). Words of the caller hold a
 * confirmation from when they arrive. A silence that finds the question heard and still held has it
 * read again, and that reading ends the hold, while the call may still be at the words. When its
 * answer is then a question back, a 1 is likely meant for that question: the confirmation is held
 * again, and no more than that. A 1 for a held confirmation sends nothing and has its question asked
 * again; one that comes while a reading still plays leaves the hold, since the question back may
 * wait behind that reading.
 */

const NOT_COUNTED = (subject: Subject): string => sessionPrompts.answerNotCounted(subject);

/** How long the caller hears nothing before the question is read again for words that are open. */
const SILENT_MS = 15_000;

/** Where the reading of that silence is as the call asks back. */
const WHEN = ['still waits to be said', 'is being said', 'was heard to its end'] as const;
type When = (typeof WHEN)[number];
const CASES = SUBJECTS.flatMap((subject) => WHEN.map((when) => ({ subject, when })));

interface Late {
  readonly h: GateHarness;
  /** The turn of the words that the call asked back about, which is still the current one. */
  readonly turn: Turn;
}

/** The question was heard to its end, the caller said something, and nobody has worked it out. */
function spoke(subject: Subject = 'draft'): Late {
  const h = gateHarness(subject);
  h.begin();
  h.heardToTheEnd();
  h.scheduler.advanceBy(1_000);
  const turn = h.turn();
  h.gate.heard(turn);
  return { h, turn };
}

/**
 * The same, and then the caller hears nothing for so long that the question is read again, which ends
 * the hold of those words. The reading has not been said yet.
 */
function readInSilence(subject: Subject = 'draft'): Late {
  const late = spoke(subject);
  const { h } = late;
  const callerAt = h.scheduler.now();
  h.scheduler.advanceBy(SILENT_MS);
  h.silent({ callerAt });
  return late;
}

/**
 * The same, and only then does the call answer those words, with a question of its own. At the end
 * the reading of the silence has been said, and nothing else.
 *
 * What every test below starts from is shown on a second call that came the same way: once that
 * reading was heard, the confirmation is held.
 */
function askedBackLate(subject: Subject = 'draft', when: When = 'was heard to its end'): Late {
  const twin = bring(subject, when).h;
  if (when !== 'was heard to its end') twin.heardToTheEnd();
  expect(twin.gate.key('1'), 'the confirmation is held').toBe('held');
  return bring(subject, when);
}

function bring(subject: Subject, when: When): Late {
  const late = readInSilence(subject);
  const { h, turn } = late;
  if (when === 'still waits to be said') {
    h.gate.askedBack(turn);
    expect(h.fresh()).toEqual([QUESTION[subject]]);
  } else {
    expect(h.fresh()).toEqual([QUESTION[subject]]);
    if (when === 'was heard to its end') h.heardToTheEnd();
    h.gate.askedBack(turn);
    expect(h.fresh(), 'the gate says nothing for it').toEqual([]);
  }
  expect(turn.isCurrent(), 'the words are still the last that the caller said').toBe(true);
  expect(h.over).toEqual([]);
  return late;
}

/**
 * A 1 for a confirmation that is held, with its question heard to its end. It sends and withdraws
 * nothing: the caller hears that, and the question again. No further 1 counts before that reading was
 * heard to its end; then one does, once.
 */
function expectAskedAgainForOne(h: GateHarness, what = 'a 1 while held'): void {
  const before = h.current();
  const over = [...h.over];
  expect(h.gate.key('1'), what).toBe('held');
  const asked = h.current();
  expect(asked, 'the same confirmation').toEqual({
    ...before,
    state: 'reading',
    utteranceId: asked.utteranceId,
  });
  expect(asked.utteranceId, 'a new reading').not.toBe(before.utteranceId);
  expect(h.gate.key('1'), 'before that reading is said').toBe('discarded');
  expect(h.fresh()).toEqual([NOT_COUNTED(h.subject), QUESTION[h.subject]]);
  expect(h.gate.key('1'), 'while it is said').toBe('discarded');
  h.report('finished');
  h.scheduler.advanceBy(GUARD_MS - 1);
  expect(h.gate.key('1'), 'inside the guard window').toBe('discarded');
  h.scheduler.advanceBy(1);
  expect(h.over, 'nothing is over').toEqual(over);
  expect(h.gate.key('1'), 'the 1 after that reading').toBe('consented');
  expect(h.gate.key('1'), 'once').toBe('not-pending');
  expect(h.over).toEqual([...over, 'consented']);
}

describe('[T06] the call asks something back once a silence has had the question read again', () => {
  it.each(CASES)(
    '[T06] $subject, as that reading $when: a 1 sends and withdraws nothing and has the question asked again, and only a 1 after that counts',
    ({ subject, when }) => {
      // Without a question back, a 1 after that reading counts.
      const plain = readInSilence(subject).h;
      plain.heardToTheEnd();
      expect(plain.gate.key('1'), 'no question back').toBe('consented');

      const { h } = askedBackLate(subject, when);
      if (when !== 'was heard to its end') h.heardToTheEnd();
      expectAskedAgainForOne(h);
      expect(h.over).toEqual(['consented']);
    },
  );

  it.each(CASES)(
    '[T06] $subject, as that reading $when: a yes said in a later turn does not count either, and the caller hears the question again',
    ({ subject, when }) => {
      const { h } = askedBackLate(subject, when);
      if (when !== 'was heard to its end') h.heardToTheEnd();
      expect(h.reply('yes')).toBe('held');
      expect(h.over).toEqual([]);
      expect(h.fresh()).toEqual([NOT_COUNTED(subject), QUESTION[subject]]);
      h.heardToTheEnd();
      expect(h.reply('yes'), 'the one after that reading').toBe('consented');
    },
  );

  it.each(['still waits to be said', 'is being said'] as const)(
    '[T06] a 1 while that reading %s comes too early, as ever, and leaves the hold: the next one, with the reading heard, has the question asked again',
    (when) => {
      const { h } = askedBackLate('draft', when);
      expect(h.gate.key('1')).toBe('discarded');
      expect(h.gate.key('1'), 'however often').toBe('discarded');
      expect(h.over).toEqual([]);
      h.heardToTheEnd();
      expectAskedAgainForOne(h);
    },
  );

  it('[T06] the same when the silence found the finish of the question taken back, and said so before it read it again', () => {
    const { h, turn } = spoke();
    h.know('unknown');
    h.silent({ callerAt: h.scheduler.now() });
    expect(h.fresh()).toEqual([sessionPrompts.consentUncertain(), QUESTION.draft]);
    h.heardToTheEnd();
    h.gate.askedBack(turn);
    expectAskedAgainForOne(h);
  });
});

describe('[T06] the hold that comes back with a question back ends as every hold does', () => {
  it('[T06] with a 1 that has the question read again, also when it does so because the finish was taken back', () => {
    const { h } = askedBackLate();
    h.know('unknown');
    expect(h.gate.key('1'), 'the finish was taken back').toBe('reprompted');
    expect(h.fresh()).toEqual([sessionPrompts.consentUncertain(), QUESTION.draft]);
    h.heardToTheEnd();
    expect(h.gate.key('1')).toBe('consented');

    expectAskedAgainForOne(askedBackLate().h);
  });

  it('[T06] when a 7 has the question read again', () => {
    const { h } = askedBackLate();
    expect(h.gate.key('7')).toBe('repeating');
    expect(h.fresh()).toEqual([QUESTION.draft]);
    h.heardToTheEnd();
    expect(h.gate.key('1'), 'the first 1 after it').toBe('consented');
  });

  it('[T06] when a yes did not count, and the question was read again for it', () => {
    const { h } = askedBackLate();
    expect(h.reply('yes', { began: () => 'early' })).toBe('held');
    expect(h.fresh()).toEqual([NOT_COUNTED('draft'), QUESTION.draft]);
    h.heardToTheEnd();
    expect(h.gate.key('1')).toBe('consented');
  });

  it('[T06] when a silence has the question read again, which it does only once the caller has given a sign since the last time', () => {
    const { h } = askedBackLate();
    const readAt = h.scheduler.now();
    h.scheduler.advanceBy(5_000);
    h.silent({ callerAt: readAt - SILENT_MS });
    h.silent({ callerAt: null });
    expect(h.fresh(), 'no sign of the caller since that reading').toEqual([]);
    expect(h.current().state).toBe('armed');
    expect(h.gate.key('3'), 'a key that reads nothing').toBe('ignored');
    h.silent({ callerAt: h.scheduler.now() });
    expect(h.fresh()).toEqual([QUESTION.draft]);
    h.heardToTheEnd();
    expect(h.gate.key('1')).toBe('consented');
  });

  it('[T06] when the call reports those words as worked out while their turn is current; nothing is read for that, with a reason or without', () => {
    for (const reason of [undefined, ...READ_AGAIN_REASONS]) {
      const { h, turn } = askedBackLate();
      h.gate.understood(turn, reason);
      expect(h.fresh(), `nothing is read: ${String(reason)}`).toEqual([]);
      expect(h.current().state).toBe('armed');
      expect(h.gate.key('1')).toBe('consented');
    }
  });

  it('[T06] and with the confirmation: a 2 and a no cancel as ever, and a new confirmation is not held', () => {
    const pressed = askedBackLate().h;
    expect(pressed.gate.key('2')).toBe('cancelled');
    const said = askedBackLate().h;
    expect(said.reply('no')).toBe('cancelled');

    const { h, turn } = askedBackLate();
    h.gate.end('cancelled');
    h.begin();
    expect(turn.isCurrent()).toBe(true);
    h.heardToTheEnd();
    expect(h.gate.key('1'), 'the new one was never held').toBe('consented');
    expect(h.over).toEqual(['cancelled', 'consented']);
  });

  it('[T06] nothing else ends it: not time, a silence without a sign, a caller who makes a sound, another turn that is reported, or a key that reads nothing', () => {
    const { h, turn } = askedBackLate();
    const other = createTurnSerialiser().begin();
    h.scheduler.advanceBy(10_000);
    h.silent({ callerAt: null });
    h.gate.interrupted('speaking');
    h.gate.interrupted('utteranceEnded');
    h.gate.understood(other);
    h.gate.understood(other, 'asked');
    for (const key of ['0', '3', '4', '5', '6', '8', '9'] as const) {
      expect(h.gate.key(key), key).toBe('ignored');
    }
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.fresh()).toEqual([]);
    expect(turn.isCurrent()).toBe(true);
    expect(h.gate.key('1')).toBe('held');
    expect(h.over).toEqual([]);
  });

  it('[T06] words that the caller says next hold the confirmation themselves, and what the call makes of them decides', () => {
    const { h, turn } = askedBackLate();
    const next = h.turn();
    h.gate.heard(next);
    h.gate.understood(turn);
    expect(h.gate.key('1'), 'the turn asked back about is over').toBe('held');
    h.heardToTheEnd();
    h.gate.heard(next);
    h.gate.understood(next);
    expect(h.gate.key('1'), 'the next words are worked out').toBe('consented');
  });
});

describe('[T06] a question back only ever adds a hold', () => {
  it('[T06] a hold that stands is not replaced: the turn that holds the confirmation still ends it, and the turn named with the question back does not', () => {
    const other = createTurnSerialiser().begin();
    const { h } = spoke();
    h.gate.askedBack(other);
    h.gate.understood(other);
    expect(h.gate.key('1'), 'the words still hold it').toBe('held');

    const again = spoke();
    again.h.gate.askedBack(other);
    again.h.gate.understood(again.turn);
    expect(again.h.gate.key('1'), 'and their own turn ends that hold').toBe('consented');

    // Only once nothing holds the confirmation does a question back hold it.
    const lifted = spoke();
    lifted.h.gate.understood(lifted.turn);
    lifted.h.gate.askedBack(other);
    expect(lifted.h.gate.key('1')).toBe('held');
  });

  it('[T06] a hold that stands keeps the one reading that its words can ask for; a hold that came back has none', () => {
    const { h, turn } = spoke();
    h.gate.askedBack(turn);
    h.gate.understood(turn, 'asked');
    expect(h.fresh(), 'the words arrived, and were not read for yet').toEqual([QUESTION.draft]);
    h.heardToTheEnd();

    // Asked back again and again about the same words, the call can have nothing read.
    for (let time = 0; time < 3; time += 1) {
      h.gate.askedBack(turn);
      h.gate.understood(turn, 'asked');
      expect(h.fresh()).toEqual([]);
      expect(h.current().state).toBe('armed');
    }
    h.gate.askedBack(turn);
    expect(h.gate.key('1'), 'and yet each of them holds the confirmation').toBe('held');
  });

  it('[T06] with nothing pending it does nothing, and a confirmation opened afterwards is held only by a question back that comes then', () => {
    const h = gateHarness();
    const turn = h.turn();
    expect(() => {
      h.gate.askedBack(turn);
    }).not.toThrow();
    expect(h.gate.pending()).toBeNull();
    h.begin();
    h.heardToTheEnd();
    expect(h.gate.key('1')).toBe('consented');

    h.begin();
    h.heardToTheEnd();
    h.gate.askedBack(turn);
    expect(h.gate.key('1')).toBe('held');
  });

  it('[T06] it arms, reads, ends and consents nothing, in whatever state the confirmation is', () => {
    const states: readonly [string, (h: GateHarness) => void][] = [
      ['not said yet', () => undefined],
      ['being said', (h) => void h.fresh()],
      [
        'in the guard window',
        (h) => {
          h.fresh();
          h.report('finished');
        },
      ],
      ['heard to its end', (h) => void h.heardToTheEnd()],
      [
        'cut off, with the replay still to come',
        (h) => {
          h.fresh();
          h.gate.interrupted('utteranceEnded');
        },
      ],
      [
        'no longer read again by itself',
        (h) => {
          for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
            h.fresh();
            h.gate.interrupted('utteranceEnded');
            h.scheduler.advanceBy(QUIET_MS);
          }
          expect(h.fresh()).toEqual([sessionPrompts.readbackStopped()]);
        },
      ],
      [
        'without words',
        (h) => {
          h.readable = false;
          expect(h.fresh()).toEqual([WITHHELD]);
        },
      ],
    ];
    for (const [state, bring] of states) {
      const h = gateHarness();
      h.begin();
      bring(h);
      const before = h.current();
      const said = h.said.length;
      for (let time = 0; time < 3; time += 1) h.gate.askedBack(h.turn());
      expect(h.current(), state).toEqual(before);
      expect(h.over, state).toEqual([]);
      expect(h.errors, state).toEqual([]);
      // Whatever waited is said as it would have been, and nothing more.
      const waited = state === 'not said yet' ? [QUESTION.draft] : [];
      expect(h.fresh(), state).toEqual(waited);
      expect(h.said.length - said, state).toBe(waited.length);
      h.scheduler.advanceBy(LIFE_MS);
      expect(h.over, `${state}: it runs out`).toEqual(['expired']);
    }
  });

  it('[T06] the replay after an interruption still comes, and the confirmation is held through it', () => {
    const h = gateHarness();
    h.begin();
    h.fresh();
    h.gate.interrupted('utteranceEnded');
    h.gate.askedBack(h.turn());
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.fresh()).toEqual([QUESTION.draft]);
    h.heardToTheEnd();
    expectAskedAgainForOne(h);
  });

  it('[T06] whatever it is given, it never throws; a value that is no turn holds until the question is read again', () => {
    const values: readonly [string, unknown][] = [
      ['null', null],
      ['undefined', undefined],
      ['a string', 'turn'],
      ['a number', 7],
      ['an empty object', {}],
    ];
    for (const [what, value] of values) {
      const h = gateHarness();
      h.begin();
      h.heardToTheEnd();
      expect(() => {
        h.gate.askedBack(value as Turn);
      }).not.toThrow();
      expect(() => {
        h.gate.understood(value as Turn);
      }).not.toThrow();
      expectAskedAgainForOne(h, what);
    }
  });

  it('[T06] no number of questions back sends or withdraws anything', () => {
    for (const subject of SUBJECTS) {
      const { h, turn } = askedBackLate(subject);
      for (let time = 0; time < 50; time += 1) {
        h.gate.askedBack(turn);
        h.gate.askedBack(h.turn());
        h.scheduler.advanceBy(100);
      }
      expect(h.over).toEqual([]);
      expect(h.current().state).toBe('armed');
    }
  });
});
