import { z } from 'zod';
import { MAX_QUANTITY, QuantitySchema } from './ids.js';
import {
  AddQuantitySchema,
  LINE_TOPICS,
  RequestTopicSchema,
  type RequestTopic,
} from './records.js';

/*
 * The only shape a language-model reply may take. The model interprets and proposes; it never
 * states facts, writes to the bill or confirms anything. A parsed intent is still checked by the
 * application against the candidate references it sent and the current line state.
 */

/**
 * A short-lived candidate reference such as `r1`. Membership in the candidate list sent with the
 * question is checked by the application, not here.
 */
export const IntentRefSchema = z.string().min(1).max(16);
export type IntentRef = z.infer<typeof IntentRefSchema>;

export const QUERY_FIELDS = [
  'quantity',
  'unitPrice',
  'linePrice',
  'size',
  'discount',
  'total',
  'repeats',
  'changes',
  'status',
] as const;
export const QueryFieldSchema = z.enum(QUERY_FIELDS);
export type QueryField = z.infer<typeof QueryFieldSchema>;

export const REVIEW_SUBJECTS = ['price', 'discount'] as const;
export const ReviewSubjectSchema = z.enum(REVIEW_SUBJECTS);
export type ReviewSubject = z.infer<typeof ReviewSubjectSchema>;

/** What a question asks to be told, when it is more than one fact of one item. */
export const OPEN_ASKS = [
  // Of each item asked about.
  'quantity',
  'size',
  'unitPrice',
  'linePrice',
  'discount',
  'offer',
  'onBill',
  // The whole phrase for an item: its name, how many, the line price and the discount.
  'line',
  // Over the items asked about: how many different ones, how many units, what they cost together.
  'itemCount',
  'unitCount',
  'sum',
  'dearest',
  'cheapest',
  'mostUnits',
  // Of the bill.
  'total',
  'totalBeforeDiscounts',
  'discountsTotal',
  'changes',
  'status',
  // What the total would be. The bill does not change.
  'totalIfQuantity',
  'totalIfChange',
  'totalIfRemoved',
  'totalIfOffer',
  // About the bag or an item, and neither the bill nor the catalog can tell it.
  'noData',
] as const;
export const OpenAskSchema = z.enum(OPEN_ASKS);
export type OpenAsk = z.infer<typeof OpenAskSchema>;

/** The asks about the bill as a whole: no item belongs to them. */
export const BILL_ASKS = [
  'total',
  'totalBeforeDiscounts',
  'discountsTotal',
  'changes',
  'status',
] as const satisfies readonly OpenAsk[];

/**
 * Which items a question is about. `offered` means an offer of the store that is not on the line yet,
 * `several` more than one unit, and `store` the items the store sells that are not on the bill.
 */
export const QUESTION_SCOPES = [
  'named',
  'all',
  'discounted',
  'offered',
  'several',
  'removed',
  'store',
] as const;
export const QuestionScopeSchema = z.enum(QUESTION_SCOPES);
export type QuestionScope = z.infer<typeof QuestionScopeSchema>;

/** How many questions of one sentence are answered. The application answers these and says so. */
export const MAX_QUESTIONS = 3;

/**
 * The longest list a reply may carry, of questions, of requests or of items. It is no rule of the
 * conversation: it is far above what one sentence holds, and only stops a reply that runs away.
 */
export const MAX_LISTED = 24;

/**
 * A relative change as the caller said it, for example -1 for "one fewer". Bounded so that the
 * application can still range-check the absolute target it computes from the current quantity.
 */
export const RelativeDeltaSchema = z
  .number()
  .int()
  .min(-MAX_QUANTITY)
  .max(MAX_QUANTITY)
  .refine((delta) => delta !== 0, { message: 'a relative change is not zero' });

export const QueryIntentSchema = z.strictObject({
  kind: z.literal('query'),
  field: QueryFieldSchema,
  ref: IntentRefSchema.optional(),
});

export const WatchIntentSchema = z.strictObject({
  kind: z.literal('watch'),
  ref: IntentRefSchema,
});

export const AlertsIntentSchema = z.strictObject({
  kind: z.literal('alerts'),
  repeats: z.boolean().optional(),
  discounts: z.boolean().optional(),
});

/**
 * How much of the bill the call reads aloud by itself: every item and change with the total, the
 * total alone, or nothing until the shopper asks.
 */
export const READING_LEVELS = ['items', 'totals', 'nothing'] as const;
export const ReadingLevelSchema = z.enum(READING_LEVELS);
export type ReadingLevel = z.infer<typeof ReadingLevelSchema>;

/** The shopper sets how much is read from now on. What is on the bill now is a question instead. */
export const ReadingIntentSchema = z.strictObject({
  kind: z.literal('reading'),
  level: ReadingLevelSchema,
});

export const QuantityDraftIntentSchema = z.strictObject({
  kind: z.literal('quantityDraft'),
  ref: IntentRefSchema,
  absoluteQuantity: QuantitySchema,
});

export const RelativeQuantityDraftIntentSchema = z.strictObject({
  kind: z.literal('relativeQuantityDraft'),
  ref: IntentRefSchema,
  delta: RelativeDeltaSchema,
});

export const RemoveDraftIntentSchema = z.strictObject({
  kind: z.literal('removeDraft'),
  ref: IntentRefSchema,
});

export const ReviewDraftIntentSchema = z.strictObject({
  kind: z.literal('reviewDraft'),
  ref: IntentRefSchema,
  subject: ReviewSubjectSchema,
});

/**
 * The shopper asks for an item to be added: `quantity` more units of it, 1 when the words say none.
 * `ref` may be an item of the store or a line of the bill. The application decides which of the two
 * it is, and so whether the request is an addition or a change of the line.
 */
export const AddDraftIntentSchema = z.strictObject({
  kind: z.literal('addDraft'),
  ref: IntentRefSchema,
  quantity: AddQuantitySchema,
});
export type AddDraftIntent = z.infer<typeof AddDraftIntentSchema>;

const canNameItem = (topic: RequestTopic): boolean =>
  (LINE_TOPICS as readonly RequestTopic[]).includes(topic);

/**
 * The shopper asks for the cashier's help with one topic of the closed list. `ref` is the item of the
 * two topics that can be about one.
 */
export const TopicDraftIntentSchema = z
  .strictObject({
    kind: z.literal('topicDraft'),
    topic: RequestTopicSchema,
    ref: IntentRefSchema.optional(),
  })
  .refine(({ topic, ref }) => ref === undefined || canNameItem(topic), {
    message: 'this topic names no item',
  });
export type TopicDraftIntent = z.infer<typeof TopicDraftIntentSchema>;

export const HelpIntentSchema = z.strictObject({ kind: z.literal('help') });
export const RepeatIntentSchema = z.strictObject({ kind: z.literal('repeat') });
export const StopWatchIntentSchema = z.strictObject({ kind: z.literal('stopWatch') });
/**
 * The caller is done with the call, or has nothing more to ask. It never means payment: a caller who
 * wants to pay, also one who says in the same sentence that they are done, asks for the cashier's
 * help with paying, which is a `topicDraft`.
 */
export const FinishIntentSchema = z.strictObject({ kind: z.literal('finish') });

/**
 * What a request to the cashier still lacks before it can be read back: a single item, a count, or a
 * count that a line can hold.
 */
export const CLARIFY_CHANGES = ['item', 'count', 'range'] as const;
export const ClarifyChangeSchema = z.enum(CLARIFY_CHANGES);
export type ClarifyChange = z.infer<typeof ClarifyChangeSchema>;

/**
 * The words leave open what is meant. `change` is set when they are a request to the cashier that
 * cannot be read back yet, and `ref` when the item of that request is known.
 */
export const ClarifyIntentSchema = z
  .strictObject({
    kind: z.literal('clarify'),
    change: ClarifyChangeSchema.optional(),
    ref: IntentRefSchema.optional(),
  })
  .refine(({ change, ref }) => ref === undefined || change === 'count' || change === 'range', {
    message: 'only a request that lacks its count names an item',
  });
export type ClarifyIntent = z.infer<typeof ClarifyIntentSchema>;

/**
 * The words make no sense, or are no words at all. The call asks the caller to say it again. It is
 * never a request and never a question.
 */
export const NonsenseIntentSchema = z.strictObject({ kind: z.literal('nonsense') });

export const UnsupportedIntentSchema = z.strictObject({ kind: z.literal('unsupported') });

/** Whether the number belongs to the ask: a quantity, a change, or 0 where none is used. */
function numberFits(ask: OpenAsk, number: number): boolean {
  if (ask === 'totalIfQuantity') return QuantitySchema.safeParse(number).success;
  if (ask === 'totalIfChange') return RelativeDeltaSchema.safeParse(number).success;
  return number === 0;
}

const isBillAsk = (ask: OpenAsk): boolean => (BILL_ASKS as readonly OpenAsk[]).includes(ask);

/**
 * One question. `refs` lists the items when it is about named ones, and is empty for every other
 * scope, for the bill as a whole, and when the words point at an item without naming it. `number` is
 * the quantity of `totalIfQuantity`, the change of `totalIfChange`, and 0 for every other ask.
 */
export const OpenQuestionSchema = z
  .strictObject({
    ask: OpenAskSchema,
    of: QuestionScopeSchema,
    refs: z.array(IntentRefSchema).max(MAX_LISTED),
    number: z.number().int(),
  })
  .refine(({ ask, of, refs }) => refs.length === 0 || (of === 'named' && !isBillAsk(ask)), {
    message: 'only a question about named items lists items',
  })
  .refine(({ refs }) => new Set(refs).size === refs.length, {
    message: 'an item is listed once',
  })
  .refine(({ ask, number }) => numberFits(ask, number), {
    message: 'the number does not belong to the question',
  });
export type OpenQuestion = z.infer<typeof OpenQuestionSchema>;

/**
 * One or more questions that are not the single fact a `query` asks for. More than `MAX_QUESTIONS`
 * may come: the application answers the first of them and says that it does.
 */
export const QuestionsIntentSchema = z.strictObject({
  kind: z.literal('questions'),
  questions: z.array(OpenQuestionSchema).min(1).max(MAX_LISTED),
});
export type QuestionsIntent = z.infer<typeof QuestionsIntentSchema>;

/** One request of a sentence that holds more: a draft, or a request that still lacks something. */
export const IntentRequestSchema = z.discriminatedUnion('kind', [
  QuantityDraftIntentSchema,
  RelativeQuantityDraftIntentSchema,
  RemoveDraftIntentSchema,
  ReviewDraftIntentSchema,
  AddDraftIntentSchema,
  TopicDraftIntentSchema,
  ClarifyIntentSchema.refine(({ change }) => change !== undefined, {
    message: 'a request says what it lacks',
  }),
]);
export type IntentRequest = z.infer<typeof IntentRequestSchema>;

/** Two or more tasks in one sentence, at least one of them a request, each list in the order said. */
export const SeveralIntentSchema = z
  .strictObject({
    kind: z.literal('several'),
    questions: z.array(OpenQuestionSchema).max(MAX_LISTED),
    requests: z.array(IntentRequestSchema).min(1).max(MAX_LISTED),
  })
  .refine(({ questions, requests }) => questions.length + requests.length > 1, {
    message: 'one task alone is its own kind',
  });
export type SeveralIntent = z.infer<typeof SeveralIntentSchema>;

export const IntentSchema = z.discriminatedUnion('kind', [
  QueryIntentSchema,
  WatchIntentSchema,
  AlertsIntentSchema,
  ReadingIntentSchema,
  QuantityDraftIntentSchema,
  RelativeQuantityDraftIntentSchema,
  RemoveDraftIntentSchema,
  ReviewDraftIntentSchema,
  AddDraftIntentSchema,
  TopicDraftIntentSchema,
  HelpIntentSchema,
  RepeatIntentSchema,
  StopWatchIntentSchema,
  FinishIntentSchema,
  ClarifyIntentSchema,
  NonsenseIntentSchema,
  UnsupportedIntentSchema,
  QuestionsIntentSchema,
  SeveralIntentSchema,
]);
export type Intent = z.infer<typeof IntentSchema>;
export type IntentKind = Intent['kind'];

export const INTENT_KINDS = [
  'query',
  'watch',
  'alerts',
  'reading',
  'quantityDraft',
  'relativeQuantityDraft',
  'removeDraft',
  'reviewDraft',
  'addDraft',
  'topicDraft',
  'help',
  'repeat',
  'stopWatch',
  'finish',
  'clarify',
  'nonsense',
  'unsupported',
  'questions',
  'several',
] as const satisfies readonly IntentKind[];

/** Why the intent provider produced no intent. Every failure leads to a recovery prompt. */
export const INTENT_FAILURES = ['timeout', 'invalid', 'refused', 'unavailable'] as const;
export const IntentFailureSchema = z.enum(INTENT_FAILURES);
export type IntentFailure = z.infer<typeof IntentFailureSchema>;

/** The result of one proposal: a parsed intent, or a typed failure. */
export type IntentProposal =
  | { readonly ok: true; readonly intent: Intent }
  | { readonly ok: false; readonly failure: IntentFailure };
