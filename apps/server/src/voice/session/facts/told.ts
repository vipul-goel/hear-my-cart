import type {
  BasketFacts,
  LineChangeFacts,
  LineFacts,
  Question,
  SpokenItem,
} from '../../../services/facade.js';
import { offerOn } from '../../templates/query/offers.js';
import { lineIn, lineOnBill, statedFrom } from './stated.js';

/*
 * What the lines of a call have told of the bill, and which of it the bill no longer backs. Pure:
 * the record (`record.ts`) keeps the statements and decides when to look.
 *
 * A line states questions (`stated.ts`). What its words tell is smaller than a question: the answer
 * to `linePrice` tells a price, a quantity and a discount, and the answer to `repeats` one quantity
 * for each item it names. So a statement is kept as the facts it told, each with a key of its own,
 * and a fact counts only in the last statement that told it. That is how a fact is never said twice:
 * once an outcome or an alert has told the new quantity, nothing is left to correct about the
 * quantity an earlier answer told, whichever question that answer was to.
 *
 * Another answer does not always mean that what was said is false:
 * - `total`: any other amount, and an item on a bill that was said to have none;
 * - `quantity`: another quantity of the item, none once it is off the bill. An item taken off and
 *   scanned again in the same quantity is told in other words, and what was said is still true;
 * - `size`: never. It is the catalog's;
 * - `unitPrice`: another price of the item while it is on the bill. An item that left the bill still
 *   costs what was said;
 * - `linePrice`: another price, quantity or discount of the item's line, and the item leaving the
 *   bill, which takes away the quantity it was the price of;
 * - `discount` of a line: another discount, and the item leaving the bill with the discount said.
 *   That no discount is listed for an item that left is still true, and so is that the store has an
 *   offer for it that was not on the bill;
 * - `repeats` and `discount` with no line: what was said of an item that was named, by the rules
 *   above; and when none was named, an item that now has what none had, and any item once the bill
 *   was said to have none. One more item beside those named makes the answer shorter than the bill,
 *   not false, and it is a routine change, told by the alerts the caller turned on
 *   (docs/FEATURES.md, F03);
 * - `changes`: that nothing has changed, once something has. A change that was told did happen,
 *   whatever came after it.
 *
 * A correction may have to wait for the caller's answer to a question (`record.ts`). What it is to put
 * right is decided only as it is worded, by the bill as it is then and by what was told meanwhile. So
 * a statement that it is owed for is `held` until then: it is kept though its line is over, also while
 * the bill is back to what was said, and so is that later lines told one of its facts.
 */

/** One fact that words have told. */
interface ToldFact {
  /** What it is about. Two facts with one key are about the same thing. */
  readonly key: string;
  /**
   * True while the bill still backs it. `toldSince` says whether a later line told the fact with a
   * key; only a fact that names no item, or that an item's leaving the bill ends, asks.
   */
  readonly holds: (view: BasketFacts, toldSince: (key: string) => boolean) => boolean;
}

/** The line that gave an answer. */
export interface AnsweringLine {
  /** Its place among the lines that were told, counted up. */
  readonly nth: number;
  /** The call's clock when it has been said, as far as can be estimated. */
  readonly until: number;
}

/** The answer to one question, as a line gave it. */
export interface Statement extends AnsweringLine {
  readonly question: Question;
  /** The revision of the bill the words came from. */
  readonly revision: number;
  readonly facts: readonly ToldFact[];
  /**
   * False when the words rest on the facts and do not say them (`Question.unnamed`). They are looked
   * at like any others, and do not count as told: what an earlier line said is still to be corrected.
   */
  readonly said: boolean;
  /** True when the bill was found to say otherwise while the line may still have been playing. */
  readonly owed: boolean;
  /**
   * True while the correction that was owed for it waits for a confirmation to be over, until a later
   * line has told every fact of it.
   */
  readonly held: boolean;
}

type ItemField = 'quantity' | 'discount' | 'unitPrice' | 'linePrice';

/** By item, not by line: an item scanned again has another line, and the same facts. */
const keyOf = (field: ItemField, { sku, variant }: SpokenItem): string =>
  `${field}:${sku}:${variant}`;

const isItem =
  ({ sku, variant }: SpokenItem) =>
  ({ item, quantity }: LineFacts): boolean =>
    quantity > 0 && item.sku === sku && item.variant === variant;

/** The item's line on the bill; undefined when it is off the bill. */
const lineOf = (view: BasketFacts, item: SpokenItem): LineFacts | undefined =>
  view.lines.find(isItem(item));

/** That the register shows this many of the item; none when it is off the bill. */
const quantityFact = (item: SpokenItem, quantity: number): ToldFact => ({
  key: keyOf('quantity', item),
  holds: (view) => (lineOf(view, item)?.quantity ?? 0) === quantity,
});

/** The discount on the item's line. Once told that the item is off the bill, none is left to tell. */
const discountFact = (item: SpokenItem, discountPaise: number): ToldFact => ({
  key: keyOf('discount', item),
  holds: (view, toldSince) => {
    const line = lineOf(view, item);
    if (line !== undefined) return line.discountPaise === discountPaise;
    return discountPaise === 0 || toldSince(keyOf('quantity', item));
  },
});

/** A price of the item's line, which its leaving the bill does not make false. */
const priceFact = (
  field: 'unitPrice' | 'linePrice',
  item: SpokenItem,
  priceOf: (line: LineFacts) => number,
  price: number,
): ToldFact => ({
  key: keyOf(field, item),
  holds: (view) => {
    const line = lineOf(view, item);
    return line === undefined || priceOf(line) === price;
  },
});

const totalFact = ({ totalPaise, lines }: BasketFacts): ToldFact => ({
  key: 'total',
  // The words for an empty bill also say that it is empty.
  holds: (view) =>
    view.totalPaise === totalPaise && (view.lines.length === 0) === (lines.length === 0),
});

/** Of `repeats`: how many of each item with two or more, or that there is none. */
function repeatFacts({ lines }: BasketFacts): readonly ToldFact[] {
  const repeated = lines.filter(({ quantity }) => quantity > 1);
  if (repeated.length > 0) {
    return repeated.map(({ item, quantity }) => quantityFact(item, quantity));
  }
  // "Every item on the bill has a quantity of one.", or "No items are on the bill."
  const most = lines.length === 0 ? 0 : 1;
  return [
    {
      key: 'repeats',
      holds: (view, toldSince) =>
        view.lines.every(
          ({ item, quantity }) => quantity <= most || toldSince(keyOf('quantity', item)),
        ),
    },
  ];
}

/**
 * Of `discount` with no line: each discount on the bill and each item said to have an offer that is
 * not on it yet, or that no discount is listed, or that no item is on the bill.
 */
function discountFacts(view: BasketFacts): readonly ToldFact[] {
  const named = view.lines.filter(
    (line) => line.discountPaise !== 0 || ['waiting', 'blocked'].includes(offerOn(view, line).kind),
  );
  if (named.length > 0) {
    return named.map(({ item, discountPaise }) => discountFact(item, discountPaise));
  }
  const empty = view.lines.length === 0;
  return [
    {
      key: 'discounts',
      holds: (now, toldSince) =>
        now.lines.every(({ item, discountPaise }) =>
          empty
            ? toldSince(keyOf('quantity', item)) || toldSince(keyOf('discount', item))
            : discountPaise === 0 || toldSince(keyOf('discount', item)),
        ),
    },
  ];
}

/** The key of what a register write changed, told by a line that says how it stands now. */
const changedKey = ({ before, after }: LineChangeFacts): string | null => {
  if ((before?.quantity ?? 0) !== after.quantity) return keyOf('quantity', after.item);
  if ((before?.discountPaise ?? 0) !== after.discountPaise) return keyOf('discount', after.item);
  return null;
};

/** Of `changes`: that nothing has changed. Changes that were told have happened, and stay true. */
function changeFacts({ changes }: BasketFacts): readonly ToldFact[] {
  if (changes.length > 0) return [];
  return [
    {
      key: 'changes',
      holds: (view, toldSince) =>
        view.changes.every((change) => {
          const key = changedKey(change);
          return key !== null && toldSince(key);
        }),
    },
  ];
}

/** Of a question about one line: what its answer tells of the item, from its line on the bill. */
function itemFacts(view: BasketFacts, { field, lineId }: Question): readonly ToldFact[] {
  const asked = lineId === undefined ? undefined : lineIn(view, lineId);
  if (asked === undefined) return [];
  const { item } = asked;
  const line = lineOnBill(view, asked);
  if (field === 'quantity') return [quantityFact(item, line?.quantity ?? 0)];
  if (line === undefined) return [];
  const { quantity, unitPricePaise, discountPaise, linePricePaise } = line;
  switch (field) {
    case 'unitPrice':
      return [priceFact(field, item, (now) => now.unitPricePaise, unitPricePaise)];
    case 'discount':
      return [discountFact(item, discountPaise)];
    case 'linePrice':
      return [
        priceFact(field, item, (now) => now.linePricePaise, linePricePaise),
        quantityFact(item, quantity),
        discountFact(item, discountPaise),
      ];
    default:
      return [];
  }
}

/** What the answer to this question tells, from the view it was given from. */
function factsTold(view: BasketFacts, question: Question): readonly ToldFact[] {
  switch (question.field) {
    case 'total':
      return [totalFact(view)];
    case 'repeats':
      return repeatFacts(view);
    case 'changes':
      return changeFacts(view);
    case 'discount':
      return question.lineId === undefined ? discountFacts(view) : itemFacts(view, question);
    default:
      return itemFacts(view, question);
  }
}

/**
 * The statements with this one after them. It takes the place of an earlier answer to the same
 * question. One whose words only rest on it corrects nothing that was said before: it leaves an
 * earlier one that said it, and one that rested on it as the bill was then ("the highest price", and
 * after a change "the lowest"). A statement that tells nothing which could turn false is not kept.
 */
export function withStatement(
  statements: readonly Statement[],
  view: BasketFacts,
  { unnamed, ...question }: Question,
  line: AnsweringLine,
): readonly Statement[] {
  const said = unnamed !== true;
  const others = statements.filter(
    (other) =>
      other.question.field !== question.field ||
      other.question.lineId !== question.lineId ||
      (!said && (other.said || other.revision < view.revision)),
  );
  const facts = factsTold(view, question);
  if (facts.length === 0) return others;
  const { revision } = view;
  return [...others, { question, revision, facts, said, ...line, owed: false, held: false }];
}

/** The statement with nothing that could be owed for it: whatever becomes of the bill, it was told. */
const settled = (statement: Statement): Statement => ({
  ...statement,
  facts: statement.facts.map(({ key }) => ({ key, holds: () => true })),
});

/**
 * The statements after a line whose own facts need no correction: those that told the same, which it
 * has told anew. The line counts as told for as long as an earlier statement is kept, so that what
 * both told is not corrected in the earlier one. With none to settle it leaves nothing.
 */
export function withTold(
  statements: readonly Statement[],
  view: BasketFacts,
  question: Question,
  nth: number,
): readonly Statement[] {
  const until = statements.reduce(
    (last, one) => Math.max(last, one.until),
    Number.NEGATIVE_INFINITY,
  );
  const after = withStatement(statements, view, question, { nth, until });
  if (after.every((one) => one.nth === nth)) return [];
  return after.map((one) => (one.nth === nth ? settled(one) : one));
}

/**
 * The statements that `watched` names, and those that are owed a correction or held for one. A line
 * that came after a held statement may have told a fact of it, so it goes on counting as told, and
 * nothing is owed for it any more.
 */
function kept(
  statements: readonly Statement[],
  watched: (statement: Statement) => boolean,
): readonly Statement[] {
  let afterHeld = false;
  return statements.flatMap((statement) => {
    const { owed, held } = statement;
    if (owed || held || watched(statement)) {
      afterHeld ||= held;
      return [statement];
    }
    return afterHeld ? [settled(statement)] : [];
  });
}

/** The statements that still count now: of a line that is over, only what is left to put right. */
export const stillWatched = (statements: readonly Statement[], now: number): readonly Statement[] =>
  kept(statements, ({ until }) => until >= now);

/**
 * The statements once this line, and every line before it, has been heard to its end: only those that
 * are owed a correction by then are left of them, and these for as long as they are owed it.
 */
export const heardUpTo = (statements: readonly Statement[], upTo: number): readonly Statement[] =>
  kept(statements, ({ nth }) => nth > upTo).map((statement) =>
    statement.nth > upTo ? statement : { ...statement, until: Number.NEGATIVE_INFINITY },
  );

/** The keys that a line after the statement at this place has told. */
function toldAfter(statements: readonly Statement[], at: number): (key: string) => boolean {
  const since = statements
    .slice(at + 1)
    .flatMap(({ facts, said }) => (said ? facts.map(({ key }) => key) : []));
  return (key) => since.includes(key);
}

/** The keys of the facts told by the statement at this place, and by none after it, that are false. */
function falseKeys(statements: readonly Statement[], at: number, view: BasketFacts): string[] {
  const statement = statements[at];
  // At the revision the words came from, the bill is the one they were worded from.
  if (statement === undefined || statement.revision >= view.revision) return [];
  const toldSince = toldAfter(statements, at);
  return statement.facts
    .filter(({ key, holds }) => !toldSince(key) && !holds(view, toldSince))
    .map(({ key }) => key);
}

/**
 * The statements, each owed a correction or not by this view: something it told is false, no later
 * line has told that, and the answer to its question states something now. An answer that states
 * nothing, as while the store's prices are incomplete, shows nothing about the earlier one. One whose
 * every fact a later line has told is held no more: nothing can be owed for it again.
 */
export function judged(statements: readonly Statement[], view: BasketFacts): readonly Statement[] {
  return statements.map((statement, at) => {
    const toldSince = toldAfter(statements, at);
    return {
      ...statement,
      owed:
        falseKeys(statements, at, view).length > 0 &&
        statedFrom(view, statement.question).length > 0,
      held: statement.held && statement.facts.some(({ key }) => !toldSince(key)),
    };
  });
}

/** Whether a correction is to be worded for one of these: it is owed now, or may be by then. */
export const correctionDue = (statements: readonly Statement[]): boolean =>
  statements.some(({ owed, held }) => owed || held);

/** The statements once the correction that is owed for some of them waits for a confirmation. */
export const withHeld = (statements: readonly Statement[]): readonly Statement[] =>
  statements.map((statement) => (statement.owed ? { ...statement, held: true } : statement));

/** What the correction that is worded now puts right, and the statements that are left after it. */
export function settledBy(statements: readonly Statement[]): {
  readonly corrected: readonly Statement[];
  readonly left: readonly Statement[];
} {
  return {
    corrected: statements.filter(({ owed }) => owed),
    left: statements
      .filter(({ owed }) => !owed)
      .map((statement) => (statement.held ? { ...statement, held: false } : statement)),
  };
}

/**
 * The statements when the line at the place `nth` was worded as a correction and nobody heard it: it
 * has told nothing, and what it was to put right (`corrected`) is held for it again.
 */
export function unsaid(
  statements: readonly Statement[],
  corrected: readonly Statement[],
  nth: number,
): readonly Statement[] {
  const others = statements.filter((statement) => statement.nth !== nth);
  return withHeld([...corrected, ...others].toSorted((one, other) => one.nth - other.nth));
}

/**
 * The questions whose answers from this view correct every statement that is owed it, in the order
 * they were said, with the total last, where every other line that gives one has it. A question
 * whose false facts the answer to another gives as well is left out: the line price of an item tells
 * its quantity too.
 */
export function questionsOwed(
  statements: readonly Statement[],
  view: BasketFacts,
): readonly Question[] {
  let owed = statements.flatMap(({ question, owed: isOwed }, at) =>
    isOwed ? [{ question, wrong: falseKeys(statements, at, view) }] : [],
  );
  for (const one of owed) {
    const rest = owed.filter((other) => other !== one);
    const told = rest.map(({ question }) =>
      statedFrom(view, question)
        .flatMap((stated) => factsTold(view, stated))
        .map(({ key }) => key),
    );
    if (told.some((keys) => one.wrong.every((key) => keys.includes(key)))) owed = rest;
  }
  const questions = owed.map(({ question }) => question);
  const isTotal = ({ field }: Question): boolean => field === 'total';
  return [...questions.filter((question) => !isTotal(question)), ...questions.filter(isTotal)];
}
