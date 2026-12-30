import type { Clock } from '@hear-my-cart/domain/kernel';

import { speechEventNameOf, speechEventOf } from '../../twilio/messages/index.js';
import type { RelayCallMessage } from '../../twilio/types.js';
import type { UtteranceId } from '../types.js';

/*
 * Whether an `interrupt` reports what a key cut off, and so says nothing about what was sent after
 * that key.
 *
 * A key pressed while the call speaks cuts the speech off, and the platform's `interrupt` for that
 * comes a few milliseconds after the key (docs/TRD.md, section 20). The server answers a key at
 * once, so by then new speech has often been sent, a new reading of a readback among it. Taken as
 * being about that speech too, the `interrupt` would lose a reading nobody has heard yet.
 *
 * An `interrupt` is a key's only when everything that live calls have shown of one holds:
 * - the key came while the call was speaking: `agentSpeaking` had said `on`, and nothing else since;
 * - since the key exactly one `agentSpeaking` came, and it said `off`;
 * - since the key no `clientSpeaking` came: the caller's voice cuts speech off as well, and then the
 *   `interrupt` may be for that;
 * - it is the first `interrupt` since the key, and comes within KEY_CUT_MS of it.
 * In every other case it can be about anything that was sent. So it is, too, when `agentSpeaking`
 * does not have exactly the expected form: on live calls it has always said `on` or `off`, but the
 * platform's message reference does not describe it.
 *
 * It does not ask the playback tracker, so it is the same with every tracker. Of `clientSpeaking`,
 * the event about the caller's own speech, it reads the name and nothing else.
 */

/**
 * The longest time from a key to the `interrupt` for what it cut off. Live calls have shown 3 to
 * 14 ms, which leaves room for a slow connection. On those calls speech sent after a key was first
 * heard 253 ms or more after it was sent, so none of it was being heard yet within this time.
 */
export const KEY_CUT_MS = 100;

/** Whether an utterance was sent before the key, and so may have been cut off by it. */
export type SentBeforeKey = (id: UtteranceId) => boolean;

export interface KeyCuts {
  /** Takes every inbound message of the call, in arrival order, each before it is acted on. */
  observe(message: RelayCallMessage): void;
  /** The socket took an utterance in full. */
  utteranceSent(id: UtteranceId): void;
  /**
   * An `interrupt` has come. What it is about when it is a key's: only what was sent before that
   * key was handled. Null when it can be about anything. One key accounts for one `interrupt`.
   */
  interrupted(): SentBeforeKey | null;
}

export function createKeyCuts(clock: Clock): KeyCuts {
  /** The place of each utterance among all that were sent. */
  const places = new Map<UtteranceId, number>();
  let speaking = false;
  /** The latest key that came while the call was speaking, while an `interrupt` can still be its. */
  let key: { readonly at: number; readonly sentBefore: number; stopped: boolean } | null = null;

  return Object.freeze({
    observe(message: RelayCallMessage): void {
      if (message.type === 'dtmf') {
        if (speaking) key = { at: clock.now(), sentBefore: places.size, stopped: false };
        return;
      }
      const name = speechEventNameOf(message);
      if (name === 'clientSpeaking') key = null;
      if (name !== 'agentSpeaking') return;
      const event = speechEventOf(message);
      const state = event?.kind === 'speaking' ? event.state : null;
      speaking = state === 'on';
      if (key === null) return;
      if (state === 'off' && !key.stopped) key.stopped = true;
      else key = null;
    },
    utteranceSent(id: UtteranceId): void {
      if (!places.has(id)) places.set(id, places.size);
    },
    interrupted(): SentBeforeKey | null {
      const own = key;
      key = null;
      if (own === null || !own.stopped) return null;
      const elapsed = clock.now() - own.at;
      if (!(elapsed >= 0 && elapsed <= KEY_CUT_MS)) return null;
      return (id) => (places.get(id) ?? Number.POSITIVE_INFINITY) < own.sentBefore;
    },
  });
}
