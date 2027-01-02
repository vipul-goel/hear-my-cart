import {
  INTENT_FAILURES,
  LINE_TOPICS,
  type Intent,
  type IntentFailure,
  type IntentRef,
  type IntentRequest,
  type LineTopic,
  type OpenQuestion as ProposedQuestion,
  type RequestTopic,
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
  TopicToRaise,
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
import {
  asksOnlyOfALine,
  asksToHave,
  countOfAddition,
  holdsBack,
  isAddQuantity,
  itemOfTopic,
  itemToHave,
  itemsOfAddition,
  kindToHave,
  namesNone,
  namesOtherItem,
  onlyConfirms,
  placesOfTopic,
  refusesTopic,
  saysSeveral,
  meansMoreThanOne,
  unitWishes,
  wordsOfAddition,
} from './cashier.js';
import { billOf, itemIdOf, spokenItems, type Bill, type ItemId } from './items.js';
import {
  inItsPlace,
  itemOfQuestion,
  plainQuestions,
  type PlainQuestion,
} from './plain-question.js';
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
  NOT_UNDERSTOOD,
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
import { isNumber, set } from './sentence-words.js';
import { clarifyText } from './spoken.js';
import {
  aboutItem,
  asksForChange,
  isSameTask,
  namesByName,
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
 * sentences or verbs is a condition for a change. A request that changes no line is given only as
 * it was proposed too (`forCashier`): an item of the store is added only when the reply itself holds
 * the addition of that very item, with the number of that proposal, and a topic for the cashier is
 * about the item that the reply names for it, or about none. The caller's own words can refuse such
 * a proposal or have a question asked, and never make a request of their own: words that ask to
 * have an item of the store, with no addition of it in the reply, are asked for again
 * (`askedToHave`). An answer to the call's own question which item is to be added is no addition
 * when it denies the item or puts it off (`afterQuestionToAdd`). The resolver never drafts, sends or
 * changes anything; it only says what the utterance leads to, and every request is read back before
 * a yes can send it. Nothing the caller or the model said is logged or spoken.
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
 * The refusal of a number that an item to be added cannot have. An addition takes one to ninety-nine,
 * so its line does not say zero (`Resolution.toAdd`).
 */
function refusingToAdd(turn: Turn, ids: readonly ItemId[]): Outcome {
  const [item] = ids.length === 1 ? spokenItems(turn.bill, ids) : [];
  const reason: ResolveRefusal = 'quantityOutOfRange';
  return ending(turn, { kind: 'refuse', reason, item: item ?? null, toAdd: true }, ids);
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
 * The item of a question that the data cannot answer. The call offers to ask the cashier about it, so
 * it is found as the item of a topic for the cashier is (`itemOfTopic`): the single item of the
 * reply, as far as the caller's words bear it out, and never one that only the words or the memory
 * give. None when the reply gives none or several, when the words fit several on the bill (`fits`),
 * and when they ask about another one on the bill, beside that item or in its place ("is the tea, no,
 * sorry, the bread fresh"). An item that they only deny is not asked about.
 */
function itemWithoutData(
  turn: Turn,
  { ids }: AskedQuestion,
  fits: readonly ItemId[],
): readonly ItemId[] {
  const [proposed] = ids;
  if (proposed === undefined || ids.length > 1 || fits.length > 1) return [];
  const askedOf = turn.sentence.tasks
    .filter(({ byUnit, parts }) => !byUnit && parts.some(({ kind }) => kind !== 'negation'))
    .flatMap(({ items }) => items);
  if (askedOf.some((id) => id !== proposed && turn.bill.lines.has(id))) return [];
  const id = itemOfTopic(turn.sentence, turn.shelf, proposed, rememberedBy(turn));
  return id === null ? [] : [id];
}

/**
 * A question that stands alone. One fact of one line on the bill is a `query`; every other question
 * is an open one, also about an item that is not on the bill. A question that the data cannot answer
 * is never asked back about: when the words leave its item open, it is about none, and the answer is
 * the same short line. Its item is the one to ask the cashier about (`itemWithoutData`), while the
 * call remembers the items of the words as after every other question.
 */
function oneQuestion(turn: Turn, question: AskedQuestion): Outcome {
  const asked = needsItems(question)
    ? itemsOfOne(question.ids, questionWords(turn))
    : { kind: 'items' as const, ids: [] };
  if (asked.kind === 'which' && question.ask !== 'noData') {
    return askWhich(turn, asked.items, readsAsChange(turn));
  }
  const found = asked.kind === 'which' ? [] : asked.ids;
  const ids =
    question.ask === 'noData'
      ? itemWithoutData(turn, question, asked.kind === 'which' ? asked.items : [])
      : found;
  return answering(turn, question, ids, found);
}

/** The answer to one question about these items. `spokenOf` are those that the call then remembers. */
function answering(
  turn: Turn,
  question: AskedQuestion,
  ids: readonly ItemId[],
  spokenOf: readonly ItemId[],
): Outcome {
  const [only] = ids;
  const line = ids.length === 1 && only !== undefined ? turn.bill.lines.get(only) : undefined;
  const field = lineFactOf(question.ask);
  if (line !== undefined && field !== null) {
    const asked: Question = { field, lineId: line.lineId };
    return ending(turn, { kind: 'query', question: asked }, spokenOf);
  }
  const questions = [openQuestion(question, ids, turn.bill)];
  return ending(turn, { kind: 'questions', questions, more: false }, spokenOf);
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

/** The questions of a reply that holds nothing else. */
function onlyQuestions(turn: Turn, asked: readonly AskedQuestion[]): Outcome {
  const [only, ...more] = asked;
  return only !== undefined && more.length === 0
    ? oneQuestion(turn, aboutOneItem(turn, only))
    : severalQuestions(turn, asked);
}

/* ------------------------------------------------------------------------------------------ *
 * Questions that the reply proposes as a request for the cashier
 * ------------------------------------------------------------------------------------------ */

/** True for a proposal to ask the cashier a question about an item. */
const isItemQuestion = (
  one: IntentRequest,
): one is Extract<IntentRequest, { kind: 'topicDraft' }> =>
  one.kind === 'topicDraft' && one.topic === 'itemQuestion';

/** The questions that ask how many there are. */
const COUNTING: ReadonlySet<AskedQuestion['ask']> = new Set([
  'quantity',
  'unitCount',
  'itemCount',
  'mostUnits',
]);

/**
 * How many there are of the item that the reply proposes, as a question that stands alone. No number
 * is told when the words fit another item, or when neither they nor the memory bear out the proposed
 * one (`itemOfQuestion`): it would be about an item that the reply did not give, or a guess. The
 * caller is then asked which item, of those that the words name.
 */
function howManyOf(turn: Turn, question: PlainQuestion): Outcome {
  const { onBill, offBill } = mentionsMeant(turn);
  const fits = onBill.length > 0 ? onBill : offBill;
  const id = itemOfQuestion(turn.sentence, turn.shelf, question, rememberedBy(turn));
  if (id === null || fits.some((other) => other !== id)) return askWhich(turn, fits, false);
  return answering(turn, { ask: 'quantity', of: 'named', ids: [id], number: 0 }, [id], [id]);
}

/**
 * The topics "a question about an item" of a reply, read as the questions that the words ask: words
 * that are only a question ask the call, and nobody asked for the cashier (`plainQuestions`). They are
 * answered like any question of the reply, each in its place, and what else the reply holds is taken
 * up as if the topics had not been in it. Null when they stay topics: the words hold more than a
 * question, want somebody asked, were not all heard, or decline a question of the call.
 */
function asQuestions(
  turn: Turn,
  intent: Intent,
  itemOf: (ref: IntentRef | undefined) => ItemId | null,
): Outcome | null {
  if (intent.kind !== 'several' && intent.kind !== 'topicDraft') return null;
  const requests: readonly IntentRequest[] = intent.kind === 'several' ? intent.requests : [intent];
  const topics = requests.filter(isItemQuestion);
  if (topics.length === 0 || turn.heard !== 'all' || declinesQuestion(turn)) return null;
  const others = requests.filter((one) => !isItemQuestion(one));
  const beside = intent.kind === 'several' ? askedQuestions(intent.questions, itemOf) : [];
  const plain = plainQuestions(
    turn.sentence,
    turn.shelf,
    topics.map(({ ref }) => itemOf(ref)),
    {
      requests: others.map((one) => ('ref' in one ? itemOf(one.ref) : null)),
      questions: beside.length,
      askedAbout: beside.flatMap(({ ids }) => ids),
      counts: beside.some(({ ask }) => COUNTING.has(ask)),
    },
  );
  if (plain === null) return null;

  const [first, ...more] = plain;
  if (first !== undefined && others.length + beside.length + more.length === 0) {
    const { ask, proposed } = first;
    const ids = proposed === null ? [] : [proposed];
    return ask === 'quantity'
      ? howManyOf(turn, first)
      : oneQuestion(turn, { ask, of: 'named', ids, number: 0 });
  }
  const asked = plain.reduce<readonly AskedQuestion[]>((all, one) => {
    const id = itemOfQuestion(turn.sentence, turn.shelf, one, rememberedBy(turn));
    const about = id === null ? { ids: [], unclear: true as const } : { ids: [id] };
    const question: AskedQuestion = { ask: one.ask, of: 'named', number: 0, ...about };
    return inItsPlace(turn.sentence, all, question, one.part, beside.length + plain.length);
  }, beside);
  return others.length === 0 ? onlyQuestions(turn, asked) : several(turn, others, asked, itemOf);
}

/* ------------------------------------------------------------------------------------------ *
 * Requests
 * ------------------------------------------------------------------------------------------ */

/** True for the two topics that can be about a line of the bill. */
const isLineTopic = (topic: RequestTopic): topic is LineTopic =>
  (LINE_TOPICS as readonly RequestTopic[]).includes(topic);

/** A proposed request for the cashier that changes no line: an item to add, or a topic. */
type CashierIntent = Extract<IntentRequest, { kind: 'addDraft' | 'topicDraft' }>;

/** A proposed change or review of a line. */
type Draft = Exclude<IntentRequest, { kind: 'clarify' } | CashierIntent>;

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
  if (line === undefined) {
    // "Add 150 filter coffees" as a quantity: more of an item of the store than a request can hold.
    const tooMany =
      intent.kind === 'quantityDraft' &&
      asksToHaveOffBill(turn, id) &&
      countOfAddition(words, intent.absoluteQuantity) === 'outOfRange';
    return tooMany ? refusingToAdd(turn, [id]) : refusing(turn, 'notOnBill', [id]);
  }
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
 * of the other requests of the same sentence, which are not asked about. Words that ask to have a
 * thing and fit an item off the bill by its counting unit alone name no item: "add a bag" is not
 * said to be about rice that is not on the bill.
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
  const byUnitAlone = ({ byUnit, items }: (typeof wanted)[number]): boolean =>
    byUnit && !items.some((id) => turn.bill.lines.has(id)) && asksToHave(turn.sentence, items);
  const ids = [...new Set(wanted.flatMap((task) => (byUnitAlone(task) ? [] : task.items)))];
  if (ids.length === 0) return rememberedBy(turn);
  const on = ids.filter((id) => turn.bill.lines.has(id));
  return on.length === 0 ? { kind: 'notOnBill', ids } : { kind: 'ask', items: on };
}

/** These items in the order the bill knows them: those on the bill first, in register order. */
const inCatalogOrder = (bill: Bill, ids: readonly ItemId[]): readonly ItemId[] =>
  [...bill.items.keys()].filter((id) => ids.includes(id));

/** Those of the items that the store sells and that have no line on the bill, in that order. */
function soldOffBill(bill: Bill, ids: readonly ItemId[]): readonly ItemId[] {
  const { store } = bill.facts;
  if (store === null) return [];
  const sold = new Set(store.map(({ item }) => itemIdOf(item)));
  return inCatalogOrder(bill, ids).filter((id) => sold.has(id) && !bill.lines.has(id));
}

/**
 * True when the words ask to have this item and name it by a word of its name, and it is an item of
 * the store that has no line on the bill (`itemToHave`, read for this item alone: what the same
 * words ask of other items does not change it).
 */
function asksToHaveOffBill(turn: Turn, id: ItemId): boolean {
  const others = turn.shelf.items.map((item) => item.id).filter((other) => other !== id);
  return (
    soldOffBill(turn.bill, [id]).length > 0 && itemToHave(turn.sentence, turn.shelf, others) === id
  );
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
    if (!turn.bill.lines.has(target)) {
      // "Add 150 filter coffees": more of an item the store sells than a request can hold.
      const tooMany = intent.change === 'range' && asksToHaveOffBill(turn, target);
      return tooMany ? refusingToAdd(turn, [target]) : refusing(turn, 'notOnBill', [target]);
    }
    if (intent.change === 'range') return refusing(turn, 'quantityOutOfRange', [target]);
    return askHowMany(turn, target);
  }
  const wanted = itemsWanted(turn, elsewhere);
  if (wanted.kind === 'nothing') return recovering(turn, UNUSABLE_REPLY);
  if (wanted.kind === 'notARequest') {
    return noRequest(turn, turn.mentions.onBill);
  }
  if (wanted.kind === 'notOnBill') {
    // "Add a coffee", with no coffee on the bill and two that the store sells: the caller is asked
    // which one, as for the items of the bill.
    const sold = soldOffBill(turn.bill, wanted.ids);
    const open =
      intent.change === 'item' &&
      sold.length > 1 &&
      sold.length === wanted.ids.length &&
      asksToHave(turn.sentence, sold);
    if (open) return askWhich(turn, sold, true);
    // "Add 150 filter coffees", as above, when the reply names no item.
    const [only] = wanted.ids;
    const tooMany =
      intent.change === 'range' &&
      wanted.ids.length === 1 &&
      only !== undefined &&
      asksToHaveOffBill(turn, only);
    return tooMany ? refusingToAdd(turn, wanted.ids) : refusing(turn, 'notOnBill', wanted.ids);
  }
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
  intent: Exclude<IntentRequest, CashierIntent>,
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
  const answers = pending !== null && !asksItself(turn);
  if (!answers && asksForMore(intent)) {
    const kind = oneOfAKind(turn, target, elsewhere);
    if (kind !== null) return askWhich(turn, kind, true);
  }
  if (intent.kind === 'addDraft' || intent.kind === 'topicDraft') {
    return forCashier(turn, intent, target, elsewhere);
  }
  if (pending !== null && answers) return answer(turn, pending, intent, target);
  if (intent.kind === 'clarify') return lacking(turn, intent, target, elsewhere);
  if (target === null) return recovering(turn, UNUSABLE_REPLY);
  return drafted(turn, intent, target, elsewhere);
}

/**
 * True for a proposal that something is to be there, or more of it: an addition, a quantity, a change
 * upwards, and a request that lacks its item or its count. Words that fit an item on the bill and
 * another that the store sells are asked about under each of these forms (`oneOfAKind`). A removal
 * and a check are not such.
 */
function asksForMore(intent: IntentRequest): boolean {
  switch (intent.kind) {
    case 'addDraft':
    case 'clarify':
      return true;
    case 'quantityDraft':
      return intent.absoluteQuantity > 0;
    case 'relativeQuantityDraft':
      return intent.delta > 0;
    default:
      return false;
  }
}

/**
 * "Add a coffee", with one coffee on the bill and another that the store sells beside it: the words
 * fit both, so the caller is asked which, whichever of them the reply names and whatever form it has
 * (`kindToHave`). The items to offer, those on the bill first; null when the words are not such, or
 * the reply is about an item that they do not fit.
 */
function oneOfAKind(
  turn: Turn,
  target: ItemId | null,
  elsewhere: readonly ItemId[],
): readonly ItemId[] | null {
  const fits = kindToHave(turn.sentence, turn.shelf, elsewhere);
  if (fits.length === 0 || (target !== null && !fits.includes(target))) return null;
  const onBill = fits.filter((id) => turn.bill.lines.has(id));
  const sold = soldOffBill(turn.bill, fits);
  return onBill.length > 0 && sold.length > 0
    ? inCatalogOrder(turn.bill, [...onBill, ...sold])
    : null;
}

/**
 * A proposed request for the cashier that changes no line, after the checks of every request
 * (`request`). It is read back as proposed, or not at all:
 * - an item to add that has a line on the bill is no addition: it is so many more of that item, a
 *   relative change, with every check that one gets;
 * - an item of the store with no line on the bill is an addition of the proposed count, unless the
 *   caller's own words are no request (`wordsOfAddition`), fit other items as well, which is asked
 *   about (`itemsOfAddition`), or say another count (`countOfAddition`). It is refused as not on
 *   the bill only when all that the words ask of the item can be asked of a line alone: that it
 *   goes, or that it is checked (`asksOnlyOfALine`);
 * - a topic is about the item that the reply names for it, when it is one of the two topics that
 *   can be about a line, the caller's words bear that item out (`topicItem`) and it has a line on
 *   the bill; otherwise it is about no item. When the words name another item for it than the reply
 *   does, nothing is read back and the caller is asked to say it again (`namesOtherItem`). Words
 *   that only confirm or approve ask the cashier for nothing (`onlyConfirms`).
 * Words that only answer a question of the call are read with the words that began the task.
 */
function forCashier(
  turn: Turn,
  intent: CashierIntent,
  target: ItemId | null,
  elsewhere: readonly ItemId[],
): Outcome {
  const pending = turn.memory.pending;
  const answered = pending !== null && !asksItself(turn) ? pending : null;
  if (answered?.partly === true) return refusing(turn, 'notAllHeard');
  const sentence = answered === null ? turn.sentence : joined(turn, answered);

  if (intent.kind === 'topicDraft') {
    // "Yes please", "send it", "I confirm, go ahead": words that only confirm ask for nothing. A
    // question of the call that they do not answer stays open.
    if (onlyConfirms(turn.sentence)) {
      return answered === null ? ending(turn, UNSUPPORTED) : recovering(turn, UNUSABLE_REPLY);
    }
    const { topic } = intent;
    const about = isLineTopic(topic) ? topicItem(turn, sentence, target) : null;
    const line = about === null ? undefined : turn.bill.lines.get(about);
    const named = about === null ? [] : [about];
    if (answered?.asking === true || refusesTopic(sentence)) return noRequest(turn, named);
    // "Ask the cashier about the tea", proposed as a question about the rice: neither is read back.
    if (namesOtherItem(sentence, turn.shelf, target, elsewhere)) {
      return recovering(turn, UNUSABLE_REPLY);
    }
    const raised: TopicToRaise =
      line !== undefined && isLineTopic(topic)
        ? { topic, lineId: line.lineId }
        : { topic, lineId: null };
    return ending(turn, { kind: 'cashier', asked: { kind: 'topic', topic: raised } }, named);
  }

  if (target === null) return recovering(turn, UNUSABLE_REPLY);
  if (turn.bill.lines.has(target)) {
    const more: Draft = { kind: 'relativeQuantityDraft', ref: intent.ref, delta: intent.quantity };
    return answered === null
      ? drafted(turn, more, target, elsewhere)
      : answer(turn, answered, more, target);
  }
  if (!turn.bill.items.has(target)) return recovering(turn, UNUSABLE_REPLY);
  if (answered?.asking === true) return refusing(turn, 'notARequest', [target]);
  return addition(turn, sentence, target, intent.quantity, elsewhere, answered);
}

/**
 * The item of a proposed topic that can be about a line: the item of the proposal, when the words
 * name it, or name no item and point at it by what the call remembers (`itemOfTopic`), and it has a
 * line on the bill. Null in every other case, and never another item.
 */
function topicItem(turn: Turn, sentence: Sentence, target: ItemId | null): ItemId | null {
  const id = itemOfTopic(sentence, turn.shelf, target, rememberedBy(turn));
  return id !== null && turn.bill.lines.has(id) ? id : null;
}

/**
 * An addition of an item of the store that has no line on the bill, as it was proposed: that item
 * with that count, once the caller's own words bear it out: they ask for it (`wordsOfAddition`), do
 * not only ask what can be asked of a line alone, which is refused as not on the bill
 * (`asksOnlyOfALine`), fit no other item as well, which is asked about (`itemsOfAddition`), and say
 * that count (`countOfAddition`). A count that does not follow from them is never altered to fit.
 * `answered` is the question of the call that the words only answer, or null: then `sentence` holds
 * the words that began the task too, and an answer that asks or tells something chooses no item.
 */
function addition(
  turn: Turn,
  sentence: Sentence,
  target: ItemId,
  quantity: number,
  elsewhere: readonly ItemId[],
  answered: Pending | null,
): Outcome {
  const item = turn.bill.items.get(target);
  if (item === undefined) return recovering(turn, UNUSABLE_REPLY);
  switch (wordsOfAddition(sentence, target)) {
    case 'notARequest':
      return refusing(turn, 'notARequest', [target]);
    case 'nothing':
      return recovering(turn, UNUSABLE_REPLY);
    case 'asks':
      break;
  }
  // "Is there filter coffee?" and "I already took a filter coffee", in answer to "Which coffee do
  // you mean?": the answer asks or tells something, as for an item of the bill (`answer`). Nothing
  // is read back, and the question stays open. Words that put the item off are declined later.
  const states = statesSomething(turn.sentence) && !onlySaysYes(turn.said, turn.sentence);
  if (answered !== null && states && !holdsBack(everyWord(turn))) {
    return recovering(turn, UNUSABLE_REPLY);
  }
  // "Remove the filter coffee" and "check the price of the filter coffee", proposed as an addition
  // of it: the words speak of a line, and the item is not on the bill. An answer to the call's
  // question is about the items that the question offered, when the item is one of them.
  const offered = answered?.items.includes(target) === true ? answered.items : [target];
  if (asksOnlyOfALine(sentence, offered)) return refusing(turn, 'notOnBill', [target]);
  // The words decide which item it is, as for an item of the bill: "add a coffee" fits each coffee
  // the store sells, whichever one was proposed.
  const meant = itemsOfAddition(sentence, target, elsewhere);
  if (meant.length > 1) return askWhich(turn, inCatalogOrder(turn.bill, meant), true);
  switch (countOfAddition(wordsAbout(sentence, target), quantity)) {
    case 'ok':
      break;
    case 'outOfRange':
      return refusingToAdd(turn, [target]);
    case 'price':
      return refusing(turn, 'noOwnPrice', [target]);
    case 'notARequest':
      return refusing(turn, 'notARequest', [target]);
    case 'unusable':
      return recovering(turn, UNUSABLE_REPLY);
  }
  // Only a whole number from one to ninety-nine is ever read back.
  if (!isAddQuantity(quantity)) return recovering(turn, UNUSABLE_REPLY);
  const { sku, variant } = item;
  // The item is not on the bill, so it does not become what "it" means afterwards.
  return ending(turn, {
    kind: 'cashier',
    asked: { kind: 'addition', item: { sku, variant }, quantity },
  });
}

/** What a proposed request asks for, as the call names one that it leaves. */
function whatOf(intent: IntentRequest): LeftRequest['what'] {
  switch (intent.kind) {
    case 'removeDraft':
      return 'remove';
    case 'reviewDraft':
      return intent.subject;
    case 'quantityDraft':
    case 'relativeQuantityDraft':
      return 'quantity';
    case 'addDraft':
      return 'add';
    case 'topicDraft':
      return 'cashier';
    case 'clarify':
      return intent.change === 'item' ? null : 'quantity';
  }
}

/**
 * The same as the caller's words tell requests apart: an item to add is asked for as a quantity is
 * ("two more coffees"), and the words have no mark of a topic.
 */
function taskOf(intent: IntentRequest): OtherRequest['what'] {
  const what = whatOf(intent);
  if (what === 'add') return 'quantity';
  return what === 'cashier' ? null : what;
}

/** The outcome with what else the sentence held; as it was when it held nothing else. */
function withBeside(outcome: Outcome, beside: Beside): Outcome {
  const { resolution } = outcome;
  if (beside.questions.length === 0 && beside.left.length === 0) return outcome;
  switch (resolution.kind) {
    case 'change':
    case 'cashier':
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
  topic?: RequestTopic,
): LeftRequest => {
  const [item] = ids.length === 1 ? spokenItems(bill, ids) : [];
  return { what, item: item ?? null, ...(topic === undefined ? {} : { topic }) };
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
 *
 * Words that fit an item by its counting unit alone name no item. They are told of as a request of
 * their own only when nothing else can be what they ask for: not when they may be the words of a
 * topic for the cashier that the reply holds (`topics`, `placesOfTopic`: "two bags" beside a request
 * for a bag, "a packet of biscuits" beside one for an item that the store does not list), not when
 * they are a wish for a thing of the cashier's, which is told of as that (`wishesLeft`), and not
 * when they are the request that is asked about (`isTheRequest`).
 */
function missedRequests(
  turn: Turn,
  { resolution }: Outcome,
  intent: IntentRequest,
  target: ItemId | null,
  mentioned: readonly ItemId[] = [],
  topics: readonly RequestTopic[] = [],
): readonly OtherRequest[] {
  const { tasks } = turn.sentence;
  const named = target !== null && tasks.some(({ items }) => items.includes(target));
  if (!named && (resolution.kind === 'refuse' || resolution.kind === 'recover')) return [];
  const spokenOf = [...mentioned, ...itemsOffered(resolution)];
  const isOff = resolution.kind === 'refuse' && resolution.reason === 'notOnBill';
  if (isOff && target !== null) spokenOf.push(target);
  const ofCashier = new Set([
    ...unitWishes(turn.sentence).map(({ place }) => place),
    ...topics.flatMap((topic) => placesOfTopic(turn.sentence, topic)),
  ]);
  const ofItsOwn = (place: number): boolean =>
    !ofCashier.has(place) && !isTheRequest(turn, intent, target, place);
  return otherRequests(turn.sentence, target, taskOf(intent)).filter(
    ({ items, byUnit, place }) =>
      !items.some((id) => spokenOf.includes(id)) && (!byUnit || ofItsOwn(place)),
  );
}

/**
 * True when a request of the reply that names no item is about the words at this place, which name
 * none either, since no other words of the sentence ask for something of an item: "add a bag" alone
 * is the request that is asked about, and no other one beside it.
 */
function isTheRequest(
  turn: Turn,
  intent: IntentRequest,
  target: ItemId | null,
  place: number,
): boolean {
  if (intent.kind === 'topicDraft' || target !== null) return false;
  return !turn.sentence.tasks.some(
    (task, at) => at !== place && task.asks && task.items.length > 0 && !task.byUnit,
  );
}

/** The items that a request of the words names: none when they fit them by a counting unit alone. */
const namedBy = ({ items, byUnit }: OtherRequest): readonly ItemId[] => (byUnit ? [] : items);

/**
 * The requests that the words hold beside a topic for the cashier, when the reply holds that topic
 * alone. The words have no mark of a topic, so only what is surely another request is told apart
 * from it: words that say what they ask for (a removal, a quantity, a check) of an item that they
 * name and that the topic is not about, or of a counted thing that cannot be the topic's
 * (`missedRequests`). "Remove the tea and I need a bag", with only the bag in the reply, names the
 * removal. A topic that can be about an item and has none may be about any item of the words:
 * nothing is told apart from it.
 */
function besideTopic(
  turn: Turn,
  outcome: Outcome,
  intent: Extract<IntentRequest, { kind: 'topicDraft' }>,
  target: ItemId | null,
  mentioned: readonly ItemId[] = [],
): readonly OtherRequest[] {
  const ofLine = isLineTopic(intent.topic);
  const about = ofLine ? topicItem(turn, turn.sentence, target) : null;
  if (ofLine && about === null) return [];
  return missedRequests(turn, outcome, intent, about, mentioned, [intent.topic]).filter(
    ({ what, items }) => what !== null && (about === null || !items.includes(about)),
  );
}

/**
 * One request in the reply. Any other one that the words hold is named as left, in the order said:
 * beside a change or an addition every request about another item, beside a topic what is surely
 * another request (`besideTopic`), and a wish for a thing of the cashier's that the reply left out
 * (`wishesLeft`).
 */
function oneRequest(turn: Turn, intent: IntentRequest, target: ItemId | null): Outcome {
  const outcome = request(turn, intent, target);
  if (onlyAnswers(turn)) return outcome;
  const missed =
    intent.kind === 'topicDraft'
      ? besideTopic(turn, outcome, intent, target)
      : missedRequests(turn, outcome, intent, target);
  const placed: PlacedRequest[] = [
    ...missed.map((said) => ({
      place: said.place,
      left: leftRequest(turn.bill, said.what, namedBy(said)),
    })),
    ...wishesLeft(turn, outcome, [intent], () => target),
  ];
  const left = placed.toSorted((one, other) => one.place - other.place).map((one) => one.left);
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
 * The wishes for a thing of the cashier's that the words make by a counting unit alone and that no
 * request of the reply is: the bag of "remove the tea and I need a bag" when the reply holds only the
 * removal. A wish is none of these when the reply holds its topic, or a request about an item that
 * has that unit, when the question back offers such an item, and when it is the request that is
 * asked about (`isTheRequest`). None when what the first request led to speaks of all the words
 * (`missedRequests`).
 */
function wishesLeft(
  turn: Turn,
  { resolution }: Outcome,
  requests: readonly IntentRequest[],
  targetOf: (one: IntentRequest) => ItemId | null,
): readonly PlacedRequest[] {
  const [first] = requests;
  if (first === undefined) return [];
  const target = targetOf(first);
  const named = target !== null && turn.sentence.tasks.some(({ items }) => items.includes(target));
  if (!named && (resolution.kind === 'refuse' || resolution.kind === 'recover')) return [];
  const topics = requests.flatMap((one) => (one.kind === 'topicDraft' ? [one.topic] : []));
  const spokenOf = [...requests.map(targetOf), ...itemsOffered(resolution)];
  return unitWishes(turn.sentence)
    .filter(
      ({ topic, items, place }) =>
        !topics.includes(topic) &&
        !items.some((id) => spokenOf.includes(id)) &&
        !isTheRequest(turn, first, target, place),
    )
    .map(({ topic, place }) => ({ place, left: leftRequest(turn.bill, 'cashier', [], topic) }));
}

/** Beside a number, the only words of a part with no verb that just says which items are meant. */
const WHICH_ARE_MEANT = set('of', 'the', 'them', 'these', 'those', 'both', 'all', 'each', 'every');

/**
 * The requests of a sentence after the first, in the order said: those of the reply, and those that
 * only the words hold. A request of the reply that names no item is told of by the words when they
 * hold one that the reply does not name; what neither says stays open. The items that "Which ... do
 * you mean?" offers are asked about already: a request of the same kind about one of them is part of
 * that question ("remove coffee", as a removal of each coffee), unless words of its own ask for it or
 * the words mean more than one of them ("remove both coffees"). Words with no verb that only say
 * which are meant go with the request: "remove the coffee, both of them".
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
  const topics = requests.flatMap((one) => (one.kind === 'topicDraft' ? [one.topic] : []));
  const missed = [
    ...(first.kind === 'topicDraft' && rest.length === 0
      ? besideTopic(turn, outcome, first, targetOf(first), mentioned)
      : missedRequests(turn, outcome, first, target, mentioned, topics)),
  ];
  const { tasks, parts, asking, nouns } = turn.sentence;
  const offered = itemsOffered(outcome.resolution);
  // "Remove the coffee, both of them": the second part asks for nothing by itself.
  const saysWhich = parts.filter(
    ({ kind, words }) =>
      kind === 'bare' && words.every((word) => WHICH_ARE_MEANT.has(word) || isNumber(word)),
  );
  const askedAbout = (id: ItemId): boolean =>
    offered.includes(id) &&
    !parts.some(
      (part) =>
        (asking.has(part) && part.items.length === 1 && part.items[0] === id) ||
        ((asking.has(part) || saysWhich.includes(part)) &&
          (part.items.length === 0 || part.items.includes(id)) &&
          meansMoreThanOne(part, nouns)),
    );
  const placeOf = (ids: readonly ItemId[]): number =>
    tasks.findIndex(({ items }) => items.some((id) => ids.includes(id)));
  const placed: PlacedRequest[] = [];
  const place = (what: LeftRequest['what'], ids: readonly ItemId[], topic?: RequestTopic): void => {
    const at = placeOf(ids);
    const before = placed.at(-1)?.place ?? 0;
    placed.push({ place: at < 0 ? before : at, left: leftRequest(turn.bill, what, ids, topic) });
  };
  /** A request that only the words hold: where they name no item, it stands where it was said. */
  const placeSaid = (said: OtherRequest, what: LeftRequest['what'] = said.what): void => {
    if (said.byUnit) placed.push({ place: said.place, left: leftRequest(turn.bill, what, []) });
    else place(what, said.items);
  };
  for (const one of rest) {
    const id = targetOf(one);
    const what = whatOf(one);
    const task = taskOf(one);
    if (one.kind === 'topicDraft') {
      // A topic for the cashier is named by what it is, with its item when it has one that the words
      // name, and takes no words.
      const about = isLineTopic(one.topic) ? topicItem(turn, turn.sentence, id) : null;
      place(what, about === null ? [] : [about], one.topic);
    } else if (id === null) {
      const at = missed.findIndex(
        (said) => task === null || said.what === null || isSameTask(said.what, task),
      );
      const [said] = at < 0 ? [] : missed.splice(at, 1);
      if (said === undefined) place(what, []);
      else placeSaid(said, what ?? said.what);
    } else if (
      !((id === target || askedAbout(id)) && what === whatOf(first)) &&
      !onlySpeaksOf(turn, id)
    ) {
      place(what, [id]);
    }
  }
  for (const said of missed) placeSaid(said);
  placed.push(...wishesLeft(turn, outcome, requests, targetOf));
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
    const place = placeOf(turn.sentence, targetOf(one), taskOf(one));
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
  requests: readonly IntentRequest[],
  asked: readonly AskedQuestion[],
  itemOf: (ref: IntentRef | undefined) => ItemId | null,
): Outcome {
  const targetOf = (one: IntentRequest): ItemId | null => ('ref' in one ? itemOf(one.ref) : null);
  const [first, ...rest] = inOrderSaid(turn, requests, targetOf);
  if (first === undefined) return recovering(turn, UNUSABLE_REPLY);
  const target = targetOf(first);
  const named = rest.map(targetOf).filter((id) => id !== null);
  const others = named.filter((id) => id !== target);
  const outcome = request(turn, first, target, others);
  // An answer to the call's question may hold a question of its own, and no other request. Without
  // one, the questions of the reply are those of the sentence that the call has answered before.
  const answers = onlyAnswers(turn);
  if (answers && !turn.sentence.parts.some(({ kind }) => kind === 'question')) return outcome;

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

/**
 * The items of the store that the call's own question offers to add ("Which coffee do you mean:
 * instant coffee or filter coffee?", asked after "add a coffee"), while that question is the last
 * thing that the call asked: the memory holds no other. None when no such question waits.
 */
function offeredToAdd(turn: Turn): readonly ItemId[] {
  return offeredBy(turn.memory.pending, turn);
}

/**
 * The items of the store with no line on the bill that a question of the call offers to add: the
 * words that began its task ask to have what it offers. After "remove coffee" the question is about
 * lines of the bill, also when one of them has gone since, and that item is then not on the bill.
 */
function offeredBy(pending: Pending | null, turn: Turn): readonly ItemId[] {
  if (pending === null || pending.kind !== 'whichItem') return [];
  const sold = soldOffBill(turn.bill, pending.items);
  if (sold.length === 0) return sold;
  const task = readSentence(readWords(pending.taskText, turn.said.nouns), turn.shelf);
  return asksToHave(task, pending.items) ? sold : [];
}

/**
 * The items that the question which the call asked last offers to add. Unlike `offeredToAdd`, this
 * holds also for words that begin a task of their own beside their answer ("add the filter one and
 * one more tea"), which drops the question from what the turn works with.
 */
function offeredLast(turn: Turn): readonly ItemId[] {
  return offeredBy(turn.before.pending, turn);
}

/**
 * The recovery prompt for words about an item of the store that is to be added and that the reply
 * does not add. A question of the call that waits stays open: for words that began a task of their
 * own, everything is remembered as it was before them.
 */
function askedAgain(turn: Turn): Outcome {
  return turn.memory.pending === null
    ? unchanged(turn, UNUSABLE_REPLY)
    : recovering(turn, UNUSABLE_REPLY);
}

/** Every word of the utterance, as it was said and with each short form written out. */
const everyWord = (turn: Turn): readonly string[] => [
  ...turn.said.tokens.map(({ text }) => text),
  ...turn.sentence.parts.flatMap(({ words }) => words),
];

/** True when the resolution is the addition of this item. */
const addsItem = (resolution: Resolution, id: ItemId): boolean =>
  resolution.kind === 'cashier' &&
  resolution.asked.kind === 'addition' &&
  itemIdOf(resolution.asked.item) === id;

/**
 * The item that the words choose in answer to the call's question which one is to be added: the one
 * item among those offered that words without a verb name by a word of its name. It matters when the
 * reply holds another request for the same words ("filter coffee and remove the tea", "filter coffee
 * and call the manager"): that one goes first, and the item is only told of as still to be asked for
 * (`withoutAdditionOf`, `besideAnswer`). A reply that holds the addition too is taken whole when the
 * words go on to nothing else (`saysMore`), or when the rest of it comes to nothing (`endsAtItem`):
 * then the words held no other request. Null when the words name none or two of the items, or
 * decline, deny something, put something off or want none (`holdsBack`, `namesNone`): what is told
 * of as still to be asked for must be something that the caller wants.
 */
function answeredBeside(turn: Turn): ItemId | null {
  const { pending } = turn.memory;
  const offered = offeredToAdd(turn);
  if (pending === null || pending.partly === true || turn.heard !== 'all') return null;
  const said = everyWord(turn);
  if (declines(turn.said) || holdsBack(said) || namesNone(said)) return null;
  const names = (part: Sentence['parts'][number]): readonly ItemId[] =>
    part.items.filter(
      (id) => pending.items.includes(id) && namesByName(turn.shelf, part.naming, id),
    );
  const naming = turn.sentence.parts.filter((part) => names(part).length > 0);
  const [id, ...others] = [...new Set(naming.flatMap(names))];
  if (id === undefined || others.length > 0 || !offered.includes(id)) return null;
  const chosen = naming.every(
    ({ kind, leftOut, unwanted }) => kind === 'bare' && leftOut.length === 0 && !unwanted,
  );
  return chosen ? id : null;
}

/**
 * True when the words that name this item go on to something else: a part of their own that is more
 * than a filler ("and call the manager", "and a bag", "how much is it"), or a word that names a
 * thing and is none of the item's own ("filter coffee with a bag"). This is read from the parts of
 * the sentence and the words of the catalog entry, and from no list of words.
 */
function saysMore(turn: Turn, id: ItemId): boolean {
  const own = turn.shelf.items.find((item) => item.id === id);
  if (own === undefined) return false;
  return turn.sentence.parts.some((part) =>
    part.items.includes(id)
      ? [...part.naming].some((word) => !own.names.has(word) && !own.units.has(word))
      : part.kind !== 'aside' || part.naming.size > 0,
  );
}

/**
 * The reply without the addition of an item that the words only name in answer to the call's
 * question, beside another request (`answeredBeside`): that other request is taken up. Null when the
 * reply holds no other request: then it goes the usual way, and the item is not told of.
 */
function withoutAdditionOf(
  intent: Intent,
  id: ItemId,
  target: ItemId | null,
  itemOf: (ref: IntentRef | undefined) => ItemId | null,
): Intent | null {
  switch (intent.kind) {
    case 'several': {
      const requests = intent.requests.filter(
        (one) => !(one.kind === 'addDraft' && itemOf(one.ref) === id),
      );
      return requests.length === 0 ? null : { ...intent, requests };
    }
    case 'quantityDraft':
    case 'relativeQuantityDraft':
    case 'removeDraft':
    case 'reviewDraft':
    case 'topicDraft':
      return target === id ? null : intent;
    default:
      return null;
  }
}

/** How many requests a reply holds. */
const requestsOf = (intent: Intent): number =>
  intent.kind === 'several' ? intent.requests.length : 1;

/**
 * True when a resolution takes up nothing and speaks of no other item than this one: the recovery
 * prompt, or a refusal that names it.
 */
const endsAtItem = (resolution: Resolution, id: ItemId): boolean =>
  resolution.kind === 'recover' ||
  (resolution.kind === 'refuse' && resolution.item !== null && itemIdOf(resolution.item) === id);

/**
 * What another request of the same words led to, with the item of the answer told of as still to be
 * asked for: "I take one request at a time. Please ask again afterwards about adding filter coffee."
 * It stands where it was said, before or after what else is left. Telling of it drafts nothing. It
 * is not told of when the words were not understood, when the caller dropped the task, and when
 * what is said is about that item already.
 */
function besideAnswer(turn: Turn, outcome: Outcome, id: ItemId): Outcome {
  const { resolution } = outcome;
  switch (resolution.kind) {
    case 'change':
    case 'cashier':
    case 'clarify':
    case 'refuse':
      break;
    default:
      return outcome;
  }
  if (addsItem(resolution, id)) return outcome;
  if (resolution.kind === 'refuse') {
    const { reason, item } = resolution;
    if (reason === 'declined' || reason === 'notAllHeard') return outcome;
    if (item !== null && itemIdOf(item) === id) return outcome;
  }
  const beside = resolution.beside ?? { questions: [], more: false, left: [] };
  if (beside.left.some(({ item }) => item !== null && itemIdOf(item) === id)) return outcome;
  const named = leftRequest(turn.bill, 'add', [id]);
  const { parts } = turn.sentence;
  const other = parts.findIndex((part) => part.kind !== 'aside' && !part.items.includes(id));
  const first = other < 0 || parts.findIndex((part) => part.items.includes(id)) < other;
  const left = first ? [named, ...beside.left] : [...beside.left, named];
  return withBeside(outcome, { ...beside, left });
}

/**
 * True when the words ask to have one item of the store that has no line on the bill, and say more
 * than one of it without a number: "add a couple of filter coffees", "add filter coffee twice". No
 * count follows from them, so the caller is asked to say it again, whatever the reply is.
 */
function addsSeveral(turn: Turn): boolean {
  const id = itemToHave(turn.sentence, turn.shelf);
  if (id === null || soldOffBill(turn.bill, [id]).length === 0) return false;
  return saysSeveral(wordsAbout(turn.sentence, id));
}

/** True when the reply itself holds an addition of this item, alone or among several requests. */
function holdsAdditionOf(
  intent: Intent,
  id: ItemId,
  itemOf: (ref: IntentRef | undefined) => ItemId | null,
): boolean {
  const requests = intent.kind === 'several' ? intent.requests : [intent];
  return requests.some((one) => one.kind === 'addDraft' && itemOf(one.ref) === id);
}

/**
 * The one item that the words name among those that the call's question offers to add. Null when
 * they name none of them, or more than one. An item counts when it is among the items that the
 * words are about, or when a part of the sentence names it by a word of its name: words that name
 * an item on the bill as well are about that one first ("add the filter one and one more tea").
 */
function offeredNamed(turn: Turn): ItemId | null {
  const inParts = turn.sentence.parts.flatMap((part) =>
    part.items.filter((id) => namesByName(turn.shelf, part.naming, id)),
  );
  const [id, ...others] = offeredLast(turn).filter(
    (one) => turn.mentions.offBill.includes(one) || inParts.includes(one),
  );
  return id === undefined || others.length > 0 ? null : id;
}

/**
 * A reply of several tasks, one of which lacks something, as it is read for an answer that names
 * one item that the call's question offers to add. A request that lacks its item or its count is a
 * question back and proposes nothing, so it goes:
 * - what is left is read by itself when it holds the addition of that item, or when the words go on
 *   to something else (`saysMore`), which then goes first;
 * - otherwise the words hold none of what else the reply holds ("the filter one" as a request that
 *   lacks its item beside a bag or a question about the total): the reply found no request in them,
 *   and it is read as the question back alone.
 */
function withoutQuestionBack(
  turn: Turn,
  intent: Intent,
  itemOf: (ref: IntentRef | undefined) => ItemId | null,
): Intent {
  if (intent.kind !== 'several') return intent;
  const id = offeredNamed(turn);
  const [lacks] = intent.requests.filter((one) => one.kind === 'clarify');
  if (id === null || lacks === undefined) return intent;
  if (!holdsAdditionOf(intent, id, itemOf) && !saysMore(turn, id)) return lacks;
  const requests = intent.requests.filter((one) => one.kind !== 'clarify');
  if (requests.length > 0) return { ...intent, requests };
  const { questions } = intent;
  return questions.length > 0 ? { kind: 'questions', questions } : lacks;
}

/**
 * What a reply led to while the call's question which item is to be added was the last thing asked.
 * An addition is read back only from a reply that holds it (`forCashier`), and an answer to that
 * question never ends in:
 * - an addition, when the answer denies something or puts it off (`holdsBack`): it is declined, as
 *   every question of the call that the caller answers with a no, and the task is forgotten;
 * - "not on the bill" for an item that the call itself offered to add, whatever the reply is. Words
 *   that deny it, put it off or decline are declined; for any others the caller is asked to say it
 *   again, and the question stays open, or is told the limits of a number to add when the reply
 *   says that the number is out of range;
 * - the end of the task because the call would ask which item a second time, when the words name
 *   one item offered and nothing on the bill: the caller is asked to say it again.
 * Words that name none of the items offered and choose none ("that one", "both") are not meant.
 */
function afterQuestionToAdd(turn: Turn, intent: Intent, outcome: Outcome): Outcome {
  const offered = offeredLast(turn);
  const pending = turn.before.pending;
  if (pending === null || offered.length === 0) return outcome;
  const { resolution } = outcome;
  if (resolution.kind === 'cashier' && resolution.asked.kind === 'addition') {
    // Words that began a task of their own are no answer that could deny the question.
    return turn.memory.pending !== null && holdsBack(everyWord(turn)) ? declined() : outcome;
  }
  const { onBill, offBill } = turn.mentions;
  const named =
    onBill.length === 0 && offBill.length > 0 && offBill.every((id) => pending.items.includes(id));
  if (resolution.kind === 'recover') {
    const again =
      resolution.reason === 'clarificationLimit' && named && offeredNamed(turn) !== null;
    return again ? askedAgain(turn) : outcome;
  }
  if (resolution.kind !== 'refuse' || resolution.reason !== 'notOnBill') return outcome;
  // The refusal is about an item offered: the words name only such items, or it names one itself,
  // which the words may deny ("I don't want the filter coffee").
  const refused = resolution.item === null ? null : itemIdOf(resolution.item);
  if (!named && (refused === null || !pending.items.includes(refused))) return outcome;
  if (holdsBack(everyWord(turn)) || declines(turn.said)) return declined();
  // "Two hundred filter coffees": the reply says that it is more than a request can hold.
  const [only, ...others] = offBill;
  const tooMany = intent.kind === 'clarify' && intent.change === 'range';
  if (tooMany && only !== undefined && others.length === 0) return refusingToAdd(turn, [only]);
  return askedAgain(turn);
}

/**
 * Where a resolution ends in "... is not on the bill.", the words decide whether that is the line
 * (docs/FEATURES.md, F04). They choose a line and never make a request:
 * - words that were not all read do not say what was asked of the item: the caller is asked to say
 *   it again in fewer words;
 * - of an item of the store that the words ask to have (`asksToHaveOffBill`), the call does not say
 *   that it is not on the bill, whatever the reply made of them. Only a reply that holds the
 *   addition of that item is read back, so the caller gets the recovery prompt, and a question of
 *   the call that waits stays open.
 * What else the sentence held stays named as it was.
 */
function askedToHave(turn: Turn, outcome: Outcome): Outcome {
  const { resolution } = outcome;
  if (resolution.kind !== 'refuse' || resolution.reason !== 'notOnBill') return outcome;
  const { item, beside } = resolution;
  const toHave = item !== null && asksToHaveOffBill(turn, itemIdOf(item));
  if (turn.heard === 'all' && !toHave) return outcome;
  const again = turn.heard === 'all' ? askedAgain(turn) : refusing(turn, 'notAllHeard');
  return beside === undefined ? again : withBeside(again, beside);
}

/** The resolution of a reply, with the bill as it is now. */
function decide(reply: Reply, keyFor: (ref: IntentRef) => ItemId | undefined, turn: Turn): Outcome {
  if (!reply.ok) return recovering(turn, recoverFrom(reply.failure));
  const shape = checkShape(reply.intent, keyFor);
  if (!shape.ok) return recovering(turn, UNUSABLE_REPLY);
  const itemOf = (ref: IntentRef | undefined): ItemId | null =>
    ref === undefined ? null : (keyFor(ref) ?? null);
  // A question back beside other tasks proposes nothing for an answer to the call's question.
  const intent = withoutQuestionBack(turn, shape.intent, itemOf);
  const target =
    intent === shape.intent ? shape.target : 'ref' in intent ? itemOf(intent.ref) : null;

  // An answer to the call's question that goes on to another request: that one goes first.
  const answered = answeredBeside(turn);
  const other = answered === null ? null : withoutAdditionOf(intent, answered, target, itemOf);
  // A reply that holds the addition as well is taken whole when the words hold no other request:
  // they go on to nothing else, or the rest of the reply comes to nothing but the item of the answer.
  const addsToo = other !== null && requestsOf(other) < requestsOf(intent);
  if (answered !== null && other !== null && (!addsToo || saysMore(turn, answered))) {
    const first = afterQuestionToAdd(turn, intent, byReply(other, target, itemOf, turn));
    if (!addsToo || !endsAtItem(first.resolution, answered)) {
      return askedToHave(turn, besideAnswer(turn, first, answered));
    }
  }
  return askedToHave(turn, afterQuestionToAdd(turn, intent, byReply(intent, target, itemOf, turn)));
}

/** What the reply leads to, checked against the words, the memory and the bill. */
function byReply(
  intent: Intent,
  target: ItemId | null,
  itemOf: (ref: IntentRef | undefined) => ItemId | null,
  turn: Turn,
): Outcome {
  // An answer that declines the call's question declines it, however the reply reads it.
  const unread =
    intent.kind === 'clarify' || intent.kind === 'unsupported' || intent.kind === 'nonsense';
  if (unread && declinesQuestion(turn)) return declined();
  // "Add a few filter coffees" gives no number: it is neither one unit nor "not on the bill".
  const noRequestRead =
    intent.kind === 'unsupported' || (intent.kind === 'clarify' && intent.change === undefined);
  if (noRequestRead && addsSeveral(turn)) return recovering(turn, UNUSABLE_REPLY);
  // Words that name only items off the bill are never turned into an item on it.
  if (turn.mentions.offBill.length > 0 && endsOffBill(intent)) {
    return refusing(turn, 'notOnBill', turn.mentions.offBill);
  }
  const questions = asQuestions(turn, intent, itemOf);
  if (questions !== null) return questions;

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
    case 'nonsense':
      // No sense was found in the words: the caller is asked to say it again, and no item.
      return recovering(turn, NOT_UNDERSTOOD);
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
    case 'addDraft':
    case 'topicDraft':
      return oneRequest(turn, intent, target);
    case 'questions':
      return onlyQuestions(turn, askedQuestions(intent.questions, itemOf));
    case 'several':
      return several(turn, intent.requests, askedQuestions(intent.questions, itemOf), itemOf);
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
    case 'nonsense':
      return NOT_UNDERSTOOD;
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
