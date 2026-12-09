import { z } from 'zod';
import {
  ActionIdSchema,
  BasketIdSchema,
  EpochMsSchema,
  GenerationSchema,
  LineIdSchema,
  PaiseSchema,
  PairingCodeSchema,
  PairingOfferIdSchema,
  QuantitySchema,
  RequestIdSchema,
  RevisionSchema,
  SizeLabelSchema,
  SkuSchema,
  VersionSchema,
} from './ids.js';
import {
  BasketSchema,
  BasketStateSchema,
  ExpiredReasonSchema,
  FailedReasonSchema,
  LanePairingStatusSchema,
  LineSchema,
  PairingVoidReasonSchema,
  RequestKindSchema,
  RequestStatusSchema,
  VerifiedOriginSchema,
} from './records.js';
import type { RequestKind, RequestStatus } from './records.js';

/*
 * The register protocol between a cashier's browser and the server.
 *
 * Commands travel from the browser to the server. Each carries a client-generated `actionId` and
 * the versions it expects. The server derives authority from the authenticated channel: no command
 * has a field for a price, a role or a lane, and unknown properties are rejected.
 *
 * Server events travel from the server to the browser. They may carry the lane label and prices.
 * Nothing in either direction carries a caller transcript, a phone number or a telephony call
 * identifier. A pairing code appears only in the pairing state shown on the cashier's own screen.
 */

/** Fields every command carries. */
const anyCommand = {
  actionId: ActionIdSchema,
};

/** Fields of a command that acts on the lane's basket: bound to the generation it was sent for. */
const basketCommand = {
  ...anyCommand,
  generation: GenerationSchema,
};

/** Fields of a command on a request card: bound to the request and the version shown. */
const cardCommand = {
  ...basketCommand,
  requestId: RequestIdSchema,
  requestVersion: VersionSchema,
};

/** Fields of a command on a pairing offer. */
const pairingCommand = {
  ...basketCommand,
  offerId: PairingOfferIdSchema,
};

/** Adds one item to its active line, or creates a line. */
export const ScanCommandSchema = z.strictObject({
  type: z.literal('Scan'),
  ...basketCommand,
  sku: SkuSchema,
});

/** Sets a line's absolute quantity; zero removes the line. Never a relative change. */
export const SetQuantityCommandSchema = z.strictObject({
  type: z.literal('SetQuantity'),
  ...basketCommand,
  lineId: LineIdSchema,
  expectedLineVersion: VersionSchema,
  absoluteQuantity: QuantitySchema,
});

/** Applies the fixed rice offer to the rice line. */
export const ApplyRiceOfferCommandSchema = z.strictObject({
  type: z.literal('ApplyRiceOffer'),
  ...basketCommand,
  lineId: LineIdSchema,
  expectedLineVersion: VersionSchema,
});

/** Issues a new pairing code on the lane. Refused while a call is linked. */
export const IssueCodeCommandSchema = z.strictObject({
  type: z.literal('IssueCode'),
  ...basketCommand,
});

/** Accepts the pending caller named by the offer. */
export const AcceptPairCommandSchema = z.strictObject({
  type: z.literal('AcceptPair'),
  ...pairingCommand,
});

/** Rejects the pending caller named by the offer. */
export const RejectPairCommandSchema = z.strictObject({
  type: z.literal('RejectPair'),
  ...pairingCommand,
});

/** Reports that the browser painted the card. Proves rendering, never human attention. */
export const CardRenderedCommandSchema = z.strictObject({
  type: z.literal('CardRendered'),
  ...cardCommand,
});

/** Approves the exact operation bound to the card. */
export const ApplyRequestCommandSchema = z.strictObject({
  type: z.literal('ApplyRequest'),
  ...cardCommand,
});

/** Check with shopper. The request stays open. */
export const DiscussCommandSchema = z.strictObject({
  type: z.literal('Discuss'),
  ...cardCommand,
});

/** Declines the request. */
export const DeclineCommandSchema = z.strictObject({
  type: z.literal('Decline'),
  ...cardCommand,
});

/** Reviewed, no change: closes a review without adjustment. */
export const CloseReviewCommandSchema = z.strictObject({
  type: z.literal('CloseReview'),
  ...cardCommand,
});

/** Marks the basket ready for its review total. Refused while a request is open. */
export const ReadyCommandSchema = z.strictObject({
  type: z.literal('Ready'),
  ...basketCommand,
});

/** Ends the lane: a completed simulated checkout from READY, a cancellation from SCANNING. */
export const EndCommandSchema = z.strictObject({
  type: z.literal('End'),
  ...basketCommand,
});

/** Cancels the lane's basket and starts a new generation on the same lane. */
export const ResetCommandSchema = z.strictObject({
  type: z.literal('Reset'),
  ...basketCommand,
});

/** Adds the four sample lines. Accepted only at revision 0 of a generation. */
export const LoadSampleCommandSchema = z.strictObject({
  type: z.literal('LoadSample'),
  ...basketCommand,
});

/** The "stay signed in" control on the idle-session warning. */
export const ExtendSessionCommandSchema = z.strictObject({
  type: z.literal('ExtendSession'),
  ...anyCommand,
});

/** The register's periodic heartbeat, which keeps the source live. */
export const HeartbeatCommandSchema = z.strictObject({
  type: z.literal('Heartbeat'),
  ...anyCommand,
});

export const CashierCommandSchema = z.discriminatedUnion('type', [
  ScanCommandSchema,
  SetQuantityCommandSchema,
  ApplyRiceOfferCommandSchema,
  IssueCodeCommandSchema,
  AcceptPairCommandSchema,
  RejectPairCommandSchema,
  CardRenderedCommandSchema,
  ApplyRequestCommandSchema,
  DiscussCommandSchema,
  DeclineCommandSchema,
  CloseReviewCommandSchema,
  ReadyCommandSchema,
  EndCommandSchema,
  ResetCommandSchema,
  LoadSampleCommandSchema,
  ExtendSessionCommandSchema,
  HeartbeatCommandSchema,
]);
export type CashierCommand = z.infer<typeof CashierCommandSchema>;
export type CashierCommandType = CashierCommand['type'];

export const CASHIER_COMMAND_TYPES = [
  'Scan',
  'SetQuantity',
  'ApplyRiceOffer',
  'IssueCode',
  'AcceptPair',
  'RejectPair',
  'CardRendered',
  'ApplyRequest',
  'Discuss',
  'Decline',
  'CloseReview',
  'Ready',
  'End',
  'Reset',
  'LoadSample',
  'ExtendSession',
  'Heartbeat',
] as const satisfies readonly CashierCommandType[];

/*
 * Server events
 */

/** The full basket. Replaces the browser's local state, for example after a reconnect or Reset. */
export const ServerSnapshotSchema = z.strictObject({
  type: z.literal('Snapshot'),
  basket: BasketSchema,
});

/**
 * Changes on top of `fromRevision`: every line that changed, in full, with the new total and state.
 * A browser whose revision is not `fromRevision` ignores an older delta and reconnects on a gap.
 */
export const ServerDeltaSchema = z
  .strictObject({
    type: z.literal('Delta'),
    basketId: BasketIdSchema,
    generation: GenerationSchema,
    fromRevision: RevisionSchema,
    revision: RevisionSchema,
    lines: z.array(LineSchema),
    totalPaise: PaiseSchema,
    state: BasketStateSchema,
  })
  .superRefine((delta, ctx) => {
    if (delta.revision <= delta.fromRevision) {
      ctx.addIssue({
        code: 'custom',
        path: ['revision'],
        message: 'a delta moves the basket to a later revision',
      });
    }
    const seen = new Set<string>();
    delta.lines.forEach((line, index) => {
      if (seen.has(line.lineId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['lines', index, 'lineId'],
          message: 'a delta lists each changed line once',
        });
      }
      seen.add(line.lineId);
    });
  });

/** The cashier controls a card may offer, named by the command each one sends. */
export const CARD_ACTIONS = ['ApplyRequest', 'Discuss', 'Decline', 'CloseReview'] as const;
export const CardActionSchema = z.enum(CARD_ACTIONS);
export type CardAction = z.infer<typeof CardActionSchema>;

/** Statuses in which the cashier can still act on a card. */
const ACTIONABLE_STATUSES: ReadonlySet<RequestStatus> = new Set(['QUEUED', 'DELIVERED', 'DISCUSS']);

const CARD_ACTIONS_BY_KIND: Readonly<Record<RequestKind, ReadonlySet<CardAction>>> = {
  setQuantity: new Set(['ApplyRequest', 'Discuss', 'Decline']),
  remove: new Set(['ApplyRequest', 'Discuss', 'Decline']),
  priceReview: new Set(['CloseReview', 'Discuss', 'Decline']),
  discountReview: new Set(['ApplyRequest', 'CloseReview', 'Discuss', 'Decline']),
};

/**
 * A request card. Its stable ID is the request ID: one card per request, re-sent unchanged after a
 * reconnect. It holds what the screen shows and the bindings a cashier action must match.
 */
export const RequestCardSchema = z
  .strictObject({
    /** The card's stable ID. */
    requestId: RequestIdSchema,
    generation: GenerationSchema,
    requestVersion: VersionSchema,
    kind: RequestKindSchema,
    /** Item name as shown on the register, for example "Instant coffee". */
    itemName: z.string().min(1).max(80),
    size: SizeLabelSchema,
    unitPricePaise: PaiseSchema.positive(),
    /**
     * The quantity the request was made against (the request's expected quantity), fixed for the
     * life of the card. It is not the live line quantity, which may later change by hand or reach
     * zero; the basket shows the live quantity.
     */
    existingQuantity: QuantitySchema.min(1),
    /** The absolute target quantity: zero for a removal, null for a review. */
    requestedQuantity: QuantitySchema.nullable(),
    /** The fixture offer a discount review can apply, if the line is eligible; otherwise null. */
    offerDiscountPaise: PaiseSchema.positive().nullable(),
    /** The original line the card is bound to, and the line version it expects. */
    lineId: LineIdSchema,
    expectedLineVersion: VersionSchema,
    status: RequestStatusSchema,
    /** Set exactly when the status is VERIFIED. */
    origin: VerifiedOriginSchema.nullable(),
    /** Set exactly when the status is EXPIRED. */
    expiredReason: ExpiredReasonSchema.nullable(),
    /** Set exactly when the status is FAILED. */
    failedReason: FailedReasonSchema.nullable(),
    /** The controls currently enabled. Empty once approved or closed. */
    actions: z.array(CardActionSchema),
  })
  .superRefine((card, ctx) => {
    const add = (path: (string | number)[], message: string) =>
      ctx.addIssue({ code: 'custom', path, message });

    switch (card.kind) {
      case 'setQuantity':
        if (card.requestedQuantity === null) {
          add(['requestedQuantity'], 'a quantity card shows the requested quantity');
        } else if (card.requestedQuantity === card.existingQuantity) {
          add(['requestedQuantity'], 'a request to keep the current quantity has no card');
        }
        break;
      case 'remove':
        if (card.requestedQuantity !== 0) add(['requestedQuantity'], 'a removal requests zero');
        break;
      case 'priceReview':
      case 'discountReview':
        if (card.requestedQuantity !== null) {
          add(['requestedQuantity'], 'a review requests no quantity');
        }
        break;
    }
    if (card.kind !== 'discountReview' && card.offerDiscountPaise !== null) {
      add(['offerDiscountPaise'], 'only a discount review card shows an offer');
    }
    if ((card.status === 'VERIFIED') !== (card.origin !== null)) {
      add(['origin'], 'an origin is shown exactly when the request is VERIFIED');
    }
    if ((card.status === 'EXPIRED') !== (card.expiredReason !== null)) {
      add(['expiredReason'], 'a reason is shown exactly when the request is EXPIRED');
    }
    if ((card.status === 'FAILED') !== (card.failedReason !== null)) {
      add(['failedReason'], 'a reason is shown exactly when the request is FAILED');
    }

    const allowed = ACTIONABLE_STATUSES.has(card.status)
      ? CARD_ACTIONS_BY_KIND[card.kind]
      : new Set<CardAction>();
    const seen = new Set<CardAction>();
    card.actions.forEach((action, index) => {
      if (seen.has(action)) add(['actions', index], 'each action is listed once');
      seen.add(action);
      if (!allowed.has(action)) {
        add(['actions', index], `${action} is not available on this card in its status`);
      }
    });
    if (
      card.kind === 'discountReview' &&
      card.offerDiscountPaise === null &&
      seen.has('ApplyRequest')
    ) {
      add(['actions'], 'a discount review applies a change only when an offer is available');
    }
  });
export type RequestCard = z.infer<typeof RequestCardSchema>;

/** A new card: shown with a visual indicator, a live announcement and an optional chime. */
export const ServerCardSchema = z.strictObject({
  type: z.literal('Card'),
  card: RequestCardSchema,
});

/** A change to a card already shown, with the same request ID. */
export const ServerCardUpdateSchema = z.strictObject({
  type: z.literal('CardUpdate'),
  card: RequestCardSchema,
});

/** A pending caller confirmed the store and lane; the cashier may accept or reject it. */
export const ServerPairingOfferSchema = z.strictObject({
  type: z.literal('PairingOffer'),
  generation: GenerationSchema,
  offerId: PairingOfferIdSchema,
  /** When the offer lapses if the cashier has not accepted it. */
  expiresAt: EpochMsSchema,
});

/** The lane's pairing state. The code is present only while it is issued and unused. */
export const ServerPairingStateSchema = z
  .strictObject({
    type: z.literal('PairingState'),
    generation: GenerationSchema,
    status: LanePairingStatusSchema,
    code: PairingCodeSchema.nullable(),
    codeExpiresAt: EpochMsSchema.nullable(),
    voidReason: PairingVoidReasonSchema.nullable(),
  })
  .superRefine((state, ctx) => {
    const issued = state.status === 'issued';
    if (issued !== (state.code !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['code'],
        message: 'the code is shown exactly while it is issued',
      });
    }
    if (issued !== (state.codeExpiresAt !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['codeExpiresAt'],
        message: 'the code expiry is shown exactly while the code is issued',
      });
    }
    if ((state.status === 'void') !== (state.voidReason !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['voidReason'],
        message: 'a void reason is shown exactly when the code is void',
      });
    }
  });

/** Why the server rejected a command. */
export const COMMAND_REJECT_REASONS = [
  'staleGeneration',
  'staleVersion',
  'notFound',
  'notAllowed',
  'requestOpen',
  'outOfRange',
  'unknownItem',
  'alreadyApplied',
  'callLinked',
  'rateLimited',
  'sessionExpired',
  // This generation's basket is CLOSED, so the generation takes no write, Ready, End or new
  // pairing code, and no new draft or request from the shopper. End leaves the lane on the closed
  // generation until Reset starts the next one.
  'basketClosed',
  // This generation's request book holds an approved request whose call ended, so it takes no new
  // pairing code until that request settles or Reset starts the next generation.
  'requestSettling',
] as const;
export const CommandRejectReasonSchema = z.enum(COMMAND_REJECT_REASONS);
export type CommandRejectReason = z.infer<typeof CommandRejectReasonSchema>;

/** The result of one action. A repeated `actionId` receives the first result again. */
export const CommandResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('applied') }),
  z.strictObject({ outcome: z.literal('rejected'), reason: CommandRejectReasonSchema }),
  z.strictObject({ outcome: z.literal('unknown') }),
]);
export type CommandResult = z.infer<typeof CommandResultSchema>;

export const ServerAckSchema = z.strictObject({
  type: z.literal('Ack'),
  actionId: ActionIdSchema,
  result: CommandResultSchema,
});

/** The idle session will expire; the register offers a control to stay signed in. */
export const ServerSessionWarningSchema = z.strictObject({
  type: z.literal('SessionWarning'),
  expiresAt: EpochMsSchema,
});

/** Why the server reports an error that is not tied to one accepted action. */
export const SERVER_ERROR_REASONS = [
  'invalidMessage',
  'sessionExpired',
  'rateLimited',
  'internal',
] as const;
export const ServerErrorReasonSchema = z.enum(SERVER_ERROR_REASONS);
export type ServerErrorReason = z.infer<typeof ServerErrorReasonSchema>;

export const ServerErrorSchema = z.strictObject({
  type: z.literal('Error'),
  reason: ServerErrorReasonSchema,
});

export const ServerEventSchema = z.discriminatedUnion('type', [
  ServerSnapshotSchema,
  ServerDeltaSchema,
  ServerCardSchema,
  ServerCardUpdateSchema,
  ServerPairingOfferSchema,
  ServerPairingStateSchema,
  ServerAckSchema,
  ServerSessionWarningSchema,
  ServerErrorSchema,
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;
export type ServerEventType = ServerEvent['type'];

export const SERVER_EVENT_TYPES = [
  'Snapshot',
  'Delta',
  'Card',
  'CardUpdate',
  'PairingOffer',
  'PairingState',
  'Ack',
  'SessionWarning',
  'Error',
] as const satisfies readonly ServerEventType[];
