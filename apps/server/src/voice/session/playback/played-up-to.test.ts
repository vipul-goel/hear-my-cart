import { describe, expect, it } from 'vitest';

import type { PlaybackTracker, UtteranceId } from '../types.js';
import { createFailClosedPlaybackTracker, createScriptedPlaybackTracker } from './index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  keyPress,
  piece,
  prompt,
  sentencesOf,
  trackedCall,
  type TrackedCall,
  type Wire,
} from './test-support.js';

/*
 * When the beginning of a line had been played, by the tracker that observes the platform's messages
 * (docs/FEATURES.md, section 6.5; docs/TEST_PLAN.md, T06). A yes counts from the end of the question
 * that a readback begins with, so a time that is too early would let one count that was begun before
 * the question was over: in every doubt there is none.
 */

const QUESTION = 'Ask the cashier to change two packets to one?';
const REST = 'Say yes or no.';
const READBACK = `${QUESTION} ${REST}`;
const NOTICE = 'Nothing was sent yet. Let me ask again.';

const START_MS = 1_000_000;

/** The messages come 100 ms apart, the first one 100 ms from now. */
function hear(call: TrackedCall, ...wires: readonly Wire[]): void {
  for (const wire of wires) {
    call.scheduler.advanceBy(100);
    call.hear(wire);
  }
}

/** When this beginning of the line had been played, from the start of the call on; null for unknown. */
function upTo(call: TrackedCall, id: string, beginning = QUESTION): number | null {
  const at = call.tracker.playedUpTo?.(id as UtteranceId, beginning);
  if (at === undefined) throw new Error('The tracker cannot be asked.');
  return at === null ? null : at - START_MS;
}

/** A call that has played this readback to its end, reported in these pieces. */
function played(pieces: readonly string[], text = READBACK): TrackedCall {
  const call = trackedCall(START_MS);
  call.send(['ua', text]);
  hear(call, SPEECH_ON, ...pieces.map(piece), SPEECH_OFF);
  expect(call.answers('ua')).toEqual(['finished']);
  return call;
}

describe('[T06] event tracker: when the beginning of a line had been played', () => {
  it('[T06] it is the time at which the piece that ends there was reported, whenever it is asked', () => {
    const call = played([QUESTION, REST]);
    expect(upTo(call, 'ua')).toBe(200);
    expect(upTo(call, 'ua', READBACK), 'the whole line, with its last piece').toBe(300);
    call.scheduler.advanceBy(60_000);
    expect(upTo(call, 'ua')).toBe(200);
  });

  it('[T06] more than one piece can make up the beginning, and white space is no difference', () => {
    const [first = '', second = ''] = ['Ask the cashier to', 'change two packets to one?'];
    expect(upTo(played([first, second, REST]), 'ua')).toBe(300);
    expect(upTo(played([`  ${first}\n`, second.replaceAll(' ', '\t '), REST]), 'ua')).toBe(300);
    expect(upTo(played([first, second, REST]), 'ua', ` ${QUESTION}`), 'not how it begins').toBe(
      null,
    );
    expect(upTo(played([first, second, REST]), 'ua', first)).toBe(200);
  });

  it('[T06] of an empty piece after it the time counts, since it cannot be told which of the two ended it', () => {
    expect(upTo(played([QUESTION, '', REST]), 'ua')).toBe(300);
    expect(upTo(played([QUESTION, '', ' ', REST]), 'ua')).toBe(400);
    expect(upTo(played(['', QUESTION, REST]), 'ua'), 'and not of one before it').toBe(300);
  });

  it.each([
    { name: 'one piece holds the whole line', pieces: [READBACK] },
    {
      name: 'the piece that holds its end holds more',
      pieces: ['Ask the cashier', `to change two packets to one? Say`, 'yes or no.'],
    },
    {
      name: 'the pieces end just before it and just after it',
      pieces: ['Ask the cashier to change two packets to', 'one? Say', 'yes or no.'],
    },
  ])('[T06] it is not known when $name', ({ pieces }) => {
    expect(upTo(played(pieces), 'ua')).toBeNull();
  });

  it('[T06] it is not known for a beginning that is empty, or that the line does not begin with', () => {
    const call = played(['Ask', QUESTION.slice(4), REST]);
    for (const beginning of ['', ' ', '\n', REST, 'ask', 'Ask the cashier to change', NOTICE]) {
      expect(upTo(call, 'ua', beginning), JSON.stringify(beginning)).toBeNull();
    }
    expect(upTo(call, 'ua', 'Ask')).toBe(200);
    expect(upTo(call, 'ua', `${READBACK} And more.`), 'nor for more than the line').toBeNull();
  });

  it('[T06] lines before it in the stretch are counted before it, also when they hold the same words', () => {
    const call = trackedCall(START_MS);
    call.send(['ua', NOTICE], ['ub', READBACK], ['uc', READBACK]);
    hear(call, SPEECH_ON, ...[NOTICE, READBACK, READBACK].flatMap(sentencesOf).map(piece));
    hear(call, SPEECH_OFF);
    expect(call.answers('ua', 'ub', 'uc')).toEqual(['finished', 'finished', 'finished']);
    expect(upTo(call, 'ua', 'Nothing was sent yet.')).toBe(200);
    expect(upTo(call, 'ub')).toBe(400);
    expect(upTo(call, 'uc')).toBe(600);
    // One piece that holds the end of the line before it and the whole beginning ends at its place.
    const joined = trackedCall(START_MS);
    joined.send(['ua', NOTICE], ['ub', READBACK]);
    hear(joined, SPEECH_ON, piece(`${NOTICE} ${QUESTION}`), piece(REST), SPEECH_OFF);
    expect(upTo(joined, 'ub')).toBe(200);
    expect(upTo(joined, 'ua', NOTICE), 'which is not the place of the first line’s end').toBeNull();
  });

  it('[T06] a line that was sent while another one played is counted after it', () => {
    const call = trackedCall(START_MS);
    call.send(['ua', NOTICE]);
    hear(call, SPEECH_ON, piece('Nothing was sent yet.'));
    call.send(['ub', READBACK]);
    hear(call, piece('Let me ask again.'), piece(QUESTION), piece(REST), SPEECH_OFF);
    expect(upTo(call, 'ub')).toBe(400);
  });

  it('[T06] what the caller says and does meanwhile does not matter to it', () => {
    const call = trackedCall(START_MS);
    call.send(['ua', READBACK]);
    hear(call, SPEECH_ON, CALLER_ON, piece(QUESTION), prompt('yes', false), CALLER_OFF);
    hear(call, piece(REST), SPEECH_OFF, keyPress('1'), CALLER_ON, prompt('yes'));
    expect(upTo(call, 'ua')).toBe(300);
  });

  it('[T06] it is not known when an earlier line may have been played in the stretch, though the line is finished', () => {
    for (const pieces of [
      [QUESTION, REST],
      [NOTICE, QUESTION, REST],
    ]) {
      const call = trackedCall(START_MS);
      call.send(['ua', NOTICE]);
      call.hear(PLATFORM_ERROR);
      call.send(['ub', READBACK]);
      hear(call, SPEECH_ON, ...pieces.map(piece), SPEECH_OFF);
      expect(call.answers('ua', 'ub'), pieces.join()).toEqual(['unknown', 'finished']);
      expect(upTo(call, 'ub'), pieces.join()).toBeNull();
      // After that stretch nothing earlier is left to come, and the next reading has a time again.
      call.send(['uc', READBACK]);
      const before = call.scheduler.now() - START_MS;
      hear(call, SPEECH_ON, piece(QUESTION), piece(REST), SPEECH_OFF);
      expect(upTo(call, 'uc'), pieces.join()).toBe(before + 200);
    }
  });

  it('[T06] it is known only from the event on that makes the line finished', () => {
    const call = trackedCall(START_MS);
    expect(upTo(call, 'ua'), 'never sent').toBeNull();
    call.send(['ua', READBACK]);
    for (const wire of [SPEECH_ON, piece(QUESTION), piece(REST)]) {
      expect(upTo(call, 'ua')).toBeNull();
      hear(call, wire);
    }
    expect(upTo(call, 'ua')).toBeNull();
    hear(call, SPEECH_OFF);
    expect(upTo(call, 'ua')).toBe(200);
    expect(upTo(call, 'ub'), 'another line').toBeNull();
  });

  it('[T06] of a line that was cut off, or whose end cannot be told, it is not known', () => {
    const cut = trackedCall(START_MS);
    cut.send(['ua', READBACK]);
    hear(cut, SPEECH_ON, piece(QUESTION), CALLER_ON, SPEECH_OFF, piece('Say'), INTERRUPT);
    expect(cut.answers('ua')).toEqual(['interrupted']);
    expect(upTo(cut, 'ua')).toBeNull();

    for (const wires of [
      [SPEECH_ON, piece(QUESTION), SPEECH_OFF],
      [SPEECH_ON, piece(QUESTION), keyPress(), piece(REST), SPEECH_OFF],
      [SPEECH_ON, piece(QUESTION), piece('Say no.'), SPEECH_OFF],
      [SPEECH_ON, piece(QUESTION), PLATFORM_ERROR, piece(REST), SPEECH_OFF],
    ]) {
      const call = trackedCall(START_MS);
      call.send(['ua', READBACK]);
      hear(call, ...wires);
      expect(call.answers('ua')).toEqual(['unknown']);
      expect(upTo(call, 'ua')).toBeNull();
    }
  });

  it('[T06] once the finish is taken back it is not known any more; the opening of a later line keeps it', () => {
    for (const wire of [INTERRUPT, PLATFORM_ERROR, SPEECH_OFF, SPEECH_ON, piece(REST)]) {
      const call = played([QUESTION, REST]);
      expect(upTo(call, 'ua')).toBe(200);
      hear(call, wire);
      expect(call.answers('ua')).toEqual(['unknown']);
      expect(upTo(call, 'ua'), JSON.stringify(wire)).toBeNull();
    }

    const kept = played([QUESTION, REST]);
    kept.send(['ub', READBACK]);
    hear(kept, SPEECH_ON);
    expect(upTo(kept, 'ua')).toBe(200);
    expect(upTo(kept, 'ub')).toBeNull();
    hear(kept, INTERRUPT, piece(QUESTION), piece(REST), SPEECH_OFF);
    expect(kept.answers('ua', 'ub')).toEqual(['finished', 'unknown']);
    expect(upTo(kept, 'ua')).toBe(200);
    expect(upTo(kept, 'ub')).toBeNull();
  });

  it('[T06] whoever is told that a line is finished can ask at once', () => {
    const call = trackedCall(START_MS);
    const seen: (number | null)[] = [];
    call.tracker.onChange((id) => seen.push(upTo(call, id)));
    call.send(['ua', READBACK]);
    hear(call, SPEECH_ON, piece(QUESTION), piece(REST), SPEECH_OFF, INTERRUPT);
    expect(seen).toEqual([200, null]);
  });
});

describe('[T06] event tracker: the beginnings of generated lines', () => {
  function seeded(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
      return state / 2 ** 32;
    };
  }

  it('[T06] played in any pieces, alone or after others with the same words: every beginning that a piece ends at has the time of that piece, and no other beginning has any', () => {
    let known = 0;
    let unknown = 0;
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = seeded(seed);
      const below = (count: number): number => Math.floor(random() * count);
      const words = (count: number): string[] =>
        Array.from({ length: count }, () => ['tea', 'one', 'rice?', 'no.'][below(4)] ?? '');
      const call = trackedCall(START_MS);
      const lines = Array.from({ length: 1 + below(3) }, () => words(1 + below(5)));
      const id = (index: number): string => `u${'abc'[index] ?? ''}`;
      const late = 1 + below(lines.length);
      call.send(...lines.slice(0, late).map((line, index) => [id(index), line.join(' ')] as const));
      hear(call, SPEECH_ON);
      const sendLate = (): void => {
        call.send(
          ...lines.slice(late).map((line, more) => [id(late + more), line.join(' ')] as const),
        );
      };
      if (late < lines.length) sendLate();

      // For each number of words played, when a piece was reported that ends there.
      const all = lines.flat();
      const endedAt = new Map<number, number>();
      for (let from = 0; from < all.length;) {
        const until = random() < 0.15 ? from : Math.min(all.length, from + 1 + below(4));
        hear(call, piece(all.slice(from, until).join(' ')));
        if (until > 0) endedAt.set(until, call.scheduler.now() - START_MS);
        from = until;
      }
      hear(call, SPEECH_OFF);

      let before = 0;
      for (const [index, line] of lines.entries()) {
        expect(call.answers(id(index)), `seed ${String(seed)}`).toEqual(['finished']);
        for (let count = 1; count <= line.length; count += 1) {
          const at = upTo(call, id(index), line.slice(0, count).join(' '));
          expect(at, `seed ${String(seed)}, line ${String(index)}, ${String(count)} words`).toBe(
            endedAt.get(before + count) ?? null,
          );
          if (at === null) unknown += 1;
          else known += 1;
        }
        before += line.length;
      }
    }
    expect(known).toBeGreaterThan(300);
    expect(unknown).toBeGreaterThan(300);
  });
});

describe('[T06] the other trackers', () => {
  it('[T06] the one that never knows anything and the one for tests cannot be asked for a part of a line', () => {
    const trackers: readonly PlaybackTracker[] = [
      createFailClosedPlaybackTracker(),
      createScriptedPlaybackTracker(),
    ];
    for (const tracker of trackers) {
      expect('playedUpTo' in tracker, tracker.variant).toBe(false);
    }
  });
});
