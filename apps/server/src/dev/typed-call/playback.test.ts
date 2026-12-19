import { describe, expect, it } from 'vitest';

import type { SentUtterance, UtteranceId } from '../../voice/session/index.js';
import { relayMessages } from '../../voice/twilio/messages/index.js';
import { createTypedCallPlayback, type TypedCallPlayback } from './playback.js';

/*
 * The playback report of one typed call: which utterance a reported line number finishes, and
 * everything that finishes none.
 */

const idOf = (name: string): UtteranceId => name as UtteranceId;

function utterance(id: string, text: string): SentUtterance {
  return { id: idOf(id), priority: 'answer', text, sentAt: 0 };
}

/** Sends a line as the port and the speech queue do: the port first, then the queue's report. */
function say(playback: TypedCallPlayback, line: number, id: string): void {
  const text = `The words of ${id}.`;
  playback.lineSent(line, text);
  playback.tracker.utteranceSent(utterance(id, text));
}

function start() {
  const playback = createTypedCallPlayback();
  const changed: string[] = [];
  playback.tracker.onChange((id) => changed.push(id));
  return { playback, changed, answer: (id: string) => playback.tracker.answer(idOf(id)) };
}

describe('[F10] a line the terminal has shown', () => {
  it('[F10] finishes the utterance it carried, once it is reported and not before', () => {
    const { playback, changed, answer } = start();
    say(playback, 1, 'a');
    expect(answer('a')).toBe('not-finished');
    expect(playback.shown(1)).toBe(true);
    expect(answer('a')).toBe('finished');
    expect(changed).toEqual(['a']);
  });

  it('[F10] each of several lines is its own, in whatever order they are reported', () => {
    const { playback, changed, answer } = start();
    for (const [line, id] of [
      [1, 'a'],
      [2, 'b'],
      [3, 'c'],
    ] as const)
      say(playback, line, id);
    expect(playback.shown(3)).toBe(true);
    expect([answer('a'), answer('b'), answer('c')]).toEqual([
      'not-finished',
      'not-finished',
      'finished',
    ]);
    expect(playback.shown(1)).toBe(true);
    expect([answer('a'), answer('b'), answer('c')]).toEqual([
      'finished',
      'not-finished',
      'finished',
    ]);
    expect(changed).toEqual(['c', 'a']);
  });
});

describe('[T15] what finishes no line', () => {
  it('[T15] a number that was never sent', () => {
    const { playback, changed, answer } = start();
    expect(playback.shown(1)).toBe(false);
    say(playback, 1, 'a');
    for (const line of [0, 2, 99]) expect(playback.shown(line)).toBe(false);
    expect(answer('a')).toBe('not-finished');
    expect(changed).toEqual([]);
  });

  it('[T15] a report made before its line was sent: it is not kept', () => {
    const { playback, answer } = start();
    expect(playback.shown(1)).toBe(false);
    say(playback, 1, 'a');
    expect(answer('a')).toBe('not-finished');
    expect(playback.shown(1)).toBe(true);
  });

  it('[T15] a number that was reported before', () => {
    const { playback, changed } = start();
    say(playback, 1, 'a');
    say(playback, 2, 'b');
    expect(playback.shown(1)).toBe(true);
    expect(playback.shown(1)).toBe(false);
    expect(changed).toEqual(['a']);
  });

  it('[T15] a later line, and the end of an earlier one', () => {
    const { playback, answer } = start();
    say(playback, 1, 'a');
    say(playback, 2, 'b');
    say(playback, 3, 'c');
    playback.shown(1);
    playback.shown(3);
    expect(answer('b')).toBe('not-finished');
  });

  it('[T15] a line whose words the speech queue never reported, or reported as other words', () => {
    const { playback, changed, answer } = start();
    playback.lineSent(1, 'Nobody tracks this.');
    expect(playback.shown(1)).toBe(false);

    playback.lineSent(2, 'These words went out.');
    playback.tracker.utteranceSent(utterance('a', 'These words did not.'));
    expect(playback.shown(2)).toBe(false);
    // The line was taken by that report, so a later one with its words is not matched to it.
    playback.tracker.utteranceSent(utterance('b', 'These words went out.'));
    expect(playback.shown(2)).toBe(false);

    // One line is one utterance: the second to claim it has no number.
    say(playback, 3, 'c');
    playback.tracker.utteranceSent(utterance('d', 'The words of c.'));
    expect(playback.shown(3)).toBe(true);
    expect(answer('c')).toBe('finished');
    expect([answer('a'), answer('b'), answer('d')]).toEqual([
      'not-finished',
      'not-finished',
      'not-finished',
    ]);
    expect(changed).toEqual(['c']);
  });

  it('[T15] any message of the platform, one that claims the end of playback included', () => {
    const { playback, changed, answer } = start();
    say(playback, 1, 'a');
    for (const frame of [
      { type: 'prompt', voicePrompt: 'yes', last: true },
      { type: 'dtmf', digit: '1' },
      { type: 'interrupt' },
      { type: 'info', name: 'tokensPlayed', value: 'The words of a.' },
      { type: 'info', name: 'agentSpeaking', value: 'off' },
      { type: 'error' },
    ]) {
      const message = relayMessages.parseInbound(JSON.stringify(frame));
      if (message.type === 'setup') throw new Error('expected a message of a call');
      playback.tracker.observe(message);
    }
    expect(answer('a')).toBe('not-finished');
    expect(changed).toEqual([]);
    expect(playback.tracker.observedShapes()).toEqual([]);
  });
});

describe('[T15] what the rest of the code gets', () => {
  it('[T15] the tracker has its contract and no control that finishes or cuts off a line', () => {
    const { tracker } = createTypedCallPlayback();
    expect(tracker.variant).toBe('scripted');
    expect(Object.isFrozen(tracker)).toBe(true);
    expect(Reflect.ownKeys(tracker).sort()).toEqual(
      ['variant', 'utteranceSent', 'observe', 'answer', 'onChange', 'observedShapes'].sort(),
    );
    expect(Object.getPrototypeOf(tracker)).toBe(Object.prototype);
  });

  it('[T15] two calls share nothing: a number finishes a line of its own call alone', () => {
    const one = start();
    const two = start();
    say(one.playback, 1, 'a');
    say(two.playback, 1, 'a');
    expect(one.playback.shown(1)).toBe(true);
    expect(one.answer('a')).toBe('finished');
    expect(two.answer('a')).toBe('not-finished');
    expect(two.changed).toEqual([]);
  });

  it('[F10] a listener that was removed hears nothing more', () => {
    const { playback } = start();
    const heard: string[] = [];
    const stop = playback.tracker.onChange((id) => heard.push(id));
    say(playback, 1, 'a');
    say(playback, 2, 'b');
    playback.shown(1);
    stop();
    playback.shown(2);
    expect(heard).toEqual(['a']);
  });
});
