import { describe, expect, it } from 'vitest';

import {
  CALLER_OFF,
  CALLER_ON,
  INTERRUPT,
  PLATFORM_ERROR,
  SPEECH_OFF,
  SPEECH_ON,
  cutOff,
  inbound,
  keyPress,
  piece,
  playedOut,
  prompt,
  type Wire,
} from '../playback/test-support.js';
import type { SpeechPriority, UtteranceId } from '../types.js';
import { TRACKERS, harness, type CallHarness } from './test-support.js';
import { createUnheardSpeech } from './unheard.js';

/*
 * Which lines the caller's voice surely cut off before any of them was heard, and a line said beside
 * the conversation (docs/FEATURES.md, F08; docs/TRD.md, sections 9 and 20).
 */

/**
 * Lines sent (as texts, or with a priority of their own) and messages, in order; gives the lines
 * that then count as never heard.
 */
type Step = string | Wire | { readonly line: string; readonly priority: SpeechPriority };
function unheardAfter(...steps: readonly Step[]): string[] {
  const speech = createUnheardSpeech();
  const sent: string[] = [];
  for (const step of steps) {
    if (typeof step === 'string') {
      speech.utteranceSent(step as UtteranceId, 'answer');
      sent.push(step);
      continue;
    }
    if ('line' in step) {
      speech.utteranceSent(step.line as UtteranceId, step.priority as SpeechPriority);
      sent.push(step.line as string);
      continue;
    }
    speech.observe(inbound(step));
    if (step.type === 'interrupt') speech.cutByVoice();
  }
  return sent.filter((id) => speech.has(id as UtteranceId));
}

const HEARD = ['welcome', ...playedOut('Welcome.')] as const;
/** The event in a form that cannot be read. */
const ODD_EVENT: Wire = { type: 'info', name: 'agentSpeaking', value: 'maybe', more: 1 };

describe('[F08] which lines count as never heard', () => {
  it('[F08] a line with only the caller’s speech and an interrupt after it', () => {
    expect(unheardAfter(...HEARD, 'a', CALLER_ON, INTERRUPT)).toEqual(['a']);
    expect(unheardAfter(...HEARD, 'a', 'b', INTERRUPT)).toEqual(['a', 'b']);
  });

  it('[F08] it stays so through the caller’s words, and while a later line is sent and played', () => {
    const lost = [...HEARD, 'a', CALLER_ON, INTERRUPT, CALLER_OFF, prompt('hello')];
    expect(unheardAfter(...lost)).toEqual(['a']);
    expect(unheardAfter(...lost, 'b', ...playedOut('One moment.'))).toEqual(['a']);
    expect(unheardAfter(...lost, 'b', INTERRUPT)).toEqual(['a', 'b']);
  });

  it.each<SpeechPriority>(['outcome', 'safety'])(
    '[F08] a line of the %s priority sent after it settles it, before the interrupt or after',
    (priority) => {
      const later = { line: 'b', priority };
      expect(unheardAfter(...HEARD, 'a', INTERRUPT, later)).toEqual([]);
      expect(unheardAfter(...HEARD, 'a', later, INTERRUPT)).toEqual(['b']);
      expect(unheardAfter(...HEARD, later, 'a', INTERRUPT)).toEqual(['b', 'a']);
    },
  );

  it('[F08] an alert sent after it leaves it as it was', () => {
    const alert = { line: 'b', priority: 'alert' } as const;
    expect(unheardAfter(...HEARD, 'a', INTERRUPT, alert)).toEqual(['a']);
  });

  it.each<readonly [string, readonly (string | Wire)[]]>([
    ['nothing was cut off', [...HEARD, 'a', prompt('hello')]],
    ['it had begun to play', [...HEARD, 'a', SPEECH_ON, ...cutOff()]],
    ['it was sent while an earlier line played', [...HEARD, 'x', SPEECH_ON, 'a', ...cutOff()]],
    ['speech was reported to stop since', [...HEARD, 'a', SPEECH_OFF, INTERRUPT]],
    ['a piece was reported as played since', [...HEARD, 'a', piece('A'), INTERRUPT]],
    ['an event that cannot be read came since', [...HEARD, 'a', ODD_EVENT, INTERRUPT]],
    ['the platform has reported no speech on the call yet', ['a', CALLER_ON, INTERRUPT]],
    ['a key came before the interrupt', [...HEARD, 'a', keyPress(), INTERRUPT]],
    ['a key came after the interrupt', [...HEARD, 'a', INTERRUPT, keyPress()]],
    [
      'speech began after the interrupt with nothing newer sent',
      [...HEARD, 'a', INTERRUPT, SPEECH_ON],
    ],
  ])('[F08] not when %s', (_name, steps) => {
    expect(unheardAfter(...steps)).toEqual([]);
  });
});

/** The harness's call with its first line heard to its end. */
function heardCall(track: (typeof TRACKERS)[number]['track']): CallHarness {
  const h = harness(track);
  h.say('answer', 'Welcome.');
  h.send();
  h.hear(...playedOut('Welcome.'));
  h.fresh();
  return h;
}

describe.each(TRACKERS)('[F08] a call with $name', ({ track }) => {
  it('[F08] tells the flow of a line cut off by the voice before it began, and not of one that a key cut off', () => {
    const h = heardCall(track);
    const { speech } = h.session;
    const byVoice = speech.say({ priority: 'answer', render: () => 'Two packets.' });
    h.send();
    expect(speech.cutUnheard?.(byVoice)).toBe(false);
    h.hear(CALLER_ON, INTERRUPT);
    expect(speech.cutUnheard?.(byVoice)).toBe(true);

    const playing = speech.say({ priority: 'answer', render: () => 'Three packets.' });
    h.send();
    h.hear(SPEECH_ON, keyPress());
    const afterKey = speech.say({ priority: 'answer', render: () => 'The answer to the key.' });
    h.send();
    h.hear(...cutOff());
    expect(speech.cutUnheard?.(playing)).toBe(false);
    expect(speech.cutUnheard?.(afterKey)).toBe(false);
  });
});

describe('[F08] a line said beside the conversation', () => {
  const [{ track }] = TRACKERS as readonly [(typeof TRACKERS)[number]];
  const aside = (h: CallHarness): void => {
    h.session.speech.sayAside?.(() => 'One moment.');
    h.send();
  };

  it('[F03] is never the last answer that a repeat says', () => {
    const h = heardCall(track);
    aside(h);
    expect(h.fresh()).toEqual(['One moment.']);
    h.session.speech.repeat();
    h.send();
    expect(h.fresh()).toEqual(['Welcome.']);
  });

  it('[F08] is not said again after a platform error, and the line before it is, once', () => {
    const h = heardCall(track);
    h.say('answer', 'Two packets.');
    aside(h);
    expect(h.fresh()).toEqual(['Two packets.', 'One moment.']);
    h.hear(PLATFORM_ERROR);
    h.send();
    expect(h.fresh()).toEqual(['Two packets.']);
    h.hear(PLATFORM_ERROR);
    h.send();
    expect(h.fresh()).toEqual([]);
  });

  it('[F08] is not said while speech is paused, or once the end of the call was asked', () => {
    const h = heardCall(track);
    h.session.setPaused(true);
    aside(h);
    expect(h.fresh()).toEqual([]);
    h.session.setPaused(false);
    h.say('answer', 'Goodbye.');
    h.session.end();
    aside(h);
    expect(h.fresh()).toEqual(['Goodbye.']);
  });
});
