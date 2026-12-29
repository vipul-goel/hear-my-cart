import type { RequestId } from '@hear-my-cart/contracts';
import type { Clock } from '@hear-my-cart/domain/kernel';

import type { ConfirmationSubject } from '../../session/types.js';
import { yesNo } from '../spoken/index.js';

/*
 * A yes or a no said right after the answer that settled a confirmation (docs/FEATURES.md, section
 * 6.5). People say yes twice, or have second thoughts. By then nothing waits for an answer, so the
 * consent gate is not offered such words, and they are no question for the language model either:
 * alone they mean nothing but the answer just given.
 *
 * The same answer once more gets no words, since it was taken. But those words may have cut off the
 * line that told what came of it, and the caller must not go on believing what is not so. So there
 * are two exceptions:
 * - after a consent that came to nothing, a yes is answered as a no is: that nothing was sent, or how
 *   the request stands that was not withdrawn;
 * - after a no that cancelled, or a 2, the line that told of it is said again to a no, when nobody has
 *   heard any of it; or how the request stands, when the line said that it was not withdrawn and that
 *   no longer holds. That is known to the conversation, not here (`conversation.ts`, "Right after an
 *   answer").
 *
 * It holds for `JUST_ANSWERED_MS` after that answer, given by key or in speech, and only until the
 * caller does anything else. Neither what is said to such words nor what becomes known of the answer
 * later makes that time longer. It sends, withdraws and cancels nothing: it only says what the call
 * does with those words. The same closed list judges them as judged the answer.
 */

/** How long after the answer that settled a confirmation a bare yes or no is about it. */
export const JUST_ANSWERED_MS = 10_000;

/** What came of the answer that settled a confirmation. */
export type Settled =
  /** It sent this request. */
  | { readonly kind: 'sent'; readonly requestId: RequestId }
  /** It was a consent to send a request, and the request was refused: nothing was sent. */
  | { readonly kind: 'notSent' }
  /** It was a consent to send a request, and whether one was sent cannot be told. */
  | { readonly kind: 'unknown' }
  /** It was a consent to withdraw this request, and nothing has come back that it was not. */
  | { readonly kind: 'withdrawal'; readonly requestId: RequestId }
  /** It was a consent to withdraw this request, which was refused or failed. */
  | { readonly kind: 'notWithdrawn'; readonly requestId: RequestId }
  /** It was a no: nothing was sent, or the request stayed. */
  | { readonly kind: 'cancelled' };

/** The call's latest request as it was read; null when it has none. */
export type LatestRead = { readonly requestId: RequestId } | null | 'unreadable';

/** What came of a consent to send a request, by the latest request before the consent and after it. */
export function cameOfSending(before: LatestRead, after: LatestRead): Settled {
  if (before === 'unreadable' || after === 'unreadable') return { kind: 'unknown' };
  if (after === null || after.requestId === before?.requestId) return { kind: 'notSent' };
  return { kind: 'sent', requestId: after.requestId };
}

/** What the call does with a bare yes or no said right after. */
export type AfterAnswer =
  /** Nothing at all: it is the same yes once more, and that one was taken. */
  | { readonly kind: 'silent' }
  /**
   * It is the same no once more: nothing either, unless nobody has heard the line that told of the
   * cancelling, which is then said again.
   */
  | { readonly kind: 'cancelled' }
  /** It says that nothing was sent. */
  | { readonly kind: 'notSent' }
  /** It says that this request was sent already, and how it stands. */
  | { readonly kind: 'alreadySent'; readonly requestId: RequestId }
  /** It says how this request stands, after a consent to withdraw it. */
  | { readonly kind: 'status'; readonly requestId: RequestId };

const SILENT: AfterAnswer = Object.freeze({ kind: 'silent' });
const CANCELLED: AfterAnswer = Object.freeze({ kind: 'cancelled' });
const NOT_SENT: AfterAnswer = Object.freeze({ kind: 'notSent' });

/** What to do with a second yes after this. Null when it is as any other words. */
function afterYes(settled: Settled): AfterAnswer | null {
  switch (settled.kind) {
    case 'sent':
    case 'unknown':
    case 'withdrawal':
      return SILENT;
    // The line that said so may have been cut off by this very yes.
    case 'notSent':
      return NOT_SENT;
    case 'notWithdrawn':
      return { kind: 'status', requestId: settled.requestId };
    case 'cancelled':
      return null;
  }
}

/** What to do with a no after this. Null when it is as any other words. */
function afterNo(settled: Settled): AfterAnswer | null {
  switch (settled.kind) {
    case 'sent':
      return { kind: 'alreadySent', requestId: settled.requestId };
    case 'withdrawal':
    case 'notWithdrawn':
      return { kind: 'status', requestId: settled.requestId };
    case 'notSent':
      return NOT_SENT;
    case 'cancelled':
      return CANCELLED;
    case 'unknown':
      return null;
  }
}

export interface JustAnswered {
  /** The caller's answer has just settled a confirmation of this kind. */
  settled(subject: ConfirmationSubject['kind'], came: Settled): void;
  /**
   * The consent to withdraw this request withdrew nothing: it was refused, or its step failed. That
   * is known only once the withdrawal has been answered, so it corrects what was told of that
   * consent, and the time counts from the consent all the same. Nothing changes when the caller has
   * done anything else since.
   */
  notWithdrawn(requestId: RequestId): void;
  /**
   * What the call does with these words, when they are a bare yes or no said right after that answer.
   * Null for all other words, which end this: whatever is said next is not about that answer.
   */
  read(words: string): AfterAnswer | null;
  /** The caller did something else. */
  forget(): void;
}

export function createJustAnswered(clock: Clock): JustAnswered {
  let last: {
    readonly at: number;
    readonly subject: ConfirmationSubject['kind'];
    readonly came: Settled;
  } | null = null;

  const read = (words: string): AfterAnswer | null => {
    if (last === null || clock.now() - last.at > JUST_ANSWERED_MS) return null;
    const answer = yesNo(words, last.subject);
    if (answer === 'unclear') return null;
    return answer === 'yes' ? afterYes(last.came) : afterNo(last.came);
  };

  return Object.freeze({
    settled(subject: ConfirmationSubject['kind'], came: Settled): void {
      last = { at: clock.now(), subject, came };
    },
    notWithdrawn(requestId: RequestId): void {
      if (last?.came.kind !== 'withdrawal' || last.came.requestId !== requestId) return;
      last = { ...last, came: { kind: 'notWithdrawn', requestId } };
    },
    read(words: string): AfterAnswer | null {
      const after = read(words);
      if (after === null) last = null;
      return after;
    },
    forget(): void {
      last = null;
    },
  });
}
