import { z } from 'zod';
import {
  BasketIdSchema,
  CommandIdSchema,
  EpochMsSchema,
  EventIdSchema,
  GenerationSchema,
  LaneLabelSchema,
  PaiseSchema,
  RequestIdSchema,
  RevisionSchema,
  SequenceSchema,
} from './ids.js';
import {
  BasketModeSchema,
  BasketStateSchema,
  LanePairingStatusSchema,
  LineSchema,
  PairingVoidReasonSchema,
  RequestSchema,
  RequestStatusSchema,
  SourceHealthSchema,
} from './records.js';

/*
 * The per-basket event log. Each basket generation has its own sequence; consumers de-duplicate by
 * `eventId`, track the last sequence seen and treat a gap as stale until a fresh snapshot. Every
 * basket change carries the basket revision it produced.
 */

/*
 * Payloads
 */

/** A new generation starts on a lane, or a solo basket is created. It starts empty. */
export const BasketStartedPayloadSchema = z
  .strictObject({
    mode: BasketModeSchema,
    lane: LaneLabelSchema.nullable(),
  })
  .superRefine((payload, ctx) => {
    if ((payload.mode === 'solo') !== (payload.lane === null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['lane'],
        message: 'a solo basket has no lane and a staffed basket has one',
      });
    }
  });
export type BasketStartedPayload = z.infer<typeof BasketStartedPayloadSchema>;

/** The sample lines were loaded by one command at revision 0. */
export const SampleLoadedPayloadSchema = z.strictObject({
  commandId: CommandIdSchema,
  lines: z.array(LineSchema).min(1),
  totalPaise: PaiseSchema,
});
export type SampleLoadedPayload = z.infer<typeof SampleLoadedPayloadSchema>;

/**
 * What changed a line: a scan, an absolute quantity, the rice offer, or `addItem`, the approved
 * addition of an item that had no active line. An addition has a cause of its own because it can
 * create a line with a quantity above one, which a scan never does.
 */
export const LINE_CHANGE_CAUSES = ['scan', 'setQuantity', 'riceOffer', 'addItem'] as const;
export const LineChangeCauseSchema = z.enum(LINE_CHANGE_CAUSES);
export type LineChangeCause = z.infer<typeof LineChangeCauseSchema>;

/**
 * One register write changed one line. `before` is null only when the write created the line: a
 * scan of an item with no active line, and always an addition, which never changes a line that is
 * there. A line set to zero stays as a tombstone, so `after` is always present.
 */
export const LineChangedPayloadSchema = z
  .strictObject({
    commandId: CommandIdSchema,
    cause: LineChangeCauseSchema,
    before: LineSchema.nullable(),
    after: LineSchema,
    totalPaise: PaiseSchema,
  })
  .superRefine((payload, ctx) => {
    if (payload.before === null) {
      if (payload.cause !== 'scan' && payload.cause !== 'addItem') {
        ctx.addIssue({
          code: 'custom',
          path: ['before'],
          message: 'only a scan or an addition creates a line',
        });
      }
      return;
    }
    if (payload.cause === 'addItem') {
      ctx.addIssue({
        code: 'custom',
        path: ['before'],
        message: 'an addition creates a line and never changes one that is there',
      });
    }
    if (payload.before.lineId !== payload.after.lineId) {
      ctx.addIssue({
        code: 'custom',
        path: ['after', 'lineId'],
        message: 'a change keeps the line identity',
      });
    }
    if (payload.after.version <= payload.before.version) {
      ctx.addIssue({
        code: 'custom',
        path: ['after', 'version'],
        message: 'a changed line has a later version',
      });
    }
  });
export type LineChangedPayload = z.infer<typeof LineChangedPayloadSchema>;

/** Why the basket state changed. */
export const BASKET_STATE_CHANGE_REASONS = [
  'ready',
  'edited',
  'checkoutCompleted',
  'laneCancelled',
  'laneReset',
] as const;
export const BasketStateChangeReasonSchema = z.enum(BASKET_STATE_CHANGE_REASONS);
export type BasketStateChangeReason = z.infer<typeof BasketStateChangeReasonSchema>;

/**
 * Ready, an edit that returns a ready basket to scanning, End and Reset. End from READY completes
 * the simulated checkout; End from SCANNING and Reset are cancellations, never a successful checkout.
 */
export const BasketStateChangedPayloadSchema = z
  .strictObject({
    from: BasketStateSchema,
    to: BasketStateSchema,
    reason: BasketStateChangeReasonSchema,
  })
  .superRefine((payload, ctx) => {
    const { from, to, reason } = payload;
    const valid =
      (reason === 'ready' && from === 'SCANNING' && to === 'READY') ||
      (reason === 'edited' && from === 'READY' && to === 'SCANNING') ||
      (reason === 'checkoutCompleted' && from === 'READY' && to === 'CLOSED') ||
      (reason === 'laneCancelled' && from === 'SCANNING' && to === 'CLOSED') ||
      (reason === 'laneReset' && from !== 'CLOSED' && to === 'CLOSED');
    if (!valid) {
      ctx.addIssue({
        code: 'custom',
        path: ['reason'],
        message: 'the reason does not match the state change',
      });
    }
  });
export type BasketStateChangedPayload = z.infer<typeof BasketStateChangedPayloadSchema>;

/** The register source turned live or stale, judged by its heartbeat. */
export const SourceHealthChangedPayloadSchema = z.strictObject({
  sourceHealth: SourceHealthSchema,
});
export type SourceHealthChangedPayload = z.infer<typeof SourceHealthChangedPayloadSchema>;

/** A request was created or changed status. `previousStatus` is null when it was created. */
export const RequestChangedPayloadSchema = z.strictObject({
  previousStatus: RequestStatusSchema.nullable(),
  request: RequestSchema,
});
export type RequestChangedPayload = z.infer<typeof RequestChangedPayloadSchema>;

/** The lane's pairing state changed. Never carries the code or anything about the caller. */
export const PairingChangedPayloadSchema = z
  .strictObject({
    status: LanePairingStatusSchema,
    voidReason: PairingVoidReasonSchema.nullable(),
  })
  .superRefine((payload, ctx) => {
    if ((payload.status === 'void') !== (payload.voidReason !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['voidReason'],
        message: 'a void reason is recorded exactly when the code is void',
      });
    }
  });
export type PairingChangedPayload = z.infer<typeof PairingChangedPayloadSchema>;

/** Which control was refused while a request is open. */
export const BLOCKED_CLOSE_ACTIONS = ['ready', 'end'] as const;
export const BlockedCloseActionSchema = z.enum(BLOCKED_CLOSE_ACTIONS);
export type BlockedCloseAction = z.infer<typeof BlockedCloseActionSchema>;

/** Ready or End was refused because of the open request named in the event. */
export const CloseBlockedPayloadSchema = z.strictObject({
  action: BlockedCloseActionSchema,
});
export type CloseBlockedPayload = z.infer<typeof CloseBlockedPayloadSchema>;

/*
 * Event record: the envelope with `kind` and `payload` typed together.
 */

const envelope = {
  eventId: EventIdSchema,
  basketId: BasketIdSchema,
  generation: GenerationSchema,
  sequence: SequenceSchema,
  emittedAt: EpochMsSchema,
  requestId: RequestIdSchema.optional(),
  revision: RevisionSchema.optional(),
};

/** A basket change: the revision it produced is required. */
const basketChange = { ...envelope, revision: RevisionSchema };

/** A request event: the request it concerns is required. */
const requestEvent = { ...envelope, requestId: RequestIdSchema };

export const BasketStartedEventSchema = z
  .strictObject({
    ...basketChange,
    kind: z.literal('basketStarted'),
    payload: BasketStartedPayloadSchema,
  })
  .superRefine((event, ctx) => {
    if (event.revision !== 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['revision'],
        message: 'a new basket starts at revision 0',
      });
    }
  });

export const SampleLoadedEventSchema = z.strictObject({
  ...basketChange,
  kind: z.literal('sampleLoaded'),
  payload: SampleLoadedPayloadSchema,
});

export const LineChangedEventSchema = z.strictObject({
  ...basketChange,
  kind: z.literal('lineChanged'),
  payload: LineChangedPayloadSchema,
});

export const BasketStateChangedEventSchema = z.strictObject({
  ...basketChange,
  kind: z.literal('basketStateChanged'),
  payload: BasketStateChangedPayloadSchema,
});

export const SourceHealthChangedEventSchema = z.strictObject({
  ...envelope,
  kind: z.literal('sourceHealthChanged'),
  payload: SourceHealthChangedPayloadSchema,
});

export const RequestChangedEventSchema = z
  .strictObject({
    ...requestEvent,
    kind: z.literal('requestChanged'),
    payload: RequestChangedPayloadSchema,
  })
  .superRefine((event, ctx) => {
    const { request } = event.payload;
    if (request.requestId !== event.requestId) {
      ctx.addIssue({
        code: 'custom',
        path: ['requestId'],
        message: 'the event names the request it carries',
      });
    }
    if (request.basketId !== event.basketId || request.generation !== event.generation) {
      ctx.addIssue({
        code: 'custom',
        path: ['payload', 'request', 'basketId'],
        message: 'a request event belongs to the request basket and generation',
      });
    }
    if (event.payload.previousStatus === request.status) {
      ctx.addIssue({
        code: 'custom',
        path: ['payload', 'previousStatus'],
        message: 'a request event records a change of status',
      });
    }
  });

export const PairingChangedEventSchema = z.strictObject({
  ...envelope,
  kind: z.literal('pairingChanged'),
  payload: PairingChangedPayloadSchema,
});

export const CloseBlockedEventSchema = z.strictObject({
  ...requestEvent,
  kind: z.literal('closeBlocked'),
  payload: CloseBlockedPayloadSchema,
});

export const EventSchema = z.discriminatedUnion('kind', [
  BasketStartedEventSchema,
  SampleLoadedEventSchema,
  LineChangedEventSchema,
  BasketStateChangedEventSchema,
  SourceHealthChangedEventSchema,
  RequestChangedEventSchema,
  PairingChangedEventSchema,
  CloseBlockedEventSchema,
]);
export type Event = z.infer<typeof EventSchema>;
export type EventKind = Event['kind'];

export const EVENT_KINDS = [
  'basketStarted',
  'sampleLoaded',
  'lineChanged',
  'basketStateChanged',
  'sourceHealthChanged',
  'requestChanged',
  'pairingChanged',
  'closeBlocked',
] as const satisfies readonly EventKind[];
export const EventKindSchema = z.enum(EVENT_KINDS);
