import { describe, expect, it } from 'vitest';

import type { PlaybackTracker, UtteranceId } from '../types.js';
import {
  GUARD_MS,
  LIFE_MS,
  QUIET_MS,
  SUBJECTS,
  gateHarness,
  type GateHarness,
  type GateHarnessOptions,
  type Subject,
} from './test-support.js';

/*
 * The moment that a yes must have begun after (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md,
 * T06): the end of the question itself and the guard window, when the tracker knows when the question
 * had been played, and otherwise the end of the whole reading and the guard window. A moment that is
 * too early would let a yes count that was begun before the question was over, so every doubt gives
 * the later one, and none is ever later than that.
 */

const QUESTION = 'Ask the cashier to change two packets to one?';
const READING = `${QUESTION} Say yes or no.`;

/** How long the reading plays, and after how much of that its question is over. */
const READING_MS = 4_000;
const QUESTION_MS = 2_500;

/** A gate whose tracker can be asked, with what it was asked. */
interface Asked {
  readonly h: GateHarness;
  readonly asked: { readonly id: UtteranceId; readonly beginning: string }[];
  /** The clock time at which the latest reading was sent. */
  sentAt: number;
}

type PlayedUpTo = NonNullable<PlaybackTracker['playedUpTo']>;

interface Given extends Omit<GateHarnessOptions, 'playedUpTo' | 'words'> {
  readonly subject?: Subject;
  readonly words?: string;
  /** What the tracker answers, by when the reading was sent. By default when its question was over. */
  readonly answers?: (sentAt: number, id: UtteranceId) => unknown;
}

function withQuestion({
  subject = 'draft',
  words = READING,
  answers = (sentAt) => sentAt + QUESTION_MS,
  ...options
}: Given = {}): Asked {
  const asked: { id: UtteranceId; beginning: string }[] = [];
  const playedUpTo = (id: UtteranceId, beginning: string): unknown => {
    asked.push({ id, beginning });
    return answers(call.sentAt, id);
  };
  const h = gateHarness(subject, {
    ...options,
    words: () => words,
    playedUpTo: playedUpTo as PlayedUpTo,
  });
  const call: Asked = { h, asked, sentAt: 0 };
  return call;
}

/** The reading that waits is sent, and played to its end, which the tracker reports. */
function play(call: Asked): void {
  const { h } = call;
  h.fresh();
  call.sentAt = h.scheduler.now();
  h.scheduler.advanceBy(READING_MS);
  h.report('finished');
}

/** A confirmation whose question was heard to its end and that has armed on time. */
function armed(given: Given = {}): Asked {
  const call = withQuestion(given);
  call.h.begin();
  play(call);
  call.h.scheduler.advanceBy(GUARD_MS);
  expect(call.h.current().state).toBe('armed');
  return call;
}

/** The moment the gate asked the last yes about, from the sending of its reading on. */
const lastMoment = ({ h, sentAt }: Asked): number => (h.asked.moments.at(-1) ?? NaN) - sentAt;

const OWN_MS = QUESTION_MS + GUARD_MS;
const WHOLE_MS = READING_MS + GUARD_MS;

describe('[T06] the moment of a yes: the end of the question itself', () => {
  it.each(SUBJECTS)(
    '[T06] %s: a yes is held against the end of the question and the guard window, not against the end of the words after it',
    (subject) => {
      const call = armed({ subject });
      const reading = call.h.reading();
      expect(call.h.reply('yes')).toBe('consented');
      expect(lastMoment(call)).toBe(OWN_MS);
      expect(call.asked).toEqual([{ id: reading, beginning: QUESTION }]);
    },
  );

  it.each([
    { name: 'the question alone', words: QUESTION, beginning: QUESTION },
    { name: 'words after the question', words: READING, beginning: QUESTION },
    {
      name: 'a question before the question',
      words: `Are you there? ${READING}`,
      beginning: `Are you there? ${QUESTION}`,
    },
    {
      name: 'a statement before the question',
      words: `Tea is twenty rupees. ${READING}`,
      beginning: `Tea is twenty rupees. ${QUESTION}`,
    },
    {
      name: 'a question that comes last',
      words: `${READING} Is that right?`,
      beginning: `${READING} Is that right?`,
    },
    { name: 'no space after the question', words: 'One?Press 1.', beginning: 'One?' },
    { name: 'two marks', words: 'One?? Press 1.', beginning: 'One??' },
  ])('[T06] $name: the tracker is asked for all words up to the last question mark', (form) => {
    const call = armed({ words: form.words });
    expect(call.h.reply('yes')).toBe('consented');
    expect(call.asked.map(({ beginning }) => beginning)).toEqual([form.beginning]);
    expect(lastMoment(call)).toBe(OWN_MS);
  });

  it('[T06] a reading without a question mark has no question of its own: the tracker is not asked, and the whole reading counts', () => {
    for (const words of ['Press 1 to send it.', 'Send it', '？', '¿']) {
      const call = armed({ words });
      expect(call.h.reply('yes'), words).toBe('consented');
      expect(call.asked, words).toEqual([]);
      expect(lastMoment(call), words).toBe(WHOLE_MS);
    }
  });

  it('[T06] the moment is no reason to arm sooner: over the words after the question neither a yes nor a 1 counts', () => {
    // From the moment of a yes on until the gate arms.
    for (const afterMs of [OWN_MS, OWN_MS + 1, READING_MS - 1]) {
      for (const answer of ['yes', '1'] as const) {
        const call = withQuestion();
        call.h.begin();
        call.h.fresh();
        call.sentAt = call.h.scheduler.now();
        call.h.scheduler.advanceBy(afterMs);
        const result = answer === '1' ? call.h.gate.key('1') : call.h.reply('yes');
        expect(result, `${answer} after ${String(afterMs)} ms`).toBe(
          answer === '1' ? 'discarded' : 'not-armed',
        );
        expect(call.h.over).toEqual([]);
        expect(call.asked, 'and nobody asks where the question ended').toEqual([]);
      }
    }
    for (const answer of ['yes', '1'] as const) {
      const call = withQuestion();
      call.h.begin();
      play(call);
      call.h.scheduler.advanceBy(GUARD_MS - 1);
      expect(call.h.current().state).toBe('reading');
      const result = answer === '1' ? call.h.gate.key('1') : call.h.reply('yes');
      expect(result).toBe(answer === '1' ? 'discarded' : 'not-armed');
      expect(call.h.over).toEqual([]);
    }
  });

  it('[T06] a no, a 1 and a 2 never ask for it, nor when they began', () => {
    for (const answer of ['no', '1', '2'] as const) {
      const call = armed();
      const result = answer === 'no' ? call.h.reply('no') : call.h.gate.key(answer);
      expect(result).toBe(answer === '1' ? 'consented' : 'cancelled');
      expect(call.asked).toEqual([]);
      expect(call.h.asked.moments).toEqual([]);
    }
  });
});

describe('[T06] the moment of a yes: in any doubt the end of the whole reading', () => {
  it('[T06] a tracker that cannot be asked at all', () => {
    const h = gateHarness('draft', { words: () => READING });
    h.begin();
    h.fresh();
    h.scheduler.advanceBy(READING_MS);
    h.report('finished');
    const finishedAt = h.scheduler.now();
    h.scheduler.advanceBy(GUARD_MS);
    expect(h.reply('yes')).toBe('consented');
    expect(h.asked.moments).toEqual([finishedAt + GUARD_MS]);
  });

  it.each<{ name: string; answers: (sentAt: number) => unknown }>([
    { name: 'null', answers: () => null },
    { name: 'nothing', answers: () => undefined },
    { name: 'no number', answers: () => NaN },
    { name: 'no end of time', answers: () => Infinity },
    { name: 'the beginning of time', answers: () => -Infinity },
    { name: 'zero', answers: () => 0 },
    { name: 'a time before zero', answers: (sentAt) => -sentAt },
    { name: 'a part of a millisecond', answers: (sentAt) => sentAt + QUESTION_MS + 0.5 },
    { name: 'a word', answers: (sentAt) => String(sentAt + QUESTION_MS) },
    { name: 'a date', answers: (sentAt) => new Date(sentAt + QUESTION_MS) },
    { name: 'true', answers: () => true },
    { name: 'a time 1 ms after the reported finish', answers: (sentAt) => sentAt + READING_MS + 1 },
    { name: 'a time after the guard window', answers: (sentAt) => sentAt + WHOLE_MS + 5_000 },
    { name: 'a time 1 ms before the reading was sent', answers: (sentAt) => sentAt - 1 },
    {
      name: 'nothing, since it throws',
      answers: () => {
        throw new Error('the tracker failed');
      },
    },
  ])('[T06] a tracker that gives $name', ({ answers }) => {
    const call = armed({ answers });
    expect(call.h.reply('yes')).toBe('consented');
    expect(call.asked).toHaveLength(1);
    expect(lastMoment(call)).toBe(WHOLE_MS);
    expect(call.h.errors).toEqual([]);
  });

  it('[T06] it is never later than the end of the whole reading, and never earlier than the guard window after the sending', () => {
    for (let playedMs = -2; playedMs <= READING_MS + 2; playedMs += 1) {
      const call = armed({ answers: (sentAt) => sentAt + playedMs });
      expect(call.h.reply('yes')).toBe('consented');
      const plain = playedMs >= 0 && playedMs <= READING_MS;
      expect(lastMoment(call), String(playedMs)).toBe(plain ? playedMs + GUARD_MS : WHOLE_MS);
    }
  });

  it('[T06] a reading that was rendered once more: which of its words were sent is not known', () => {
    for (const when of ['before its end', 'once armed'] as const) {
      const call = withQuestion();
      call.h.begin();
      const reading = call.h.reading();
      call.h.fresh();
      call.sentAt = call.h.scheduler.now();
      if (when === 'before its end') call.h.renderAgain(reading);
      call.h.scheduler.advanceBy(READING_MS);
      call.h.report('finished');
      call.h.scheduler.advanceBy(GUARD_MS);
      if (when === 'once armed') call.h.renderAgain(reading);
      expect(call.h.reply('yes'), when).toBe('consented');
      expect(call.asked, when).toEqual([]);
      expect(lastMoment(call), when).toBe(WHOLE_MS);
    }
  });
});

describe('[T06] the moment of a yes belongs to one reading', () => {
  it('[T06] when the finish was taken back it is not asked for: the caller hears that it is not certain, and the new reading has its own', () => {
    for (const answer of ['unknown', 'interrupted', 'not-finished', 'throws'] as const) {
      const call = armed();
      const first = call.h.reading();
      call.h.know(answer);
      expect(call.h.reply('yes'), answer).toBe('uncertain');
      expect(call.asked, answer).toEqual([]);
      expect(call.h.asked.moments, answer).toEqual([]);

      const second = call.h.reading();
      expect(second).not.toBe(first);
      call.h.scheduler.advanceBy(700);
      play(call);
      call.h.scheduler.advanceBy(GUARD_MS);
      expect(call.h.reply('yes'), answer).toBe('consented');
      expect(call.asked).toEqual([{ id: second, beginning: QUESTION }]);
      expect(lastMoment(call), answer).toBe(OWN_MS);
    }
  });

  it('[T06] whatever has the question read again, the tracker is asked about the new reading and its words alone', () => {
    const again: readonly { name: string; bring: (h: GateHarness) => void }[] = [
      { name: 'a 7', bring: (h) => h.gate.key('7') },
      { name: 'a yes that began early', bring: (h) => h.reply('yes', { began: () => 'early' }) },
      {
        name: 'a yes that is not known to have begun in time',
        bring: (h) => h.reply('yes', { began: () => 'unknown' }),
      },
      {
        name: 'words that the call understood',
        bring: (h) => {
          const turn = h.turn();
          h.gate.heard(turn);
          h.gate.understood(turn, 'answered');
        },
      },
    ];
    for (const { name, bring } of again) {
      const words = [READING, `Shall two packets become one? Say yes or no.`];
      const asked: string[] = [];
      let sentAt = 0;
      const h = gateHarness('draft', {
        words: () => words[Math.min(h.said.length === 0 ? 0 : 1, 1)] ?? '',
        playedUpTo: (id, beginning) => {
          asked.push(`${id} ${beginning}`);
          return sentAt + 1_000;
        },
      });
      const playIt = (): void => {
        h.fresh();
        sentAt = h.scheduler.now();
        h.scheduler.advanceBy(READING_MS);
        h.report('finished');
        h.scheduler.advanceBy(GUARD_MS);
      };
      h.begin();
      playIt();
      bring(h);
      asked.length = 0;
      playIt();
      const reading = h.reading();
      expect(h.reply('yes'), name).toBe('consented');
      expect(asked, name).toEqual([`${reading} Shall two packets become one?`]);
      expect(h.asked.moments.at(-1), name).toBe(sentAt + 1_000 + GUARD_MS);
    }
  });

  it('[T06] a reading that was cut off leaves nothing of its moment: a yes finds the gate not armed, and the next reading has its own', () => {
    const call = withQuestion();
    call.h.begin();
    call.h.fresh();
    call.sentAt = call.h.scheduler.now();
    call.h.scheduler.advanceBy(OWN_MS);
    call.h.gate.interrupted('utteranceEnded');
    expect(call.h.reply('yes')).toBe('not-armed');
    expect(call.asked).toEqual([]);
    play(call);
    call.h.scheduler.advanceBy(GUARD_MS);
    expect(call.h.reply('yes')).toBe('consented');
    expect(lastMoment(call)).toBe(OWN_MS);
  });

  it('[T06] it is worked out as each yes comes, and the same while the reading stays', () => {
    const call = armed();
    const moments: number[] = [];
    call.h.scheduler.advanceBy(QUIET_MS);
    const began = (moment: number): 'early' => {
      moments.push(moment - call.sentAt);
      return 'early';
    };
    expect(call.h.reply('yes', { began })).toBe('began-early');
    play(call);
    call.h.scheduler.advanceBy(GUARD_MS + LIFE_MS / 5);
    expect(call.h.reply('yes', { began })).toBe('began-early');
    expect(moments).toEqual([OWN_MS, OWN_MS]);
  });
});
