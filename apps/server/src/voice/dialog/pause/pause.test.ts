import type { DraftId, Version } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import type { DtmfKey } from '../../twilio/types.js';
import { callHarness, type CallHarness } from '../alerts/test-support.js';
import { createHelpDialog } from '../help/index.js';
import { createPauseDialog } from './index.js';
import { SPEECH_PAUSED, SPEECH_RESUMED } from './words.js';

/*
 * Star on a real call session over the fake facades: pause and resume of speech interpretation.
 * Every test also checks, after it ends, that the intent provider was never asked (the shared
 * harness does).
 */

const READBACK =
  'Change instant coffee from two packets to one. When this message has finished, press 1.';

interface PausedCall {
  readonly h: CallHarness;
  readonly pause: ReturnType<typeof createPauseDialog>;
  /** Keys that reached the call flow, star excepted. */
  readonly keys: DtmfKey[];
}

/** A linked call whose star pauses and resumes; any other key that reaches the flow is kept. */
function pausingCall(): PausedCall {
  const h = callHarness();
  const pause = createPauseDialog(h.deps);
  const keys: DtmfKey[] = [];
  h.onKey = (key) => {
    if (key === '*') pause.toggle(h.session);
    else keys.push(key);
  };
  return { h, pause, keys };
}

/** A draft to set instant coffee to one, read back through the consent gate. */
function readBack(h: CallHarness): { draftId: DraftId; version: Version } {
  const coffee = h.line('COF-I');
  const made = h.facades.draft.create(coffee.lineId, { kind: 'setQuantity', quantity: 1 });
  if (!made.ok) throw new Error('expected a draft');
  const { draftId } = made.value.draft;
  h.session.gate.begin({
    subject: { kind: 'draft', draftId },
    targetVersion: coffee.version,
    currentTargetVersion: () => h.facades.draft.targetVersion(draftId),
    readback: () => READBACK,
    expiresAt: made.value.draft.expiresAt,
  });
  return { draftId, version: coffee.version };
}

function discards(h: CallHarness): unknown[] {
  return h.facades.calls.filter((call) => call.method === 'draft.discard');
}

function submits(h: CallHarness): unknown[] {
  return h.facades.calls.filter((call) => call.method === 'request.submit');
}

describe('pause', () => {
  it('[T12] star pauses speech and says that the microphone may still send audio, keys work and alerts cannot be changed', () => {
    const { h } = pausingCall();
    h.press('*');
    h.settle();
    expect(h.session.paused()).toBe(true);
    expect(h.fresh()).toEqual([SPEECH_PAUSED]);
    expect(SPEECH_PAUSED).toBe(
      'Speech is paused. The microphone may still send audio to the speech providers. Keys still work. Alerts cannot be changed while speech is paused. Press star to resume.',
    );
  });

  it('[T12] star again resumes speech', () => {
    const { h } = pausingCall();
    h.press('*');
    h.settle();
    h.fresh();
    h.press('*');
    h.settle();
    expect(h.session.paused()).toBe(false);
    expect(h.fresh()).toEqual([SPEECH_RESUMED]);
    expect(SPEECH_RESUMED).toBe('Speech is on again.');
  });

  it('[T12] while paused, speech is discarded: nothing reaches the flow and the model is never asked', () => {
    const { h } = pausingCall();
    h.press('*');
    h.speak('Remove the coffee.');
    h.settle();
    expect(h.speeches).toEqual([]);
    expect(h.facades.calls.filter((call) => call.method === 'draft.create')).toEqual([]);
    expect(h.modelCalls()).toBe(0);
    h.press('*');
    h.speak('How much is the coffee?');
    expect(h.speeches).toHaveLength(1);
  });

  it('[T12] while paused, keys still work', () => {
    const { h, keys } = pausingCall();
    h.press('*');
    h.press('3');
    h.press('6');
    h.press('#');
    expect(keys).toEqual(['3', '6', '#']);
    expect(h.session.paused()).toBe(true);
  });

  it('[T12] star pressed while a model turn is in flight invalidates it, so its result cannot act', () => {
    const { h } = pausingCall();
    const turns: { isCurrent(): boolean; signal: AbortSignal }[] = [];
    h.onSpeech = (speech) => {
      turns.push(speech.turn);
    };
    h.speak('How much is the coffee?');
    const [turn] = turns;
    if (turn === undefined) throw new Error('expected a turn');
    expect(turn.isCurrent()).toBe(true);
    h.press('*');
    expect(turn.isCurrent()).toBe(false);
    expect(turn.signal.aborted).toBe(true);
  });

  it('[T12] star during a readback cancels the unsent draft; a later 1 sends nothing', () => {
    const { h } = pausingCall();
    const { draftId } = readBack(h);
    h.advance(0);
    expect(h.fresh()).toEqual([READBACK]);
    h.press('*');
    h.press('1');
    h.settle();
    expect(h.facades.draft.current()).toBeNull();
    expect(discards(h)).toEqual([
      { method: 'draft.discard', draftId, reason: 'paused', discarded: true },
    ]);
    expect(h.endings.map((ending) => ending.reason)).toEqual(['paused']);
    expect(h.session.gate.pending()).toBeNull();
    expect(h.consents).toEqual([]);
    expect(submits(h)).toEqual([]);
    expect(h.fresh()).toEqual([SPEECH_PAUSED]);
  });

  it('[T12] star after the readback has finished, instead of 1, cancels the draft and sends nothing', () => {
    const { h } = pausingCall();
    const { draftId } = readBack(h);
    h.advance(0);
    h.tracker.finish();
    h.advance(h.config.timing.consentGuardMs + 1);
    expect(h.session.gate.pending()?.state).toBe('armed');
    h.press('*');
    h.press('1');
    h.settle();
    expect(discards(h)).toEqual([
      { method: 'draft.discard', draftId, reason: 'paused', discarded: true },
    ]);
    expect(h.endings.map((ending) => ending.reason)).toEqual(['paused']);
    expect(h.consents).toEqual([]);
    expect(submits(h)).toEqual([]);
  });

  it('[T12] star with no draft discards nothing', () => {
    const { h } = pausingCall();
    h.press('*');
    h.press('*');
    h.settle();
    expect(discards(h)).toEqual([]);
    expect(h.fresh()).toEqual([SPEECH_PAUSED, SPEECH_RESUMED]);
  });

  it('[T12] a draft prepared by keypad while paused is not ended by resuming', () => {
    const { h } = pausingCall();
    h.press('*');
    h.settle();
    const { draftId } = readBack(h);
    h.press('*');
    h.settle();
    expect(h.session.paused()).toBe(false);
    expect(discards(h)).toEqual([]);
    expect(h.facades.draft.current()?.draft.draftId).toBe(draftId);
    expect(h.session.gate.pending()).not.toBeNull();
  });

  it('[T12] in pause a request outcome is still spoken', () => {
    const { h } = pausingCall();
    h.press('*');
    h.settle();
    h.fresh();
    h.session.speech.say({ priority: 'outcome', render: () => 'Your bill now shows one packet.' });
    h.settle();
    expect(h.fresh()).toEqual(['Your bill now shows one packet.']);
  });

  it('[T12] 7 in pause says the pause message again', () => {
    const { h, keys } = pausingCall();
    const help = createHelpDialog(h.deps);
    h.press('*');
    h.settle();
    h.fresh();
    h.press('7');
    expect(keys).toEqual(['7']);
    help.repeat(h.session);
    h.settle();
    expect(h.fresh()).toEqual([SPEECH_PAUSED]);
  });

  it('[F03] when the call is over, star says nothing and changes nothing', () => {
    const { h, pause } = pausingCall();
    readBack(h);
    h.settle();
    h.fresh();
    h.callSession.onClosed('socket');
    pause.toggle(h.session);
    h.settle();
    expect(h.session.paused()).toBe(false);
    expect(discards(h)).toEqual([]);
    expect(h.queued).toEqual([]);
    expect(h.fresh()).toEqual([]);
  });
});
