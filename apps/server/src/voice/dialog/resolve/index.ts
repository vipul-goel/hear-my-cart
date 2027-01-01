import {
  INTENT_FAILURES,
  type Intent,
  type IntentFailure,
  type IntentRef,
  type IntentRequest,
  type OpenQuestion as ProposedQuestion,
} from '@hear-my-cart/contracts';

import {
  MAX_UTTERANCE_LENGTH,
  REDACTION_MARKER,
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
  Beside,
  ClarifyQuestion,
  CreateResolver,
  DialogDeps,
  LeftRequest,
  Resolution,
  ResolveInput,
  ResolveRefusal,
} from '../types.js';
import { billOf, itemIdOf, spokenItems, type Bill, type ItemId } from './items.js';
import {
  itemsOfOne,
  lineFactOf,
  needsItems,
  openQuestion,
  questionsAmong,
  type AskedQuestion,
  type QuestionWords,
} from './questions.js';
import {
  checkDraftWords,
  hangsOnCondition,
  sayOnlyHowMany,
  wantsCount,
  type WordsAboutItem,
} from './relative.js';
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
  type Pending,
  type Reference,
  type Ticket,
} from './refs.js';
import { clarifyText } from './spoken.js';
import {
  aboutItem,
  asksForChange,
  isSameTask,
  onlySaysYes,
  otherRequests,
  placeOf,
  readSentence,
  saysHowMany,
  saysNoNumber,
  saysNothing,
  saysOneNumber,
  statesSomething,
  wordsAbout,
  type AboutItem,
  type OtherRequest,
  type Sentence,
  type Shelf,
} from './tasks.js';
import { checkLine, checkShape } from './validate.js';
import {
  declines,
  hasTaskWords,
  itemWords,
  mentionsIn,
  nounsOf,
  readWords,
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
 * never an action. A change is given only as it was proposed, for the line it was proposed for; the
 * caller's own words can refuse it or have a question asked, and never alter it. No list of
 * sentences or verbs is a condition for a change. It never drafts, sends or changes anything; it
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

/** The product label an item is sent under: the catalog's name and size. */
function labelOf(item: SpokenItem): string {
  return `${item.name} ${item.size}`;
}

/**
 * The kinds that end with "not on the bill" when the words name only items off it. Questions are
 * answered about such items too, and a request is checked against the part of the words it is in.
 */
function endsOffBill(intent: Intent): boolean {
  return (
    intent.kind === 'watch' ||
    intent.kind === 'finish' ||
    intent.kind === 'unsupported' ||
    (intent.kind === 'clarify' && intent.change === undefined)
  );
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
 * A length past the limit of what the model receives. Up to it nothing is cut, so the utterance
 * redacted to it and to the limit differ only when the limit cut the words.
 */
const UNCUT_LENGTH = 2 * MAX_UTTERANCE_LENGTH;

/** Everything one utterance is checked with, once the reply is back. */
interface Turn {
  readonly said: Said;
  /** How much of what the caller said was read. */
  readonly heard: 'all' | 'cut' | 'redacted';
  /** The caller's words as they are kept for a later turn. */
  readonly text: string;
  /** `text` does not hold all the caller said: such words never complete a request. */
  readonly partly: boolean;
  readonly bill: Bill;
  readonly shelf: Shelf;
  readonly mentions: Mentions;
  /** The words, as the tasks they hold. */
  readonly sentence: Sentence;
  /** The memory for this utterance: without the pending question when it starts a new task. */
  readonly memory: Memory;
  /** The memory before this utterance. */
  readonly before: Memory;
}

/** The words of every item the caller may name, those on the bill first. */
function catalogWords(bill: Bill): ItemWords[] {
  return [...bill.items.values()].map(itemWords);
}

const shelfOf = (bill: Bill): Shelf => ({
  items: catalogWords(bill),
  isOnBill: (id) => bill.lines.has(id),
});

/** What the words mean when they name no item: the call's question, or the latest reference. */
const NO_MENTIONS: Mentions = Object.freeze({ onBill: [], offBill: [] });
const rememberedBy = (turn: Turn): Reference =>
  referenceFor(turn.said, NO_MENTIONS, turn.memory, turn.bill);

/**
 * Words that ask for nothing to be done. Every item they name becomes the latest reference, and not
 * only the one the refusal says: after "How much are the coffee and the rice?", "it" may be either.
 */
function noRequest(turn: Turn, ids: readonly ItemId[]): Outcome {
  const outcome = refusing(turn, 'notARequest', ids);
  return turn.mentions.onBill.length > 1
    ? { ...outcome, memory: remember(turn.mentions.onBill, turn.text, null, turn.memory.recent) }
    : outcome;
}

/** A resolution that ends the task. The items it is about become the latest reference. */
function ending(turn: Turn, resolution: Resolution, items: readonly ItemId[] = []): Outcome {
  const about = items.length > 0 ? items : turn.mentions.onBill;
  return { resolution, memory: remember(about, turn.text, null, turn.memory.recent) };
}

/**
 * The recovery prompt, for a reply that failed or cannot be used and for words that say nothing of
 * what is wanted. Words that were understood get a refusal with its reason or a question back
 * instead. The task stays as it was: a pending question it continues stays pending. Items on the
 * bill that the words name still become the latest reference.
 */
function recovering(turn: Turn, resolution: Resolution): Outcome {
  return {
    resolution,
    memory: remember(turn.mentions.onBill, turn.text, turn.memory.pending, turn.memory.recent),
  };
}

/** Help and repeat: nothing is remembered differently. */
function unchanged(turn: Turn, resolution: Resolution): Outcome {
  return { resolution, memory: turn.before };
}

/** A refusal that ends the task. It names the item when exactly one is given. */
function refusing(turn: Turn, reason: ResolveRefusal, ids: readonly ItemId[] = []): Outcome {
  const [item] = ids.length === 1 ? spokenItems(turn.bill, ids) : [];
  return ending(turn, { kind: 'refuse', reason, item: item ?? null }, ids);
}

/**
 * An answer that declines the call's question or drops the task ("no", "never mind", "cancel"):
 * the task and every assumption are forgotten.
 */
function declined(): Outcome {
  return {
    resolution: { kind: 'refuse', reason: 'declined', item: null },
    memory: EMPTY_MEMORY,
  };
}

/** The utterance as the memory keeps it behind a question back. */
const askerOf = (turn: Turn, forChange: boolean): Asker => ({
  text: turn.text,
  asking: !forChange || turn.partly,
  ...(turn.partly ? { partly: true } : {}),
});

/**
 * "Which ... do you mean?". `forChange` says whether it belongs to a change, as the place that
 * asks decides from the way the reply went and from the words (see `Clarification.forChange`).
 */
function askWhich(turn: Turn, items: readonly ItemId[], forChange: boolean): Outcome {
  const question: ClarifyQuestion = { kind: 'whichItem', items: spokenItems(turn.bill, items) };
  return clarifyOrRecover(
    turn.memory,
    { kind: 'whichItem', items, question, questionText: clarifyText(question), forChange },
    askerOf(turn, forChange),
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
    askerOf(turn, true),
  );
}

/**
 * True when the words were all read and ask for a change, whatever the reply is. Only then does a
 * question back belong to a change on the way to an answer about the bill, to a watch, or for a
 * clarification with no request in it ("remove coffee"). Other words keep their question while a
 * request is open too, whatever verbs they use ("add up the coffees", "put a watch on the coffee"),
 * and no answer to it completes a change.
 */
const readsAsChange = (turn: Turn): boolean => turn.heard === 'all' && asksForChange(turn.sentence);

/** True when the words ask for something by themselves, rather than only answer a question. */
const asksItself = (turn: Turn): boolean =>
  turn.sentence.parts.some((part) => part.kind === 'request');

/**
 * True when the words answer a question of the call and decline it. A request of their own is one,
 * also with "no" before it, and so is a number after "How many should remain?". An item after "no"
 * ("no, the filter one") is a refusal all the same: it may be the item that is not meant.
 */
function declinesQuestion(turn: Turn): boolean {
  const pending = turn.before.pending;
  if (pending === null || !declines(turn.said) || asksItself(turn)) return false;
  return !(pending.kind === 'howManyRemain' && saysHowMany(turn.sentence));
}

/* ------------------------------------------------------------------------------------------ *
 * Questions, watches and clarifications
 * ------------------------------------------------------------------------------------------ */

/**
 * The model asked for a clarification and named no request: the application chooses what to ask
 * about. "How many should remain?" belongs to a change, and any other question exactly when the
 * words ask for one (see `readsAsChange`).
 */
function clarification(turn: Turn): Outcome {
  const reference = referenceFor(turn.said, turn.mentions, turn.memory, turn.bill);
  if (reference.kind === 'notOnBill') return refusing(turn, 'notOnBill', reference.ids);
  const items = itemsOf(reference);
  const [only] = items;
  const answeringAQuestion = turn.memory.pending?.asking === true && !hasTaskWords(turn.said);
  if (items.length === 1 && only !== undefined && wantsCount(turn.said) && !answeringAQuestion) {
    return askHowMany(turn, only);
  }
  return askWhich(turn, items, readsAsChange(turn));
}

/** A watch of one item: a line on the bill that the words, the memory and the reply agree on. */
function watch(turn: Turn, target: ItemId): Outcome {
  const reference = referenceFor(turn.said, turn.mentions, turn.memory, turn.bill);
  if (reference.kind === 'notOnBill') return refusing(turn, 'notOnBill', reference.ids);
  if (reference.kind === 'ask') return askWhich(turn, reference.items, readsAsChange(turn));
  if (reference.id !== target) return recovering(turn, UNUSABLE_REPLY);
  const line = turn.bill.lines.get(target);
  if (line === undefined) return refusing(turn, 'notOnBill', [target]);
  return ending(turn, { kind: 'watch', lineId: line.lineId }, [target]);
}

/**
 * The items the words name, without one that the caller replaced by another: in "how many coffees,
 * no, sorry, how many teas" the tea is asked about.
 */
function mentionsMeant({ mentions, sentence }: Turn): Mentions {
  if (!sentence.parts.some((part) => part.corrects)) return mentions;
  const meant = mentions.onBill.filter((id) =>
    sentence.tasks.some(({ items }) => items.includes(id)),
  );
  return meant.length > 0 ? { ...mentions, onBill: meant } : mentions;
}

const questionWords = (turn: Turn): QuestionWords => ({
  bill: turn.bill,
  mentions: mentionsMeant(turn),
  sentence: turn.sentence,
  remembered: rememberedBy(turn),
});

/**
 * The item that a question of every discount is about after all: the only one the words name ("is
 * there anything off on the bread?"). Null when they name none, several, or one to leave out.
 */
function onlyItemNamed(turn: Turn): ItemId | null {
  const { onBill, offBill } = mentionsMeant(turn);
  const [only] = onBill;
  if (only === undefined || onBill.length > 1 || offBill.length > 0) return null;
  const others = turn.sentence.parts.some(
    ({ leftOut, words }) =>
      leftOut.length > 0 ||
      words.some((word) => /^(?:others?|else|besides|apart|except|than|rest)$/u.test(word)),
  );
  return others ? null : only;
}

/**
 * A question that stands alone. One fact of one line on the bill is a `query`; every other question
 * is an open one, also about an item that is not on the bill.
 */
function oneQuestion(turn: Turn, question: AskedQuestion): Outcome {
  const found = needsItems(question)
    ? itemsOfOne(question.ids, questionWords(turn))
    : { kind: 'items' as const, ids: [] };
  if (found.kind === 'which') return askWhich(turn, found.items, readsAsChange(turn));
  const [only] = found.ids;
  const line = found.ids.length === 1 && only !== undefined ? turn.bill.lines.get(only) : undefined;
  const field = lineFactOf(question.ask);
  if (line !== undefined && field !== null) {
    const asked: Question = { field, lineId: line.lineId };
    return ending(turn, { kind: 'query', question: asked }, found.ids);
  }
  return ending(
    turn,
    { kind: 'questions', questions: [openQuestion(question, found.ids, turn.bill)], more: false },
    found.ids,
  );
}

/** Several questions of one sentence: the first three, in the order asked. */
function severalQuestions(turn: Turn, asked: readonly AskedQuestion[]): Outcome {
  const { questions, more, ids } = questionsAmong(asked, [], questionWords(turn));
  return ending(turn, { kind: 'questions', questions, more }, ids);
}

/** A question about one fact: of the whole bill, of every discount, of the request or of an item. */
function query(
  turn: Turn,
  intent: Extract<Intent, { kind: 'query' }>,
  target: ItemId | null,
): Outcome {
  const { field } = intent;
  if (field === 'status') return ending(turn, { kind: 'status' });
  if (field === 'total' || field === 'repeats' || field === 'changes') {
    return ending(turn, { kind: 'query', question: { field } });
  }
  // A discount question without an item lists every discount, unless the words name one item.
  const about = target ?? (field === 'discount' ? onlyItemNamed(turn) : null);
  if (field === 'discount' && about === null && turn.mentions.offBill.length === 0) {
    return ending(turn, { kind: 'query', question: { field } });
  }
  return oneQuestion(turn, {
    ask: field,
    of: 'named',
    ids: about === null ? [] : [about],
    number: 0,
  });
}

/** Questions of the discounts or the offers of every item, as they are asked of one. */
const OF_ONE: ReadonlyMap<AskedQuestion['of'], AskedQuestion['ask']> = new Map([
  ['all', 'discount'],
  ['discounted', 'discount'],
  ['offered', 'offer'],
]);

/** The only question of a reply: one of every discount is about the only item the words name. */
function aboutOneItem(turn: Turn, question: AskedQuestion): AskedQuestion {
  const { ask, of, ids } = question;
  const ofDiscounts = ask === 'discount' || ask === 'offer' || ask === 'line';
  const one = OF_ONE.get(of);
  if (!ofDiscounts || one === undefined || ids.length > 0) return question;
  if (ask === 'line' && of === 'all') return question;
  const only = onlyItemNamed(turn);
  return only === null ? question : { ask: one, of: 'named', ids: [only], number: 0 };
}

/* ------------------------------------------------------------------------------------------ *
 * Requests
 * ------------------------------------------------------------------------------------------ */

type Draft = Exclude<IntentRequest, { kind: 'clarify' }>;

/**
 * True when a change was asked for on a condition, in these words or in those that began the task:
 * "remove the coffee if it is stale", "Which coffee ...?", "the instant one".
 */
function onCondition(turn: Turn, intent: Draft, id: ItemId, words: WordsAboutItem): boolean {
  const { pending } = turn.memory;
  if (hangsOnCondition(intent, words)) return true;
  if (pending === null || pending.asking) return false;
  return hangsOnCondition(intent, wordsAbout(joined(turn, pending), id));
}

/** The change of a line, exactly as proposed, once nothing in the words speaks against it. */
function proposedChange(
  turn: Turn,
  intent: Draft,
  line: LineFacts,
  id: ItemId,
  words: WordsAboutItem,
): Outcome {
  const checked = checkLine(intent, line);
  if (!checked.ok) return refusing(turn, checked.refusal, [id]);
  if (checked.proposal === null) return recovering(turn, UNUSABLE_REPLY);
  return ending(
    turn,
    {
      kind: 'change',
      change: { lineId: checked.line.lineId, proposal: checked.proposal },
      ...(onCondition(turn, intent, id, words) ? { conditional: true } : {}),
    },
    [id],
  );
}

/** A proposed change against the words that are about its item. */
function draftFrom(turn: Turn, intent: Draft, id: ItemId, words: WordsAboutItem): Outcome {
  const line = turn.bill.lines.get(id);
  if (line === undefined) return refusing(turn, 'notOnBill', [id]);
  switch (checkDraftWords(intent, words, line.quantity)) {
    case 'ok':
      return proposedChange(turn, intent, line, id, words);
    case 'howManyRemain':
      return askHowMany(turn, id);
    case 'price':
      return refusing(turn, 'noOwnPrice', [id]);
    case 'notARequest':
      return noRequest(turn, [id]);
    case 'unusable':
      return recovering(turn, UNUSABLE_REPLY);
  }
}

/** What stands in the way of a request about an item, once the words are read; null for nothing. */
function againstItem(turn: Turn, about: AboutItem): Outcome | null {
  switch (about.kind) {
    case 'agreed':
      return null;
    case 'which':
      return askWhich(turn, about.items, true);
    case 'notOnBill':
      return refusing(turn, 'notOnBill', about.ids);
    case 'notARequest':
      return noRequest(turn, about.item === null ? [] : [about.item]);
    case 'nothing':
      return recovering(turn, UNUSABLE_REPLY);
  }
}

/**
 * The items the asking words fit, for a request whose reply names none. `elsewhere` holds the items
 * of the other requests of the same sentence, which are not asked about.
 */
function itemsWanted(
  turn: Turn,
  elsewhere: readonly ItemId[],
): Reference | { readonly kind: 'notARequest' } | { readonly kind: 'nothing' } {
  const asking = turn.sentence.tasks.filter((task) => task.asks);
  if (asking.length === 0) return { kind: saysNothing(turn.sentence) ? 'nothing' : 'notARequest' };
  const own = asking.filter(
    ({ items }) => items.length === 0 || !items.every((id) => elsewhere.includes(id)),
  );
  const wanted = own.length > 0 ? own : asking;
  const ids = [...new Set(wanted.flatMap((task) => task.items))];
  if (ids.length === 0) return rememberedBy(turn);
  const on = ids.filter((id) => turn.bill.lines.has(id));
  return on.length === 0 ? { kind: 'notOnBill', ids } : { kind: 'ask', items: on };
}

/** A request that the reply says lacks its item, its count, or a count that a line can hold. */
function lacking(
  turn: Turn,
  intent: Extract<IntentRequest, { kind: 'clarify' }>,
  target: ItemId | null,
  elsewhere: readonly ItemId[],
): Outcome {
  if (target !== null) {
    const about = aboutItem(turn.sentence, turn.shelf, target, rememberedBy(turn), elsewhere);
    const against = againstItem(turn, about);
    if (against !== null) return against;
    if (!turn.bill.lines.has(target)) return refusing(turn, 'notOnBill', [target]);
    if (intent.change === 'range') return refusing(turn, 'quantityOutOfRange', [target]);
    return askHowMany(turn, target);
  }
  const wanted = itemsWanted(turn, elsewhere);
  if (wanted.kind === 'nothing') return recovering(turn, UNUSABLE_REPLY);
  if (wanted.kind === 'notARequest') {
    return noRequest(turn, turn.mentions.onBill);
  }
  if (wanted.kind === 'notOnBill') return refusing(turn, 'notOnBill', wanted.ids);
  const items = itemsOf(wanted);
  if (intent.change === 'range') return refusing(turn, 'quantityOutOfRange', items);
  const [only] = items;
  return intent.change === 'count' && items.length === 1 && only !== undefined
    ? askHowMany(turn, only)
    : askWhich(turn, items, true);
}

/**
 * An answer to the call's question that asks for nothing by itself: "the instant one", "one". It
 * completes the request the question belongs to, with the words that began it. After "How many
 * should remain?" the answer's own words say the number, and a bare one is the quantity to keep.
 */
function answer(
  turn: Turn,
  pending: Pending,
  intent: IntentRequest,
  target: ItemId | null,
): Outcome {
  if (pending.partly === true) return refusing(turn, 'notAllHeard');
  const reference = referenceFor(turn.said, turn.mentions, turn.memory, turn.bill);
  const only = reference.kind === 'item' ? [reference.id] : [];
  if (pending.asking) return refusing(turn, 'notARequest', only);
  if (reference.kind === 'notOnBill') return refusing(turn, 'notOnBill', reference.ids);
  // An answer that chooses none of the items ("that's not right", "one moment") is asked again.
  if (reference.kind === 'ask') return askWhich(turn, reference.items, true);
  const { id } = reference;
  const yes = onlySaysYes(turn.said, turn.sentence);
  if (pending.kind === 'howManyRemain' && (yes || saysNoNumber(turn.sentence))) {
    return askHowMany(turn, id);
  }
  if (statesSomething(turn.sentence) && !yes) return refusing(turn, 'notARequest', only);
  if (intent.kind === 'clarify') {
    if (intent.change === 'range') return refusing(turn, 'quantityOutOfRange', [id]);
    return intent.change === 'count' ? askHowMany(turn, id) : askWhich(turn, [id], true);
  }
  if (id !== target) return recovering(turn, UNUSABLE_REPLY);

  return pending.kind === 'howManyRemain'
    ? numberFrom(turn, intent, id, { parts: turn.sentence.parts, nouns: turn.sentence.nouns })
    : draftFrom(turn, intent, id, wordsAbout(joined(turn, pending), id));
}

/**
 * A proposed change from an answer to "How many should remain?". When the answer says one number
 * and the reply another, the reply cannot be used, and the question stays open. Without that, the
 * same question would be the second in a row, for a number the caller did say.
 */
function numberFrom(turn: Turn, intent: Draft, id: ItemId, words: WordsAboutItem): Outcome {
  const outcome = draftFrom(turn, intent, id, { ...words, counting: true });
  return outcome.resolution.kind === 'recover' && saysOneNumber(words)
    ? recovering(turn, UNUSABLE_REPLY)
    : outcome;
}

/** The words that began the task and the answer to the call's question, read as one sentence. */
const joined = (turn: Turn, pending: Pending): Sentence =>
  readSentence(readWords(`${pending.taskText}. ${turn.said.text}`, turn.said.nouns), turn.shelf);

/** A proposed change that the utterance's own words ask for. */
function drafted(turn: Turn, intent: Draft, target: ItemId, elsewhere: readonly ItemId[]): Outcome {
  const remembered = rememberedBy(turn);
  const about = aboutItem(turn.sentence, turn.shelf, target, remembered, elsewhere);
  const against = againstItem(turn, about);
  if (against !== null) return against;
  if (about.kind !== 'agreed') return recovering(turn, UNUSABLE_REPLY);
  if (turn.memory.pending?.kind === 'howManyRemain') {
    return numberFrom(turn, intent, target, about.words);
  }
  const outcome = draftFrom(turn, intent, target, about.words);
  // "Two coffees." is about how many, whatever the reply makes of it.
  if (
    turn.memory.pending === null &&
    outcome.resolution.kind === 'recover' &&
    sayOnlyHowMany(about.words)
  ) {
    return askHowMany(turn, target);
  }
  // "Remove coffee.", "Which coffee ...?", "Take the instant one.": the answer has a verb of its
  // own, and the words that began the task say what is to be done.
  const pending = turn.memory.pending;
  if (pending?.kind !== 'whichItem' || pending.asking || outcome.resolution.kind !== 'recover') {
    return outcome;
  }
  return draftFrom(turn, intent, target, wordsAbout(joined(turn, pending), target));
}

/**
 * One request, checked against the words, the memory and the line as it is now. In this order:
 * words that were not all heard make none; an answer that declines the call's question ends the
 * task; then the words must ask for something, about this item, and in this amount.
 */
function request(
  turn: Turn,
  intent: IntentRequest,
  target: ItemId | null,
  elsewhere: readonly ItemId[] = [],
): Outcome {
  // A number out of range may be what was taken out of the words: it is refused as such.
  const range = intent.kind === 'clarify' && intent.change === 'range';
  if (turn.heard === 'cut' || (turn.heard === 'redacted' && !range)) {
    return refusing(turn, 'notAllHeard');
  }
  if (declinesQuestion(turn)) return declined();
  const pending = turn.memory.pending;
  if (pending !== null && !asksItself(turn)) return answer(turn, pending, intent, target);
  if (intent.kind === 'clarify') return lacking(turn, intent, target, elsewhere);
  if (target === null) return recovering(turn, UNUSABLE_REPLY);
  return drafted(turn, intent, target, elsewhere);
}

/** What a proposed request asks for, as the call names one that it leaves. */
function whatOf(intent: IntentRequest): OtherRequest['what'] {
  switch (intent.kind) {
    case 'removeDraft':
      return 'remove';
    case 'reviewDraft':
      return intent.subject;
    case 'quantityDraft':
    case 'relativeQuantityDraft':
      return 'quantity';
    case 'clarify':
      return intent.change === 'item' ? null : 'quantity';
  }
}

/** The outcome with what else the sentence held; as it was when it held nothing else. */
function withBeside(outcome: Outcome, beside: Beside): Outcome {
  const { resolution } = outcome;
  if (beside.questions.length === 0 && beside.left.length === 0) return outcome;
  switch (resolution.kind) {
    case 'change':
    case 'clarify':
    case 'refuse':
    case 'recover':
      return { ...outcome, resolution: { ...resolution, beside } };
    default:
      return outcome;
  }
}

const leftRequest = (
  bill: Bill,
  what: LeftRequest['what'],
  ids: readonly ItemId[],
): LeftRequest => {
  const [item] = ids.length === 1 ? spokenItems(bill, ids) : [];
  return { what, item: item ?? null };
};

/** The items that "Which ... do you mean?" offers; none for any other resolution. */
const itemsOffered = (resolution: Resolution): readonly ItemId[] =>
  resolution.kind === 'clarify' && resolution.question.kind === 'whichItem'
    ? resolution.question.items.map(itemIdOf)
    : [];

/**
 * True when the words only answer the call's question. They hold no request but the one it belongs
 * to, and what else its sentence held was named when the question was asked.
 */
const onlyAnswers = (turn: Turn): boolean => turn.memory.pending !== null && !asksItself(turn);

/**
 * The requests that the words hold and the reply does not name, in the order said: none may be
 * dropped without a word. `mentioned` holds the items of everything else in the reply. What the
 * first request led to already speaks of some: a question of the items it offers, "not on the bill"
 * of the item it names, and a refusal or the recovery prompt of all of them, when the words name
 * other items than the first request does.
 */
function missedRequests(
  turn: Turn,
  { resolution }: Outcome,
  intent: IntentRequest,
  target: ItemId | null,
  mentioned: readonly ItemId[] = [],
): readonly OtherRequest[] {
  const { tasks } = turn.sentence;
  const named = target !== null && tasks.some(({ items }) => items.includes(target));
  if (!named && (resolution.kind === 'refuse' || resolution.kind === 'recover')) return [];
  const spokenOf = [...mentioned, ...itemsOffered(resolution)];
  const isOff = resolution.kind === 'refuse' && resolution.reason === 'notOnBill';
  if (isOff && target !== null) spokenOf.push(target);
  return otherRequests(turn.sentence, target, whatOf(intent)).filter(
    ({ items }) => !items.some((id) => spokenOf.includes(id)),
  );
}

/** One request in the reply. Any other one that the words hold is named as left. */
function oneRequest(turn: Turn, intent: IntentRequest, target: ItemId | null): Outcome {
  const outcome = request(turn, intent, target);
  if (onlyAnswers(turn)) return outcome;
  const left = missedRequests(turn, outcome, intent, target).map(({ what, items }) =>
    leftRequest(turn.bill, what, items),
  );
  return withBeside(outcome, { questions: [], more: false, left });
}

/** Another request of a sentence, with its place among the tasks of the words. */
interface PlacedRequest {
  readonly place: number;
  readonly left: LeftRequest;
}

/** True when the words name an item only to ask, tell or deny something of it. */
function onlySpeaksOf(turn: Turn, id: ItemId): boolean {
  const about = turn.sentence.tasks.filter(({ items }) => items.includes(id));
  const parts = about.flatMap((task) => task.parts);
  return (
    about.length > 0 &&
    !about.some((task) => task.asks) &&
    parts.some(({ kind }) => kind === 'question' || kind === 'told' || kind === 'negation')
  );
}

/**
 * The requests of a sentence after the first, in the order said: those of the reply, and those that
 * only the words hold. A request of the reply that names no item is told of by the words when they
 * hold one that the reply does not name; what neither says stays open.
 */
function leftOf(
  turn: Turn,
  outcome: Outcome,
  requests: readonly [IntentRequest, ...IntentRequest[]],
  targetOf: (one: IntentRequest) => ItemId | null,
  asked: readonly ItemId[],
): readonly LeftRequest[] {
  const [first, ...rest] = requests;
  const target = targetOf(first);
  const mentioned = [...rest.map(targetOf).filter((id) => id !== null), ...asked];
  const missed = [...missedRequests(turn, outcome, first, target, mentioned)];
  const { tasks } = turn.sentence;
  const placeOf = (ids: readonly ItemId[]): number =>
    tasks.findIndex(({ items }) => items.some((id) => ids.includes(id)));
  const placed: PlacedRequest[] = [];
  const place = (what: LeftRequest['what'], ids: readonly ItemId[]): void => {
    const at = placeOf(ids);
    const before = placed.at(-1)?.place ?? 0;
    placed.push({ place: at < 0 ? before : at, left: leftRequest(turn.bill, what, ids) });
  };
  for (const one of rest) {
    const id = targetOf(one);
    const what = whatOf(one);
    if (id === null) {
      const at = missed.findIndex(
        (said) => what === null || said.what === null || isSameTask(said.what, what),
      );
      const [said] = at < 0 ? [] : missed.splice(at, 1);
      place(what ?? said?.what ?? null, said?.items ?? []);
    } else if (!(id === target && what === whatOf(first)) && !onlySpeaksOf(turn, id)) {
      place(what, [id]);
    }
  }
  for (const { what, items } of missed) place(what, items);
  return placed.toSorted((one, other) => one.place - other.place).map(({ left }) => left);
}

/**
 * The requests of a reply in the order of the caller's words. One whose place the words do not show
 * stays behind the one before it in the reply.
 */
function inOrderSaid(
  turn: Turn,
  requests: readonly IntentRequest[],
  targetOf: (one: IntentRequest) => ItemId | null,
): readonly IntentRequest[] {
  let last = -1;
  const placed = requests.map((one) => {
    const place = placeOf(turn.sentence, targetOf(one), whatOf(one));
    if (place >= 0) last = place;
    return { one, place: last };
  });
  return placed.toSorted((one, other) => one.place - other.place).map(({ one }) => one);
}

/**
 * Several tasks in one sentence, a request among them: the first request in the caller's words,
 * exactly as if it had been said alone, with the questions to answer before it and the other
 * requests, which are only named.
 */
function several(
  turn: Turn,
  intent: Extract<Intent, { kind: 'several' }>,
  itemOf: (ref: IntentRef | undefined) => ItemId | null,
): Outcome {
  const targetOf = (one: IntentRequest): ItemId | null => ('ref' in one ? itemOf(one.ref) : null);
  const [first, ...rest] = inOrderSaid(turn, intent.requests, targetOf);
  if (first === undefined) return recovering(turn, UNUSABLE_REPLY);
  const target = targetOf(first);
  const named = rest.map(targetOf).filter((id) => id !== null);
  const others = named.filter((id) => id !== target);
  const outcome = request(turn, first, target, others);
  // An answer to the call's question may hold a question of its own, and no other request. Without
  // one, the questions of the reply are those of the sentence that the call has answered before.
  const answers = onlyAnswers(turn);
  if (answers && !turn.sentence.parts.some(({ kind }) => kind === 'question')) return outcome;

  const asked = askedQuestions(intent.questions, itemOf);
  const requested = target === null ? others : [target, ...others];
  const { questions, more } = questionsAmong(asked, requested, questionWords(turn));
  const askedOf = asked.flatMap(({ ids }) => ids);
  const left = answers ? [] : leftOf(turn, outcome, [first, ...rest], targetOf, askedOf);
  return withBeside(outcome, { questions, more, left });
}

/** The questions of a reply, with their references looked up. */
const askedQuestions = (
  questions: readonly ProposedQuestion[],
  itemOf: (ref: IntentRef | undefined) => ItemId | null,
): AskedQuestion[] =>
  questions.map(({ ask, of, refs, number }) => ({
    ask,
    of,
    ids: refs.map(itemOf).filter((id) => id !== null),
    number,
  }));

/* ------------------------------------------------------------------------------------------ *
 * One reply
 * ------------------------------------------------------------------------------------------ */

/** The resolution of a reply, with the bill as it is now. */
function decide(reply: Reply, keyFor: (ref: IntentRef) => ItemId | undefined, turn: Turn): Outcome {
  if (!reply.ok) return recovering(turn, recoverFrom(reply.failure));
  const shape = checkShape(reply.intent, keyFor);
  if (!shape.ok) return recovering(turn, UNUSABLE_REPLY);
  const { intent, target } = shape;
  const itemOf = (ref: IntentRef | undefined): ItemId | null =>
    ref === undefined ? null : (keyFor(ref) ?? null);

  // An answer that declines the call's question declines it, however the reply reads it.
  if ((intent.kind === 'clarify' || intent.kind === 'unsupported') && declinesQuestion(turn)) {
    return declined();
  }
  // Words that name only items off the bill are never turned into an item on it.
  if (turn.mentions.offBill.length > 0 && endsOffBill(intent)) {
    return refusing(turn, 'notOnBill', turn.mentions.offBill);
  }

  switch (intent.kind) {
    case 'help':
    case 'repeat':
      return unchanged(turn, { kind: intent.kind });
    case 'stopWatch':
      return ending(turn, { kind: 'stopWatch' });
    case 'alerts':
      return ending(turn, alertsOf(intent));
    case 'reading':
      return ending(turn, { kind: 'reading', level: intent.level });
    case 'finish':
      return ending(turn, FINISH);
    case 'unsupported':
      return ending(turn, UNSUPPORTED);
    case 'clarify':
      return intent.change === undefined ? clarification(turn) : oneRequest(turn, intent, target);
    case 'query':
      return query(turn, intent, target);
    case 'watch':
      return target === null ? recovering(turn, UNUSABLE_REPLY) : watch(turn, target);
    case 'quantityDraft':
    case 'relativeQuantityDraft':
    case 'removeDraft':
    case 'reviewDraft':
      return oneRequest(turn, intent, target);
    case 'questions': {
      const asked = askedQuestions(intent.questions, itemOf);
      const [only] = asked;
      return asked.length === 1 && only !== undefined
        ? oneQuestion(turn, aboutOneItem(turn, only))
        : severalQuestions(turn, asked);
    }
    case 'several':
      return several(turn, intent, itemOf);
  }
}

/**
 * The resolution of a reply when the view cannot give facts: only what needs no fact about the
 * bill goes ahead. Everything else is "no facts now". A reference is still one that was sent: a
 * reply with any other cannot be used, whatever the view can give.
 */
function withoutFacts(reply: Reply, keyFor: (ref: IntentRef) => ItemId | undefined): Resolution {
  if (!reply.ok) return recoverFrom(reply.failure);
  const shape = checkShape(reply.intent, keyFor);
  if (!shape.ok) return UNUSABLE_REPLY;
  const intent = shape.intent;
  switch (intent.kind) {
    case 'help':
    case 'repeat':
    case 'stopWatch':
      return { kind: intent.kind };
    case 'alerts':
      return alertsOf(intent);
    case 'reading':
      return { kind: 'reading', level: intent.level };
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

/* ------------------------------------------------------------------------------------------ *
 * What the model is sent
 * ------------------------------------------------------------------------------------------ */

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

/** The items of `known`, most relevant first: those the words name, then those remembered. */
function inOrder(
  known: Iterable<ItemId>,
  named: readonly ItemId[],
  memory: Memory,
): readonly ItemId[] {
  const all = new Set(known);
  const first = [...named, ...(memory.pending?.items ?? []), ...(memory.recent?.items ?? [])];
  return [...new Set([...first.filter((id) => all.has(id)), ...all])];
}

const labelled = (bill: Bill, ids: readonly ItemId[]): IntentCandidateInput<ItemId>[] =>
  ids.flatMap((id) => {
    const item = bill.items.get(id);
    return item === undefined ? [] : [{ key: id, label: labelOf(item) }];
  });

/**
 * The candidates: only lines on the bill, most relevant first: the items the words name, those
 * of the pending question, those of the latest reference, then the rest in register order.
 */
const candidatesFor = (
  bill: Bill,
  mentions: Mentions,
  memory: Memory,
): IntentCandidateInput<ItemId>[] =>
  labelled(bill, inOrder(bill.lines.keys(), mentions.onBill, memory));

/**
 * The items the store sells that have no line on the bill, in the same order; undefined when the
 * store's list could not be read. Only their labels go out: no price, and nothing of an offer.
 */
function storeItemsFor(
  bill: Bill,
  mentions: Mentions,
  memory: Memory,
): IntentCandidateInput<ItemId>[] | undefined {
  const { store } = bill.facts;
  if (store === null) return undefined;
  const ids = store.map(({ item }) => itemIdOf(item)).filter((id) => !bill.lines.has(id));
  return labelled(bill, inOrder(ids, mentions.offBill, memory));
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
    const resolution = withoutFacts(reply, (ref) => built.keyFor(ref));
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
    const redacted = heard.includes(REDACTION_MARKER);
    // The words as they are kept for a later turn. When they are not all that was said (a long
    // utterance is cut shorter for a later turn), an answer never completes a request with them.
    const text = turnText(input.utterance);
    // The kept words, when the cut to the length of an earlier turn shortened them: they never go
    // to the model again (see `turnsFor`). Kept words are whole when they are all the words read
    // now, and those are all the words said.
    const shortened = whole && text === said.text ? undefined : text;
    const mentions = mentionsIn(said, items, (id) => bill.lines.has(id));
    // A new task drops the pending question and the assumption that came with it.
    const working = startsNewTask(before, mentions) ? EMPTY_MEMORY : before;

    const storeItems = storeItemsFor(bill, mentions, working);
    const built = buildIntentContext<ItemId>({
      utterance: input.utterance,
      candidates: candidatesFor(bill, mentions, working),
      ...(storeItems === undefined ? {} : { storeItems }),
      recentTurns: turnsFor(working, input.utterance, (kept) => memory.wasShortened(kept)),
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
      const resolution = withoutFacts(reply, (ref) => built.keyFor(ref));
      memory.commit(ticket, memoryWithoutFacts(kept, view, resolution));
      return resolution;
    }
    const billNow = billOf(view);
    const shelf = shelfOf(billNow);
    const turn: Turn = {
      said,
      heard: !whole ? 'cut' : redacted ? 'redacted' : 'all',
      text,
      partly: !whole || redacted || text !== said.text,
      bill: billNow,
      shelf,
      mentions: mentionsIn(said, shelf.items, shelf.isOnBill),
      sentence: readSentence(said, shelf),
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
