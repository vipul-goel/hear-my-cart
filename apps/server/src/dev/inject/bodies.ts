/*
 * What the test seam reads from a request: the lane label in the path and the JSON body. Every
 * object is strict, so a property the seam does not know is refused rather than ignored.
 */
import { LaneLabelSchema, LineIdSchema, QuantitySchema, SkuSchema } from '@hear-my-cart/contracts';
import { COMMAND_REJECTIONS } from '@hear-my-cart/domain/commands';
import { z } from 'zod';

/** The path parameters of every seam route: the lane label, as the router decoded it. */
export const LaneParamsSchema = z.object({ lane: LaneLabelSchema });

/** What the shopper asks for, as the request service takes it. */
const ProposalSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('setQuantity'), quantity: QuantitySchema }),
  z.strictObject({ kind: z.literal('remove') }),
  z.strictObject({ kind: z.literal('priceReview') }),
  z.strictObject({ kind: z.literal('discountReview') }),
]);

/**
 * A request to create: its target, named by exactly one of the SKU of an active line or a line
 * ID, and the proposal.
 */
export const CreateRequestBodySchema = z.union([
  z.strictObject({ sku: SkuSchema, proposal: ProposalSchema }),
  z.strictObject({ lineId: LineIdSchema, proposal: ProposalSchema }),
]);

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
