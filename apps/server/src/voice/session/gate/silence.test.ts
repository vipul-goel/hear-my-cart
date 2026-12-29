import { describe, expect, it } from 'vitest';

import { sessionPrompts } from '../../templates/session-prompts.js';
import {
  MAX_INTERRUPTED_READBACKS,
  MAX_UNCERTAIN_READINGS,
  READ_AGAIN_REASONS,
  type Turn,
} from '../types.js';
import {
  CHANGED,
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
 * What the consent gate says when nobody has spoken for a while and its question waits
 * (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06). A silence never sends, withdraws, arms or
 * ends anything, and nothing said in one goes on for ever.
 */

const YES_OR_NO = sessionPrompts.yesOrNo();
const UNCERTAIN = sessionPrompts.consentUncertain();

function armed(subject: Subject = 'draft'): GateHarness {
  const h = gateHarness(subject);
  h.begin();
  h.heardToTheEnd();
  return h;
}

/** The caller has just made a sound of which no words came. */
const soundNow = (h: GateHarness) => ({ callerAt: h.scheduler.now(), wordless: true });

describe('[T06] a silence after a question that was heard', () => {
  it.each(SUBJECTS)(
    '[T06] %s: the caller is asked for a yes or a no once for each reading, and that changes nothing: a yes or a 1 after it still counts',
    (subject) => {
      for (const answer of ['yes', '1'] as const) {
        const h = armed(subject);
        const before = h.current();
        h.silent();
        expect(h.fresh()).toEqual([YES_OR_NO]);
        expect(h.current()).toEqual(before);
        for (let more = 0; more < 3; more += 1) h.silent();
        expect(h.fresh(), 'once').toEqual([]);

        expect(h.gate.key('7')).toBe('repeating');
        expect(h.fresh()).toEqual([QUESTION[subject]]);
        h.heardToTheEnd();
        h.silent();
        expect(h.fresh(), 'and once more after a new reading').toEqual([YES_OR_NO]);
        expect(answer === '1' ? h.gate.key('1') : h.reply('yes')).toBe('consented');
      }
    },
  );

  it('[T06] with something else said since, the question itself is read again, with no line before it; then the caller is asked once, and then nothing more is said', () => {
    const h = armed();
    h.sayOther();
    h.silent();
    expect(h.fresh()).toEqual([QUESTION.draft]);
    expect(h.current().state, 'only the new reading can arm it').toBe('reading');
    h.heardToTheEnd();
    h.silent();
    expect(h.fresh()).toEqual([YES_OR_NO]);
    h.silent();
    expect(h.fresh()).toEqual([]);
    expect(h.reply('yes')).toBe('consented');
  });

  it('[T06] alerts that go on have the question read again once only, until the caller gives a sign', () => {
    const h = armed();
    h.sayOther();
    h.silent();
    expect(h.fresh()).toEqual([QUESTION.draft]);
    h.heardToTheEnd();
    for (let alert = 0; alert < 4; alert += 1) {
      h.sayOther();
      h.silent();
      expect(h.fresh()).toEqual([]);
    }
    expect(h.current().state).toBe('armed');

    h.scheduler.advanceBy(1);
    h.silent({ callerAt: h.scheduler.now() });
    expect(h.fresh(), 'the caller has given a sign since').toEqual([QUESTION.draft]);
  });

  it('[T06] a line queued and not sent is not said since: the question is still the last thing the caller heard', () => {
    const h = armed();
    h.silent({ questionLast: () => true });
    expect(h.fresh()).toEqual([YES_OR_NO]);

    const failing = armed();
    failing.silent({
      questionLast: () => {
        throw new Error('cannot be told');
      },
    });
    expect(failing.fresh(), 'in doubt the question is read again').toEqual([QUESTION.draft]);
  });

  it('[T06] a sound of the caller after that line, with no words, has the question read again; one before it, or with words, has not', () => {
    const h = armed();
    h.silent();
    expect(h.fresh()).toEqual([YES_OR_NO]);
    const saidAt = h.scheduler.now();
    h.scheduler.advanceBy(1_000);
    h.silent({ callerAt: saidAt - 1, wordless: true });
    h.silent({ callerAt: h.scheduler.now(), wordless: false });
    expect(h.fresh()).toEqual([]);
    h.silent(soundNow(h));
    expect(h.fresh()).toEqual([QUESTION.draft]);
  });

  it('[T06] a finish that was taken back is found in a silence too: the caller hears that and the question again', () => {
    for (const answer of ['unknown', 'interrupted', 'not-finished', 'throws'] as const) {
      const h = armed();
      h.know(answer);
      h.silent();
      expect(h.fresh()).toEqual([UNCERTAIN, QUESTION.draft]);
      expect(h.current().state).toBe('reading');
    }
  });

  it('[T06] a queue that cannot say the one line after which the question stays the last says nothing in its place', () => {
    const h = gateHarness('draft', { saysFor: false });
    h.begin();
    h.heardToTheEnd();
    h.silent();
    expect(h.fresh()).toEqual([]);
    expect(h.reply('yes')).toBe('consented');
  });
});

describe('[T06] a silence while words of the caller that nobody worked out still hold the question', () => {
  /** The caller has said something else since the question was heard, and the call has not answered. */
  const spoke = (h: GateHarness): { readonly turn: Turn; readonly callerAt: number } => {
    h.scheduler.advanceBy(1_000);
    const turn = h.turn();
    h.gate.heard(turn);
    return { turn, callerAt: h.scheduler.now() };
  };

  it.each(SUBJECTS)(
    '[T06] %s: the question is read again, with no line before it, since a yes could not count; then a yes or a 1 to that reading does',
    (subject) => {
      for (const answer of ['yes', '1'] as const) {
        const h = armed(subject);
        const { callerAt } = spoke(h);
        h.silent({ callerAt });
        expect(h.fresh()).toEqual([QUESTION[subject]]);
        expect(h.current(), 'only the new reading can arm it').toMatchObject({
          state: 'reading',
          interruptions: 0,
        });
        h.heardToTheEnd();
        expect(answer === '1' ? h.gate.key('1') : h.reply('yes')).toBe('consented');
      }
    },
  );

  it('[T06] also when the caller was asked for a yes or a no before those words', () => {
    const h = armed();
    h.silent();
    expect(h.fresh()).toEqual([YES_OR_NO]);
    h.silent({ callerAt: spoke(h).callerAt });
    expect(h.fresh()).toEqual([QUESTION.draft]);
  });

  it('[T06] without a sign of the caller there is one such reading, then a yes or a no is asked for once, and then nothing more is said, whatever else the call says', () => {
    for (const alerts of [false, true]) {
      const h = armed();
      const { callerAt } = spoke(h);
      h.scheduler.advanceBy(5_000);
      h.silent({ callerAt });
      expect(h.fresh()).toEqual([QUESTION.draft]);
      h.heardToTheEnd();
      h.silent({ callerAt });
      expect(h.fresh()).toEqual([YES_OR_NO]);
      for (let more = 0; more < 4; more += 1) {
        if (alerts) h.sayOther();
        h.silent({ callerAt });
        expect(h.fresh()).toEqual([]);
      }
      h.scheduler.advanceBy(LIFE_MS);
      expect(h.over).toEqual(['expired']);
    }
  });

  it('[T06] new words after that reading have it read again once more', () => {
    const h = armed();
    for (let time = 0; time < 3; time += 1) {
      h.silent({ callerAt: spoke(h).callerAt });
      expect(h.fresh()).toEqual([QUESTION.draft]);
      h.heardToTheEnd();
    }
  });

  it('[T06] what the call says of those words afterwards changes nothing, and does not end the hold of later ones', () => {
    const h = armed();
    const { turn, callerAt } = spoke(h);
    h.silent({ callerAt });
    expect(h.fresh()).toEqual([QUESTION.draft]);
    h.heardToTheEnd();
    expect(turn.isCurrent()).toBe(true);
    for (const reason of [undefined, ...READ_AGAIN_REASONS]) h.gate.understood(turn, reason);
    expect(h.fresh(), 'nothing is read for them now').toEqual([]);
    expect(h.current().state).toBe('armed');

    spoke(h);
    h.gate.understood(turn, 'unclear');
    expect(h.fresh()).toEqual([]);
    expect(h.gate.key('1'), 'the later words hold it').toBe('held');
  });

  it('[T06] a silence that has nothing read leaves the hold as it is', () => {
    const h = gateHarness();
    h.begin();
    h.fresh();
    const { callerAt } = spoke(h);
    h.silent({ callerAt });
    expect(h.fresh(), 'while the question is being read').toEqual([]);
    h.heardToTheEnd();
    expect(h.reply('yes'), 'the words from before still hold it').toBe('held');
    expect(h.over).toEqual([]);
  });

  it('[T06] a finish that was taken back is found first: the caller hears that it could not be told, and the question', () => {
    const h = armed();
    const { callerAt } = spoke(h);
    h.know('unknown');
    h.silent({ callerAt });
    expect(h.fresh()).toEqual([UNCERTAIN, QUESTION.draft]);
  });
});

describe('[T06] a silence when it cannot be told whether the question was heard', () => {
  const doubtful = (subject: Subject = 'draft'): GateHarness => {
    const h = gateHarness(subject);
    h.begin();
    h.fresh();
    h.report('unknown');
    return h;
  };

  it.each(SUBJECTS)(
    '[T06] %s: it is said and the question read again twice at most; then it is said once that nothing can come of it, and the request runs out',
    (subject) => {
      const h = doubtful(subject);
      for (let again = 0; again < MAX_UNCERTAIN_READINGS; again += 1) {
        h.silent();
        expect(h.fresh()).toEqual([sessionPrompts.consentUncertain(subject), QUESTION[subject]]);
        h.report('unknown');
      }
      h.silent();
      expect(h.fresh()).toEqual([sessionPrompts.stillUncertain(subject)]);
      for (let more = 0; more < 4; more += 1) {
        h.silent();
        expect(h.fresh()).toEqual([]);
      }
      expect(h.current().state).toBe('reading');
      h.scheduler.advanceBy(LIFE_MS);
      expect(h.over).toEqual(['expired']);
    },
  );

  it('[T06] silences and yeses share the limit', () => {
    const h = doubtful();
    h.silent();
    expect(h.fresh()).toEqual([UNCERTAIN, QUESTION.draft]);
    h.report('unknown');
    expect(h.reply('yes')).toBe('uncertain');
    expect(h.fresh()).toEqual([UNCERTAIN, QUESTION.draft]);
    h.report('unknown');
    h.silent();
    expect(h.fresh()).toEqual([sessionPrompts.stillUncertain('draft')]);
    expect(h.reply('yes')).toBe('uncertain');
    expect(h.fresh()).toEqual([sessionPrompts.stillUncertain('draft')]);
  });

  it('[T06] after that, a sound with no words gets the line again, since the caller may have answered', () => {
    const h = doubtful();
    for (let said = 0; said <= MAX_UNCERTAIN_READINGS; said += 1) {
      h.silent();
      h.fresh();
      if (said < MAX_UNCERTAIN_READINGS) h.report('unknown');
    }
    h.scheduler.advanceBy(1_000);
    h.silent(soundNow(h));
    expect(h.fresh()).toEqual([sessionPrompts.stillUncertain('draft')]);
    h.silent({ callerAt: h.scheduler.now() - 1, wordless: true });
    expect(h.fresh()).toEqual([]);
  });

  it('[T06] a question that was queued and not said yet is about to be heard: it is not read again for it', () => {
    const h = gateHarness();
    h.begin();
    h.know('unknown');
    h.silent();
    expect(h.fresh()).toEqual([QUESTION.draft]);
    h.silent();
    expect(h.fresh(), 'once it was said').toEqual([UNCERTAIN, QUESTION.draft]);
  });
});

describe('[T06] a silence while the question is on its way', () => {
  it('[T06] nothing is said while it is being read, in the guard window, or while a replay waits', () => {
    const h = gateHarness();
    h.begin();
    h.silent(soundNow(h));
    expect(h.fresh(), 'the question alone').toEqual([QUESTION.draft]);
    h.silent(soundNow(h));
    expect(h.fresh()).toEqual([]);
    h.report('finished');
    h.scheduler.advanceBy(GUARD_MS - 1);
    h.silent(soundNow(h));
    expect(h.fresh()).toEqual([]);

    h.gate.interrupted('utteranceEnded');
    h.silent(soundNow(h));
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(QUIET_MS);
    expect(h.fresh(), 'the replay comes by itself').toEqual([QUESTION.draft]);
  });

  it('[T06] once the replays have stopped the caller has heard how it stands: a silence says nothing more, a sound with no words has that line said again', () => {
    const h = gateHarness();
    h.begin();
    for (let cut = 0; cut < MAX_INTERRUPTED_READBACKS; cut += 1) {
      h.fresh();
      h.gate.interrupted('utteranceEnded');
      h.scheduler.advanceBy(QUIET_MS);
    }
    expect(h.fresh()).toEqual([sessionPrompts.readbackStopped()]);
    h.silent();
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    h.silent(soundNow(h));
    expect(h.fresh()).toEqual([sessionPrompts.readbackStopped()]);
    expect(h.current().interruptions).toBe(MAX_INTERRUPTED_READBACKS);
  });

  it('[T06] while the question has no words the caller has heard what is said in its place: a sound with no words has it tried again', () => {
    const h = gateHarness();
    h.begin();
    h.readable = false;
    expect(h.fresh()).toEqual([WITHHELD]);
    h.silent();
    expect(h.fresh()).toEqual([]);
    h.scheduler.advanceBy(1);
    h.silent(soundNow(h));
    expect(h.fresh()).toEqual([WITHHELD]);
    h.readable = true;
    h.scheduler.advanceBy(1);
    h.silent(soundNow(h));
    expect(h.fresh()).toEqual([QUESTION.draft]);
  });
});

it('[T06] a silence does nothing with no question waiting, or once its time is up', () => {
  const h = gateHarness();
  h.silent(soundNow(h));
  expect(h.fresh()).toEqual([]);

  const late = armed();
  late.clockAheadMs = LIFE_MS;
  late.silent(soundNow(late));
  expect(late.fresh()).toEqual([]);
  expect(late.over, 'the timer or the next answer ends it, not a silence').toEqual([]);
});

it('[T06] no number of silences sends, withdraws, arms or ends anything, whatever the tracker answers and whatever else is said', () => {
  for (const subject of SUBJECTS) {
    for (const answer of ['finished', 'unknown', 'not-finished', 'interrupted'] as const) {
      const h = gateHarness(subject);
      h.version = CHANGED;
      h.begin();
      const said: string[] = [];
      for (let round = 0; round < 30; round += 1) {
        said.push(...h.fresh());
        if (h.current().utteranceId !== null) h.report(answer);
        h.scheduler.advanceBy(1_000);
        if (round % 3 === 0) h.sayOther();
        h.silent();
      }
      expect(h.over).toEqual([]);
      const questions = said.filter((text) => text === QUESTION[subject]).length;
      expect(questions, `read with ${answer}`).toBeLessThanOrEqual(
        // Lost to the caller's speech, a question is read again by the wait, not by a silence.
        answer === 'interrupted' ? MAX_INTERRUPTED_READBACKS : 1 + MAX_UNCERTAIN_READINGS,
      );
      h.scheduler.advanceBy(LIFE_MS);
      expect(h.over, 'it runs out').toEqual(['expired']);
    }
  }
});
