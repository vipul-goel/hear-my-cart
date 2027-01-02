import type { AiProvider, IntentFailure, IntentProposal, IntentRef } from '@hear-my-cart/contracts';
import type { Clock, Scheduler } from '@hear-my-cart/domain/kernel';

import type { AppConfig } from '../config/index.js';
import type { AppLogger } from '../logging/index.js';

/*
 * The contracts of the language-model adapter. The model interprets and proposes. It never
 * states a fact, writes to the bill, confirms a request or chooses a session, and it has no
 * tools. Its reply is untrusted input: one strict intent, or a typed failure.
 */

/**
 * Text that has passed the redaction of the context builder: no phone number, pairing code,
 * session key or long run of digits. Only the context builder makes a value of this type, so
 * nothing else can put text into a request to the model.
 */
export type RedactedText = string & { readonly __redacted: 'RedactedText' };

/** One product the caller may mean, under a short-lived reference such as `r1`. */
export interface IntentCandidate {
  /** Valid for this one request only. The model answers with a reference, never with an ID. */
  readonly ref: IntentRef;
  /** The product's label from the catalog. Untrusted text: sent as data, never as instruction. */
  readonly label: RedactedText;
}

/** One earlier exchange that is still relevant to the question. */
export interface IntentContextTurn {
  readonly speaker: 'caller' | 'service';
  readonly text: RedactedText;
}

/** A question the service asked and the caller has not answered yet. */
export interface PendingClarification {
  /** `whichItem`: several items matched. `howManyRemain`: a relative change had no count. */
  readonly kind: 'whichItem' | 'howManyRemain';
  /**
   * The items the question was about, in the order it named them: of `candidates`, of `storeItems`
   * or of both. References alone, and only of items that are sent in one of those lists.
   */
  readonly refs: readonly IntentRef[];
}

/**
 * Everything that is sent to the model for one question, and nothing else: the redacted
 * utterance, the items, the recent relevant turns and any pending clarification. An item is a
 * reference and a label: no quantity, no price, and nothing on whether an offer exists.
 */
export interface IntentContext {
  readonly utterance: RedactedText;
  /** The lines on the bill: `r1`, `r2`, ... */
  readonly candidates: readonly IntentCandidate[];
  /**
   * The items the store sells that have no line on the bill: `s1`, `s2`, ... A question may be about
   * one, and so may a request to add it. Any other request about one is well formed, and the caller
   * refuses it: the item is not on the bill. Left out when they are not known, which is not the same
   * as none.
   */
  readonly storeItems?: readonly IntentCandidate[];
  /** Oldest first. */
  readonly recentTurns: readonly IntentContextTurn[];
  readonly pendingClarification: PendingClarification | null;
}

/**
 * Turns a final caller utterance into one proposed intent.
 *
 * `propose` never rejects and never throws. Every way of not producing an intent is a typed
 * failure:
 * - `timeout`: no reply within the configured time, measured on the injected scheduler;
 * - `invalid`: a reply that is not exactly one intent (malformed, an unknown property, a value
 *   out of range), or one that names a reference that was not among the items sent;
 * - `refused`: the model declined, or its reply was cut short;
 * - `unavailable`: the provider could not be reached, answered with an error, or the request
 *   was aborted through `signal`.
 *
 * A returned intent has passed the strict schema and names only references from
 * `context.candidates` and `context.storeItems`. The caller still checks it against the current
 * state of the bill.
 * Nothing about the request or the reply is logged except latency, outcome class and intent
 * kind.
 */
export interface IntentProvider {
  /** Which implementation this is. */
  readonly provider: AiProvider;
  /**
   * @param signal aborted when the caller's turn is invalidated; the request stops and the
   *   result is `unavailable`.
   */
  propose(context: IntentContext, signal: AbortSignal): Promise<IntentProposal>;
  /**
   * Makes the provider ready for the first question: one small request with the model, the reply
   * format and the settings of a real one, and with words that are fixed in the source. It takes
   * no context, so nothing of a call, a basket or a caller can reach it, and only the class of its
   * reply is kept. A provider that has nothing to make ready leaves it out.
   *
   * Never rejects and never throws. Nothing about the request or the reply is logged except how
   * long it took and the outcome class.
   *
   * @param signal aborted when the app closes; the request stops and the outcome is `unavailable`.
   */
  prepare?(signal: AbortSignal): Promise<PreparationOutcome>;
}

/** How a preparation ended: `ok` when the provider answered as it answers a question. */
export type PreparationOutcome = 'ok' | IntentFailure;

export interface IntentProviderDeps {
  readonly config: Pick<AppConfig, 'mode' | 'ai' | 'timing'>;
  readonly clock: Clock;
  /** The model timeout is a timer on this scheduler. */
  readonly scheduler: Scheduler;
  readonly logger: AppLogger;
}

/**
 * Builds the provider the configuration names: the scriptable fake for local mode and tests, or
 * the live provider. Throws when the live provider is configured without a model or a key, and
 * when the fake is configured in production.
 */
export type CreateIntentProvider = (deps: IntentProviderDeps) => IntentProvider;
