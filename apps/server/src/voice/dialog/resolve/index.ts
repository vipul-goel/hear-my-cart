import {
  INTENT_FAILURES,
  MIN_QUANTITY,
  type Intent,
  type IntentFailure,
  type IntentRef,
} from '@hear-my-cart/contracts';

import {
  MAX_UTTERANCE_LENGTH,
  buildIntentContext,
  redactForModel,
  type IntentCandidateInput,
  type IntentContext,
  type IntentTurnInput,
} from '../../../ai/index.js';
import type {
  BasketFacts,
  BasketView,
  LineFacts,
  Question,
  SpokenItem,
} from '../../../services/facade.js';
import type {
  ClarifyQuestion,
  CreateResolver,
  DialogDeps,
  Resolution,
  ResolveInput,
} from '../types.js';
import { readRequest, wordsAskFor, type Hearing } from './forms.js';
import { billOf, spokenItems, type Bill, type ItemId } from './items.js';
import { checkDraftWords, wantsCount } from './relative.js';
import {
  clarifyOrRecover,
  recoverFrom,
  UNUSABLE_REPLY,
  type Asker,
  type Outcome,
} from './recovery.js';
import {
  EMPTY_MEMORY,
  createReferenceMemory,
  itemsOf,
  mayAccompany,
  referenceFor,
  remember,
  startsNewTask,
  turnText,
  type Memory,
  type Ticket,
} from './refs.js';
import { clarifyText } from './spoken.js';
import { checkLine, checkShape } from './validate.js';
import {
  asksToKeep,
  countsIn,
  declines,
  everyCountIn,
  hasIndefiniteAmount,
  hasTaskWords,
  isQuestionOnly,
  itemWords,
  mayBeRelative,
  mentionsIn,
  negatesEveryAction,
  nounsOf,
  readWords,
  saysNone,
  speaksOfPrice,
  takesNothingAway,
  tasksIn,
  tellsOfChange,
  type ItemWords,
  type Mentions,
  type Said,
} from './words.js';

export {
  HOW_MANY_REMAIN,
  clarifyText,
  recoveryText,
  refusalText,
  resolutionText,
  statedByRefusal,
  type FailureForm,
} from './spoken.js';
export { CLARIFICATION_LIMIT } from './recovery.js';

/*
 * The resolver of one call. For each final utterance it reads the view of the bill, asks the
 * intent provider for one proposal, and checks that proposal against the view as it is when the
 * reply comes back. The model only interprets: every item, count and fact the resolution carries
 * comes from the view and the application's checks, and an unclear target ends in a question,
 * never an action. A change is given only when the caller's own words take one of the closed
 * request or answer forms of `forms.ts` and the proposal is exactly what that form asks for; any
 * other words give no change, whatever the proposal. It never drafts, sends or changes anything; it
 * only says what the utterance leads to. Nothing the caller or the model said is logged or spoken.
 */

/** The message of the one log line per utterance: the resolution's kind and reason, nothing else. */
export const RESOLUTION_LOG_MESSAGE = 'utterance resolved';

const ABANDONED: Resolution = Object.freeze({ kind: 'abandoned' });
const UNAVAILABLE: Resolution = Object.freeze({
  kind: 'refuse',
  reason: 'unavailable',
  item: null,
});
const UNSUPPORTED: Resolution = Object.freeze({
  kind: 'refuse',
  reason: 'unsupported',
  item: null,
});
/** What a caller who is done gets is the conversation's to say. */
const FINISH: Resolution = Object.freeze({ kind: 'finish' });
const ONE_THING_AT_A_TIME: Resolution = Object.freeze({
  kind: 'refuse',
  reason: 'oneThingAtATime',
  item: null,
});

/** A reply as the resolver takes it: the provider's proposal, read defensively. */
type Reply =
  | { readonly ok: true; readonly intent: unknown }
  | { readonly ok: false; readonly failure: IntentFailure };

function readReply(value: unknown): Reply {
  if (typeof value !== 'object' || value === null) return { ok: false, failure: 'invalid' };
  const reply = value as {
    readonly ok?: unknown;
    readonly intent?: unknown;
    readonly failure?: unknown;
  };
  if (reply.ok === true) return { ok: true, intent: reply.intent };
  const failure = INTENT_FAILURES.find((known) => known === reply.failure);
  return { ok: false, failure: failure ?? 'invalid' };
}

/** The product label a candidate is sent under: the catalog's name and size. */
function labelOf(item: SpokenItem): string {
  return `${item.name} ${item.size}`;
}

/** The kinds that are about one item, or about items the words may name. */
function aboutItems(intent: Intent): boolean {
  switch (intent.kind) {
    case 'query':
      return (
        intent.field !== 'total' &&
        intent.field !== 'repeats' &&
        intent.field !== 'changes' &&
        intent.field !== 'status'
      );
    case 'watch':
    case 'quantityDraft':
    case 'relativeQuantityDraft':
    case 'removeDraft':
    case 'reviewDraft':
    case 'clarify':
    case 'finish':
    case 'unsupported':
      return true;
    default:
      return false;
  }
}

/** An alerts resolution with exactly the settings the intent carries. */
function alertsOf(intent: Extract<Intent, { kind: 'alerts' }>): Resolution {
  return {
    kind: 'alerts',
    ...(intent.repeats === undefined ? {} : { repeats: intent.repeats }),
    ...(intent.discounts === undefined ? {} : { discounts: intent.discounts }),
  };
}

/**
 * True when the words may make a change by themselves: they carry a task of their own, and are
 * neither a question nor a negation of every task they name.
 */
function mayChange(said: Said): boolean {
  return !isQuestionOnly(said) && hasTaskWords(said) && !negatesEveryAction(said);
}

/**
 * A length past the limit of what the model receives. Up to it nothing is cut, so the utterance
 * redacted to it and to the limit differ only when the limit cut the words.
 */
const UNCUT_LENGTH = 2 * MAX_UTTERANCE_LENGTH;

/** Everything one utterance is checked with, once the reply is back. */
interface Turn {
  readonly said: Said;
  /** False when the length limit cut what the caller said: see `Hearing.whole`. */
  readonly whole: boolean;
  readonly asker: Asker;
  readonly bill: Bill;
  readonly mentions: Mentions;
  /** The memory for this utterance: without the pending question when it starts a new task. */
  readonly memory: Memory;
  /** The memory before this utterance. */
  readonly before: Memory;
}

/** The words of every item the caller may name, those on the bill first. */
function catalogWords(bill: Bill): ItemWords[] {
  return [...bill.items.values()].map(itemWords);
}

/** The items the words name, as the bill shows them now. */
function mentionsOn(said: Said, bill: Bill): Mentions {
  return mentionsIn(said, catalogWords(bill), (id) => bill.lines.has(id));
}

/** A resolution that ends the task. The items it is about become the latest reference. */
function ending(turn: Turn, resolution: Resolution, items: readonly ItemId[] = []): Outcome {
  const about = items.length > 0 ? items : turn.mentions.onBill;
  return { resolution, memory: remember(about, turn.asker.text, null, turn.memory.recent) };
}

/**
 * The recovery prompt. The task stays as it was: a pending question it continues stays pending.
 * Items on the bill that the words name still become the latest reference.
 */
function recovering(turn: Turn, resolution: Resolution): Outcome {
  return {
    resolution,
    memory: remember(
      turn.mentions.onBill,
      turn.asker.text,
      turn.memory.pending,
      turn.memory.recent,
    ),
  };
}

/**
 * An answer that declines the call's question or drops the task ("no", "never mind", "cancel"):
 * the recovery prompt, and the task and every assumption are forgotten. The prompt offers the
 * keypad options, or while a confirmation is pending, no key: its question is read again after it.
 */
function declined(): Outcome {
  return { resolution: UNUSABLE_REPLY, memory: EMPTY_MEMORY };
}

/** Help and repeat: nothing is remembered differently. */
function unchanged(turn: Turn, resolution: Resolution): Outcome {
  return { resolution, memory: turn.before };
}

function notOnBill(turn: Turn, ids: readonly ItemId[]): Outcome {
  const [item] = ids.length === 1 ? spokenItems(turn.bill, ids) : [];
  return ending(turn, { kind: 'refuse', reason: 'notOnBill', item: item ?? null }, ids);
}

/**
 * "Which ... do you mean?". `forChange` says whether it belongs to a change, as the place that
 * asks decides from the way the reply went and from the words (see `Clarification.forChange`).
 */
function askWhich(turn: Turn, items: readonly ItemId[], forChange: boolean): Outcome {
  const question: ClarifyQuestion = { kind: 'whichItem', items: spokenItems(turn.bill, items) };
  return clarifyOrRecover(
    turn.memory,
    { kind: 'whichItem', items, question, questionText: clarifyText(question), forChange },
    turn.asker,
  );
}

/**
 * "How many should remain?". It asks for the count to keep, so it always belongs to a change, and
 * so does the question that takes its place when the item cannot be said.
 */
function askHowMany(turn: Turn, id: ItemId): Outcome {
  const [item] = spokenItems(turn.bill, [id]);
  if (item === undefined) return askWhich(turn, [], true);
  const question: ClarifyQuestion = { kind: 'howManyRemain', item };
  const questionText = clarifyText(question);
  return clarifyOrRecover(
    turn.memory,
    { kind: 'howManyRemain', items: [id], question, questionText, forChange: true },
    turn.asker,
  );
}

/**
 * The model asked for a clarification: the application chooses what to ask about. "How many
 * should remain?" belongs to a change, and so does the question that takes its place when its
 * item cannot be said (see `askHowMany`). Any other "Which ... do you mean?" does exactly when the
 * words were all read and take one of the closed request forms (see `readRequest`), such as
 * "remove coffee". Words the length limit cut never have the mark, whatever is left after the cut:
 * only the whole of what the caller said can take a form here, and no answer completes a change
 * from words that were not all read. Other words keep their question, whatever verbs they use
 * ("add up the coffees", "remove the coffee I was tracking"), while a request is open too, and no
 * answer to it completes a change (see `wordsAskFor`).
 */
function clarification(turn: Turn): Outcome {
  const reference = referenceFor(turn.said, turn.mentions, turn.memory, turn.bill);
  if (reference.kind === 'notOnBill') return notOnBill(turn, reference.ids);
  const items = itemsOf(reference);
  const [only] = items;
  const answeringAQuestion = turn.memory.pending?.asking === true && !hasTaskWords(turn.said);
  if (items.length === 1 && only !== undefined && wantsCount(turn.said) && !answeringAQuestion) {
    return askHowMany(turn, only);
  }
  return askWhich(
    turn,
    items,
    turn.whole && readRequest(turn.said, catalogWords(turn.bill)) !== null,
  );
}

/**
 * The line an intent about one item names, once the words and the memory agree on it: the item
 * the reference gives must be the one the reply names. Otherwise the outcome to give instead,
 * which may be "Which ... do you mean?": it belongs to a change when `forChange` is set, which the
 * place that calls it decides: always on the way to a change, and on the way to an answer about
 * the bill or a watch exactly when the words take a request form (see `aboutOneItem`).
 */
function targetLine(
  turn: Turn,
  target: ItemId | null,
  forChange: boolean,
): { readonly ok: true; readonly id: ItemId } | { readonly ok: false; readonly outcome: Outcome } {
  const reference = referenceFor(turn.said, turn.mentions, turn.memory, turn.bill);
  switch (reference.kind) {
    case 'notOnBill':
      return { ok: false, outcome: notOnBill(turn, reference.ids) };
    case 'ask':
      return { ok: false, outcome: askWhich(turn, reference.items, forChange) };
    case 'item':
      return reference.id === target
        ? { ok: true, id: reference.id }
        : { ok: false, outcome: recovering(turn, UNUSABLE_REPLY) };
  }
}

/**
 * A question about one item, or a watch of one. "Which ... do you mean?" on the way belongs to a
 * change exactly when the words take one of the closed request forms (see `readRequest`), whether
 * the reply is a question or a watch: unless the words cannot make a change at all (see
 * `Asker.asking`), an answer to it could then lead to the change they ask for (see `wordsAskFor`),
 * as after "remove coffee" or "can they check the coffee price?". For any other words it does not,
 * whatever verbs they use ("check how many coffees are on the bill", "put a watch on the coffee").
 */
function aboutOneItem(turn: Turn, intent: Intent, target: ItemId | null): Outcome {
  const found = targetLine(turn, target, readRequest(turn.said, catalogWords(turn.bill)) !== null);
  if (!found.ok) return found.outcome;
  const line = turn.bill.lines.get(found.id);
  const checked = checkLine(intent, line);
  if (!checked.ok) {
    const [item] = spokenItems(turn.bill, [found.id]);
    return ending(turn, { kind: 'refuse', reason: checked.refusal, item: item ?? null }, [
      found.id,
    ]);
  }
  if (intent.kind === 'watch') {
    return ending(turn, { kind: 'watch', lineId: checked.line.lineId }, [found.id]);
  }
  if (intent.kind !== 'query' || intent.field === 'status') return recovering(turn, UNUSABLE_REPLY);
  const question: Question = { field: intent.field, lineId: checked.line.lineId };
  return ending(turn, { kind: 'query', question }, [found.id]);
}

/** What the caller's words are checked with, for the closed forms of `wordsAskFor`. */
function hearingOf(turn: Turn): Hearing {
  return {
    said: turn.said,
    whole: turn.whole,
    items: catalogWords(turn.bill),
    isOnBill: (id) => turn.bill.lines.has(id),
    pending: turn.memory.pending,
  };
}

/**
 * The change of a line once every check of the words passed: what the line state allows, and only
 * when the caller's words take one of the closed request or answer forms that asks for exactly this
 * change (see `wordsAskFor`). Any other words give the recovery prompt, whatever the proposal.
 */
function proposedChange(turn: Turn, intent: Intent, line: LineFacts, id: ItemId): Outcome {
  const checked = checkLine(intent, line);
  if (!checked.ok) {
    return ending(turn, { kind: 'refuse', reason: checked.refusal, item: line.item }, [id]);
  }
  if (checked.proposal === null) return recovering(turn, UNUSABLE_REPLY);
  if (!wordsAskFor(hearingOf(turn), { intent, target: id, current: line.quantity })) {
    return recovering(turn, UNUSABLE_REPLY);
  }
  return ending(
    turn,
    { kind: 'change', change: { lineId: checked.line.lineId, proposal: checked.proposal } },
    [id],
  );
}

/**
 * An answer to "How many should remain?": only a count it says can make a change, and the
 * proposal must be exactly that count as the quantity that should remain ("none" or zero is a
 * removal). Words of a change by an amount ("one fewer", "take one off"), a count said with a
 * verb of taking away in any form ("remove one", "drop one"), "none" or zero said with such a
 * verb ("take none off"), words that tell of a change ("they made it one"), or words about a
 * price make none: such a count is never the count to keep, and the question stays open. An
 * answer with no single count it asks for ("a few", "one or two", "one moment", "not two") is
 * asked again, as the next clarification of the task.
 */
function countAnswer(turn: Turn, intent: Intent, target: ItemId | null): Outcome {
  const said = turn.said;
  const noCount =
    mayBeRelative(said) || speaksOfPrice(said) || takesNothingAway(said) || tellsOfChange(said);
  if (noCount) return recovering(turn, UNUSABLE_REPLY);
  const found = targetLine(turn, target, true);
  if (!found.ok) return found.outcome;

  // The count must be one the answer asks for, and the only number it says: "One." or "None.",
  // never "one moment", "not two" or "from three to one".
  const asked = new Set(countsIn(said));
  const every = new Set(everyCountIn(said));
  if (saysNone(said)) {
    asked.add(MIN_QUANTITY);
    every.add(MIN_QUANTITY);
  }
  const [count] = asked;
  if (count === undefined || every.size > 1 || hasIndefiniteAmount(said)) {
    return askHowMany(turn, found.id);
  }
  const proposed =
    intent.kind === 'quantityDraft'
      ? intent.absoluteQuantity
      : intent.kind === 'removeDraft'
        ? MIN_QUANTITY
        : undefined;
  if (proposed !== count) return recovering(turn, UNUSABLE_REPLY);

  const line = turn.bill.lines.get(found.id);
  if (line === undefined) return notOnBill(turn, [found.id]);
  return proposedChange(turn, intent, line, found.id);
}

/** A change of one line: checked against the words, the memory and the line as it is now. */
function change(turn: Turn, intent: Intent, target: ItemId | null): Outcome {
  const said = turn.said;
  // An utterance that follows the call's question and declines it never becomes a change; the
  // task ends with it.
  if (turn.before.pending !== null && declines(said)) return declined();
  // A question never becomes a change, nor do words that ask for nothing to be done.
  if (isQuestionOnly(said) || negatesEveryAction(said)) return recovering(turn, UNUSABLE_REPLY);

  const pending = turn.memory.pending;
  if (pending?.kind === 'howManyRemain') return countAnswer(turn, intent, target);
  // Words with no task of their own ("two coffees", "the instant one") make a change only as the
  // answer to the call's question on a task whose own words asked for one: "Remove coffee.",
  // "Which coffee do you mean ...?", "The instant one.". An answer that tells of a change, asks
  // for one to stop, or asks for an item to stay never names the item: "they removed the instant
  // one", "hold off on removing the instant one", "leave the instant one".
  const own = hasTaskWords(said);
  if (!own && (pending === null || pending.asking)) return recovering(turn, UNUSABLE_REPLY);
  if (!own && (tellsOfChange(said) || asksToKeep(said))) return recovering(turn, UNUSABLE_REPLY);

  // A question back from here on belongs to a change, however long the words.
  const found = targetLine(turn, target, true);
  if (!found.ok) return found.outcome;
  const line = turn.bill.lines.get(found.id);
  if (line === undefined) return notOnBill(turn, [found.id]);

  // The words the change must fit: the utterance's own, or the task's words with the answer.
  const words =
    own || pending === null ? said : readWords(`${pending.taskText}. ${said.text}`, said.nouns);
  switch (checkDraftWords(intent, words, line.quantity)) {
    case 'price':
      return ending(turn, UNSUPPORTED, [found.id]);
    case 'unusable':
      return recovering(turn, UNUSABLE_REPLY);
    case 'howManyRemain':
      return askHowMany(turn, found.id);
    case 'ok':
      return proposedChange(turn, intent, line, found.id);
  }
}

/** The resolution of a reply, with the bill as it is now. */
function decide(reply: Reply, keyFor: (ref: IntentRef) => ItemId | undefined, turn: Turn): Outcome {
  if (!reply.ok) return recovering(turn, recoverFrom(reply.failure));
  const shape = checkShape(reply.intent, keyFor);
  if (!shape.ok) return recovering(turn, UNUSABLE_REPLY);
  const { intent, target } = shape;

  // Words that name only items off the bill are never turned into an item on it.
  if (turn.mentions.offBill.length > 0 && aboutItems(intent)) {
    return notOnBill(turn, turn.mentions.offBill);
  }

  switch (intent.kind) {
    case 'help':
    case 'repeat':
      return unchanged(turn, { kind: intent.kind });
    case 'stopWatch':
      return ending(turn, { kind: 'stopWatch' });
    case 'alerts':
      return ending(turn, alertsOf(intent));
    case 'finish':
      return ending(turn, FINISH);
    case 'unsupported':
      return ending(turn, UNSUPPORTED);
    case 'clarify':
      return clarification(turn);
    case 'query':
      return query(turn, intent, target);
    case 'watch':
      return aboutOneItem(turn, intent, target);
    case 'quantityDraft':
    case 'relativeQuantityDraft':
    case 'removeDraft':
    case 'reviewDraft':
      return change(turn, intent, target);
    case 'questions':
      // Read, and not answered yet.
      return recovering(turn, UNUSABLE_REPLY);
    case 'several':
      return ending(turn, ONE_THING_AT_A_TIME);
  }
}

/** A question: about the whole bill, every discount, the request, or one item. */
function query(
  turn: Turn,
  intent: Extract<Intent, { kind: 'query' }>,
  target: ItemId | null,
): Outcome {
  const field = intent.field;
  if (field === 'status') return ending(turn, { kind: 'status' });
  if (field === 'total' || field === 'repeats' || field === 'changes') {
    return ending(turn, { kind: 'query', question: { field } });
  }
  // A discount question without an item lists every discount.
  if (field === 'discount' && intent.ref === undefined) {
    return ending(turn, { kind: 'query', question: { field } });
  }
  return aboutOneItem(turn, intent, target);
}

/**
 * The resolution of a reply when the view cannot give facts: only what needs no fact about the
 * bill goes ahead. Everything else is "no facts now".
 */
function withoutFacts(reply: Reply): Resolution {
  if (!reply.ok) return recoverFrom(reply.failure);
  const shape = checkShape(reply.intent, () => undefined);
  if (!shape.ok) return UNUSABLE_REPLY;
  const intent = shape.intent;
  switch (intent.kind) {
    case 'help':
    case 'repeat':
    case 'stopWatch':
      return { kind: intent.kind };
    case 'alerts':
      return alertsOf(intent);
    case 'finish':
      return FINISH;
    case 'unsupported':
      return UNSUPPORTED;
    case 'query':
      return intent.field === 'status' ? { kind: 'status' } : UNAVAILABLE;
    default:
      return UNAVAILABLE;
  }
}

/**
 * What the call remembers after an utterance resolved without facts. A gap or the end of the link
 * forgets everything. Otherwise help, repeat and the recovery prompt change nothing, and anything
 * else forgets the latest reference and the pending question: the words could not be checked, so
 * no earlier assumption is carried past them.
 */
function memoryWithoutFacts(
  before: Memory,
  view: BasketView | null,
  resolution: Resolution,
): Memory {
  if (view !== null && !view.available && view.reason !== 'stale') return EMPTY_MEMORY;
  switch (resolution.kind) {
    case 'help':
    case 'repeat':
    case 'recover':
      return before;
    default:
      return EMPTY_MEMORY;
  }
}

/**
 * Which earlier turns go to the model: as few as the question needs. The caller's kept words go
 * only when the cut to the length of an earlier turn did not shorten them (see
 * `ReferenceMemory.wasShortened`), and then only beside an utterance they may go with (see
 * `mayAccompany`).
 */
function turnsFor(
  memory: Memory,
  utterance: string,
  wasShortened: (text: string) => boolean,
): IntentTurnInput[] {
  const goesWith = (text: string): boolean => !wasShortened(text) && mayAccompany(text, utterance);
  const turns: IntentTurnInput[] = [];
  const pending = memory.pending;
  if (pending !== null) {
    if (goesWith(pending.taskText)) {
      turns.push({ speaker: 'caller', text: pending.taskText });
    }
    turns.push({ speaker: 'service', text: pending.questionText });
  } else if (memory.recent !== null && goesWith(memory.recent.text)) {
    turns.push({ speaker: 'caller', text: memory.recent.text });
  }
  return turns;
}

/**
 * The candidates: only lines on the bill, most relevant first: the items the words name, those
 * of the pending question, those of the latest reference, then the rest in register order.
 */
function candidatesFor(
  bill: Bill,
  mentions: Mentions,
  memory: Memory,
): IntentCandidateInput<ItemId>[] {
  const order: ItemId[] = [];
  const add = (id: ItemId): void => {
    if (bill.lines.has(id) && !order.includes(id)) order.push(id);
  };
  mentions.onBill.forEach(add);
  memory.pending?.items.forEach(add);
  memory.recent?.items.forEach(add);
  [...bill.lines.keys()].forEach(add);
  const candidates: IntentCandidateInput<ItemId>[] = [];
  for (const id of order) {
    const line = bill.lines.get(id);
    if (line !== undefined) candidates.push({ key: id, label: labelOf(line.item) });
  }
  return candidates;
}

/**
 * A question back that belongs to a change, as the resolver keeps it for its resolution: the
 * ticket of the utterance that asked it, and what the call remembers if it is not asked after all.
 */
interface ChangeQuestion {
  readonly ticket: Ticket;
  readonly unasked: Memory;
}

/** One read of the view by the resolver itself. */
interface Read {
  /** The view, or null when the read failed. */
  readonly view: BasketView | null;
  /**
   * The read itself changed what the view can give, and an availability notice came during it:
   * reading a view with a gap can make it whole again.
   */
  readonly renewed: boolean;
}

export const createResolver: CreateResolver = (deps: DialogDeps) => {
  const memory = createReferenceMemory();
  /**
   * Every question back about a change this resolver gave, by the resolution object that carries
   * it: the mark rides beside the resolution, never in it. Weak, so a resolution let go goes too.
   */
  const changeQuestions = new WeakMap<Resolution, ChangeQuestion>();
  /** True while the resolver itself reads the view. */
  let reading = false;
  /** An availability notice came while the resolver itself read the view. */
  let renewedByRead = false;

  // A change of what the call's view can give (a link that goes live or ends, a gap, a resync, a
  // stale source): nothing remembered about the basket before it is kept, and a resolution still
  // in flight is abandoned rather than finished with what was remembered. A notice that the
  // resolver's own read causes is taken up by that read instead (see `start` and the second read
  // in `resolveWithFacts`): the turn that read never abandons itself.
  deps.facades.query.onNotice((notice) => {
    if (notice.kind !== 'availability') return;
    if (reading) renewedByRead = true;
    else memory.reset();
  });

  const readView = (): Read => {
    reading = true;
    renewedByRead = false;
    try {
      const view = deps.facades.query.view();
      return { view, renewed: renewedByRead };
    } catch {
      return { view: null, renewed: renewedByRead };
    } finally {
      reading = false;
    }
  };

  const propose = async (context: IntentContext, signal: AbortSignal): Promise<Reply> => {
    try {
      return readReply(await deps.intents.propose(context, signal));
    } catch {
      return { ok: false, failure: 'unavailable' };
    }
  };

  const stillWanted = (ticket: Ticket, signal: AbortSignal): boolean =>
    !signal.aborted && memory.isCurrent(ticket);

  const log = (resolution: Resolution): void => {
    try {
      const reason =
        resolution.kind === 'refuse' || resolution.kind === 'recover' ? resolution.reason : null;
      deps.logger.info(
        reason === null ? { resolution: resolution.kind } : { resolution: resolution.kind, reason },
        RESOLUTION_LOG_MESSAGE,
      );
    } catch {
      // A broken log destination never stops a resolution.
    }
  };

  /** With no facts about the bill, only what needs none goes ahead. The model sees no item. */
  async function resolveWithoutFacts(
    input: ResolveInput,
    ticket: Ticket,
    view: BasketView | null,
  ): Promise<Resolution> {
    const before = memory.current();
    const built = buildIntentContext<ItemId>({
      utterance: input.utterance,
      candidates: [],
      recentTurns: [],
      pendingClarification: null,
    });
    const reply = await propose(built.context, input.signal);
    if (!stillWanted(ticket, input.signal)) return ABANDONED;
    const resolution = withoutFacts(reply);
    memory.commit(ticket, memoryWithoutFacts(before, view, resolution));
    return resolution;
  }

  async function resolveWithFacts(
    input: ResolveInput,
    ticket: Ticket,
    facts: BasketFacts,
  ): Promise<Resolution> {
    const before = memory.current();
    const bill = billOf(facts);
    const items = catalogWords(bill);
    const heard = redactForModel(input.utterance, MAX_UTTERANCE_LENGTH);
    const said = readWords(heard, nounsOf(items));
    // Words the length limit cut were not all read: they make no change. An utterance longer than
    // `UNCUT_LENGTH` is taken as cut without redacting all of it.
    const whole =
      input.utterance.length <= UNCUT_LENGTH &&
      heard === redactForModel(input.utterance, UNCUT_LENGTH);
    // Words the length limit cut, or words kept for a later turn that are not all the words read now
    // (a long utterance is cut shorter for a later turn), cannot make a change: an answer never
    // completes a task whose words were not all read and kept.
    const taskText = turnText(input.utterance);
    const asker: Asker = {
      text: taskText,
      asking: !whole || !mayChange(said) || taskText !== said.text,
    };
    // The kept words, when the cut to the length of an earlier turn shortened them: they never go
    // to the model again (see `turnsFor`). Kept words are whole when they are all the words read
    // now, and those are all the words said.
    const shortened = whole && taskText === said.text ? undefined : taskText;
    const mentions = mentionsIn(said, items, (id) => bill.lines.has(id));
    // A new task drops the pending question and the assumption that came with it.
    const working = startsNewTask(before, mentions) ? EMPTY_MEMORY : before;

    const tasks = tasksIn(said, items);
    if (tasks !== null) {
      // Two tasks: neither is done, whatever a model would say. The items named stay remembered
      // together, so "it" afterwards is asked about.
      const named = tasks.filter((id) => bill.lines.has(id));
      memory.commit(ticket, remember(named, asker.text, null, working.recent), shortened);
      return ONE_THING_AT_A_TIME;
    }

    const built = buildIntentContext<ItemId>({
      utterance: input.utterance,
      candidates: candidatesFor(bill, mentions, working),
      recentTurns: turnsFor(working, input.utterance, (text) => memory.wasShortened(text)),
      pendingClarification:
        working.pending === null
          ? null
          : { kind: working.pending.kind, keys: working.pending.items },
    });
    const reply = await propose(built.context, input.signal);
    if (!stillWanted(ticket, input.signal)) return ABANDONED;

    // The reply is checked against the bill as it is now, not as it was when it was asked. When
    // this read itself changed what the view can give, nothing remembered is kept, as after any
    // such change, but the turn goes on: it is decided with nothing remembered.
    const now = readView();
    if (now.renewed) memory.commit(ticket, EMPTY_MEMORY);
    const kept = now.renewed ? EMPTY_MEMORY : before;
    const view = now.view;
    if (view === null || !view.available) {
      const resolution = withoutFacts(reply);
      memory.commit(ticket, memoryWithoutFacts(kept, view, resolution));
      return resolution;
    }
    const billNow = billOf(view);
    const turn: Turn = {
      said,
      whole,
      asker,
      bill: billNow,
      mentions: mentionsOn(said, billNow),
      memory: now.renewed ? EMPTY_MEMORY : working,
      before: kept,
    };
    const outcome = decide(reply, (ref) => built.keyFor(ref), turn);
    memory.commit(ticket, outcome.memory, shortened);
    // Only a question back that belongs to a change carries `unasked`: the place that asks it
    // decides, from the way the reply went and from the words (see `Clarification.forChange`).
    if (outcome.unasked !== undefined) {
      changeQuestions.set(outcome.resolution, { ticket, unasked: outcome.unasked });
    }
    return outcome.resolution;
  }

  /**
   * Starts one turn: reads the view, then takes the turn's ticket. The view is read first so that
   * a notice the read itself causes (a gap made whole) forgets what was remembered, as any change
   * of what the view can give does, without abandoning the turn that read. A turn already
   * abandoned by its caller reads nothing.
   */
  function start(input: ResolveInput): { readonly ticket: Ticket; readonly first: Read | null } {
    if (input.signal.aborted) return { ticket: memory.begin(), first: null };
    const first = readView();
    if (first.renewed) memory.reset();
    return { ticket: memory.begin(), first };
  }

  function run(input: ResolveInput, ticket: Ticket, first: Read | null): Promise<Resolution> {
    if (first === null || input.signal.aborted) return Promise.resolve(ABANDONED);
    const view = first.view;
    if (view === null) return Promise.resolve(UNAVAILABLE);
    if (!view.available) {
      if (view.reason === 'notLinked') {
        // No basket: the model is never asked, and nothing about an earlier basket is kept.
        memory.commit(ticket, EMPTY_MEMORY);
        return Promise.resolve(UNAVAILABLE);
      }
      return resolveWithoutFacts(input, ticket, view);
    }
    return resolveWithFacts(input, ticket, view);
  }

  return {
    async resolve(input) {
      const { ticket, first } = start(input);
      let resolution: Resolution;
      try {
        resolution = await run(input, ticket, first);
      } catch {
        resolution = stillWanted(ticket, input.signal) ? UNUSABLE_REPLY : ABANDONED;
      }
      log(resolution);
      return resolution;
    },
    reset() {
      memory.reset();
    },
    endTask() {
      const { pending, recent } = memory.current();
      if (pending !== null) memory.commit(memory.begin(), { pending: null, recent });
    },
    asksAboutChange(resolution) {
      return changeQuestions.has(resolution);
    },
    forgetQuestion(resolution) {
      const question = changeQuestions.get(resolution);
      // The ticket binds the forgetting to the utterance that asked: once a later utterance has
      // begun, or a reset came, the commit changes nothing.
      if (question !== undefined) memory.commit(question.ticket, question.unasked);
    },
  };
};
