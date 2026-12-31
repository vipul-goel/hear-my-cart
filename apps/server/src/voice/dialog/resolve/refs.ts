import { MAX_TURN_LENGTH, MAX_UTTERANCE_LENGTH, redactForModel } from '../../../ai/index.js';
import type { Bill, ItemId } from './items.js';
import { affirms, ordinalChoice, type Mentions, type Said } from './words.js';

/*
 * What one call remembers between utterances, and how an utterance's words and that memory say
 * which item it means. It holds catalog keys (sku and variant), never a line ID, a label or a
 * reference of the model, and every item it gives back is checked against the view as it is when
 * the utterance is resolved. A reset forgets all of it, and a resolution that was started before
 * the reset, or before a newer one, can no longer change it.
 */

/**
 * The items the latest reference to an item meant, and the caller's words that made it. A new
 * reference replaces it whole: "How many coffees?" then "How much is the rice?" leave the rice.
 */
export interface Recent {
  /**
   * One item: what "it" stands for. Several, named together in one utterance ("How much are the
   * coffee and the rice?"): "it" is ambiguous, and the call asks which.
   */
  readonly items: readonly ItemId[];
  /**
   * The caller's words that made the reference, redacted for the model and cut to the length of
   * an earlier turn. Kept only in memory, never logged, and sent to the model again only when the
   * cut took nothing from them (see `ReferenceMemory.wasShortened`), and then only beside a later
   * utterance whose digits they cannot complete.
   */
  readonly text: string;
}

/** A question the call asked about one task, that the caller has not answered yet. */
export interface Pending {
  readonly kind: 'whichItem' | 'howManyRemain';
  /** The items the question offered, in the order it said them; none for "Which item ...?". */
  readonly items: readonly ItemId[];
  /** The caller's words that began the task, redacted, cut and sent again like `Recent.text`. */
  readonly taskText: string;
  /** The question as the call said it. */
  readonly questionText: string;
  /**
   * The question belongs to no change, or the words that began the task cannot make one: a question
   * ("How much is it?"), words that ask for nothing ("the coffee"), or words that are not all kept
   * (see `partly`). An answer that asks for nothing by itself then never becomes a change.
   */
  readonly asking: boolean;
  /**
   * Set when `taskText` does not hold all the caller said: the length limit cut the words before
   * they were read, something was taken out of them, or they were cut shorter for a later turn. Such
   * words never complete a request, and the caller is told that not all was heard.
   */
  readonly partly?: true;
  /** The clarifications this task has had in a row: 1 after the first question. */
  readonly clarifications: number;
}

/** Everything the call remembers about what the caller referred to. */
export interface Memory {
  readonly recent: Recent | null;
  readonly pending: Pending | null;
}

export const EMPTY_MEMORY: Memory = Object.freeze({ recent: null, pending: null });

/** The resolution of one utterance, while it runs. */
export interface Ticket {
  readonly epoch: number;
  readonly serial: number;
}

export interface ReferenceMemory {
  /** What the call remembers now. */
  current(): Memory;
  /**
   * True when what the call remembers keeps `text` as the caller's words, and the cut to the
   * length of an earlier turn shortened them when they were kept. Such words never go to the model
   * again: the cut can fall inside a number said in parts, and leave too few of its digits for the
   * redaction to see. Words are told apart by their text alone, so the same words kept whole also
   * count as shortened while the shortened ones are remembered.
   */
  wasShortened(text: string): boolean;
  /** Starts the resolution of one utterance. Any earlier resolution still running stops counting. */
  begin(): Ticket;
  /** True while the ticket is the latest one and no reset has happened since it began. */
  isCurrent(ticket: Ticket): boolean;
  /**
   * Replaces what the call remembers, as the ticket's utterance left it. `shortened` is that
   * utterance's words as kept, given when the cut shortened them. Words remembered as shortened
   * stay so while `next` keeps them. Returns false and changes nothing when the ticket is no longer
   * current.
   */
  commit(ticket: Ticket, next: Memory, shortened?: string): boolean;
  /**
   * Forgets every reference, pending question and clarification count. A resolution still running
   * can no longer change the memory, and is abandoned.
   */
  reset(): void;
}

export function createReferenceMemory(): ReferenceMemory {
  let memory = EMPTY_MEMORY;
  // The caller's words that `memory` keeps and that the cut shortened, by their text. Each commit
  // drops the words the memory no longer keeps.
  let shortenedWords: ReadonlySet<string> = new Set();
  let epoch = 0;
  let serial = 0;
  const isCurrent = (ticket: Ticket): boolean => ticket.epoch === epoch && ticket.serial === serial;
  return {
    current: () => memory,
    wasShortened: (text) => shortenedWords.has(text),
    begin() {
      serial += 1;
      return Object.freeze({ epoch, serial });
    },
    isCurrent,
    commit(ticket, next, shortened) {
      if (!isCurrent(ticket)) return false;
      const words = [next.recent?.text, next.pending?.taskText];
      shortenedWords = new Set(
        words.filter(
          (text): text is string =>
            text !== undefined && (text === shortened || shortenedWords.has(text)),
        ),
      );
      memory = next;
      return true;
    },
    reset() {
      epoch += 1;
      serial = 0;
      memory = EMPTY_MEMORY;
      shortenedWords = new Set();
    },
  };
}

/** The caller's words as they may be kept for a later turn: redacted, and cut to a turn's length. */
export function turnText(utterance: string): string {
  return redactForModel(utterance, MAX_TURN_LENGTH);
}

/**
 * True when an earlier turn of the caller may go to the model beside the utterance: the two,
 * redacted as one text, lose nothing more than each loses alone. So a number said in two parts,
 * such as a code split over two utterances, never reaches the model whole in one request.
 */
export function mayAccompany(earlier: string, utterance: string): boolean {
  const before = redactForModel(earlier, MAX_TURN_LENGTH);
  const now = redactForModel(utterance, MAX_UTTERANCE_LENGTH);
  if (before.length === 0 || now.length === 0) return false;
  const joined = `${before} ${now}`;
  return redactForModel(joined, joined.length) === joined;
}

/**
 * True when the words start a new task while a question is pending: they name items on the bill,
 * and none of them is among the items the question offered ("What about the tea?" while the call
 * asks which coffee). The pending question and the earlier assumption are then dropped.
 */
export function startsNewTask(memory: Memory, mentions: Mentions): boolean {
  const pending = memory.pending;
  if (pending === null || pending.items.length === 0) return false;
  return mentions.onBill.length > 0 && mentions.onBill.every((id) => !pending.items.includes(id));
}

/**
 * The memory after an utterance that referred to `items` (possibly none), leaving `pending` as
 * the question still open. The items replace the latest reference: a new item reference cancels
 * the previous assumption. An utterance that referred to no item keeps `recentIfNone`.
 */
export function remember(
  items: readonly ItemId[],
  text: string,
  pending: Pending | null,
  recentIfNone: Recent | null,
): Memory {
  return { recent: items.length > 0 ? { items, text } : recentIfNone, pending };
}

/** What the utterance refers to, by its words and the call's memory. */
export type Reference =
  /** Exactly one item on the bill: an intent about an item must name this one. */
  | { readonly kind: 'item'; readonly id: ItemId }
  /** Not clear: the call asks which item, offering these items on the bill (possibly none). */
  | { readonly kind: 'ask'; readonly items: readonly ItemId[] }
  /** Only items that are not on the bill now: the caller is told so. */
  | { readonly kind: 'notOnBill'; readonly ids: readonly ItemId[] };

const ask = (items: readonly ItemId[]): Reference => ({ kind: 'ask', items });
const onBillOrNot = (bill: Bill, id: ItemId): Reference =>
  bill.lines.has(id) ? { kind: 'item', id } : { kind: 'notOnBill', ids: [id] };

/** The items in the order the bill knows them: those on the bill first, in register order. */
function inBillOrder(bill: Bill, ids: readonly ItemId[]): ItemId[] {
  return [...bill.items.keys()].filter((id) => ids.includes(id));
}

/**
 * The item an answer chooses among those the pending question offered, with no item in its words:
 * - after "How many should remain?", the item the question was about;
 * - after "Do you mean <item>?", that item when the answer says yes ("yes", "that's right");
 * - after a question offering several, the one a choosing ordinal picks ("the second one").
 * Anything else chooses nothing: "no", "hold on a second" or "the coffee" while two are offered.
 */
function chosenBy(said: Said, pending: Pending): ItemId | undefined {
  const [only] = pending.items;
  if (pending.kind === 'howManyRemain') return only;
  if (pending.items.length === 1) return affirms(said) ? only : undefined;
  const chosen = ordinalChoice(said, pending.items.length);
  return chosen === undefined ? undefined : pending.items[chosen];
}

/**
 * Which item the utterance means, in this order:
 *
 *   1. the items its own words name: one on the bill is the item, several are asked about, and
 *      only items off the bill are not on the bill;
 *   2. with no item in its words, the pending question: the item its answer chooses (see
 *      `chosenBy`); otherwise it is asked again;
 *   3. otherwise the latest reference: one item is the item ("remove it" after a question about
 *      the coffee, even when an earlier utterance named another), and several named together in
 *      one utterance are ambiguous and asked about ("How much are the coffee and the rice?",
 *      "Change it to one.");
 *   4. otherwise nothing: the call asks which item.
 *
 * Only items on the bill now are ever offered or chosen. The memory passed in is the one for this
 * utterance: without the pending question when the utterance starts a new task.
 */
export function referenceFor(
  said: Said,
  mentions: Mentions,
  memory: Memory,
  bill: Bill,
): Reference {
  if (mentions.onBill.length === 1 && mentions.onBill[0] !== undefined) {
    return { kind: 'item', id: mentions.onBill[0] };
  }
  if (mentions.onBill.length > 1) return ask(mentions.onBill);
  if (mentions.offBill.length > 0) return { kind: 'notOnBill', ids: mentions.offBill };

  const pending = memory.pending;
  if (pending !== null) {
    const choice = chosenBy(said, pending);
    if (choice !== undefined) return onBillOrNot(bill, choice);
    const offered = pending.items.filter((id) => bill.lines.has(id));
    if (pending.items.length > 0 && offered.length === 0) {
      return { kind: 'notOnBill', ids: pending.items };
    }
    return ask(offered);
  }

  const recent = memory.recent;
  if (recent !== null) {
    const [only] = recent.items;
    if (recent.items.length === 1 && only !== undefined) return onBillOrNot(bill, only);
    if (recent.items.length > 1) {
      return ask(inBillOrder(bill, recent.items).filter((id) => bill.lines.has(id)));
    }
  }
  return ask([]);
}

/** The items a reference offers or names, for a question back to the caller. */
export function itemsOf(reference: Reference): readonly ItemId[] {
  switch (reference.kind) {
    case 'item':
      return [reference.id];
    case 'ask':
      return reference.items;
    case 'notOnBill':
      return reference.ids;
  }
}
