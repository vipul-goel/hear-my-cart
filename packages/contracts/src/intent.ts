import { z } from 'zod';
import { MAX_QUANTITY, QuantitySchema } from './ids.js';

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

export const HelpIntentSchema = z.strictObject({ kind: z.literal('help') });
export const RepeatIntentSchema = z.strictObject({ kind: z.literal('repeat') });
export const StopWatchIntentSchema = z.strictObject({ kind: z.literal('stopWatch') });
/**
 * The caller is done with the call, or has nothing more to ask. It never means payment: a caller who
 * wants to pay, also one who says in the same sentence that they are done, is `unsupported`.
 */
export const FinishIntentSchema = z.strictObject({ kind: z.literal('finish') });
export const ClarifyIntentSchema = z.strictObject({ kind: z.literal('clarify') });
export const UnsupportedIntentSchema = z.strictObject({ kind: z.literal('unsupported') });

export const IntentSchema = z.discriminatedUnion('kind', [
  QueryIntentSchema,
  WatchIntentSchema,
  AlertsIntentSchema,
  QuantityDraftIntentSchema,
  RelativeQuantityDraftIntentSchema,
  RemoveDraftIntentSchema,
  ReviewDraftIntentSchema,
  HelpIntentSchema,
  RepeatIntentSchema,
  StopWatchIntentSchema,
  FinishIntentSchema,
  ClarifyIntentSchema,
  UnsupportedIntentSchema,
]);
export type Intent = z.infer<typeof IntentSchema>;
export type IntentKind = Intent['kind'];

export const INTENT_KINDS = [
  'query',
  'watch',
  'alerts',
  'quantityDraft',
  'relativeQuantityDraft',
  'removeDraft',
  'reviewDraft',
  'help',
  'repeat',
  'stopWatch',
  'finish',
  'clarify',
  'unsupported',
] as const satisfies readonly IntentKind[];

/** Why the intent provider produced no intent. Every failure leads to a recovery prompt. */
export const INTENT_FAILURES = ['timeout', 'invalid', 'refused', 'unavailable'] as const;
export const IntentFailureSchema = z.enum(INTENT_FAILURES);
export type IntentFailure = z.infer<typeof IntentFailureSchema>;

/** The result of one proposal: a parsed intent, or a typed failure. */
export type IntentProposal =
  | { readonly ok: true; readonly intent: Intent }
  | { readonly ok: false; readonly failure: IntentFailure };
