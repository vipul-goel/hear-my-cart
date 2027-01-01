import { z } from 'zod';
import {
  ActionIdSchema,
  BasketIdSchema,
  EpochMsSchema,
  GenerationSchema,
  LaneLabelSchema,
  LineIdSchema,
  PaiseSchema,
  PairingCodeSchema,
  PairingOfferIdSchema,
  QuantitySchema,
  RequestIdSchema,
  RevisionSchema,
  SizeLabelSchema,
  SkuSchema,
  VariantSchema,
  VersionSchema,
} from './ids.js';
import {
  AddQuantitySchema,
  BasketSchema,
  BasketStateSchema,
  ExpiredReasonSchema,
  FailedReasonSchema,
  LanePairingStatusSchema,
  LineRequestKindSchema,
  LineSchema,
  LineTopicSchema,
  PairingVoidReasonSchema,
  RequestStatusSchema,
  RequestTopicSchema,
  VerifiedOriginSchema,
  isTopicRequestStatus,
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
 *
 * Rules both sides keep:
 * - The server answers every command that parses with exactly one `Ack` carrying its `actionId`,
 *   a `Heartbeat` included, on the socket that sent it. A repeated `actionId` receives the first
 *   result again and changes nothing. A message that does not parse gets an `Error` with reason
 *   `invalidMessage`, and no `Ack`.
 * - On connect the server sends a `Snapshot`, then the lane's `PairingState`, a `PairingOffer`
 *   while one stands, a `Card` for every open card of the lane, and a `SessionWarning` while one
 *   stands. All of these come before the first `Ack` of the socket, so a request whose card the
 *   browser held as open, and that was not sent by then, has closed. When Reset starts a new
 *   generation it sends that generation's `Snapshot`, then its `PairingState`. When the health of
 *   the register source changes, and only then, it sends a `Snapshot` of the current generation and
 *   revision. A session may have more than one socket open, one per tab: each receives every event
 *   of the lane.
 * - While its socket is open the browser sends a `Heartbeat` as soon as the first `Snapshot` of the
 *   connection or of a new generation arrives, and then every `heartbeatMs` of that snapshot. It
 *   sends `CardRendered` each time it has painted a `Card` or `CardUpdate` whose status is QUEUED.
 * - The first `Snapshot` after a connect replaces everything the browser holds about the lane,
 *   cards, pairing and warning included; the events that follow it bring them back as they stand.
 *   A later `Snapshot`, of the generation Reset started, replaces the basket and catalog, clears
 *   the pairing state and offer, and removes no card: an approved request of an earlier generation
 *   is still reconciled after Reset, and its card still receives updates. From a later `Snapshot` of
 *   the generation it holds, at the revision it holds or above, the browser takes the source health
 *   and nothing else. One of an earlier generation or a lower revision changes nothing.
 * - The browser keeps one card per request ID. A `Card` or `CardUpdate` replaces the card it holds
 *   for that ID unless the one it holds has a higher `requestVersion`; either may name a card the
 *   browser does not hold, for example after a reload.
 * - A `Delta` of the basket's own basket ID and generation applies when its `fromRevision` is the
 *   basket's revision and is ignored when its `revision` is at or below it; a `Delta` of an earlier
 *   generation is ignored. Any other `Delta` shows that updates were missed, and the browser
 *   reconnects for a snapshot.
 * - A `PairingState` or `PairingOffer` applies only to the generation of the basket the browser
 *   holds. An offer stands until a `PairingState` of its generation gives a status other than
 *   `confirmed`.
 * - The server refuses the upgrade from an origin it does not allow. From an allowed origin it
 *   accepts the upgrade, and closes the socket with `REGISTER_CLOSE_CODES.sessionEnded` when the
 *   request names no live session, or later when the session expires or its lane closes; an open
 *   session's socket first receives an `Error` with reason `sessionExpired`. After that close the
 *   browser does not reconnect: it offers a new lane. After any other close it reconnects with
 *   backoff, and the snapshot that follows replaces what it holds.
 */

/*
 * Endpoints
 */

/** The register's WebSocket. The browser authenticates with its session cookie, never in the URL. */
export const REGISTER_EVENTS_PATH = '/register/events';

/**
 * Opens a lane: a `POST` of `CreateLaneRequest` as `application/json`, from the page's own origin.
 * The reply is 201 with `CreateLaneResponse` and sets the session cookie; 403 refuses another
 * origin and 429 a browser over the rate limit. No endpoint lists lanes.
 */
export const DEMO_LANES_PATH = '/api/demo/lanes';

/** The body of a lane request: an empty object. The server chooses everything about the lane. */
export const CreateLaneRequestSchema = z.strictObject({});
export type CreateLaneRequest = z.infer<typeof CreateLaneRequestSchema>;

/** The reply to a lane request. The session itself travels only in its HttpOnly cookie. */
export const CreateLaneResponseSchema = z.strictObject({
  lane: LaneLabelSchema,
});
export type CreateLaneResponse = z.infer<typeof CreateLaneResponseSchema>;

/** The close codes the server uses on the register socket for its own reasons. */
export const REGISTER_CLOSE_CODES = {
  /** No live session: none was sent, it expired, or its lane ended. Not followed by a reconnect. */
  sessionEnded: 4001,
} as const;

/*
 * Commands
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

/**
 * Approves the exact operation bound to the card: the change of a line, or the addition of the
 * card's item. Refused on a price review and on a topic, which have nothing to apply.
 */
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

/**
 * Reviewed, no change: closes a review without adjustment. On a topic card it marks the topic as
 * done. Either way nothing on the bill changes.
 */
export const CloseReviewCommandSchema = z.strictObject({
  type: z.literal('CloseReview'),
  ...cardCommand,
});

/** Marks the basket ready for its review total. Refused while a request is open. */
export const ReadyCommandSchema = z.strictObject({
  type: z.literal('Ready'),
  ...basketCommand,
});

/**
 * Ends the lane: a completed simulated checkout from READY, a cancellation from SCANNING. `state` is
 * the basket state the cashier pressed End in. When the basket is in the other of the two as End
 * takes its turn, End is rejected with `staleVersion` and changes nothing.
 */
export const EndCommandSchema = z.strictObject({
  type: z.literal('End'),
  ...basketCommand,
  state: BasketStateSchema.exclude(['CLOSED']),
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

/**
 * One catalog item as the register sells it. The register's scan buttons and line names come from
 * here; the browser holds no catalog of its own. Its text is untrusted and is rendered escaped.
 */
export const RegisterCatalogItemSchema = z
  .strictObject({
    sku: SkuSchema,
    variant: VariantSchema,
    /** The item name as the register shows it, for example "Instant coffee". */
    name: z.string().min(1).max(80),
    size: SizeLabelSchema,
    unitPricePaise: PaiseSchema.positive(),
    /** The fixed line discount a cashier can apply once to this item's line, or null. */
    offerDiscountPaise: PaiseSchema.positive().nullable(),
  })
  .superRefine((item, ctx) => {
    if (item.offerDiscountPaise !== null && item.offerDiscountPaise > item.unitPricePaise) {
      ctx.addIssue({
        code: 'custom',
        path: ['offerDiscountPaise'],
        message: 'an offer is never more than the unit price',
      });
    }
  });
export type RegisterCatalogItem = z.infer<typeof RegisterCatalogItemSchema>;

/** The heartbeat intervals a register can be given, in milliseconds: the configuration's bounds. */
export const MIN_HEARTBEAT_MS = 100;
export const MAX_HEARTBEAT_MS = 600_000;

/**
 * The full basket, with what the register needs to show and keep it. Replaces the browser's
 * basket and catalog after a connect or Reset. Sent also when the source's health changes: the
 * browser then takes only `sourceHealth` from it.
 */
export const ServerSnapshotSchema = z
  .strictObject({
    type: z.literal('Snapshot'),
    /** Its `sourceHealth` is the lane's register source as the server judges it now. */
    basket: BasketSchema,
    catalog: z.array(RegisterCatalogItemSchema),
    /** How often the register sends a `Heartbeat`. */
    heartbeatMs: z.number().int().min(MIN_HEARTBEAT_MS).max(MAX_HEARTBEAT_MS),
    /**
     * The server's clock when it sent the snapshot. Every other time in this protocol is on the
     * server's clock, so the browser counts down to one from its offset to this value, never from
     * its own clock alone.
     */
    serverTime: EpochMsSchema,
  })
  .superRefine((snapshot, ctx) => {
    const seen = new Set<string>();
    snapshot.catalog.forEach((item, index) => {
      const key = `${item.sku}\u0000${item.variant}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['catalog', index],
          message: 'the catalog lists each item once',
        });
      }
      seen.add(key);
    });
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

/**
 * The controls a card of each kind may offer while the cashier can still act. `ApplyRequest` is
 * the change on a quantity, removal or discount card and the addition on an addition card;
 * `CloseReview` closes a review with no change and marks a topic as done.
 */
const CARD_ACTIONS_BY_KIND: Readonly<Record<RequestKind, ReadonlySet<CardAction>>> = {
  setQuantity: new Set(['ApplyRequest', 'Discuss', 'Decline']),
  remove: new Set(['ApplyRequest', 'Discuss', 'Decline']),
  priceReview: new Set(['CloseReview', 'Discuss', 'Decline']),
  discountReview: new Set(['ApplyRequest', 'CloseReview', 'Discuss', 'Decline']),
  addItem: new Set(['ApplyRequest', 'Discuss', 'Decline']),
  topic: new Set(['CloseReview', 'Discuss', 'Decline']),
};

type AddCardIssue = (path: (string | number)[], message: string) => void;

/** What every card shows of the request's outcome. */
interface CardOutcome {
  readonly status: RequestStatus;
  readonly origin: string | null;
  readonly expiredReason: string | null;
  readonly failedReason: string | null;
}

/** An origin or a reason is shown exactly in the status it belongs to. */
function outcomeIssues(card: CardOutcome, add: AddCardIssue): void {
  if ((card.status === 'VERIFIED') !== (card.origin !== null)) {
    add(['origin'], 'an origin is shown exactly when the request is VERIFIED');
  }
  if ((card.status === 'EXPIRED') !== (card.expiredReason !== null)) {
    add(['expiredReason'], 'a reason is shown exactly when the request is EXPIRED');
  }
  if ((card.status === 'FAILED') !== (card.failedReason !== null)) {
    add(['failedReason'], 'a reason is shown exactly when the request is FAILED');
  }
}

/**
 * Each control is listed once, and only a control of the card's kind while the cashier can still
 * act. Returns the controls listed.
 */
function actionIssues(
  card: {
    readonly kind: RequestKind;
    readonly status: RequestStatus;
    readonly actions: readonly CardAction[];
  },
  add: AddCardIssue,
): ReadonlySet<CardAction> {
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
  return seen;
}

/** The item name a card shows, as the register shows it, for example "Instant coffee". */
export const CardItemNameSchema = z.string().min(1).max(80);

/**
 * The card of a request of one of the four kinds that change or review a line. It holds what the
 * screen shows and the bindings a cashier action must match.
 */
export const LineRequestCardSchema = z
  .strictObject({
    /** The card's stable ID. */
    requestId: RequestIdSchema,
    generation: GenerationSchema,
    requestVersion: VersionSchema,
    kind: LineRequestKindSchema,
    /** Item name as shown on the register, for example "Instant coffee". */
    itemName: CardItemNameSchema,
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
    outcomeIssues(card, add);

    const seen = actionIssues(card, add);
    if (
      card.kind === 'discountReview' &&
      card.offerDiscountPaise === null &&
      seen.has('ApplyRequest')
    ) {
      add(['actions'], 'a discount review applies a change only when an offer is available');
    }
  });
export type LineRequestCard = z.infer<typeof LineRequestCardSchema>;

/**
 * The card of a request to add an item of the store. It shows the item with the catalog's price
 * and how many to add. The item has no line on the bill, so the card names none and shows no
 * existing quantity.
 */
export const AddItemCardSchema = z
  .strictObject({
    /** The card's stable ID. */
    requestId: RequestIdSchema,
    generation: GenerationSchema,
    requestVersion: VersionSchema,
    kind: z.literal('addItem'),
    /** Item name as shown on the register, for example "Filter coffee". */
    itemName: CardItemNameSchema,
    size: SizeLabelSchema,
    /** The catalog's unit price of the item. */
    unitPricePaise: PaiseSchema.positive(),
    /** How many to add: the quantity the new line is to show. */
    requestedQuantity: AddQuantitySchema,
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
    const add: AddCardIssue = (path, message) => ctx.addIssue({ code: 'custom', path, message });
    if (card.status === 'REVIEWED_NO_CHANGE') {
      add(['status'], 'an addition is approved or declined, never closed with no change');
    }
    outcomeIssues(card, add);
    actionIssues(card, add);
  });
export type AddItemCard = z.infer<typeof AddItemCardSchema>;

/** The fields of a topic card besides what the topic is about. It shows no price and no quantity. */
const topicCardFields = {
  /** The card's stable ID. */
  requestId: RequestIdSchema,
  generation: GenerationSchema,
  requestVersion: VersionSchema,
  kind: z.literal('topic'),
  status: RequestStatusSchema,
  /** A topic is never VERIFIED. */
  origin: z.null(),
  /** Set exactly when the status is EXPIRED. */
  expiredReason: ExpiredReasonSchema.nullable(),
  /** A topic is never FAILED. */
  failedReason: z.null(),
  /** The controls currently enabled. Empty once closed. */
  actions: z.array(CardActionSchema),
};

/** The rules of a topic card: a topic changes nothing on the bill, so nothing approves it. */
function topicCardIssues(
  card: CardOutcome & { readonly kind: 'topic'; readonly actions: readonly CardAction[] },
  add: AddCardIssue,
): void {
  if (!isTopicRequestStatus(card.status)) {
    add(['status'], `a topic changes nothing on the bill, so it is never ${card.status}`);
  }
  outcomeIssues(card, add);
  actionIssues(card, add);
}

/** The card of a topic about an item that is on the bill: the topic, the item and its line. */
export const LineTopicCardSchema = z
  .strictObject({
    ...topicCardFields,
    topic: LineTopicSchema,
    /** Item name as shown on the register, for example "Tea". */
    itemName: CardItemNameSchema,
    size: SizeLabelSchema,
    /** The line the topic is about, so that the screen can mark it. */
    lineId: LineIdSchema,
  })
  .superRefine((card, ctx) => {
    topicCardIssues(card, (path, message) => ctx.addIssue({ code: 'custom', path, message }));
  });
export type LineTopicCard = z.infer<typeof LineTopicCardSchema>;

/** The card of a topic alone: the topic, and nothing of the bill. */
export const PlainTopicCardSchema = z
  .strictObject({
    ...topicCardFields,
    topic: RequestTopicSchema,
  })
  .superRefine((card, ctx) => {
    topicCardIssues(card, (path, message) => ctx.addIssue({ code: 'custom', path, message }));
  });
export type PlainTopicCard = z.infer<typeof PlainTopicCardSchema>;

/**
 * A request card. Its stable ID is the request ID: one card per request, re-sent unchanged after a
 * reconnect. One member per binding, each strict: a line request, an addition, a topic about a
 * line, or a topic alone.
 */
export const RequestCardSchema = z.discriminatedUnion('kind', [
  LineRequestCardSchema,
  AddItemCardSchema,
  // The two topic members share their kind: this picks them apart, and each is strict.
  z
    .looseObject({ kind: z.literal('topic') })
    .pipe(z.union([LineTopicCardSchema, PlainTopicCardSchema])),
]);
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

/**
 * The idle session will expire at `expiresAt`; the register offers a control to stay signed in.
 * `expiresAt` null withdraws a warning: the session was extended, a cashier action restarted the
 * idle timer, or a call was linked to the lane, which stops the timer.
 */
export const ServerSessionWarningSchema = z.strictObject({
  type: z.literal('SessionWarning'),
  expiresAt: EpochMsSchema.nullable(),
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
