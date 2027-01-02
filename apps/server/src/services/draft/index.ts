import {
  isAddition,
  isLineBound,
  isLineChange,
  isLineTopic,
  isPlainTopic,
  type Draft,
  type DraftId,
  type Event,
  type LineId,
  type Quantity,
  type Version,
  VersionSchema,
} from '@hear-my-cart/contracts';
import { activeLineFor } from '@hear-my-cart/domain/basket';
import type { BasketScope } from '@hear-my-cart/domain/effects';
import { err, ok, type Result, type TimerHandle } from '@hear-my-cart/domain/kernel';
import {
  DRAFT_EXPIRY_MS,
  type DraftDiscardReason,
  type Proposal,
} from '@hear-my-cart/domain/requests';

import {
  NO_LINE_TARGET_VERSION,
  type AddItemDraftFacts,
  type BasketFacts,
  type BasketView,
  type CreateDraftFacade,
  type DraftFacade,
  type DraftFacadeDeps,
  type DraftFacts,
  type DraftRefusal,
  type ItemKey,
  type LineDraftFacts,
  type LineFacts,
  type LineTopicDraftFacts,
  type PlainTopicDraftFacts,
  type StoreItemFacts,
  type TopicToRaise,
  type Unsubscribe,
} from '../facade.js';
import type { RequestServiceRefusal } from '../ports.js';

/**
 * The draft facade of one call: the shopper's proposal kept in the request book, which nothing on
 * the register reads. The rules it keeps are on `DraftFacade` in ../facade.ts; these notes say how.
 *
 * A draft is about a line (`create`, and `createTopic` with a line), about an item of the store that is
 * not on the bill (`createAddition`), or about nothing of the bill (`createTopic` without a line).
 *
 * Making a draft
 * - Refusals come in this order: `notLinked` when the call has no basket scope; `unavailable` when
 *   the call's view cannot give facts (`notLinked` when the view says the call has no basket), or
 *   when the view and the register's snapshot of the scope disagree about what the draft is about;
 *   then the request service's own refusals, in its own order, mapped onto `DraftRefusal`:
 *   `requestOpen`, `basketClosed`, `lineNotActive` and `lineNotFound` as `notOnBill`, `itemOnBill`,
 *   `unknownItem`, `quantityOutOfRange`, `noChange`, and `unknownBasket` as `notLinked`. Anything
 *   else, a throw included, fails closed as `unavailable`.
 * - The view and the register disagree about a line when one shows it on the bill and the other does
 *   not, when both do at different versions, or when the register cannot be read. They disagree about
 *   an item in the same way, by the line it has on the bill. About a topic alone there is nothing to
 *   compare; the call must still have a view that can give facts.
 * - An addition is `unavailable` too while the view cannot say what the store's items cost: its draft
 *   has to state the item's price.
 * - Every one of those refusals is given before the book takes a draft, so a refusal changes
 *   nothing: an earlier draft stays current, in the book and here.
 * - An absolute quantity of zero is asked for as a removal. An addition of zero is out of range.
 * - The draft's facts come from the call's view: the line, or what the store has of the item. A new
 *   draft replaces the call's earlier one, here as in the book.
 * - After the book has taken the draft, its facts are checked once more: the view must show the
 *   line at the version the book bound the draft to, or for an addition the item in the store and no
 *   line of it on the bill. The comparison before the book makes this fail only if the register
 *   changed in between. Should it ever fail, the book has already replaced the earlier draft with the
 *   new one, so neither is current any more: the new draft is discarded on the scheduler's next turn,
 *   `current()` is null and the answer is `unavailable`. The draft dialog then ends a confirmation
 *   still pending for the earlier draft, which no key could send.
 *
 * What a consent is bound to
 * - Every draft's facts state one number, which the consent for it must name: the version of its line;
 *   for an addition, one more than the number of lines the bill has ever had of the item, removed
 *   ones included (`additionTarget`); `NO_LINE_TARGET_VERSION` for a topic about no line.
 * - `targetVersion` gives that number as it is now, from the register: another one once the line
 *   changed, and none once there is nothing left to consent to, as while the item of an addition is
 *   on the bill. An item that came on the bill after its addition was read back, and was taken off
 *   again, has one more line than it had: the number is another one, so the consent for what was read
 *   back no longer counts. While the register cannot be read there is none for any draft, a topic
 *   alone included, so no consent counts then.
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
    case 'itemOnBill':
      return 'itemOnBill';
    case 'unknownItem':
      return 'unknownItem';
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

/** The view's line a draft is bound to: its line, at the draft's version, on the bill. */
function boundLine(
  view: BasketFacts,
  draft: { readonly lineId: LineId; readonly lineVersion: Version },
): LineFacts | null {
  return (
    view.lines.find(
      (line) =>
        line.lineId === draft.lineId && line.version === draft.lineVersion && line.quantity > 0,
    ) ?? null
  );
}

const isOfItem = (item: ItemKey, { sku, variant }: ItemKey): boolean =>
  item.sku === sku && item.variant === variant;

/** The line an item has on the bill by the view, or null when it has none. */
function lineOfItem(view: BasketFacts, item: ItemKey): LineFacts | null {
  return view.lines.find((line) => line.quantity > 0 && isOfItem(line.item, item)) ?? null;
}

/** What the view says the store has of an item, or null when it has none of it. */
function storeItemIn(store: readonly StoreItemFacts[], item: ItemKey): StoreItemFacts | null {
  return store.find((facts) => isOfItem(facts.item, item)) ?? null;
}

/*
 * The facts of a draft the book has taken, from the view it was made from. Null when the view does
 * not show what the draft is bound to, and for a draft of another kind than was asked for.
 */

function lineDraftFacts(view: BasketFacts, draft: Draft): LineDraftFacts | null {
  if (!isLineChange(draft)) return null;
  const line = boundLine(view, draft);
  return line === null ? null : Object.freeze({ draft, line, targetVersion: draft.lineVersion });
}

function lineTopicDraftFacts(view: BasketFacts, draft: Draft): LineTopicDraftFacts | null {
  if (!isLineTopic(draft)) return null;
  const line = boundLine(view, draft);
  return line === null ? null : Object.freeze({ draft, line, targetVersion: draft.lineVersion });
}

function additionFacts(
  view: BasketFacts,
  draft: Draft,
  targetVersion: Version | null,
): AddItemDraftFacts | null {
  if (!isAddition(draft) || view.store === null || targetVersion === null) return null;
  const storeItem = storeItemIn(view.store, draft);
  if (storeItem === null || lineOfItem(view, draft) !== null) return null;
  return Object.freeze({ draft, storeItem, targetVersion });
}

/**
 * The number a consent for an addition of this item must name, by the register's lines: one more than
 * the number of lines the bill has ever had of the item, so `NO_LINE_TARGET_VERSION` for an item that
 * was never on it. Null while the item is on the bill: there is nothing to add then. A line that came
 * and went since a draft was made leaves another number than the draft's.
 */
function additionTarget(
  lines: readonly (ItemKey & { readonly quantity: number })[],
  item: ItemKey,
): Version | null {
  const ever = lines.filter((line) => isOfItem(line, item));
  if (ever.some((line) => line.quantity > 0)) return null;
  const target = VersionSchema.safeParse(NO_LINE_TARGET_VERSION + ever.length);
  return target.success ? target.data : null;
}

function plainTopicFacts(draft: Draft): PlainTopicDraftFacts | null {
  if (!isPlainTopic(draft)) return null;
  return Object.freeze({ draft, targetVersion: NO_LINE_TARGET_VERSION });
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

  /**
   * True when the call's view and the register agree about an item: both show the same line of it on
   * the bill at the same version, or neither shows one. A register that cannot be read agrees with
   * nothing.
   */
  const agreesOnItem = (scope: BasketScope, view: BasketFacts, item: ItemKey): boolean => {
    try {
      const snapshot = source.snapshot(scope);
      if (snapshot === null) return false;
      const held = activeLineFor(snapshot.basket, item.sku, item.variant);
      const shown = lineOfItem(view, item);
      if (held === null || shown === null) return held === null && shown === null;
      return held.lineId === shown.lineId && held.version === shown.version;
    } catch {
      return false;
    }
  };

  /** What a draft is made from: the basket the call has now, and the view of it. */
  interface Ground {
    readonly scope: BasketScope;
    readonly view: BasketFacts;
  }

  const groundNow = (): Result<Ground, DraftRefusal> => {
    const scope = scopeNow();
    if (scope === null) return err('notLinked');
    const view = viewNow();
    if (view === null) return err('unavailable');
    if (!view.available) return err(view.reason === 'notLinked' ? 'notLinked' : 'unavailable');
    return ok({ scope, view });
  };

  /**
   * Asks the book for a draft and holds it with its facts. `facts` is given the draft the book took,
   * and gives null when the view does not show what it is bound to.
   */
  const made = <F extends DraftFacts>(
    scope: BasketScope,
    ask: () => Result<Draft, RequestServiceRefusal>,
    facts: (draft: Draft) => F | null,
  ): Result<F, DraftRefusal> => {
    let drafted: Result<Draft, RequestServiceRefusal>;
    try {
      drafted = ask();
    } catch {
      return err('unavailable');
    }
    if (!drafted.ok) return err(refusalOf(drafted.error));

    // The book now holds the new draft in place of any earlier one.
    const draft = drafted.value;
    forget();
    const given = facts(draft);
    if (given === null) {
      // The defence after the check before the book: the register changed in between. No draft is
      // current.
      discardLater(scope, draft.draftId, 'cancelled');
      return err('unavailable');
    }
    hold(given, scope);
    return ok(given);
  };

  // In each of these the view and the register are compared before the book is asked, since the book
  // replaces the earlier draft once it takes one.

  const create = (lineId: LineId, proposal: Proposal): Result<LineDraftFacts, DraftRefusal> => {
    const ground = groundNow();
    if (!ground.ok) return ground;
    const { scope, view } = ground.value;
    if (!agrees(scope, view, lineId)) return err('unavailable');
    return made(
      scope,
      () => requests.draft(scope, lineId, proposalFor(proposal)),
      (draft) => lineDraftFacts(view, draft),
    );
  };

  const createAddition = (
    { sku, variant }: ItemKey,
    quantity: Quantity,
  ): Result<AddItemDraftFacts, DraftRefusal> => {
    const ground = groundNow();
    if (!ground.ok) return ground;
    const { scope, view } = ground.value;
    if (view.store === null) return err('unavailable');
    if (!agreesOnItem(scope, view, { sku, variant })) return err('unavailable');
    // The number is read once the book has taken the draft, from the register the book read.
    const targetOf = (): Version | null => {
      try {
        const snapshot = source.snapshot(scope);
        return snapshot === null ? null : additionTarget(snapshot.basket.lines, { sku, variant });
      } catch {
        return null;
      }
    };
    return made(
      scope,
      () => requests.draftItem(scope, { kind: 'addItem', sku, variant, quantity }),
      (draft) => additionFacts(view, draft, targetOf()),
    );
  };

  const createTopic = (
    raised: TopicToRaise,
  ): Result<LineTopicDraftFacts | PlainTopicDraftFacts, DraftRefusal> => {
    const ground = groundNow();
    if (!ground.ok) return ground;
    const { scope, view } = ground.value;
    if (raised.lineId === null) {
      const { topic } = raised;
      return made(
        scope,
        () => requests.draftTopic(scope, { kind: 'topic', topic }),
        plainTopicFacts,
      );
    }
    const { topic, lineId } = raised;
    if (!agrees(scope, view, lineId)) return err('unavailable');
    return made(
      scope,
      () => requests.draft(scope, lineId, { kind: 'topic', topic }),
      (draft) => lineTopicDraftFacts(view, draft),
    );
  };

  /** Gives the answer of a way to make a draft; one that throws made none. */
  const guarded = <F>(make: () => Result<F, DraftRefusal>): Result<F, DraftRefusal> => {
    try {
      return make();
    } catch {
      return err('unavailable');
    }
  };

  /**
   * The number a consent for the held draft must name now; null when there is none. The register is
   * read first, whatever the draft is about: while it cannot be read, no draft has a target.
   */
  const targetNow = ({ facts: { draft }, scope }: Held): Version | null => {
    const snapshot = source.snapshot(scope);
    if (snapshot === null) return null;
    if (isPlainTopic(draft)) return NO_LINE_TARGET_VERSION;
    if (isLineBound(draft)) return versionOnBill(snapshot.basket.lines, draft.lineId);
    return additionTarget(snapshot.basket.lines, draft);
  };

  return Object.freeze({
    create: (lineId: LineId, proposal: Proposal) => guarded(() => create(lineId, proposal)),

    createAddition: (item: ItemKey, quantity: Quantity) =>
      guarded(() => createAddition(item, quantity)),

    createTopic: (topic: TopicToRaise) => guarded(() => createTopic(topic)),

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
        return targetNow(was);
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
