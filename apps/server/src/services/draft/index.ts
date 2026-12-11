import type { Draft, DraftId, Event, LineId, Version } from '@hear-my-cart/contracts';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { err, ok, type Result, type TimerHandle } from '@hear-my-cart/domain/kernel';
import {
  DRAFT_EXPIRY_MS,
  type DraftDiscardReason,
  type Proposal,
} from '@hear-my-cart/domain/requests';

import type {
  BasketFacts,
  BasketView,
  CreateDraftFacade,
  DraftFacade,
  DraftFacadeDeps,
  DraftFacts,
  DraftRefusal,
  LineFacts,
  Unsubscribe,
} from '../facade.js';
import type { RequestServiceRefusal } from '../ports.js';

/**
 * The draft facade of one call: the shopper's proposal kept in the request book, which nothing on
 * the register reads. The rules it keeps are on `DraftFacade` in ../facade.ts; these notes say how.
 *
 * Making a draft
 * - Refusals come in this order: `notLinked` when the call has no basket scope; `unavailable` when
 *   the call's view cannot give facts (`notLinked` when the view says the call has no basket), or
 *   when the view and the register's snapshot of the scope disagree about the line (one shows it
 *   on the bill and the other does not, or both do at different versions, or the register cannot
 *   be read); then the request service's own refusals, in its own order, mapped onto
 *   `DraftRefusal`: `requestOpen`, `basketClosed`, `lineNotActive` and `lineNotFound` as
 *   `notOnBill`, `quantityOutOfRange`, `noChange`, and `unknownBasket` as `notLinked`. Anything
 *   else, a throw included, fails closed as `unavailable`.
 * - Every one of those refusals is given before the book takes a draft, so a refusal changes
 *   nothing: an earlier draft stays current, in the book and here.
 * - An absolute quantity of zero is asked for as a removal.
 * - The draft's line facts come from the call's view. A new draft replaces the call's earlier one,
 *   here as in the book.
 * - After the book has taken the draft, its facts are checked once more: the view must show the
 *   line at the version the book bound the draft to. The comparison before the book makes this
 *   fail only if the register changed in between. Should it ever fail, the book has already
 *   replaced the earlier draft with the new one, so neither is current any more: the new draft is
 *   discarded on the scheduler's next turn, `current()` is null and the answer is `unavailable`.
 *   The draft dialog then ends a confirmation still pending for the earlier draft, which no key
 *   could send.
 *
 * When a draft stops being current
 * - It was discarded, or replaced by a new draft.
 * - Its time ran out: a timer started with the draft fires `DRAFT_EXPIRY_MS` later, at the draft's
 *   `expiresAt`, since the book sets that time from the same moment. The dependencies carry no
 *   clock, so the facade keeps time with the scheduler; the book's own deadline drops its copy.
 * - It was sent: the book consumes its draft on submit, and the basket's events then carry a
 *   `requestChanged` whose `previousStatus` is null. The facade follows the draft's generation for
 *   exactly that.
 * - The call's scope moved off the draft's generation: the link ended, or another generation began.
 *
 * Discarding
 * - `discard` forgets the draft at once and hands the request service its `discardDraft` on the
 *   scheduler's next turn, with a timer of delay zero, because it may be called from inside a
 *   delivery, when the request book refuses changes until the step returns. A draft that is not
 *   current is ignored. A refusal of that later discard (the draft already expired, was consumed or
 *   its basket ended) changes nothing, and neither does a throw.
 *
 * No method throws for anything a caller or a register can do.
 */

const REMOVAL: Proposal = Object.freeze({ kind: 'remove' });

/** The draft the facade holds, with the generation it belongs to. */
interface Held {
  readonly facts: DraftFacts;
  readonly scope: BasketScope;
  readonly expiry: TimerHandle | null;
  readonly unsubscribe: Unsubscribe;
}

function sameScope(a: BasketScope, b: BasketScope): boolean {
  return a.basketId === b.basketId && a.generation === b.generation;
}

/** The request service's refusal as the call hears of it. Unknown reasons fail closed. */
function refusalOf(reason: RequestServiceRefusal): DraftRefusal {
  switch (reason) {
    case 'requestOpen':
      return 'requestOpen';
    case 'basketClosed':
      return 'basketClosed';
    case 'lineNotActive':
    case 'lineNotFound':
      return 'notOnBill';
    case 'quantityOutOfRange':
      return 'quantityOutOfRange';
    case 'noChange':
      return 'noChange';
    case 'unknownBasket':
      return 'notLinked';
    default:
      return 'unavailable';
  }
}

/** The view's line the draft is bound to: its line, at the draft's version, on the bill. */
function boundLine(view: BasketFacts, draft: Draft): LineFacts | null {
  return (
    view.lines.find(
      (line) =>
        line.lineId === draft.lineId && line.version === draft.lineVersion && line.quantity > 0,
    ) ?? null
  );
}

/** The version of a line on the bill, or null when it is not there: removed, or not held. */
function versionOnBill(
  lines: readonly {
    readonly lineId: LineId;
    readonly version: Version;
    readonly quantity: number;
  }[],
  lineId: LineId,
): Version | null {
  return lines.find((line) => line.lineId === lineId && line.quantity > 0)?.version ?? null;
}

/** The proposal as the book is asked for it: an absolute quantity of zero is a removal. */
function proposalFor(proposal: Proposal): Proposal {
  return proposal.kind === 'setQuantity' && proposal.quantity === 0 ? REMOVAL : proposal;
}

export const createDraftFacade: CreateDraftFacade = (deps: DraftFacadeDeps): DraftFacade => {
  const { source, query, requests, scheduler } = deps;
  let held: Held | null = null;

  const scopeNow = (): BasketScope | null => {
    try {
      return source.scope();
    } catch {
      return null;
    }
  };

  const viewNow = (): BasketView | null => {
    try {
      return query.view();
    } catch {
      return null;
    }
  };

  /** Stops holding the draft: its timer and its subscription end. */
  const forget = (): void => {
    const was = held;
    if (was === null) return;
    held = null;
    try {
      was.expiry?.cancel();
    } catch {
      // A timer that cannot be cancelled finds nothing held when it fires.
    }
    try {
      was.unsubscribe();
    } catch {
      // A listener left behind finds nothing held when it runs.
    }
  };

  /** The held draft, while the call's scope is still its generation. */
  const current = (): Held | null => {
    const was = held;
    if (was === null) return null;
    const scope = scopeNow();
    if (scope === null || !sameScope(scope, was.scope)) {
      forget();
      return null;
    }
    return was;
  };

  /** Gives the book its discard on the scheduler's next turn. */
  const discardLater = (scope: BasketScope, draftId: DraftId, reason: DraftDiscardReason): void => {
    try {
      scheduler.schedule(0, () => {
        try {
          requests.discardDraft(scope, draftId, reason);
        } catch {
          // The book's own deadline ends the draft.
        }
      });
    } catch {
      // The book's own deadline ends the draft.
    }
  };

  /** Holds a new draft: it expires with its time, and stops being current once it is sent. */
  const hold = (facts: DraftFacts, scope: BasketScope): void => {
    let expiry: TimerHandle | null = null;
    let unsubscribe: Unsubscribe = () => undefined;
    const isHeld = (): boolean => held !== null && held.facts === facts;
    try {
      expiry = scheduler.schedule(DRAFT_EXPIRY_MS, () => {
        if (isHeld()) forget();
      });
    } catch {
      expiry = null;
    }
    try {
      unsubscribe = source.events(scope, (event: Event) => {
        if (event.kind === 'requestChanged' && event.payload.previousStatus === null && isHeld()) {
          forget();
        }
      });
    } catch {
      unsubscribe = () => undefined;
    }
    held = { facts, scope, expiry, unsubscribe };
  };

  try {
    source.onScope((scope) => {
      const was = held;
      if (was !== null && (scope === null || !sameScope(scope, was.scope))) forget();
    });
  } catch {
    // Without the scope's news, `current` still checks the scope each time it is asked.
  }

  /**
   * True when the call's view and the register agree about the line: both show it on the bill at
   * the same version, or neither shows it there. A register that cannot be read agrees with
   * nothing.
   */
  const agrees = (scope: BasketScope, view: BasketFacts, lineId: LineId): boolean => {
    let held: Version | null;
    try {
      const snapshot = source.snapshot(scope);
      held = snapshot === null ? null : versionOnBill(snapshot.basket.lines, lineId);
    } catch {
      return false;
    }
    return versionOnBill(view.lines, lineId) === held;
  };

  const create = (lineId: LineId, proposal: Proposal): Result<DraftFacts, DraftRefusal> => {
    const scope = scopeNow();
    if (scope === null) return err('notLinked');
    const view = viewNow();
    if (view === null) return err('unavailable');
    if (!view.available) return err(view.reason === 'notLinked' ? 'notLinked' : 'unavailable');
    // Checked before the book is asked, since the book replaces the earlier draft once it takes one.
    if (!agrees(scope, view, lineId)) return err('unavailable');

    let drafted: Result<Draft, RequestServiceRefusal>;
    try {
      drafted = requests.draft(scope, lineId, proposalFor(proposal));
    } catch {
      return err('unavailable');
    }
    if (!drafted.ok) return err(refusalOf(drafted.error));

    // The book now holds the new draft in place of any earlier one.
    const draft = drafted.value;
    forget();
    const line = boundLine(view, draft);
    if (line === null) {
      // The defence after the check above: the register changed in between. No draft is current.
      discardLater(scope, draft.draftId, 'cancelled');
      return err('unavailable');
    }
    const facts: DraftFacts = Object.freeze({ draft, line });
    hold(facts, scope);
    return ok(facts);
  };

  return Object.freeze({
    create(lineId: LineId, proposal: Proposal): Result<DraftFacts, DraftRefusal> {
      try {
        return create(lineId, proposal);
      } catch {
        return err('unavailable');
      }
    },

    current(): DraftFacts | null {
      try {
        return current()?.facts ?? null;
      } catch {
        return null;
      }
    },

    targetVersion(draftId: DraftId): Version | null {
      try {
        const was = current();
        if (was === null || was.facts.draft.draftId !== draftId) return null;
        const snapshot = source.snapshot(was.scope);
        const line = snapshot?.basket.lines.find(
          (candidate) => candidate.lineId === was.facts.draft.lineId,
        );
        if (line === undefined || line.quantity === 0) return null;
        return line.version;
      } catch {
        return null;
      }
    },

    discard(draftId: DraftId, reason: DraftDiscardReason): void {
      try {
        const was = current();
        if (was === null || was.facts.draft.draftId !== draftId) return;
        forget();
        discardLater(was.scope, draftId, reason);
      } catch {
        // The book's own deadline ends the draft.
      }
    },
  });
};
