/*
 * What the test seam reads from a request: the lane label in the path and the JSON body. Every
 * object is strict, so a property the seam does not know is refused rather than ignored.
 */
import {
  AddQuantitySchema,
  LaneLabelSchema,
  LineIdSchema,
  LineTopicSchema,
  QuantitySchema,
  RequestTopicSchema,
  SkuSchema,
} from '@hear-my-cart/contracts';
import { COMMAND_REJECTIONS } from '@hear-my-cart/domain/commands';
import { z } from 'zod';

/** The path parameters of every seam route: the lane label, as the router decoded it. */
export const LaneParamsSchema = z.object({ lane: LaneLabelSchema });

/**
 * What the shopper asks for of a line, as the request service takes it: a change or a review of it,
 * or one of the topics that can be about a line.
 */
const LineProposalSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('setQuantity'), quantity: QuantitySchema }),
  z.strictObject({ kind: z.literal('remove') }),
  z.strictObject({ kind: z.literal('priceReview') }),
  z.strictObject({ kind: z.literal('discountReview') }),
  z.strictObject({ kind: z.literal('topic'), topic: LineTopicSchema }),
]);

/** An item of the store to add, and how many of it. The body names the item beside it. */
const AdditionSchema = z.strictObject({
  kind: z.literal('addItem'),
  quantity: AddQuantitySchema,
});

/** A topic alone: any topic of the closed list, about no line. */
const PlainTopicSchema = z.strictObject({ kind: z.literal('topic'), topic: RequestTopicSchema });

/**
 * A request to create, and what it is about:
 * - a line, named by exactly one of the SKU of an active line or a line ID;
 * - for an addition, an item of the store, named by its SKU;
 * - for a topic alone, nothing beside the topic.
 */
export const CreateRequestBodySchema = z.union([
  z.strictObject({ sku: SkuSchema, proposal: LineProposalSchema }),
  z.strictObject({ lineId: LineIdSchema, proposal: LineProposalSchema }),
  z.strictObject({ sku: SkuSchema, proposal: AdditionSchema }),
  z.strictObject({ proposal: PlainTopicSchema }),
]);
export type CreateRequestBody = z.infer<typeof CreateRequestBodySchema>;

/** A delay the switch takes: a whole number of milliseconds, zero or more, in the safe range. */
const DelayMsSchema = z.number().int().nonnegative();

/** A commit fault, as the fault switch takes it. A rejection is one of the domain's own. */
export const CommitFaultBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('delay'), delayMs: DelayMsSchema }),
  z.strictObject({ kind: z.literal('reject'), rejection: z.enum(COMMAND_REJECTIONS) }),
  z.strictObject({ kind: z.literal('appliedUnconfirmed') }),
  z.strictObject({ kind: z.literal('lost') }),
]);

/** A receipt fault, as the fault switch takes it. */
export const ReceiptFaultBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('delay'), delayMs: DelayMsSchema }),
  z.strictObject({ kind: z.literal('drop') }),
]);
