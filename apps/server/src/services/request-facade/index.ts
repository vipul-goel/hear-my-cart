import type { CallHandle, DraftId, Request, RequestId } from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { err, type Result } from '@hear-my-cart/domain/kernel';

import type {
  Consent,
  DraftFacade,
  RequestFacade,
  SubmitRefusal,
  WithdrawRefusal,
} from '../facade.js';
import type { RequestService } from '../ports.js';

/*
 * The request facade of one call, over the request service: the one place where a consent becomes a
 * request or a withdrawal.
 *
 * - `open()` is the open request of the basket generation the call has now.
 * - `latest()` is the request this call sent most recently, read again from the request service.
 * - `submit` and `withdraw` take only a consent that is a consumed confirmation of this call for
 *   that kind of subject, each consent once, whatever the outcome; anything else is `notConsented`
 *   and changes nothing. A call whose basket is not the current generation gets `notLinked`. A
 *   withdrawal names only a request this call sent.
 */

export interface RequestFacadeDeps {
  readonly call: CallHandle;
  /** The basket generation the call has now; null when it has none or the call has ended. */
  readonly scope: () => BasketScope | null;
  /** The same, but null too when that generation is no longer the current one of its register. */
  readonly currentScope: () => BasketScope | null;
  readonly draft: Pick<DraftFacade, 'current'>;
  readonly requests: Pick<RequestService, 'openRequest' | 'request' | 'submit' | 'withdraw'>;
  /**
   * The request book sent this draft: nothing of it is left to discard. It must not throw, since
   * the request is sent by then.
   */
  readonly draftSent: (draftId: DraftId) => void;
  /** Runs a submit, and gives back its result (`wiring/call.ts`, "Deliveries"). */
  readonly within: <T>(work: () => T) => T;
  /** Logs a step that failed. It must not throw. */
  readonly report: (error: unknown, message: string) => void;
}

function settled<T>(value: T): Promise<T> {
  return Promise.resolve(value);
}

/** Builds the request facade of one call. */
export function createRequestFacade(deps: RequestFacadeDeps): RequestFacade {
  const { call, scope: scopeNow, currentScope, draft, requests, draftSent, within, report } = deps;

  /** The confirmations already used for a submit or a withdrawal. */
  const used = new Set<string>();
  /** Every request this call sent. */
  const sent = new Set<RequestId>();
  let lastSent: { readonly scope: BasketScope; readonly requestId: RequestId } | null = null;

  /**
   * The subject of a consent that is a consumed confirmation of this call for that kind of subject
   * and was not used before, which uses it up; null for anything else, which changes nothing.
   */
  const takes = <K extends Consent['subject']['kind']>(
    consent: Consent,
    kind: K,
  ): Extract<Consent['subject'], { readonly kind: K }> | null => {
    try {
      const { subject, id } = consent;
      if (consent.call !== call || consent.state !== 'consumed') return null;
      if (subject.kind !== kind || typeof id !== 'string' || used.has(id)) return null;
      used.add(id);
      return subject as Extract<Consent['subject'], { readonly kind: K }>;
    } catch {
      return null;
    }
  };

  return Object.freeze({
    open(): Request | null {
      try {
        const scope = scopeNow();
        return scope === null ? null : requests.openRequest(scope);
      } catch {
        return null;
      }
    },

    latest(): Request | null {
      try {
        return lastSent === null ? null : requests.request(lastSent.scope, lastSent.requestId);
      } catch {
        return null;
      }
    },

    submit(consent: Consent): Result<Request, SubmitRefusal> {
      const subject = takes(consent, 'draft');
      if (subject === null) return err('notConsented');
      try {
        const scope = currentScope();
        if (scope === null) return err('notLinked');
        // The consent holds for the draft as it was read back, at the number it is bound to: the
        // version of its line, or the one number of every draft that is about no line.
        const held = draft.current();
        if (
          held !== null &&
          held.draft.draftId === subject.draftId &&
          held.targetVersion !== consent.targetVersion
        ) {
          return err('targetChanged');
        }
        const submitted = within(() => requests.submit(scope, subject.draftId));
        if (submitted.ok) {
          sent.add(submitted.value.requestId);
          lastSent = { scope, requestId: submitted.value.requestId };
          draftSent(subject.draftId);
        }
        return submitted;
      } catch (error: unknown) {
        report(error, 'A submit of a call failed; nothing was sent.');
        return err('notAllowed');
      }
    },

    withdraw(consent: Consent): Promise<Result<Request, WithdrawRefusal>> {
      const subject = takes(consent, 'withdrawal');
      if (subject === null) return settled(err('notConsented'));
      try {
        const scope = currentScope();
        if (scope === null) return settled(err('notLinked'));
        if (!sent.has(subject.requestId)) return settled(err('notFound'));
        return requests.withdraw(scope, subject.requestId, consent.targetVersion).then(
          (withdrawn): Result<Request, WithdrawRefusal> => withdrawn,
          (error: unknown): Result<Request, WithdrawRefusal> => {
            report(error, 'A withdrawal of a call failed.');
            return err('notAllowed');
          },
        );
      } catch (error: unknown) {
        report(error, 'A withdrawal of a call failed.');
        return settled(err('notAllowed'));
      }
    },
  });
}
