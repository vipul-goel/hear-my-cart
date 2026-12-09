import type { RequestCard } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import { recorder } from '../basket/test-support.js';
import {
  TONE,
  createNewRequestChime,
  webAudioChime,
  type ToneContext,
  type ToneContextClass,
} from './chime.js';
import { createRequestPanelEffects } from './effects.js';
import { chimeRecorder, fakeFrames, requestCardOf, sameCardAgain } from './test-support.js';

const receiptFor = (card: RequestCard) => ({
  type: 'CardRendered',
  generation: card.generation,
  requestId: card.requestId,
  requestVersion: card.requestVersion,
});

interface ToneOptions {
  readonly state?: AudioContextState;
  readonly resume?: () => Promise<void>;
  readonly construct?: () => void;
  readonly start?: () => void;
}

/** A Web Audio context that writes what the chime does with it to `log`. */
function toneContextClass(log: string[], options: ToneOptions = {}): ToneContextClass {
  const param = (name: string) => ({
    setValueAtTime(value: number, time: number) {
      log.push(`${name} ${value} at ${time}`);
      return this;
    },
    exponentialRampToValueAtTime(value: number, time: number) {
      log.push(`${name} ramps to ${value} by ${time}`);
      return this;
    },
  });
  class FakeToneContext {
    readonly state: AudioContextState = options.state ?? 'running';
    readonly currentTime = 2;
    readonly destination = { name: 'speakers' };

    constructor() {
      options.construct?.();
      log.push('context made');
    }

    resume(): Promise<void> {
      log.push('resume');
      return options.resume?.() ?? Promise.resolve();
    }

    createGain() {
      const gain = {
        gain: param('gain'),
        connect: (node: unknown) => {
          log.push(node === this.destination ? 'gain to speakers' : 'gain to something else');
          return node;
        },
      };
      return gain as unknown as GainNode;
    }

    createOscillator() {
      const oscillator = {
        type: 'square',
        frequency: param('frequency'),
        connect: (node: { gain?: unknown }) => {
          log.push(node.gain === undefined ? 'oscillator to something else' : 'oscillator to gain');
          return node;
        },
        start: (time: number) => {
          options.start?.();
          log.push(`start at ${time} as a ${oscillator.type} wave`);
        },
        stop: (time: number) => {
          log.push(`stop at ${time}`);
        },
      };
      return oscillator as unknown as OscillatorNode;
    }
  }
  return FakeToneContext as unknown as new () => ToneContext;
}

describe('the chime for a new request', () => {
  it('[T16][F09] plays one tone for each request ID the page has not seen before', () => {
    const { player, plays } = chimeRecorder();
    const chime = createNewRequestChime(player);
    const coffee = requestCardOf({ requestId: 'req-coffee' });
    chime.show([coffee], true);
    expect(plays()).toBe(1);
    // Shown again, updated, then cleared by a reconnect and re-sent: not new.
    chime.show([coffee], true);
    chime.show(
      [requestCardOf({ requestId: 'req-coffee', requestVersion: 2, status: 'DELIVERED' })],
      true,
    );
    chime.show([], true);
    chime.show([sameCardAgain(coffee)], true);
    expect(plays()).toBe(1);
    // A second request is new.
    chime.show([coffee, requestCardOf({ requestId: 'req-rice', kind: 'discountReview' })], true);
    expect(plays()).toBe(2);
  });

  it('[T16][F09] plays nothing while the chime is off, and a request first shown then does not chime later', () => {
    const { player, plays } = chimeRecorder();
    const chime = createNewRequestChime(player);
    const coffee = requestCardOf({ requestId: 'req-coffee' });
    chime.show([coffee], false);
    expect(plays()).toBe(0);
    chime.show([coffee], true);
    expect(plays()).toBe(0);
    chime.show([coffee, requestCardOf({ requestId: 'req-bread', kind: 'remove' })], true);
    expect(plays()).toBe(1);
    chime.show([requestCardOf({ requestId: 'req-tea', kind: 'priceReview' })], false);
    expect(plays()).toBe(1);
  });

  it('[T16][F09] a failing chime stops neither the receipt nor a later tone', () => {
    const frames = fakeFrames();
    const failing = chimeRecorder(true);
    const effects = createRequestPanelEffects(frames, failing.player);
    const { actions, sent } = recorder();
    const coffee = requestCardOf({ requestId: 'req-coffee' });
    expect(() => effects.show([coffee], true, actions)).not.toThrow();
    expect(failing.plays()).toBe(1);
    frames.frame();
    frames.frame();
    expect(sent).toEqual([receiptFor(coffee)]);
    const rice = requestCardOf({ requestId: 'req-rice', kind: 'discountReview' });
    expect(() => effects.show([coffee, rice], true, actions)).not.toThrow();
    expect(failing.plays()).toBe(2);
    frames.frame();
    frames.frame();
    expect(sent).toEqual([receiptFor(coffee), receiptFor(rice)]);
  });

  it("[T07][T16][F09] gives one receipt and one tone per new card under StrictMode's mount, unmount and mount", () => {
    const frames = fakeFrames();
    const chime = chimeRecorder();
    const effects = createRequestPanelEffects(frames, chime.player);
    const { actions, sent } = recorder();
    const coffee = requestCardOf();
    effects.show([coffee], true, actions);
    effects.stop();
    effects.show([coffee], true, actions);
    frames.frame();
    frames.frame();
    frames.frame();
    expect(sent).toEqual([receiptFor(coffee)]);
    expect(chime.plays()).toBe(1);
    // Turning the chime off and on shows the same cards again: no receipt and no tone.
    effects.show([coffee], false, actions);
    effects.show([coffee], true, actions);
    frames.frame();
    frames.frame();
    expect(sent).toHaveLength(1);
    expect(chime.plays()).toBe(1);
  });

  it('[T16][F09] the Web Audio chime plays one short, soft tone, and keeps one context', () => {
    const log: string[] = [];
    const chime = webAudioChime(() => toneContextClass(log));
    chime.play();
    expect(log).toEqual([
      'context made',
      `frequency ${TONE.frequencyHz} at 2`,
      `gain ${TONE.quietGain} at 2`,
      `gain ramps to ${TONE.peakGain} by ${2 + TONE.attackSeconds}`,
      `gain ramps to ${TONE.quietGain} by ${2 + TONE.lengthSeconds}`,
      'oscillator to gain',
      'gain to speakers',
      'start at 2 as a sine wave',
      `stop at ${2 + TONE.lengthSeconds}`,
    ]);
    expect(TONE.lengthSeconds).toBeLessThanOrEqual(0.5);
    log.length = 0;
    chime.play();
    expect(log.filter((entry) => entry === 'context made')).toEqual([]);
    expect(log.filter((entry) => entry.startsWith('start'))).toHaveLength(1);
  });

  it('[T16][F09] the Web Audio chime asks a suspended context to resume, and ignores a refusal', async () => {
    const log: string[] = [];
    const chime = webAudioChime(() =>
      toneContextClass(log, {
        state: 'suspended',
        resume: () => Promise.reject(new Error('The browser needs a gesture first.')),
      }),
    );
    expect(() => chime.play()).not.toThrow();
    expect(log).toContain('resume');
    // A refusal left unhandled would fail this test run.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('[T16][F09] the Web Audio chime swallows every failure: no audio, a context that cannot be made, a start that throws', () => {
    const noAudio = webAudioChime(() => undefined);
    expect(() => noAudio.play()).not.toThrow();

    const log: string[] = [];
    const refusedContext = webAudioChime(() =>
      toneContextClass(log, {
        construct: () => {
          throw new Error('No audio device.');
        },
      }),
    );
    expect(() => refusedContext.play()).not.toThrow();
    expect(() => refusedContext.play()).not.toThrow();

    const refusedStart = webAudioChime(() =>
      toneContextClass(log, {
        start: () => {
          throw new Error('The tone could not start.');
        },
      }),
    );
    expect(() => refusedStart.play()).not.toThrow();

    const brokenClass = webAudioChime(() => {
      throw new Error('AudioContext is not available.');
    });
    expect(() => brokenClass.play()).not.toThrow();
  });

  it('[F09] the default chime reads no browser global until it plays, and plays nothing where there is no audio', () => {
    const chime = webAudioChime();
    expect(typeof window).toBe('undefined');
    expect(() => chime.play()).not.toThrow();
  });
});
