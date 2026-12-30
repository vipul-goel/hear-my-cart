import { describe, expect, it } from 'vitest';

import type { UtteranceId } from '../types.js';
import { createFailClosedPlaybackTracker, createScriptedPlaybackTracker } from './index.js';
import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  keyPress,
  piece,
  playedOut,
  prompt,
  sentencesOf,
  trackedCall,
  type TrackedCall,
  type Wire,
} from './test-support.js';

/*
 * Whether a line is certainly still to be heard or being heard now (docs/FEATURES.md, section 6.5;
 * docs/TEST_PLAN.md, T06). The tracker answers `unknown` for a line as long as it plays, and for one
 * of which it cannot tell what became of it. This tells the two apart: it holds only while nothing
 * that came leaves any doubt, and it changes nothing about the answers.
 */

const QUESTION = 'Do you want two packets of tea? Press 1 after the prompt.';
const [ASKED = '', PRESS = ''] = sentencesOf(QUESTION);
const LINE = 'That may have come too early.';
const NOTE = 'One moment please.';

/** A line that the socket takes: its ID and its text. */
type Line = readonly [id: string, text: string];
const A: Line = ['a', QUESTION];
const B: Line = ['b', LINE];
const C: Line = ['c', NOTE];

/** What happens on a call, in order: a line is sent, or a message comes. */
type Step = Line | Wire;
const isLine = (step: Step): step is Line => Array.isArray(step);

function play(call: TrackedCall, steps: readonly Step[]): void {
  for (const step of steps) {
    if (isLine(step)) call.send(step);
    else call.hear(step);
  }
}

function after(...steps: readonly Step[]): TrackedCall {
  const call = trackedCall();
  play(call, steps);
  return call;
}

const still = (call: TrackedCall, ...ids: readonly string[]): (boolean | undefined)[] =>
  ids.map((id) => call.tracker.stillToBeHeard?.(id as UtteranceId));

/** The caller says yes, and the platform cuts nothing off for it. */
const SPOKEN_OVER: readonly Wire[] = [CALLER_ON, prompt('Yes', false), CALLER_OFF, prompt('Yes')];

const info = (name: string, value?: unknown): Wire =>
  value === undefined ? { type: 'info', name } : { type: 'info', name, value };

describe('[T06] a line that is certainly still to be heard, or being heard', () => {
  /**
   * How a call comes there, which lines are certain then and which are not, and what the platform
   * sends when the call goes on with nothing out of place: every line that is certain is then heard to
   * its end.
   */
  const STATES: readonly {
    readonly name: string;
    readonly steps: readonly Step[];
    readonly certain: readonly string[];
    readonly not?: readonly string[];
    readonly rest: readonly Wire[];
  }[] = [
    {
      name: 'it was just sent, and nothing plays',
      steps: [A],
      certain: ['a'],
      rest: playedOut(QUESTION),
    },
    {
      name: 'two lines were sent, and nothing plays',
      steps: [B, A],
      certain: ['b', 'a'],
      rest: playedOut(LINE, QUESTION),
    },
    {
      name: 'its stretch has opened, and no piece was reported',
      steps: [A, SPEECH_ON],
      certain: ['a'],
      rest: [piece(ASKED), piece(PRESS), SPEECH_OFF],
    },
    {
      name: 'its question was reported as played, and the sentence after it not',
      steps: [A, SPEECH_ON, piece(ASKED)],
      certain: ['a'],
      rest: [piece(PRESS), SPEECH_OFF],
    },
    {
      name: 'a part of a sentence was reported as played',
      steps: [A, SPEECH_ON, piece('Do you want')],
      certain: ['a'],
      rest: [piece('two packets of tea? Press 1 after the prompt.'), SPEECH_OFF],
    },
    {
      name: 'all of it was reported as played, and its stretch has not closed',
      steps: [A, SPEECH_ON, piece(ASKED), piece(PRESS)],
      certain: ['a'],
      rest: [SPEECH_OFF],
    },
    {
      name: 'another line plays, and it was sent into the same stretch',
      steps: [A, SPEECH_ON, piece(ASKED), B, C],
      certain: ['a', 'b', 'c'],
      rest: [piece(PRESS), piece(LINE), piece(NOTE), SPEECH_OFF],
    },
    {
      name: 'the caller speaks before its first sound, and the platform cuts nothing off',
      steps: [A, ...SPOKEN_OVER],
      certain: ['a'],
      rest: playedOut(QUESTION),
    },
    {
      name: 'the caller speaks while it plays, and the platform cuts nothing off',
      steps: [A, SPEECH_ON, piece(ASKED), ...SPOKEN_OVER],
      certain: ['a'],
      rest: [piece(PRESS), SPEECH_OFF],
    },
    {
      name: 'it was sent after a line that was heard to its end',
      steps: [A, ...playedOut(QUESTION), B],
      certain: ['b'],
      not: ['a'],
      rest: playedOut(LINE),
    },
    {
      name: 'it was sent after a line that the voice of the caller cut off',
      steps: [A, SPEECH_ON, CALLER_ON, ...cutOff('Do you'), CALLER_OFF, B],
      certain: ['b'],
      not: ['a'],
      rest: playedOut(LINE),
    },
    {
      name: 'it was sent after a key, which has cut off the line before it with a part to come',
      steps: [A, SPEECH_ON, keyPress(), B, ...cutOff('Do you')],
      certain: ['b'],
      not: ['a'],
      rest: playedOut(LINE),
    },
    {
      name: 'a key came in silence, before it was sent',
      steps: [keyPress(), A],
      certain: ['a'],
      rest: playedOut(QUESTION),
    },
    {
      name: 'an earlier line may still be played before it, and nothing plays yet',
      steps: [A, PLATFORM_ERROR, B],
      certain: ['b'],
      not: ['a'],
      rest: playedOut(QUESTION, LINE),
    },
    {
      name: 'an earlier line may still be played before it, and does not come',
      steps: [A, PLATFORM_ERROR, B],
      certain: ['b'],
      not: ['a'],
      rest: playedOut(LINE),
    },
    {
      name: 'an earlier line is played before it, in the same stretch',
      steps: [A, PLATFORM_ERROR, B, SPEECH_ON, piece(ASKED)],
      certain: ['b'],
      not: ['a'],
      rest: [piece(PRESS), piece(LINE), SPEECH_OFF],
    },
    {
      name: 'it was sent once the stretch before it had closed out of its order, and has opened since',
      steps: [A, SPEECH_ON, SPEECH_OFF, B, SPEECH_ON],
      certain: ['b'],
      not: ['a'],
      rest: [piece(LINE), SPEECH_OFF],
    },
    {
      name: 'a line before it came into doubt while that waited, and it was sent as that one played',
      steps: [A, SPEECH_OFF, SPEECH_ON, B],
      certain: ['b'],
      not: ['a'],
      rest: [piece(ASKED), piece(PRESS), piece(LINE), SPEECH_OFF],
    },
  ];

  it.each(STATES)(
    '[T06] $name: it is so, the answer is unknown all the same, and the line is heard when the call goes on',
    ({ steps, certain, not = [], rest }) => {
      const call = after(...steps);
      const so = certain.map(() => true);
      expect(still(call, ...certain)).toEqual(so);
      expect(still(call, ...not)).toEqual(not.map(() => false));
      expect(call.answers(...certain)).toEqual(certain.map(() => 'unknown'));

      for (const wire of rest.slice(0, -1)) {
        call.hear(wire);
        expect(still(call, ...certain), 'until its stretch closes').toEqual(so);
      }
      call.hear(...rest.slice(-1));
      expect(call.answers(...certain)).toEqual(certain.map(() => 'finished'));
      expect(still(call, ...certain, ...not)).toEqual([...certain, ...not].map(() => false));
    },
  );
});

describe('[T06] a line of which it is not certain', () => {
  /** What leaves a doubt about a line, both while it waits and while it plays. */
  const COMES: readonly { readonly what: string; readonly wires: readonly Wire[] }[] = [
    { what: 'an end of speech', wires: [SPEECH_OFF] },
    { what: 'an interrupt', wires: [INTERRUPT] },
    { what: 'an interrupt while the caller speaks', wires: [CALLER_ON, INTERRUPT] },
    { what: 'a platform error', wires: [PLATFORM_ERROR] },
    { what: 'a key', wires: [keyPress()] },
    { what: 'a 1', wires: [keyPress('1')] },
    { what: 'an agentSpeaking of another value', wires: [info('agentSpeaking', 'ON')] },
    { what: 'an agentSpeaking with no value', wires: [info('agentSpeaking')] },
    { what: 'an agentSpeaking with one field more', wires: [{ ...SPEECH_ON, more: 1 }] },
    { what: 'a tokensPlayed of another value', wires: [info('tokensPlayed', 1)] },
    { what: 'a tokensPlayed with no text', wires: [info('tokensPlayed')] },
    { what: 'a clientSpeaking of another value', wires: [info('clientSpeaking', 'yes')] },
    { what: 'a clientSpeaking with one field more', wires: [{ ...CALLER_OFF, more: 1 }] },
    { what: 'an event of another name', wires: [info('somethingElse', 'on')] },
    { what: 'a message of another type', wires: [{ type: 'other' }] },
  ];
  const WAITING = [...COMES, { what: 'a piece with no speech open', wires: [piece(ASKED)] }];
  const PLAYING = [
    ...COMES,
    { what: 'a second beginning of speech', wires: [SPEECH_ON] },
    { what: 'an end of speech with no piece right before it', wires: [CALLER_ON, SPEECH_OFF] },
    { what: 'all of a cut-off', wires: cutOff('Press') },
    { what: 'a piece in other words', wires: [piece('Your total is ten rupees.')] },
    { what: 'the same piece once more', wires: [piece(ASKED)] },
    { what: 'more than was sent', wires: [piece(PRESS), piece('Thank you.')] },
  ];

  /** The line was certain before, and whatever is played later does not make it certain again. */
  const doubted = (call: TrackedCall, wires: readonly Wire[]): void => {
    expect(still(call, 'a'), 'before it').toEqual([true]);
    call.hear(...wires);
    expect(still(call, 'a')).toEqual([false]);
    for (const wire of playedOut(QUESTION)) {
      call.hear(wire);
      expect(still(call, 'a'), 'and later').toEqual([false]);
    }
    // The doubt was about what had been sent by then alone.
    call.send(B);
    expect(still(call, 'a', 'b')).toEqual([false, true]);
  };

  it.each(WAITING)('[T06] $what came while it waited for its sound', ({ wires }) => {
    doubted(after(A), wires);
  });

  it.each(PLAYING)('[T06] $what came while it played', ({ wires }) => {
    doubted(after(A, SPEECH_ON, piece(ASKED)), wires);
  });

  it('[T06] a piece that does not fit is not made good by a line sent later that would fit it', () => {
    const call = after(A, SPEECH_ON, piece(ASKED), piece(PRESS), piece(LINE));
    expect(still(call, 'a')).toEqual([false]);
    call.send(B);
    expect(still(call, 'a', 'b')).toEqual([false, false]);
  });

  it('[T06] it was never sent', () => {
    expect(still(after(), 'a')).toEqual([false]);
    expect(still(after(B), 'a')).toEqual([false]);
    expect(still(after(B, SPEECH_ON), 'a')).toEqual([false]);
  });

  it('[T06] it has been heard to its end, also once that is taken back', () => {
    const call = after(A, ...playedOut(QUESTION));
    expect(call.answers('a')).toEqual(['finished']);
    expect(still(call, 'a')).toEqual([false]);
    call.hear(SPEECH_OFF);
    expect(call.takenBack()).toEqual(['a unknown order']);
    expect(call.answers('a')).toEqual(['unknown']);
    expect(still(call, 'a')).toEqual([false]);
  });

  it('[T06] it was cut off, while it played or before its first sound', () => {
    for (const call of [
      after(A, SPEECH_ON, CALLER_ON, ...cutOff('Do you')),
      after(A, CALLER_ON, INTERRUPT),
    ]) {
      expect(call.answers('a')).toEqual(['interrupted']);
      expect(still(call, 'a')).toEqual([false]);
    }
  });

  it('[T06] a key came while the lines it waits with did, before or after it was sent, also once their stretch has opened', () => {
    const call = after(A, keyPress(), B);
    expect(still(call, 'a', 'b')).toEqual([false, false]);
    play(call, [SPEECH_ON, C]);
    expect(still(call, 'a', 'b', 'c')).toEqual([false, false, false]);
    call.hear(piece(ASKED));
    expect(still(call, 'a', 'b', 'c')).toEqual([false, false, false]);
  });

  it('[T06] it was sent after a key, and the cut-off by that key is not complete, message by message', () => {
    const call = after(A, SPEECH_ON, piece(ASKED), keyPress(), B);
    expect(still(call, 'a', 'b')).toEqual([false, false]);
    call.hear(SPEECH_OFF);
    expect(still(call, 'a', 'b')).toEqual([false, false]);
    call.hear(piece('Press'));
    expect(still(call, 'a', 'b')).toEqual([false, false]);
    call.hear(INTERRUPT);
    expect(still(call, 'a', 'b')).toEqual([false, true]);
  });

  it.each<{ readonly what: string; readonly wires: readonly Wire[] }>([
    { what: 'a second key came before that', wires: [keyPress(), ...cutOff('Press')] },
    { what: 'all of the line before it had been played', wires: [piece(PRESS), ...cutOff('')] },
    { what: 'its own words may have begun', wires: cutOff(`${PRESS} That may`) },
    { what: 'the caller spoke, which may be what cut in', wires: [CALLER_ON, ...cutOff('Press')] },
    { what: 'the last piece of the cut-off did not come', wires: [SPEECH_OFF, INTERRUPT] },
    { what: 'speech began again before the cut-off was over', wires: [SPEECH_OFF, SPEECH_ON] },
    { what: 'speech began again with no end before it', wires: [SPEECH_ON] },
    { what: 'the closing event cannot be read', wires: [info('agentSpeaking', 'OFF')] },
    { what: 'a platform error came', wires: [PLATFORM_ERROR, ...cutOff('Press')] },
    { what: 'an unknown event came', wires: [info('somethingElse'), ...cutOff('Press')] },
  ])('[T06] it was sent after a key while speech went on, and $what', ({ wires }) => {
    const call = after(A, SPEECH_ON, piece(ASKED), keyPress(), B, ...wires);
    expect(still(call, 'a', 'b')).toEqual([false, false]);
    expect(call.answers('b')).toEqual(['unknown']);
  });

  it('[T06] it was sent into a stretch that was not seen to close before speech began again', () => {
    const call = after(A, SPEECH_ON, piece(ASKED), B);
    expect(still(call, 'a', 'b')).toEqual([true, true]);
    call.hear(SPEECH_ON);
    expect(still(call, 'a', 'b')).toEqual([false, false]);
    call.hear(piece(LINE));
    expect(still(call, 'a', 'b')).toEqual([false, false]);
    // One that is sent now belongs to the stretch that is open, in which nothing is out of place.
    call.send(C);
    expect(still(call, 'a', 'b', 'c')).toEqual([false, false, true]);
  });

  it('[T06] it was sent between the closing event and the rest of a cut-off by the voice of the caller', () => {
    const call = after(A, SPEECH_ON, CALLER_ON, SPEECH_OFF, B, piece('Do you'), INTERRUPT);
    expect(call.answers('a')).toEqual(['interrupted']);
    expect(still(call, 'a', 'b')).toEqual([false, false]);
  });

  it('[T06] a key came among the lines that waited, their stretch was cut off as it opened, and it was sent before that was over', () => {
    const call = after(A, keyPress(), SPEECH_ON, SPEECH_OFF, B, piece(''), INTERRUPT);
    expect(still(call, 'a', 'b')).toEqual([false, false]);
  });

  it('[T06] a listener that is told of an answer taken back finds the line that waits in doubt already', () => {
    const call = after(A, ...playedOut(QUESTION), B);
    const found: (boolean | undefined)[] = [];
    call.tracker.onChange(() => {
      found.push(...still(call, 'a', 'b'));
    });
    expect(still(call, 'a', 'b')).toEqual([false, true]);
    call.hear(SPEECH_OFF);
    expect(call.takenBack()).toHaveLength(1);
    expect(found).toEqual([false, false]);
  });
});

describe('[T06] who can tell whether a line is still to be heard', () => {
  it('[T06] no tracker but the one that follows the events of the call', () => {
    expect('stillToBeHeard' in createFailClosedPlaybackTracker()).toBe(false);
    expect('stillToBeHeard' in createScriptedPlaybackTracker()).toBe(false);
    expect('stillToBeHeard' in trackedCall().tracker).toBe(true);
  });

  it('[T06] asking gives no answer, tells no listener and logs nothing', () => {
    const call = after(A, SPEECH_ON, piece(ASKED));
    const before = call.capture.records().length;
    for (let asked = 0; asked < 5; asked += 1) {
      expect(still(call, 'a', 'b')).toEqual([true, false]);
    }
    expect(call.capture.records()).toHaveLength(before);
    expect(call.told).toEqual([]);
    expect(call.answers('a')).toEqual(['unknown']);
    call.hear(piece(PRESS), SPEECH_OFF);
    expect(call.told).toEqual(['a finished']);
    expect(call.judged()).toEqual(['a finished played']);
  });
});
