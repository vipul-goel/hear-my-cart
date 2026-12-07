import { logViewOf, observedShapeOf } from '../../twilio/messages/index.js';
import type { ObservedShape, RelayCallMessage } from '../../twilio/types.js';
import type { UtteranceId } from '../types.js';

/** The most distinct event shapes one call records. Later new shapes are not kept. */
export const MAX_RECORDED_SHAPES = 64;

/**
 * The shape of an event message with every value removed, or null for any other message. An
 * `info` message gives the shape of its fields; an `observed` message gives its own shape,
 * checked again by the same rules, so a shape made by hand cannot carry a value.
 */
export function eventShapeOf(message: RelayCallMessage): ObservedShape | null {
  if (message.type === 'info') return observedShapeOf(message.fields);
  if (message.type !== 'observed') return null;
  const view = logViewOf(message);
  return Object.freeze({
    reportedType: view.reportedType ?? null,
    fieldNames: Object.freeze([...(view.fieldNames ?? [])]),
  });
}

/** The distinct event shapes of one call, in the order first seen. */
export interface ShapeRecorder {
  /** Records the shape of an event message. True when it is a shape not seen before. */
  record(message: RelayCallMessage): boolean;
  list(): readonly ObservedShape[];
}

export function createShapeRecorder(): ShapeRecorder {
  const shapes: ObservedShape[] = [];
  const seen = new Set<string>();
  return Object.freeze({
    record(message: RelayCallMessage): boolean {
      const shape = eventShapeOf(message);
      if (shape === null) return false;
      // Names are letters only, so neither separator can occur inside one.
      const key = `${shape.reportedType ?? ''}:${shape.fieldNames.join(',')}`;
      if (seen.has(key) || shapes.length >= MAX_RECORDED_SHAPES) return false;
      seen.add(key);
      shapes.push(shape);
      return true;
    },
    list: (): readonly ObservedShape[] => Object.freeze([...shapes]),
  });
}

/** The listeners of one tracker. A listener that throws does not keep the others from hearing. */
export interface ChangeListeners {
  add(listener: (id: UtteranceId) => void): () => void;
  /** Calls every listener with `id`; then throws the first error any of them threw. */
  notify(id: UtteranceId): void;
}

export function createChangeListeners(): ChangeListeners {
  const listeners = new Set<(id: UtteranceId) => void>();
  return Object.freeze({
    add(listener: (id: UtteranceId) => void): () => void {
      if (typeof listener !== 'function') throw new TypeError('A listener must be a function.');
      // A wrapper per registration, so the same function added twice is two registrations.
      const entry = (id: UtteranceId): void => listener(id);
      listeners.add(entry);
      return () => {
        listeners.delete(entry);
      };
    },
    notify(id: UtteranceId): void {
      let failure: { readonly error: unknown } | null = null;
      for (const listener of [...listeners]) {
        try {
          listener(id);
        } catch (error) {
          failure ??= { error };
        }
      }
      if (failure !== null) throw failure.error;
    },
  });
}
