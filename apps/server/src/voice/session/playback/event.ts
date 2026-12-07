import type { ObservedShape, RelayCallMessage } from '../../twilio/types.js';
import { logViewOf } from '../../twilio/messages/index.js';
import type {
  CreateEventPlaybackTracker,
  EventPlaybackTrackerDeps,
  PlaybackAnswer,
  PlaybackTracker,
  SentUtterance,
  UtteranceId,
} from '../types.js';
import { createChangeListeners, createShapeRecorder } from './shapes.js';

/*
 * The tracker that judges playback from the platform's speaker and tokens-played events.
 *
 * Those events reach the session as `info` messages, every field passed on as received. Their
 * shapes are not documented, so this tracker has been taught none of them yet: until a live
 * call has shown what they look like, it answers `unknown` for every utterance, exactly like the
 * fail-closed tracker, and records each new event shape it sees, values removed.
 *
 * Teaching it an event is one entry in TAUGHT_EVENTS. An entry matches only an `info` message
 * whose fields have exactly the entry's names, no more and no fewer, so an untaught or partly
 * matching shape can never produce an answer. An entry can only ever settle an utterance that
 * was reported as sent and is still unsettled.
 *
 * The documented `interrupt` message is not read here: it does not say which utterance was cut
 * off. The session reports it to the consent gate and the speech queue, which both treat it on
 * the safe side.
 */

/** What one event says about one utterance. */
export interface PlaybackEvidence {
  readonly id: UtteranceId;
  readonly answer: Extract<PlaybackAnswer, 'finished' | 'interrupted'>;
}

/** What an event reading can look at besides the event itself. */
export interface EventReading {
  /** Every utterance reported as sent, oldest first. Their text may be compared, never logged. */
  readonly sent: readonly SentUtterance[];
}

/** One event shape the tracker understands. */
export interface TaughtEvent {
  /** The event's field names, other than `type`, sorted. Only an exact match is read. */
  readonly fieldNames: readonly string[];
  /** Reads the event's values; returns the evidence they give, or null for none. */
  readonly read: (
    fields: Readonly<Record<string, unknown>>,
    reading: EventReading,
  ) => PlaybackEvidence | null;
}

/** The events this tracker understands. None yet: no live call has shown their shapes. */
export const TAUGHT_EVENTS: readonly TaughtEvent[] = Object.freeze([]);

function sameNames(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((name, index) => name === right[index]);
}

function isEvidence(value: unknown): value is PlaybackEvidence {
  if (typeof value !== 'object' || value === null) return false;
  const { id, answer } = value as { id?: unknown; answer?: unknown };
  return typeof id === 'string' && (answer === 'finished' || answer === 'interrupted');
}

/** Builds the tracker with the given events; the configured tracker uses TAUGHT_EVENTS. */
export function createEventTracker(
  deps: EventPlaybackTrackerDeps,
  taught: readonly TaughtEvent[],
): PlaybackTracker {
  const shapes = createShapeRecorder();
  const listeners = createChangeListeners();
  const sent: SentUtterance[] = [];
  const settled = new Map<UtteranceId, PlaybackEvidence['answer']>();
  const reported = new Set<UtteranceId>();

  const log = (level: 'info' | 'warn', fields: object, message: string): void => {
    try {
      deps.logger[level](fields, message);
    } catch {
      // A failing log line never stops the call.
    }
  };

  const evidenceFrom = (fields: Readonly<Record<string, unknown>>): PlaybackEvidence | null => {
    const names = Object.keys(fields).sort();
    const event = taught.find((candidate) => sameNames(candidate.fieldNames, names));
    if (event === undefined) return null;
    try {
      const evidence: unknown = event.read(fields, { sent: Object.freeze([...sent]) });
      return isEvidence(evidence) ? evidence : null;
    } catch {
      log('warn', { event: 'playbackEventUnread' }, 'a playback event could not be read');
      return null;
    }
  };

  return Object.freeze({
    variant: 'event',
    utteranceSent(utterance: SentUtterance): void {
      if (reported.has(utterance.id)) return;
      reported.add(utterance.id);
      sent.push(utterance);
    },
    observe(message: RelayCallMessage): void {
      if (shapes.record(message)) {
        log(
          'info',
          { event: 'playbackEventShape', ...logViewOf(message) },
          'a new playback event shape was seen',
        );
      }
      if (message.type !== 'info') return;
      const evidence = evidenceFrom(message.fields);
      if (evidence === null) return;
      if (!reported.has(evidence.id) || settled.has(evidence.id)) return;
      settled.set(evidence.id, evidence.answer);
      try {
        listeners.notify(evidence.id);
      } catch {
        log('warn', { event: 'playbackListenerFailed' }, 'a playback listener failed');
      }
    },
    answer: (id: UtteranceId): PlaybackAnswer => settled.get(id) ?? 'unknown',
    onChange: (listener: (id: UtteranceId) => void): (() => void) => listeners.add(listener),
    observedShapes: (): readonly ObservedShape[] => shapes.list(),
  });
}

export const createEventPlaybackTracker: CreateEventPlaybackTracker = (deps) =>
  createEventTracker(deps, TAUGHT_EVENTS);
