import { describe, expect, it } from 'vitest';

import { speechEventOf } from '../../twilio/messages/index.js';
import type { UtteranceId } from '../types.js';
import { createFailClosedPlaybackTracker } from './index.js';
import {
  fixtureSequences,
  inbound,
  sentLine,
  trackedCall,
  type FixtureSequence,
} from './test-support.js';

/*
 * The sequences in `fixtures/relay/speech/`, played to the trackers a phone call can have
 * (docs/TEST_PLAN.md, T06 and T15). Their order and spacing are those of live calls; their values
 * are assumed and their texts made up.
 */

const SEQUENCES = fixtureSequences();
const linesOf = ({ answers }: FixtureSequence): string[] => Object.keys(answers);

describe('[T06] the event tracker on the recorded kinds of sequence', () => {
  it('[T06] there is one for each kind that live calls have shown', () => {
    expect(SEQUENCES.map(({ name }) => name)).toEqual([
      'caller-speech',
      'caller-speech-reported-late',
      'cut-before-audio',
      'joined-lines-played-out',
      'key-cut-answered-after-stop',
      'key-cut-answered-before-stop',
      'one-line-played-out',
      'voice-cut',
    ]);
  });

  it.each(SEQUENCES)(
    '[T06] $name: the file says what of it was seen on live calls and what was not',
    ({ note, steps }) => {
      const keys = steps.some((step) => 'hear' in step && step.hear.type === 'dtmf');
      expect(note).toBe(
        'Event names, fields, order and spacing as seen on live calls. The values on and off are ' +
          `assumed, and every text ${keys ? 'and key ' : ''}is made up.`,
      );
    },
  );

  it.each(SEQUENCES)(
    '[T06] $name: it gives the answer the fixture states for each line, none of them before that line was heard or cut off, and when the caller began to speak',
    (sequence) => {
      const { steps, answers, callerBeganAt } = sequence;
      const h = trackedCall();
      const start = h.scheduler.now();
      const sent: string[] = [];
      for (const step of steps) {
        h.scheduler.advanceBy(start + step.at - h.scheduler.now());
        if ('send' in step) {
          h.send(step.send);
          sent.push(step.send[0]);
          expect(h.answers(step.send[0])).toEqual(['unknown']);
        } else {
          h.hear(step.hear);
        }
      }
      expect(sent.sort()).toEqual(linesOf(sequence).sort());
      expect(h.answers(...Object.keys(answers))).toEqual(Object.values(answers));
      const began = h.tracker.callerSpeechStartedAt();
      expect(began === null ? null : began - start).toBe(callerBeganAt);
      // Each answer was given once, and nothing in the log says more than names and fixed words.
      expect([...h.told].sort()).toEqual(
        Object.entries(answers)
          .map(([line, answer]) => `${line} ${answer}`)
          .sort(),
      );
      const text = h.capture.textWithoutLoggerNumbers();
      for (const step of steps) {
        if ('send' in step) expect(text).not.toContain(step.send[1]);
      }
      expect(text).not.toContain('made-up');
    },
  );

  it.each(SEQUENCES)(
    '[T06] $name: without any one message of it, no line gets another answer than unknown or its own, and none is taken for finished without all the events of its speech',
    ({ steps, answers }) => {
      const speaking = steps.map((step) =>
        'hear' in step && step.hear.name === 'agentSpeaking' ? step.hear.value : null,
      );
      // Every line that is finished here is part of the last speech.
      const [from, to] = [speaking.lastIndexOf('on'), speaking.lastIndexOf('off')];
      for (const [missing, { at }] of steps.entries()) {
        if ('send' in (steps[missing] ?? {})) continue;
        const h = trackedCall();
        for (const [index, step] of steps.entries()) {
          if ('send' in step) h.send(step.send);
          else if (index !== missing) h.hear(step.hear);
        }
        for (const [line, answer] of Object.entries(answers)) {
          const where = `${line} without the message at ${String(at)}`;
          const spoiled = answer === 'finished' && missing >= from && missing <= to;
          expect(spoiled ? ['unknown'] : [answer, 'unknown'], where).toContain(h.answers(line)[0]);
        }
      }
    },
  );

  it.each(SEQUENCES)(
    '[T06] $name: every message is read as its own type, and every event about speech as what it says',
    ({ steps }) => {
      for (const step of steps) {
        if ('send' in step) continue;
        const message = inbound(step.hear);
        expect(message.type).toBe(step.hear.type);
        if (message.type === 'info') {
          expect(speechEventOf(message)?.kind).toMatch(/^(speaking|played)$/u);
        }
      }
    },
  );

  it.each(SEQUENCES)(
    '[T06] $name: the fail-closed tracker answers unknown for every line, all the way',
    (sequence) => {
      const tracker = createFailClosedPlaybackTracker();
      for (const step of sequence.steps) {
        if ('send' in step) tracker.utteranceSent(sentLine(...step.send));
        else tracker.observe(inbound(step.hear));
        for (const line of linesOf(sequence)) {
          expect(tracker.answer(line as UtteranceId)).toBe('unknown');
        }
      }
    },
  );
});
