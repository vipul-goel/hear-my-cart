import type { Clock } from '@hear-my-cart/domain/kernel';

import { speechEventOf } from '../../twilio/messages/index.js';
import type { RelayCallMessage } from '../../twilio/types.js';

/*
 * When the caller began to say what a final prompt holds, from the platform's `clientSpeaking`
 * events. A start given too late would be wrong in a way nobody could see, so it is given only for
 * the one form live calls have shown for certain, and is unknown for every other.
 *
 * On live calls the events came in pairs: the first as the caller began to speak, 549 ms or more
 * before the final prompt, and the second 0 to 2 ms before that prompt, with no other message
 * between the two. Three times both events came together, 3 ms or less before the prompt: then the
 * first says nothing about when the speech began. The first event itself comes a little after the
 * speech has begun, since the platform has to hear it first; by how much is not known.
 *
 * A pair that is not followed by a prompt at once may have been a sound without words. A prompt that
 * comes later than that is about other speech, whose beginning no event has shown.
 */

/**
 * The shortest time from the event that opens an utterance to its final prompt that is taken for a
 * real beginning. It lies between the 3 ms and the 549 ms seen on live calls, and nearer to the
 * second, since a beginning wrongly unknown is safe and one wrongly given is not.
 */
export const MIN_CALLER_SPEECH_MS = 300;

/**
 * The longest time from the event that closes an utterance to its final prompt. Live calls have
 * shown 0 to 2 ms, which leaves room for a slow connection. Nobody says a word in this time: the
 * shortest utterance of those calls took 549 ms.
 */
export const MAX_WORDS_DELAY_MS = 50;

export interface CallerSpeech {
  /** Takes every inbound message of the call, in arrival order. */
  observe(message: RelayCallMessage): void;
  /**
   * Whether the caller is speaking now: `clientSpeaking` said `on`, and no other one and no final
   * prompt came since.
   */
  speaking(): boolean;
  /**
   * When the caller began the utterance whose final prompt came last, by the server's clock. Null
   * before the first final prompt, and whenever the events do not show it for certain: unless
   * exactly one `on` and then one `off` came since the final prompt before, the `on` at least
   * MIN_CALLER_SPEECH_MS before this one, and the `off` directly before it, with no other message
   * between them and no more than MAX_WORDS_DELAY_MS.
   */
  startedAt(): number | null;
}

export function createCallerSpeech(clock: Clock): CallerSpeech {
  let speaking = false;
  /** The events since the last final prompt: none, one `on`, or anything after that. */
  let seen: 'none' | 'on' | 'more' = 'none';
  /** When that one `on` came. */
  let openedAt = 0;
  /** When the one `off` after it came, if it was the message directly before. */
  let closedAt: number | null = null;
  let startedAt: number | null = null;

  /** The beginning of the utterance whose final prompt comes now. `closed`: `closedAt` before it. */
  const beginningOf = (closed: number | null): number | null => {
    if (closed === null) return null;
    const now = clock.now();
    const delay = now - closed;
    if (!(delay >= 0 && delay <= MAX_WORDS_DELAY_MS)) return null;
    return now - openedAt >= MIN_CALLER_SPEECH_MS ? openedAt : null;
  };

  return Object.freeze({
    observe(message: RelayCallMessage): void {
      const closed = closedAt;
      closedAt = null;
      if (message.type === 'prompt') {
        if (!message.final) return;
        startedAt = beginningOf(closed);
        speaking = false;
        seen = 'none';
        return;
      }
      const event = speechEventOf(message);
      if (event?.name !== 'clientSpeaking') return;
      const state = event.kind === 'speaking' ? event.state : null;
      speaking = state === 'on';
      if (state === 'on' && seen === 'none') {
        seen = 'on';
        openedAt = clock.now();
        return;
      }
      if (state === 'off' && seen === 'on') closedAt = clock.now();
      seen = 'more';
    },
    speaking: (): boolean => speaking,
    startedAt: (): number | null => startedAt,
  });
}
