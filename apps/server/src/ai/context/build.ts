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
 * only what the model may see: the redacted utterance, the labels of the items on the bill and of
 * the store's other items under references that are valid for this one request, a few recent turns
 * and any pending question. The caller's own keys for the items never leave the server; they stay
 * in the mapping returned with the context. Nothing here takes a session key, call handle, lane,
 * phone number or code, nor a quantity, a price or an offer.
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

/** How many items that are not on the bill are sent at most: the first ones the caller lists. */
export const MAX_STORE_ITEMS = 12;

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

/** A question the service asked and the caller has not answered. */
export interface PendingClarificationInput<Key> {
  readonly kind: PendingClarification['kind'];
  /**
   * The items the question was about, in the order it named them: lines on the bill and items of the
   * store. One that is in neither list sent is left out.
   */
  readonly keys: readonly Key[];
}

export interface IntentContextInput<Key> {
  /** The caller's final utterance. */
  readonly utterance: string;
  /** Most relevant first. Only the first MAX_CANDIDATES are sent. */
  readonly candidates: readonly IntentCandidateInput<Key>[];
  /**
   * The items the store sells that have no line on the bill. Only the first MAX_STORE_ITEMS are
   * sent. Left out when they are not known: the context has no such list then.
   */
  readonly storeItems?: readonly IntentCandidateInput<Key>[];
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

/** The short-lived reference of the store item at `index`: `s1`, `s2`, ... */
export function storeRef(index: number): IntentRef {
  return `s${String(index + 1)}`;
}

/** Whether a reference is written as one of a store item, so that it is of no line on the bill. */
export function isStoreRef(ref: IntentRef): boolean {
  return /^s\d+$/.test(ref);
}

/** Builds the context for one question, with fresh references. Never reads any other state. */
export function buildIntentContext<Key>(input: IntentContextInput<Key>): BuiltIntentContext<Key> {
  /** The items of one list under their references. Only the reference and the label go out. */
  const listed = (
    items: readonly IntentCandidateInput<Key>[],
    refAt: (index: number) => IntentRef,
  ): { readonly keys: Map<IntentRef, Key>; readonly sent: readonly IntentCandidate[] } => ({
    keys: new Map(items.map(({ key }, index) => [refAt(index), key])),
    sent: Object.freeze(
      items.map(({ label }, index) =>
        Object.freeze({ ref: refAt(index), label: redactForModel(label, MAX_LABEL_LENGTH) }),
      ),
    ),
  });
  const onBill = listed(input.candidates.slice(0, MAX_CANDIDATES), candidateRef);
  const inStore =
    input.storeItems === undefined
      ? null
      : listed(input.storeItems.slice(0, MAX_STORE_ITEMS), storeRef);

  const recentTurns: IntentContextTurn[] = [];
  for (const turn of input.recentTurns.slice(-MAX_RECENT_TURNS)) {
    const text = redactForModel(turn.text, MAX_TURN_LENGTH);
    if (text.length > 0) recentTurns.push(Object.freeze({ speaker: turn.speaker, text }));
  }

  let pendingClarification: PendingClarification | null = null;
  if (input.pendingClarification !== null) {
    const refs: IntentRef[] = [];
    const sent = [...onBill.keys, ...(inStore?.keys ?? [])];
    for (const key of input.pendingClarification.keys) {
      for (const [ref, sentKey] of sent) {
        if (sentKey === key && !refs.includes(ref)) refs.push(ref);
      }
    }
    pendingClarification = Object.freeze({
      kind: input.pendingClarification.kind,
      refs: Object.freeze(refs),
    });
  }

  const context: IntentContext = Object.freeze({
    utterance: redactForModel(input.utterance, MAX_UTTERANCE_LENGTH),
    candidates: onBill.sent,
    ...(inStore === null ? {} : { storeItems: inStore.sent }),
    recentTurns: Object.freeze(recentTurns),
    pendingClarification,
  });
  return {
    context,
    keyFor: (ref) => onBill.keys.get(ref) ?? inStore?.keys.get(ref),
  };
}
