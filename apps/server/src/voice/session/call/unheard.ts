import { speechEventNameOf } from '../../twilio/messages/index.js';
import type { RelayCallMessage } from '../../twilio/types.js';
import type { SpeechPriority, UtteranceId } from '../types.js';

/*
 * Which utterances the caller's voice cut off before any of them was heard.
 *
 * The platform reports each stretch of speech as it opens, with `agentSpeaking`, 0.2 to 1 second
 * after the text was sent (docs/TRD.md, section 20). When the caller speaks before that, it reports
 * no stretch at all: only the `interrupt` comes. So an utterance counts as never heard when an
 * `interrupt` for the caller's voice comes and nothing about the call's own speech came since the
 * utterance was sent: no `agentSpeaking` of any kind, and no `tokensPlayed`. Only the names of the
 * two events are read: the platform's message reference does not describe their values, and nothing
 * here needs them.
 *
 * Whatever leaves doubt counts as heard, and then nothing changes for the caller:
 * - an event about the call's speech since the utterance was sent, whatever it says: it may be about
 *   that utterance, also when it was sent while an earlier one played;
 * - a call on which no `agentSpeaking` has come yet: the platform may not report speech on it;
 * - an `interrupt` that reports what a key cut off (key-cut.ts): the session does not tell of it here;
 * - such an event after the `interrupt` while nothing newer has been sent: the utterance may be
 *   playing after all.
 * A key settles everything sent before it: the caller has gone on. So does an outcome or a safety
 * line sent later: what was sent before it may no longer be so, or is told by it, and the queue says
 * an interrupted outcome again itself.
 *
 * It decides nothing about the consent gate, the turns or the outcomes that the queue says again.
 */
export interface UnheardSpeech {
  /** Takes every inbound message of the call, in arrival order, each before it is acted on. */
  observe(message: RelayCallMessage): void;
  /** The socket took an utterance in full. */
  utteranceSent(id: UtteranceId, priority: SpeechPriority): void;
  /** An `interrupt` for the caller's voice has come. */
  cutByVoice(): void;
  /**
   * True when the utterance was surely cut off by the caller's voice before any of it was heard, and
   * nothing has settled it since (see above).
   */
  has(id: UtteranceId): boolean;
}

export function createUnheardSpeech(): UnheardSpeech {
  /** Sent since the last event about the call's own speech. */
  const waiting = new Set<UtteranceId>();
  const cut = new Set<UtteranceId>();
  /** Whether an `agentSpeaking` has come on this call. */
  let reported = false;
  /** Whether nothing has been sent since the last `interrupt` for the caller's voice. */
  let nothingSince = false;

  const settle = (): void => {
    waiting.clear();
    cut.clear();
  };

  return Object.freeze({
    observe(message: RelayCallMessage): void {
      if (message.type === 'dtmf') {
        settle();
        return;
      }
      const name = speechEventNameOf(message);
      if (name !== 'agentSpeaking' && name !== 'tokensPlayed') return;
      if (name === 'agentSpeaking') reported = true;
      if (nothingSince) cut.clear();
      waiting.clear();
    },
    utteranceSent(id: UtteranceId, priority: SpeechPriority): void {
      nothingSince = false;
      if (priority === 'outcome' || priority === 'safety') settle();
      if (reported) waiting.add(id);
    },
    cutByVoice(): void {
      for (const id of waiting) cut.add(id);
      waiting.clear();
      nothingSince = true;
    },
    has: (id: UtteranceId): boolean => cut.has(id),
  });
}
