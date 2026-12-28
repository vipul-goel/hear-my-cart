import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import {
  createLineCapture,
  createLogger,
  joinSeparatedDigits,
  type LineCapture,
} from '../../../logging/index.js';
import { SPEECH_EVENT_NAMES, relayMessages } from '../../twilio/messages/index.js';
import type { RelayCallMessage } from '../../twilio/types.js';
import { lettersFor } from '../ids.js';
import type { PlaybackTracker, SentUtterance, UtteranceId } from '../types.js';
import {
  MAX_RECORDED_SHAPES,
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  createPlaybackTracker,
  createScriptedPlaybackTracker,
} from './index.js';

/** An inbound message as the socket would hand it over, parsed from a wire frame. */
function inbound(wire: Record<string, unknown>): RelayCallMessage {
  const message = relayMessages.parseInbound(JSON.stringify(wire));
  if (message.type === 'setup') throw new Error('not a call message');
  return message;
}

function sent(id: string, text = 'Press 1 after the prompt.'): SentUtterance {
  return { id: id as UtteranceId, priority: 'answer', text, sentAt: 1_000 };
}

function deps(capture: LineCapture = createLineCapture()) {
  const scheduler = createFakeScheduler(1_000_000);
  return { clock: scheduler, logger: createLogger({ destination: capture.destination }) };
}

/** Event messages that a careless reading might take as "playback finished". */
const LOOKS_FINISHED: readonly Record<string, unknown>[] = [
  { type: 'info', name: 'agentSpeaking', value: 'off' },
  { type: 'info', name: 'tokensPlayed', value: 'Press 1 after the prompt.' },
  { type: 'info', event: 'playbackFinished', utterance: 'ua' },
  { type: 'agentSpeaking', value: false },
  { type: 'tokensPlayed', last: true },
];

describe('[T06] fail-closed playback tracker', () => {
  it('[T06] answers unknown for every utterance and never calls a listener', () => {
    const tracker = createFailClosedPlaybackTracker();
    const heard: UtteranceId[] = [];
    tracker.onChange((id) => heard.push(id));
    expect(tracker.variant).toBe('fail-closed');
    expect(tracker.answer('ua' as UtteranceId)).toBe('unknown');
    // Sending the last token is never taken as proof that playback finished.
    tracker.utteranceSent(sent('ua'));
    for (const wire of LOOKS_FINISHED) tracker.observe(inbound(wire));
    tracker.observe(inbound({ type: 'interrupt' }));
    expect(tracker.answer('ua' as UtteranceId)).toBe('unknown');
    expect(heard).toEqual([]);
  });

  it('[T06] records each event shape once, with every value removed', () => {
    const tracker = createFailClosedPlaybackTracker();
    tracker.observe(inbound({ type: 'info', name: 'agentSpeaking', value: '48151' }));
    tracker.observe(inbound({ type: 'info', name: 'clientSpeaking', value: 'on' }));
    tracker.observe(inbound({ type: 'tokensPlayed', value: 'Your code is 4815' }));
    tracker.observe(inbound({ type: 'dtmf', digit: '4' }));
    tracker.observe(inbound({ type: 'prompt', voicePrompt: 'one two three four', last: true }));
    expect(tracker.observedShapes()).toEqual([
      { reportedType: null, fieldNames: ['name', 'value'] },
      { reportedType: 'tokensPlayed', fieldNames: ['type', 'value'] },
    ]);
    expect(JSON.stringify(tracker.observedShapes())).not.toMatch(/\p{Nd}|Speaking|code/u);
  });

  it('[T06] keeps a bounded number of distinct shapes', () => {
    const tracker = createFailClosedPlaybackTracker();
    for (let index = 1; index <= MAX_RECORDED_SHAPES + 10; index += 1) {
      tracker.observe(inbound({ type: 'info', ['field' + lettersFor(index)]: true }));
    }
    expect(tracker.observedShapes()).toHaveLength(MAX_RECORDED_SHAPES);
  });
});

describe('[T06] scripted playback tracker', () => {
  it('[T06] is not finished from the send until the test says so', () => {
    const tracker = createScriptedPlaybackTracker();
    expect(tracker.variant).toBe('scripted');
    expect(tracker.answer('ua' as UtteranceId)).toBe('not-finished');
    tracker.utteranceSent(sent('ua'));
    expect(tracker.answer('ua' as UtteranceId)).toBe('not-finished');
    tracker.finish('ua' as UtteranceId);
    expect(tracker.answer('ua' as UtteranceId)).toBe('finished');
  });

  it('[T06] finish and interrupt act on the utterance sent most recently by default', () => {
    const tracker = createScriptedPlaybackTracker();
    tracker.utteranceSent(sent('ua'));
    tracker.utteranceSent(sent('ub'));
    expect(tracker.lastSent()?.id).toBe('ub');
    expect(tracker.sent().map((utterance) => utterance.id)).toEqual(['ua', 'ub']);
    tracker.interrupt();
    expect(tracker.answer('ub' as UtteranceId)).toBe('interrupted');
    expect(tracker.answer('ua' as UtteranceId)).toBe('not-finished');
    tracker.finish();
    expect(tracker.answer('ub' as UtteranceId)).toBe('finished');
  });

  it('[T06] calls listeners synchronously inside finish and interrupt', () => {
    const tracker = createScriptedPlaybackTracker();
    const heard: string[] = [];
    const remove = tracker.onChange((id) => heard.push(`${id}:${tracker.answer(id)}`));
    tracker.utteranceSent(sent('ua'));
    tracker.finish('ua' as UtteranceId);
    expect(heard).toEqual(['ua:finished']);
    remove();
    tracker.interrupt('ua' as UtteranceId);
    expect(heard).toEqual(['ua:finished']);
  });

  it('[T06] throws for an utterance that was never sent', () => {
    const tracker = createScriptedPlaybackTracker();
    expect(() => tracker.finish()).toThrow();
    expect(() => tracker.interrupt()).toThrow();
    tracker.utteranceSent(sent('ua'));
    expect(() => tracker.finish('zz' as UtteranceId)).toThrow();
    expect(() => tracker.interrupt('zz' as UtteranceId)).toThrow();
    expect(tracker.lastSent()?.id).toBe('ua');
  });

  it('[T06] ignores every inbound message', () => {
    const tracker = createScriptedPlaybackTracker();
    tracker.utteranceSent(sent('ua'));
    for (const wire of LOOKS_FINISHED) tracker.observe(inbound(wire));
    tracker.observe(inbound({ type: 'interrupt' }));
    expect(tracker.answer('ua' as UtteranceId)).toBe('not-finished');
    expect(tracker.observedShapes()).toEqual([]);
  });

  it('[T06] a listener that throws does not keep the others from hearing', () => {
    const tracker = createScriptedPlaybackTracker();
    const heard: string[] = [];
    tracker.onChange(() => {
      throw new Error('listener failed');
    });
    tracker.onChange((id) => heard.push(id));
    tracker.utteranceSent(sent('ua'));
    expect(() => tracker.finish()).toThrow('listener failed');
    expect(heard).toEqual(['ua']);
  });
});

describe('[T06] event-observing playback tracker', () => {
  it('[T06] knows the three events about speech that live calls have shown, and no other', () => {
    expect(SPEECH_EVENT_NAMES).toEqual(['agentSpeaking', 'tokensPlayed', 'clientSpeaking']);
  });

  it('[T06] answers unknown for every untaught event, and never finished', () => {
    const tracker = createEventPlaybackTracker(deps());
    const heard: UtteranceId[] = [];
    tracker.onChange((id) => heard.push(id));
    expect(tracker.variant).toBe('event');
    tracker.utteranceSent(sent('ua'));
    for (const wire of LOOKS_FINISHED) tracker.observe(inbound(wire));
    expect(tracker.answer('ua' as UtteranceId)).toBe('unknown');
    expect(heard).toEqual([]);
  });

  it('[T06] reads the interrupt message as evidence about no utterance', () => {
    const tracker = createEventPlaybackTracker(deps());
    tracker.utteranceSent(sent('ua'));
    tracker.observe(
      inbound({
        type: 'interrupt',
        utteranceUntilInterrupt: 'Press 1 after the prompt.',
        durationUntilInterruptMs: 900,
      }),
    );
    expect(tracker.answer('ua' as UtteranceId)).toBe('unknown');
    expect(tracker.observedShapes()).toEqual([]);
  });

  it('[T15] records new event shapes and logs each once, with names only', () => {
    const capture = createLineCapture();
    const tracker = createEventPlaybackTracker(deps(capture));
    tracker.observe(inbound({ type: 'info', name: 'tokensPlayed', value: 'code 4815 16' }));
    tracker.observe(inbound({ type: 'info', name: 'tokensPlayed', value: 'code 2342' }));
    tracker.observe(inbound({ type: 'speakerEvent', speaker: 'caller 4815' }));
    expect(tracker.observedShapes()).toEqual([
      { reportedType: null, fieldNames: ['name', 'value'] },
      { reportedType: 'speakerEvent', fieldNames: ['speaker', 'type'] },
    ]);
    const records = capture.records();
    expect(records.map((record) => record.event)).toEqual([
      'playbackEventShape',
      'playbackEventShape',
    ]);
    expect(records[0]).toMatchObject({ relayType: 'info', fieldNames: ['name', 'value'] });
    const text = joinSeparatedDigits(capture.textWithoutOwnedNumbers());
    expect(text).not.toMatch(/\p{Nd}{4,}/u);
    expect(text).not.toContain('tokensPlayed');
    expect(text).not.toContain('caller');
  });
});

describe('[T06] event-observing tracker: how the platform’s events are read', () => {
  const ON = { type: 'info', name: 'agentSpeaking', value: 'on' };
  const PLAYED = { type: 'info', name: 'tokensPlayed', value: 'Press 1 after the prompt.' };
  const OFF = { type: 'info', name: 'agentSpeaking', value: 'off' };

  function eventTracker(): {
    tracker: PlaybackTracker;
    heard: UtteranceId[];
    capture: LineCapture;
    observe: (...wires: readonly Record<string, unknown>[]) => void;
  } {
    const capture = createLineCapture();
    const tracker = createEventPlaybackTracker(deps(capture));
    const heard: UtteranceId[] = [];
    tracker.onChange((id) => heard.push(id));
    return {
      tracker,
      heard,
      capture,
      observe: (...wires) => {
        for (const wire of wires) tracker.observe(inbound(wire));
      },
    };
  }

  it('[T06] exactly matching events settle a sent utterance and tell the listeners', () => {
    const { tracker, heard, observe } = eventTracker();
    tracker.utteranceSent(sent('ua'));
    observe(ON, PLAYED, OFF);
    expect(tracker.answer('ua' as UtteranceId)).toBe('finished');
    expect(heard).toEqual(['ua']);
  });

  it('[T06] a partly matching event never settles anything', () => {
    for (const closing of [
      { type: 'info', name: 'agentSpeaking' },
      { ...OFF, extra: 1 },
      { ...OFF, '4': 1 },
      { type: 'agentSpeaking', value: 'off' },
      { type: 'info', name: 'agentSpeaking', value: { state: 'off' } },
    ]) {
      const { tracker, heard, observe } = eventTracker();
      tracker.utteranceSent(sent('ua'));
      observe(ON, PLAYED, closing);
      expect(tracker.answer('ua' as UtteranceId)).toBe('unknown');
      // Nor does the exact event, once the other one has come in its place.
      observe(OFF);
      expect(tracker.answer('ua' as UtteranceId)).toBe('unknown');
      expect(heard).toEqual([]);
    }
  });

  it('[T06] evidence for an utterance never sent, or already settled, is ignored', () => {
    const { tracker, heard, observe } = eventTracker();
    observe(ON, PLAYED, OFF);
    expect(tracker.answer('ua' as UtteranceId)).toBe('unknown');
    tracker.utteranceSent(sent('ua'));
    observe(ON, { type: 'info', name: 'clientSpeaking', value: 'on' });
    observe(OFF, { ...PLAYED, value: 'Press' }, { type: 'interrupt' });
    observe(ON, PLAYED, OFF);
    expect(tracker.answer('ua' as UtteranceId)).toBe('interrupted');
    expect(heard).toEqual(['ua']);
  });

  it('[T06] a message whose reading throws, and an event with a nonsense value, give no evidence', () => {
    const unreadable = {
      get type(): never {
        throw new Error('cannot read 48151');
      },
    } as unknown as RelayCallMessage;
    const { tracker, heard, capture, observe } = eventTracker();
    tracker.utteranceSent(sent('ua'));
    observe(ON, PLAYED);
    expect(() => tracker.observe(unreadable)).not.toThrow();
    observe(PLAYED, OFF);
    expect(tracker.answer('ua' as UtteranceId)).toBe('unknown');
    tracker.utteranceSent(sent('ub'));
    observe(ON, PLAYED, { type: 'info', name: 'agentSpeaking', value: 'maybe' });
    expect(tracker.answer('ub' as UtteranceId)).toBe('unknown');
    expect(heard).toEqual([]);
    expect(capture.records().map((record) => record.event)).toContain('playbackEventUnread');
    expect(capture.textWithoutOwnedNumbers()).not.toContain('cannot read');
    expect(capture.textWithoutOwnedNumbers()).not.toContain('maybe');
  });
});

describe('[T06] building the configured tracker', () => {
  it('[T06] builds the fail-closed and the event-observing trackers by name', () => {
    expect(createPlaybackTracker('fail-closed', deps()).variant).toBe('fail-closed');
    expect(createPlaybackTracker('event', deps()).variant).toBe('event');
  });

  it('[T06] can never build the scripted tracker: any other name fails closed', () => {
    const capture = createLineCapture();
    const tracker = createPlaybackTracker('scripted' as 'event', deps(capture));
    expect(tracker.variant).toBe('fail-closed');
    expect(tracker.answer('ua' as UtteranceId)).toBe('unknown');
    expect(capture.records().map((record) => record.event)).toEqual(['playbackTrackerUnknown']);
  });
});
