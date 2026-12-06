import type { IntentRef } from '@hear-my-cart/contracts';

import type {
  IntentCandidate,
  IntentContext,
  IntentContextTurn,
  PendingClarification,
} from '../types.js';
import { redactForModel } from './redact.js';

/*
 * The only code that makes an `IntentContext`. It takes plain data from the dialog and keeps
 * only what the model may see: the redacted utterance, candidate labels under references that
 * are valid for this one request, a few recent turns and any pending question. The caller's own
 * keys for the candidates never leave the server; they stay in the mapping returned with the
 * context. Nothing here takes a session key, call handle, lane, phone number or code.
 */

/** The longest utterance sent, in characters. */
export const MAX_UTTERANCE_LENGTH = 300;

/** The longest candidate label sent, in characters. */
export const MAX_LABEL_LENGTH = 80;

/** The longest earlier turn sent, in characters. */
export const MAX_TURN_LENGTH = 200;

/** How many recent turns are sent at most: the latest ones. */
export const MAX_RECENT_TURNS = 4;

/** How many candidates are sent at most: the first ones the caller lists. */
export const MAX_CANDIDATES = 12;

/** One item the caller may mean, under the caller's own opaque key. */
export interface IntentCandidateInput<Key> {
  readonly key: Key;
  /** The product label as the catalog has it. Untrusted. */
  readonly label: string;
}

/** One earlier exchange, as plain text. */
export interface IntentTurnInput {
  readonly speaker: IntentContextTurn['speaker'];
  readonly text: string;
}

/** A question the service asked and the caller has not answered, about some of the candidates. */
export interface PendingClarificationInput<Key> {
  readonly kind: PendingClarification['kind'];
  readonly keys: readonly Key[];
}

export interface IntentContextInput<Key> {
  /** The caller's final utterance. */
  readonly utterance: string;
  /** Most relevant first. Only the first MAX_CANDIDATES are sent. */
  readonly candidates: readonly IntentCandidateInput<Key>[];
  /** Oldest first. Only the last MAX_RECENT_TURNS are sent. */
  readonly recentTurns: readonly IntentTurnInput[];
  readonly pendingClarification: PendingClarificationInput<Key> | null;
}

export interface BuiltIntentContext<Key> {
  /** Exactly what is sent to the model. */
  readonly context: IntentContext;
  /** The caller's key for a reference of this request; undefined for any other reference. */
  keyFor(ref: IntentRef): Key | undefined;
}

/** The short-lived reference of the candidate at `index`: `r1`, `r2`, ... */
export function candidateRef(index: number): IntentRef {
  return `r${String(index + 1)}`;
}

/** Builds the context for one question, with fresh references. Never reads any other state. */
export function buildIntentContext<Key>(input: IntentContextInput<Key>): BuiltIntentContext<Key> {
  const keys = new Map<IntentRef, Key>();
  const candidates: IntentCandidate[] = [];
  for (const [index, candidate] of input.candidates.slice(0, MAX_CANDIDATES).entries()) {
    const ref = candidateRef(index);
    keys.set(ref, candidate.key);
    candidates.push(
      Object.freeze({ ref, label: redactForModel(candidate.label, MAX_LABEL_LENGTH) }),
    );
  }

  const recentTurns: IntentContextTurn[] = [];
  for (const turn of input.recentTurns.slice(-MAX_RECENT_TURNS)) {
    const text = redactForModel(turn.text, MAX_TURN_LENGTH);
    if (text.length > 0) recentTurns.push(Object.freeze({ speaker: turn.speaker, text }));
  }

  let pendingClarification: PendingClarification | null = null;
  if (input.pendingClarification !== null) {
    const refs: IntentRef[] = [];
    for (const key of input.pendingClarification.keys) {
      for (const [ref, candidateKey] of keys) {
        if (candidateKey === key && !refs.includes(ref)) refs.push(ref);
      }
    }
    pendingClarification = Object.freeze({
      kind: input.pendingClarification.kind,
      refs: Object.freeze(refs),
    });
  }

  const context: IntentContext = Object.freeze({
    utterance: redactForModel(input.utterance, MAX_UTTERANCE_LENGTH),
    candidates: Object.freeze(candidates),
    recentTurns: Object.freeze(recentTurns),
    pendingClarification,
  });
  return {
    context,
    keyFor: (ref) => keys.get(ref),
  };
}
