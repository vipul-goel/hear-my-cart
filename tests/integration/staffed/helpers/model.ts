import type { Intent, IntentRef } from '@hear-my-cart/contracts';
import type { FakeIntentProvider, FakeIntentStep, IntentContext } from '@hear-my-cart/server/ai';

/*
 * The language model under test control. The references of the items are made for each question, so
 * an answer names its item and is written out only when the question comes. The provider treats it as
 * it treats any reply: the same timeout and the same validation.
 */

interface Timing {
  /** How long the answer takes on the server's clock. Default: none. */
  readonly delayMs?: number;
  /**
   * The answer comes even when the call has given the question up, as from a service that does not
   * stop when it is told to. Without this the provider drops an answer that is on its way as soon as
   * the call gives up, so nothing ever arrives late. `lateAnswers` tells which did.
   *
   * It does not outlast the model's time limit: the provider itself gives its one result then, and
   * the call can get no other for that question.
   */
  readonly evenIfAbandoned?: boolean;
}

/** One scripted answer, with what only this file knows of it. */
type ScriptedStep = FakeIntentStep & Pick<Timing, 'evenIfAbandoned'>;

/** How the model answers one question, from what it was asked. */
export type ModelAnswer = (context: IntentContext) => ScriptedStep;

/** A question with no usable answer in the test. */
class Unanswerable extends Error {}

/** An answer about the one candidate whose label starts with this name, such as "instant coffee". */
export function aboutItem(
  item: string,
  intent: (ref: IntentRef) => Intent,
  timing: Timing = {},
): ModelAnswer {
  return ({ candidates }) => {
    const named = candidates.filter(({ label }) =>
      label.toLowerCase().startsWith(`${item.toLowerCase()} `),
    );
    const [only] = named;
    if (only === undefined || named.length > 1) {
      throw new Unanswerable(
        `"${item}" names ${String(named.length)} of: ${candidates.map(({ label }) => label).join(', ')}`,
      );
    }
    return { kind: 'intent', intent: intent(only.ref), ...timing };
  };
}

/** An answer that names no item, such as a question about the total. */
export function plainAnswer(intent: Intent, timing: Timing = {}): ModelAnswer {
  return () => ({ kind: 'intent', intent, ...timing });
}

/** A reply that is not of the form the model must keep to. */
export function malformedAnswer(): ModelAnswer {
  return () => ({ kind: 'raw', value: { kind: 'quantityDraft', said: 'not a valid reply' } });
}

/** A well-formed reply about an item that was not among the candidates sent. */
export function inventedItemAnswer(intent: (ref: IntentRef) => Intent): ModelAnswer {
  return ({ candidates }) => {
    const taken = new Set(candidates.map(({ ref }) => ref));
    let index = 1;
    while (taken.has(`r${String(index)}`)) index += 1;
    return { kind: 'intent', intent: intent(`r${String(index)}`) };
  };
}

/** The service behind the model is not reachable. */
export function unreachableAnswer(): ModelAnswer {
  return () => ({ kind: 'failure', failure: 'unavailable' });
}

/** The model of one server. An app whose provider a test cannot reach has none that can be scripted. */
export class ScriptedModel {
  readonly #intents: FakeIntentProvider | null;
  readonly #timeoutMs: number;
  readonly #answers = new Map<string, ModelAnswer>();
  readonly #asked: string[] = [];
  readonly #unanswered: string[] = [];
  readonly #late: string[] = [];

  constructor(intents: FakeIntentProvider | null, timeoutMs: number) {
    this.#intents = intents;
    this.#timeoutMs = timeoutMs;
    if (intents === null) return;
    const propose = intents.propose.bind(intents);
    intents.propose = (context, signal) => {
      this.#asked.push(context.utterance);
      // A step left by a question whose turn was already over must not answer this one.
      intents.clearScript();
      const step = this.#stepFor(context);
      intents.script(context.utterance, step);
      if (step.evenIfAbandoned !== true) return propose(context, signal);
      // The provider is never told that the call gave up, and hands the call its answer all the same.
      return propose(context, new AbortController().signal).then((proposal) => {
        if (signal.aborted && proposal.ok) this.#late.push(context.utterance);
        return proposal;
      });
    };
  }

  #stepFor(context: IntentContext): ScriptedStep {
    try {
      const answer = this.#answers.get(context.utterance);
      if (answer === undefined) throw new Unanswerable('no answer was scripted');
      return answer(context);
    } catch (error) {
      if (!(error instanceof Unanswerable)) throw error;
      this.#unanswered.push(`"${context.utterance}": ${error.message}`);
      return { kind: 'failure', failure: 'unavailable' };
    }
  }

  /**
   * Scripts the answer to these exact words of any caller, until another is scripted for them. A
   * question with no answer fails the test at its end.
   */
  whenAsked(utterance: string, answer: ModelAnswer): void {
    if (this.#intents === null) {
      throw new Error(
        'The model of this app cannot be scripted: use its keypad, or the other app.',
      );
    }
    this.#answers.set(utterance, answer);
  }

  /** Scripts an answer that comes after the model's time limit. */
  timesOutWhenAsked(utterance: string): void {
    this.whenAsked(
      utterance,
      plainAnswer({ kind: 'unsupported' }, { delayMs: this.#timeoutMs + 1_000 }),
    );
  }

  /** The words of every question that reached the provider, oldest first. */
  asked(): readonly string[] {
    return [...this.#asked];
  }

  /** The questions whose valid answer was handed to the call after it had given them up. */
  lateAnswers(): readonly string[] {
    return [...this.#late];
  }

  /** The questions the test had no usable answer for. */
  unanswered(): readonly string[] {
    return [...this.#unanswered];
  }
}
