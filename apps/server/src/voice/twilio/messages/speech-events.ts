import type { RelayInbound } from '../types.js';
import { isPlainObject, ownValue } from './observed.js';

/*
 * The platform's events about speech: `info` messages with a `name` and a `value`. Live calls have
 * shown three of them:
 * - `agentSpeaking`: the call begins to speak, or stops;
 * - `tokensPlayed`: a piece of what the call says has been played;
 * - `clientSpeaking`: the caller begins to speak, or stops.
 *
 * Their names, those two fields and their order are known from those calls. Their values are not: no
 * log line holds one. Nor would a line have shown a further field whose name is not a short word of
 * ASCII letters. That a speaking event says `on` or `off`, that `tokensPlayed` holds the text just
 * played, and that neither has a further field, is assumed until a live call confirms it. So a value
 * counts only in exactly that form, in an event with exactly those two fields; any other event is
 * `unreadable`, and proves nothing.
 *
 * Everything is read from property descriptors, so no getter or proxy trap runs.
 */

export const SPEECH_EVENT_NAMES = ['agentSpeaking', 'tokensPlayed', 'clientSpeaking'] as const;
export type SpeechEventName = (typeof SPEECH_EVENT_NAMES)[number];

/** What a speaking event says: speech begins (`on`) or stops (`off`). */
export type SpeakingState = 'on' | 'off';

/** Why an event about speech cannot be read: its value, or a field too many or too few. */
export type UnreadableEvent = 'value' | 'fields';

/** One event about speech. */
export type SpeechEvent =
  | {
      readonly kind: 'speaking';
      readonly name: 'agentSpeaking' | 'clientSpeaking';
      readonly state: SpeakingState;
    }
  | {
      readonly kind: 'played';
      readonly name: 'tokensPlayed';
      /** Untrusted platform text. It may be compared, never logged. */
      readonly text: string;
    }
  | { readonly kind: 'unreadable'; readonly name: SpeechEventName; readonly why: UnreadableEvent };

function isSpeechEventName(value: unknown): value is SpeechEventName {
  return typeof value === 'string' && (SPEECH_EVENT_NAMES as readonly string[]).includes(value);
}

function isSpeakingState(value: unknown): value is SpeakingState {
  return value === 'on' || value === 'off';
}

/**
 * Which event about speech a message is, by the event's own name alone: nothing else of it is read.
 * Null for any other message.
 */
export function speechEventNameOf(message: RelayInbound): SpeechEventName | null {
  if (ownValue(message, 'type') !== 'info') return null;
  const name = ownValue(ownValue(message, 'fields'), 'name');
  return isSpeechEventName(name) ? name : null;
}

/** Reads an event about speech, or gives null for any other message. */
export function speechEventOf(message: RelayInbound): SpeechEvent | null {
  const name = speechEventNameOf(message);
  if (name === null) return null;
  const fields = ownValue(message, 'fields');
  const names = isPlainObject(fields) ? Reflect.ownKeys(fields) : [];
  if (names.length !== 2 || !names.includes('value')) {
    return Object.freeze({ kind: 'unreadable', name, why: 'fields' });
  }
  const value = ownValue(fields, 'value');
  if (name === 'tokensPlayed') {
    if (typeof value === 'string') return Object.freeze({ kind: 'played', name, text: value });
  } else if (isSpeakingState(value)) {
    return Object.freeze({ kind: 'speaking', name, state: value });
  }
  return Object.freeze({ kind: 'unreadable', name, why: 'value' });
}

/** The word a log line may hold for the value of a speaking event. */
export type SpeakingWord = SpeakingState | 'other';

/**
 * The value of an `agentSpeaking` or `clientSpeaking` event as a log line may hold it: `on`, `off`,
 * or `other` for anything else, a missing value included. Null for any other message. The value
 * itself is never given back.
 */
export function speakingWordOf(message: RelayInbound): SpeakingWord | null {
  const name = speechEventNameOf(message);
  if (name !== 'agentSpeaking' && name !== 'clientSpeaking') return null;
  const value = ownValue(ownValue(message, 'fields'), 'value');
  return isSpeakingState(value) ? value : 'other';
}
