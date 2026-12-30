import { describe, expect, it } from 'vitest';

import {
  OBSERVED_CALLS,
  playedSteps,
  trackedCall,
  type ObservedCall,
  type PlayedStep,
  type TrackedCall,
} from './test-support.js';

/*
 * The event tracker over three live calls, message by message at the times they came, with made-up
 * texts. The logs of these three held no values: `on` and `off` are what later live calls have always
 * shown. What it must answer was worked out by hand from the order of the messages.
 */

interface Expected {
  readonly call: ObservedCall;
  readonly finished: string;
  readonly interrupted: string;
  readonly unknown: string;
  /** One log line for each stretch and for each cut before the audio, in order. */
  readonly judged: readonly string[];
  /** For each final prompt, by its time: when the caller had begun to speak, or null. */
  readonly began: Readonly<Record<number, number | null>>;
}

const EXPECTED: readonly Expected[] = [
  {
    call: OBSERVED_CALLS.first,
    finished: 'a e f g h i j k',
    interrupted: 'b c d',
    unknown: '',
    judged: [
      'ua finished played',
      'ud interrupted cutBeforeAudio',
      'ue finished played',
      'ug finished played',
      'ui finished played',
      'uk finished played',
    ],
    began: { 12728: null, 17877: 16044, 41159: 39371 },
  },
  {
    call: OBSERVED_CALLS.second,
    finished: 'h',
    interrupted: 'a b c d e f g',
    // The call ended before the stretch did.
    unknown: 'i j',
    judged: [
      'ua interrupted cutOff',
      'ud interrupted cutOff',
      'uf interrupted cutOff',
      'ug interrupted cutBeforeAudio',
      'uh finished played',
    ],
    began: { 16110: 15209, 18070: 17307, 47220: 46573 },
  },
  {
    call: OBSERVED_CALLS.third,
    finished: 'g h i l',
    interrupted: 'a b c d e f j k',
    unknown: '',
    judged: [
      'ua interrupted cutOff',
      'uc interrupted cutOff',
      'uf interrupted cutOff',
      'ug finished played',
      'ui finished played',
      'uk interrupted cutOff',
      'ul finished played',
    ],
    began: { 27123: null, 28747: null, 32004: 31441, 36506: 35698, 39092: 38543 },
  },
];

const idsOf = (lines: string): string[] =>
  lines === '' ? [] : lines.split(' ').map((line) => `u${line}`);

/** Plays a live call to a tracker at the times of its steps. */
function play(
  call: ObservedCall,
  after: (step: PlayedStep, tracked: TrackedCall) => void = () => undefined,
): TrackedCall {
  const tracked = trackedCall(0);
  for (const step of playedSteps(call)) {
    tracked.scheduler.advanceBy(step.at - tracked.scheduler.now());
    if ('send' in step) tracked.send(step.send);
    else tracked.hear(step.hear);
    after(step, tracked);
  }
  return tracked;
}

describe('[T06] event tracker: three live calls', () => {
  it.each(EXPECTED)(
    '[T06] $call.name: each line gets the answer that the order of the messages gives it, and the log says why',
    ({ call, finished, interrupted, unknown, judged }) => {
      const tracked = play(call);
      const everyOne = (lines: string, answer: string): void => {
        for (const id of idsOf(lines)) expect(tracked.answers(id), id).toEqual([answer]);
      };
      everyOne(finished, 'finished');
      everyOne(interrupted, 'interrupted');
      everyOne(unknown, 'unknown');
      expect(tracked.judged()).toEqual(judged);
      // The three lists hold every line of the call.
      const sent = call.steps.filter((step) => step.includes(' send ')).length;
      expect([finished, interrupted, unknown].flatMap(idsOf)).toHaveLength(sent);
    },
  );

  it.each(EXPECTED)(
    '[T06] $call.name: a line is finished exactly as its stretch closes, not sooner and not later',
    ({ call, finished }) => {
      const seen: string[] = [];
      play(call, (step, tracked) => {
        for (const line of tracked.told.slice(seen.length)) {
          seen.push(line);
          if (!line.endsWith(' finished')) continue;
          expect('hear' in step ? step.hear : null, line).toMatchObject({
            name: 'agentSpeaking',
            value: 'off',
          });
        }
      });
      expect(seen.filter((line) => line.endsWith(' finished'))).toEqual(
        idsOf(finished).map((id) => `${id} finished`),
      );
    },
  );

  it.each(EXPECTED)(
    '[T06] $call.name: after each final prompt the tracker says when the caller began to speak, or that it is not known',
    ({ call, began }) => {
      const seen: Record<number, number | null> = {};
      play(call, (step, { tracker }) => {
        if ('hear' in step && step.hear.type === 'prompt') {
          seen[step.at] = tracker.callerSpeechStartedAt();
        }
      });
      expect(seen).toEqual(began);
    },
  );
});
