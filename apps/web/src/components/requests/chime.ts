import type { RequestCard, RequestId } from '@hear-my-cart/contracts';

/*
 * The optional chime for a new request (docs/FEATURES.md section 7.1 and F09). It is one short tone
 * made with the Web Audio API, so no sound file is needed. It is never the only sign of a card: the
 * card is always shown and announced. A chime that cannot play, because the browser has no audio,
 * refuses to start it or throws, changes nothing else (docs/EDGE_CASES.md EC-DELIV-09).
 */

/** Plays the chime once. It may throw; its callers catch whatever it throws. */
export interface ChimePlayer {
  play(): void;
}

/** Decides when the chime sounds: once for request IDs this page has not seen before. */
export interface NewRequestChime {
  /**
   * Notes the request IDs of `cards`. When any is new to this page and the chime is on, plays one
   * tone. A card shown again, updated or re-sent after a reconnect is not new. Never throws.
   */
  show(cards: readonly RequestCard[], chimeOn: boolean): void;
}

export function createNewRequestChime(player: ChimePlayer): NewRequestChime {
  const seen = new Set<RequestId>();
  return {
    show(cards, chimeOn) {
      let fresh = false;
      for (const card of cards) {
        if (seen.has(card.requestId)) continue;
        seen.add(card.requestId);
        fresh = true;
      }
      if (!fresh || !chimeOn) return;
      try {
        player.play();
      } catch {
        // A chime that cannot play changes nothing else.
      }
    },
  };
}

/** The parts of a Web Audio context the chime uses. */
export type ToneContext = Pick<
  AudioContext,
  'state' | 'currentTime' | 'destination' | 'resume' | 'createOscillator' | 'createGain'
>;

/** Makes a Web Audio context: `AudioContext` in a browser. */
export type ToneContextClass = new () => ToneContext;

/** The tone: a soft 880 Hz sine that rises in 20 ms and fades out within 300 ms. */
export const TONE = {
  frequencyHz: 880,
  peakGain: 0.2,
  quietGain: 0.0001,
  attackSeconds: 0.02,
  lengthSeconds: 0.3,
} as const;

/** The browser's `AudioContext`, or undefined where there is none. Reads `window` only when called. */
function browserToneContext(): ToneContextClass | undefined {
  return typeof window === 'undefined' ? undefined : window.AudioContext;
}

/**
 * The chime as one Web Audio tone. The context is made on the first play and kept; a context the
 * browser started suspended is asked to resume, and a refusal is ignored. Nothing it does throws.
 */
export function webAudioChime(
  contextClass: () => ToneContextClass | undefined = browserToneContext,
): ChimePlayer {
  let context: ToneContext | null = null;
  return {
    play() {
      try {
        if (context === null) {
          const Context = contextClass();
          if (Context === undefined) return;
          context = new Context();
        }
        if (context.state === 'suspended') void context.resume().catch(() => undefined);
        const start = context.currentTime;
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        oscillator.type = 'sine';
        oscillator.frequency.setValueAtTime(TONE.frequencyHz, start);
        gain.gain.setValueAtTime(TONE.quietGain, start);
        gain.gain.exponentialRampToValueAtTime(TONE.peakGain, start + TONE.attackSeconds);
        gain.gain.exponentialRampToValueAtTime(TONE.quietGain, start + TONE.lengthSeconds);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(start);
        oscillator.stop(start + TONE.lengthSeconds);
      } catch {
        // No audio, a refused start or any other failure: the card is still shown and announced.
      }
    },
  };
}
