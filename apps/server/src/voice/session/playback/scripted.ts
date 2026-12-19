import type { ObservedShape } from '../../twilio/types.js';
import type {
  CreateScriptedPlaybackTracker,
  PlaybackAnswer,
  ScriptedPlaybackTracker,
  SentUtterance,
  UtteranceId,
} from '../types.js';
import { createChangeListeners } from './shapes.js';

/**
 * The tracker for tests and for calls typed at a terminal in development (dev/typed-call): its
 * owner says when an utterance finished playing or was cut off. An utterance is `not-finished` from
 * the moment it is reported as sent, and also before, while it can only be waiting in the queue.
 * Every inbound message is ignored. Listeners are called synchronously, inside `finish` and
 * `interrupt`.
 */
export const createScriptedPlaybackTracker: CreateScriptedPlaybackTracker =
  (): ScriptedPlaybackTracker => {
    const sent: SentUtterance[] = [];
    const answers = new Map<UtteranceId, PlaybackAnswer>();
    const listeners = createChangeListeners();

    const target = (id: UtteranceId | undefined): UtteranceId => {
      const chosen = id ?? sent.at(-1)?.id;
      if (chosen === undefined || !answers.has(chosen)) {
        throw new Error('The utterance was never reported as sent.');
      }
      return chosen;
    };

    const settle = (id: UtteranceId | undefined, answer: PlaybackAnswer): void => {
      const chosen = target(id);
      answers.set(chosen, answer);
      listeners.notify(chosen);
    };

    return Object.freeze({
      variant: 'scripted',
      utteranceSent(utterance: SentUtterance): void {
        if (answers.has(utterance.id)) return;
        sent.push(utterance);
        answers.set(utterance.id, 'not-finished');
      },
      observe: (): void => undefined,
      answer: (id: UtteranceId): PlaybackAnswer => answers.get(id) ?? 'not-finished',
      onChange: (listener: (id: UtteranceId) => void): (() => void) => listeners.add(listener),
      observedShapes: (): readonly ObservedShape[] => Object.freeze([]),
      sent: (): readonly SentUtterance[] => Object.freeze([...sent]),
      lastSent: (): SentUtterance | null => sent.at(-1) ?? null,
      finish(id?: UtteranceId): void {
        settle(id, 'finished');
      },
      interrupt(id?: UtteranceId): void {
        settle(id, 'interrupted');
      },
    });
  };
