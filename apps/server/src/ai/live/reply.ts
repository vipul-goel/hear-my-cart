import {
  AddQuantitySchema,
  BILL_ASKS,
  IntentSchema,
  LINE_TOPICS,
  MIN_ADD_QUANTITY,
  OPEN_ASKS,
  OpenQuestionSchema,
  QUESTION_SCOPES,
  QuantitySchema,
  REQUEST_TOPICS,
  RelativeDeltaSchema,
  type Intent,
  type IntentRef,
  type IntentRequest,
  type OpenAsk,
  type OpenQuestion,
  type QueryField,
  type ReadingLevel,
  type RequestTopic,
} from '@hear-my-cart/contracts';
import { z } from 'zod';

import { isStoreRef } from '../context/index.js';

/*
 * The form the live model fills in, and the only way from a filled-in form to an intent.
 *
 * The form is flat and small, because the provider limits how much of a schema it compiles: one
 * choice between shapes, every property required, no property that may be null, closed lists of
 * words, and no limit on a number or a list. What the form cannot say, `intentOfReply` settles. An
 * extra that changes nothing of what is asked is left out: a number that the question does not use, an
 * item listed twice, a scope beside listed items, a topic beside a request that takes none. A reply
 * that contradicts itself is not used: a number out of range in a question, an item with the total of
 * the bill, a call for the cashier that does not say what about.
 *
 * The form is not the intent. The intent is what the application accepts from any provider; the
 * form is what one provider is asked for, and can change without the intent changing.
 */

/** What a request asks the cashier to do. */
export const REPLY_REQUESTS = [
  'setQuantity',
  'changeQuantity',
  'remove',
  'checkPrice',
  'checkDiscount',
  'add',
  'callCashier',
] as const;

/** What stands at `topic` in a request that is no call for the cashier, since none is left out. */
export const NO_TOPIC = 'none';

/** What a call for the cashier is about, and the word for a request that has no topic. */
export const REPLY_TOPICS = [...REQUEST_TOPICS, NO_TOPIC] as const;

/** The alerts a caller can turn on and off. */
export const REPLY_SETTINGS = ['repeats', 'discounts'] as const;

/** The replies that carry nothing but their name. */
export const PLAIN_REPLIES = [
  'help',
  'repeat',
  'stopWatch',
  'finish',
  'clarify',
  'nonsense',
  'unsupported',
] as const;

/** The replies that set how much of the bill is read aloud. They too carry nothing but their name. */
export const READING_REPLIES = ['readItems', 'readTotals', 'readNothing'] as const;
type ReadingReply = (typeof READING_REPLIES)[number];

const LEVEL_OF: Readonly<Record<ReadingReply, ReadingLevel>> = {
  readItems: 'items',
  readTotals: 'totals',
  readNothing: 'nothing',
};

/** Every word that can stand at `kind`. */
export const REPLY_KINDS = [
  'asks',
  'watch',
  'alerts',
  ...PLAIN_REPLIES,
  ...READING_REPLIES,
] as const;

/*
 * Each list below is made anew. A schema used twice would be sent as a definition with references
 * to it, and the form has no need of any.
 */
const items = () => z.array(z.string());
const settings = () => z.array(z.enum(REPLY_SETTINGS));

/** The reply form. The order of the properties is the order in which the model fills them in. */
export const IntentReplySchema = z.strictObject({
  intent: z.union([
    z.strictObject({
      kind: z.literal('asks'),
      questions: z.array(
        z.strictObject({
          ask: z.enum(OPEN_ASKS),
          of: z.enum(QUESTION_SCOPES),
          items: items(),
          number: z.number().int(),
        }),
      ),
      requests: z.array(
        z.strictObject({
          do: z.enum(REPLY_REQUESTS),
          topic: z.enum(REPLY_TOPICS),
          items: items(),
          number: z.number().int(),
        }),
      ),
    }),
    z.strictObject({ kind: z.literal('watch'), items: items() }),
    z.strictObject({ kind: z.literal('alerts'), turnOn: settings(), turnOff: settings() }),
    z.strictObject({ kind: z.enum([...PLAIN_REPLIES, ...READING_REPLIES]) }),
  ]),
});
export type IntentReply = z.infer<typeof IntentReplySchema>;
type ReplyAsks = Extract<IntentReply['intent'], { kind: 'asks' }>;
type ReplyAlerts = Extract<IntentReply['intent'], { kind: 'alerts' }>;
export type ReplyQuestion = ReplyAsks['questions'][number];
export type ReplyRequest = ReplyAsks['requests'][number];

/** The closed list of words that belongs at each property. */
const WORDS_AT: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
  ['kind', REPLY_KINDS],
  ['ask', OPEN_ASKS],
  ['of', QUESTION_SCOPES],
  ['do', REPLY_REQUESTS],
  ['topic', REPLY_TOPICS],
  ['turnOn', REPLY_SETTINGS],
  ['turnOff', REPLY_SETTINGS],
]);

/** The listed word that differs from `value` in capitals at most, or `value` as it came. */
function listedWord(words: readonly string[], value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => listedWord(words, entry));
  if (typeof value !== 'string') return value;
  const said = value.toLowerCase();
  return words.find((word) => word.toLowerCase() === said) ?? value;
}

/**
 * The reply with every closed word written as the form has it, since the provider does not promise
 * a word's capitals. Nothing else changes: an unknown word, a property name and a reference stay as
 * they came, so that the strict parse decides about them.
 */
function withListedWords(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withListedWords);
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]: [string, unknown]) => {
      const words = WORDS_AT.get(key);
      return [key, words === undefined ? withListedWords(entry) : listedWord(words, entry)];
    }),
  );
}

/** A form that says nothing the application can use. */
class UnusableReply extends Error {}

const distinct = (refs: readonly IntentRef[]): IntentRef[] => [...new Set(refs)];

const isBillAsk = (ask: OpenAsk): boolean => (BILL_ASKS as readonly OpenAsk[]).includes(ask);

/** The facts of one item that a `query` can ask for. */
const ITEM_FACTS = ['quantity', 'size', 'unitPrice', 'linePrice', 'discount'] as const;
type ItemFact = (typeof ITEM_FACTS)[number];
const isItemFact = (ask: OpenAsk): ask is ItemFact =>
  (ITEM_FACTS as readonly OpenAsk[]).includes(ask);

/** The facts of the bill that a `query` can ask for. */
const BILL_FACTS = ['total', 'changes', 'status'] as const;
type BillFact = (typeof BILL_FACTS)[number];
const isBillFact = (ask: OpenAsk): ask is BillFact =>
  (BILL_FACTS as readonly OpenAsk[]).includes(ask);

/**
 * One question of the form as the contract has it. A question that lists items is about those,
 * whatever its scope, and one about the bill as a whole is about `all`. What changed and how a
 * request stands are always told for the whole bill, so an item named with them is left out; a sum of
 * the bill with an item named contradicts itself and is not used. A number counts only for the two
 * questions that ask about one.
 */
function openQuestion(asked: ReplyQuestion): OpenQuestion {
  const { ask, of } = asked;
  const refs = ask === 'changes' || ask === 'status' ? [] : distinct(asked.items);
  const scope = refs.length > 0 ? 'named' : isBillAsk(ask) ? 'all' : of;
  const number = ask === 'totalIfQuantity' || ask === 'totalIfChange' ? asked.number : 0;
  const parsed = OpenQuestionSchema.safeParse({ ask, of: scope, refs, number });
  if (!parsed.success) throw new UnusableReply();
  return parsed.data;
}

/** The fact a single question asks for when one fact answers it, else null. */
function singleFact({ ask, of, refs }: OpenQuestion): Intent | null {
  const query = (field: QueryField, ref?: IntentRef): Intent =>
    ref === undefined ? { kind: 'query', field } : { kind: 'query', field, ref };
  if (isBillFact(ask)) return query(ask);
  if (ask === 'discount' && of === 'all') return query('discount');
  if (ask === 'quantity' && of === 'several') return query('repeats');
  const [ref, another] = refs;
  if (!isItemFact(ask) || ref === undefined || another !== undefined) return null;
  // The facts of a `query` are those of a line on the bill.
  return isStoreRef(ref) ? null : query(ask, ref);
}

/** What one question alone comes to: a fact, a question back about the item, or an open question. */
function alone(question: OpenQuestion): Intent {
  const fact = singleFact(question);
  if (fact !== null) return fact;
  const { ask, of, refs } = question;
  const lacksItem = of === 'named' && refs.length === 0 && ask !== 'onBill' && ask !== 'noData';
  return lacksItem ? { kind: 'clarify' } : { kind: 'questions', questions: [question] };
}

const canNameItem = (topic: RequestTopic): boolean =>
  (LINE_TOPICS as readonly RequestTopic[]).includes(topic);

/**
 * A call for the cashier. Its item is the one listed, where the topic can have one. With none or
 * several it goes without an item, since a topic can be sent alone. A number given with it is left
 * out.
 */
function topicOf({ topic, items: listed }: ReplyRequest): IntentRequest {
  if (topic === NO_TOPIC) throw new UnusableReply();
  const [ref, another] = distinct(listed);
  return ref === undefined || another !== undefined || !canNameItem(topic)
    ? { kind: 'topicDraft', topic }
    : { kind: 'topicDraft', topic, ref };
}

/**
 * One request of the form: its draft, or what it still lacks. A check says nothing of a number, so
 * one given with it is left out. A removal with a number takes that many away, whatever its sign: the
 * whole line never goes because of it. An addition without a number is of one unit. Its item may be
 * one of the store or of the bill: the application decides which, and what that makes of it.
 */
function requestOf(wanted: ReplyRequest): IntentRequest {
  const { do: action, items: listed, number } = wanted;
  if (action === 'callCashier') return topicOf(wanted);
  const [ref, another] = distinct(listed);
  if (ref === undefined || another !== undefined) return { kind: 'clarify', change: 'item' };
  const changeBy = (delta: number): IntentRequest =>
    RelativeDeltaSchema.safeParse(delta).success
      ? { kind: 'relativeQuantityDraft', ref, delta }
      : { kind: 'clarify', change: 'range', ref };
  switch (action) {
    case 'setQuantity':
      return QuantitySchema.safeParse(number).success
        ? { kind: 'quantityDraft', ref, absoluteQuantity: number }
        : { kind: 'clarify', change: 'range', ref };
    case 'changeQuantity':
      return number === 0 ? { kind: 'clarify', change: 'count', ref } : changeBy(number);
    case 'remove':
      return number === 0 ? { kind: 'removeDraft', ref } : changeBy(-Math.abs(number));
    case 'checkPrice':
      return { kind: 'reviewDraft', ref, subject: 'price' };
    case 'checkDiscount':
      return { kind: 'reviewDraft', ref, subject: 'discount' };
    case 'add': {
      const quantity = number === 0 ? MIN_ADD_QUANTITY : number;
      return AddQuantitySchema.safeParse(quantity).success
        ? { kind: 'addDraft', ref, quantity }
        : { kind: 'clarify', change: 'range', ref };
    }
  }
}

function asked(reply: ReplyAsks): Intent {
  const questions = reply.questions.map(openQuestion);
  const requests = reply.requests.map(requestOf);
  const [question] = questions;
  const [request] = requests;
  if (request === undefined) {
    if (question === undefined) throw new UnusableReply();
    return questions.length === 1 ? alone(question) : { kind: 'questions', questions };
  }
  return questions.length + requests.length === 1
    ? request
    : { kind: 'several', questions, requests };
}

function alertsOf({ turnOn, turnOff }: ReplyAlerts): Intent {
  if (turnOn.some((setting) => turnOff.includes(setting))) throw new UnusableReply();
  return {
    kind: 'alerts',
    ...Object.fromEntries(turnOn.map((setting) => [setting, true])),
    ...Object.fromEntries(turnOff.map((setting) => [setting, false])),
  };
}

/** The intent a checked form stands for. Throws `UnusableReply` when it contradicts itself. */
function mapped({ intent }: IntentReply): Intent {
  switch (intent.kind) {
    case 'asks':
      return asked(intent);
    case 'watch': {
      const [ref, another] = distinct(intent.items);
      return ref === undefined || another !== undefined
        ? { kind: 'clarify' }
        : { kind: 'watch', ref };
    }
    case 'alerts':
      return alertsOf(intent);
    case 'readItems':
    case 'readTotals':
    case 'readNothing':
      return { kind: 'reading', level: LEVEL_OF[intent.kind] };
    default:
      return { kind: intent.kind };
  }
}

/**
 * The intent a reply stands for, or `invalid`. Any value may be given: it is untrusted, and nothing
 * makes this throw. A closed word is taken whatever its capitals; an unknown word, an unknown or
 * missing property and a value of the wrong type are invalid. Whether a reference was sent with the
 * question is not known here: `validateIntent` checks it.
 */
export function intentOfReply(reply: unknown): Intent | 'invalid' {
  try {
    const parsed = IntentSchema.safeParse(mapped(IntentReplySchema.parse(withListedWords(reply))));
    return parsed.success ? parsed.data : 'invalid';
  } catch {
    // Not the form, a form that contradicts itself, or a value whose properties cannot be read.
    return 'invalid';
  }
}
