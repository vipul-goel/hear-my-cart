import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { EVENT_KINDS, EventKindSchema, EventSchema } from './events.js';

function objectSchemas(schema: unknown, found: z.ZodObject[] = []): z.ZodObject[] {
  if (schema instanceof z.ZodObject) {
    found.push(schema);
    for (const field of Object.values(schema.shape)) objectSchemas(field, found);
  } else if (schema instanceof z.ZodArray) {
    objectSchemas(schema.element, found);
  } else if (schema instanceof z.ZodNullable || schema instanceof z.ZodOptional) {
    objectSchemas(schema.unwrap(), found);
  } else if (schema instanceof z.ZodUnion || schema instanceof z.ZodDiscriminatedUnion) {
    for (const option of schema.options) objectSchemas(option, found);
  }
  return found;
}

const T0 = 1_700_000_000_000;

const coffee = (overrides: Record<string, unknown> = {}) => ({
  lineId: 'line-coffee',
  sku: 'COF-I',
  variant: 'std',
  version: 3,
  size: '200 g',
  quantity: 2,
  unitPricePaise: 24000,
  discountPaise: 0,
  extendedNetPaise: 48000,
  ...overrides,
});

const envelope = (overrides: Record<string, unknown> = {}) => ({
  eventId: 'evt1',
  basketId: 'basket1',
  generation: 0,
  sequence: 12,
  emittedAt: T0,
  ...overrides,
});

const request = (overrides: Record<string, unknown> = {}) => ({
  requestId: 'req1',
  version: 1,
  basketId: 'basket1',
  generation: 0,
  lineId: 'line-coffee',
  kind: 'setQuantity',
  expected: { lineVersion: 3, quantity: 2, unitPricePaise: 24000, discountPaise: 0 },
  proposedQuantity: 1,
  status: 'DELIVERED',
  decision: null,
  commandId: null,
  origin: null,
  expiredReason: null,
  failedReason: null,
  observed: null,
  timestamps: { queuedAt: T0, approvedAt: null, closedAt: null, updatedAt: T0 + 500 },
  ...overrides,
});

const EVENTS: Record<string, Record<string, unknown>> = {
  basketStarted: {
    ...envelope({ sequence: 0, revision: 0 }),
    kind: 'basketStarted',
    payload: { mode: 'staffed', lane: 'Lane 7Q' },
  },
  sampleLoaded: {
    ...envelope({ sequence: 1, revision: 1 }),
    kind: 'sampleLoaded',
    payload: { commandId: 'cmd0', lines: [coffee()], totalPaise: 48000 },
  },
  lineChanged: {
    ...envelope({ revision: 5, requestId: 'req1' }),
    kind: 'lineChanged',
    payload: {
      commandId: 'cmd1',
      cause: 'setQuantity',
      before: coffee(),
      after: coffee({ version: 4, quantity: 1, extendedNetPaise: 24000 }),
      totalPaise: 90000,
    },
  },
  basketStateChanged: {
    ...envelope({ revision: 6 }),
    kind: 'basketStateChanged',
    payload: { from: 'SCANNING', to: 'READY', reason: 'ready' },
  },
  sourceHealthChanged: {
    ...envelope(),
    kind: 'sourceHealthChanged',
    payload: { sourceHealth: 'stale' },
  },
  requestChanged: {
    ...envelope({ requestId: 'req1' }),
    kind: 'requestChanged',
    payload: { previousStatus: 'QUEUED', request: request() },
  },
  pairingChanged: {
    ...envelope(),
    kind: 'pairingChanged',
    payload: { status: 'void', voidReason: 'notAccepted' },
  },
  closeBlocked: {
    ...envelope({ requestId: 'req1' }),
    kind: 'closeBlocked',
    payload: { action: 'ready' },
  },
};

const parses = (value: unknown) => EventSchema.safeParse(value).success;

describe('event record', () => {
  it('[F07] the event kinds cover basket, request, source health and pairing changes', () => {
    expect([...EVENT_KINDS].sort()).toEqual(Object.keys(EVENTS).sort());
    const unionKinds = EventSchema.options.map((option) => option.shape.kind.value);
    expect([...unionKinds].sort()).toEqual([...EVENT_KINDS].sort());
    for (const kind of EVENT_KINDS) expect(EventKindSchema.safeParse(kind).success).toBe(true);
    expect(EventKindSchema.safeParse('paid').success).toBe(false);
  });

  for (const [kind, event] of Object.entries(EVENTS)) {
    it(`[F07] a ${kind} event parses with its own payload`, () => {
      expect(parses(event)).toBe(true);
    });

    it(`[F07] a ${kind} event rejects unknown properties on the envelope and the payload`, () => {
      expect(parses({ ...event, extra: 1 })).toBe(false);
      expect(parses({ ...event, payload: { ...(event.payload as object), extra: 1 } })).toBe(false);
    });

    it(`[F07] a ${kind} event requires the envelope fields`, () => {
      for (const field of [
        'eventId',
        'basketId',
        'generation',
        'sequence',
        'emittedAt',
        'payload',
      ]) {
        const partial: Record<string, unknown> = { ...event };
        delete partial[field];
        expect(parses(partial), field).toBe(false);
      }
    });
  }

  it('[F07] kind and payload are typed together', () => {
    expect(parses({ ...EVENTS.sourceHealthChanged, payload: EVENTS.pairingChanged?.payload })).toBe(
      false,
    );
    expect(parses({ ...EVENTS.lineChanged, kind: 'basketStateChanged' })).toBe(false);
  });

  it('[F07] every basket change carries the revision it produced', () => {
    for (const kind of ['basketStarted', 'sampleLoaded', 'lineChanged', 'basketStateChanged']) {
      const partial: Record<string, unknown> = { ...EVENTS[kind] };
      delete partial.revision;
      expect(parses(partial), kind).toBe(false);
    }
    const withoutRevision: Record<string, unknown> = { ...EVENTS.sourceHealthChanged };
    delete withoutRevision.revision;
    expect(parses(withoutRevision)).toBe(true);
    expect(parses({ ...EVENTS.sourceHealthChanged, revision: 6 })).toBe(true);
  });

  it('[F07] a new basket starts at revision 0, with a lane only when staffed', () => {
    expect(parses({ ...EVENTS.basketStarted, revision: 3 })).toBe(false);
    expect(parses({ ...EVENTS.basketStarted, payload: { mode: 'solo', lane: null } })).toBe(true);
    expect(parses({ ...EVENTS.basketStarted, payload: { mode: 'solo', lane: 'Lane 7Q' } })).toBe(
      false,
    );
  });

  it('[F07] a line change keeps the line identity and advances its version', () => {
    const base = EVENTS.lineChanged as { payload: Record<string, unknown> };
    const withPayload = (payload: Record<string, unknown>) =>
      parses({ ...EVENTS.lineChanged, payload: { ...base.payload, ...payload } });
    expect(withPayload({ after: coffee({ lineId: 'line-other', version: 4 }) })).toBe(false);
    expect(withPayload({ after: coffee() })).toBe(false);
    expect(
      withPayload({
        cause: 'scan',
        before: null,
        after: coffee({ lineId: 'line-new', version: 0, quantity: 1, extendedNetPaise: 24000 }),
      }),
    ).toBe(true);
    expect(withPayload({ before: null })).toBe(false);
    expect(withPayload({ cause: 'refund' })).toBe(false);
  });

  it('[F06] state changes match their reason; a cancellation is never a completed checkout', () => {
    const change = (from: string, to: string, reason: string) =>
      parses({ ...EVENTS.basketStateChanged, payload: { from, to, reason } });
    expect(change('READY', 'SCANNING', 'edited')).toBe(true);
    expect(change('READY', 'CLOSED', 'checkoutCompleted')).toBe(true);
    expect(change('SCANNING', 'CLOSED', 'laneCancelled')).toBe(true);
    expect(change('SCANNING', 'CLOSED', 'laneReset')).toBe(true);
    expect(change('READY', 'CLOSED', 'laneReset')).toBe(true);
    expect(change('SCANNING', 'CLOSED', 'checkoutCompleted')).toBe(false);
    expect(change('READY', 'CLOSED', 'laneCancelled')).toBe(false);
    expect(change('CLOSED', 'SCANNING', 'edited')).toBe(false);
    expect(change('SCANNING', 'READY', 'paid')).toBe(false);
  });

  it('[F06] a request event names its request, basket and generation, and records a change', () => {
    expect(parses({ ...EVENTS.requestChanged, requestId: 'req2' })).toBe(false);
    const withoutRequestId: Record<string, unknown> = { ...EVENTS.requestChanged };
    delete withoutRequestId.requestId;
    expect(parses(withoutRequestId)).toBe(false);
    expect(parses({ ...EVENTS.requestChanged, generation: 1 })).toBe(false);
    expect(parses({ ...EVENTS.requestChanged, basketId: 'basket2' })).toBe(false);
    expect(
      parses({
        ...EVENTS.requestChanged,
        payload: { previousStatus: 'DELIVERED', request: request() },
      }),
    ).toBe(false);
    expect(
      parses({
        ...EVENTS.requestChanged,
        payload: { previousStatus: null, request: request({ status: 'QUEUED', version: 0 }) },
      }),
    ).toBe(true);
  });

  it('[F06] an expired request event carries the reason', () => {
    const expired = request({
      status: 'EXPIRED',
      expiredReason: 'callEnded',
      timestamps: { queuedAt: T0, approvedAt: null, closedAt: T0 + 9000, updatedAt: T0 + 9000 },
    });
    expect(
      parses({
        ...EVENTS.requestChanged,
        payload: { previousStatus: 'DELIVERED', request: expired },
      }),
    ).toBe(true);
    expect(
      parses({
        ...EVENTS.requestChanged,
        payload: { previousStatus: 'DELIVERED', request: { ...expired, expiredReason: null } },
      }),
    ).toBe(false);
  });

  it('[F06] a failed request event carries the reason the write was rejected', () => {
    const failed = request({
      status: 'FAILED',
      decision: 'approved',
      commandId: 'cmd1',
      failedReason: 'basketClosed',
      timestamps: {
        queuedAt: T0,
        approvedAt: T0 + 1000,
        closedAt: T0 + 9000,
        updatedAt: T0 + 9000,
      },
    });
    const event = (requestValue: unknown) =>
      parses({
        ...EVENTS.requestChanged,
        payload: { previousStatus: 'APPROVED_PENDING', request: requestValue },
      });
    expect(event(failed)).toBe(true);
    expect(event({ ...failed, failedReason: null })).toBe(false);
  });

  it('[F01] pairing changes carry a void reason exactly when void, and never a code', () => {
    const pairing = (payload: Record<string, unknown>) =>
      parses({ ...EVENTS.pairingChanged, payload });
    expect(pairing({ status: 'linked', voidReason: null })).toBe(true);
    expect(pairing({ status: 'linked', voidReason: 'expired' })).toBe(false);
    expect(pairing({ status: 'void', voidReason: null })).toBe(false);
    expect(pairing({ status: 'issued', voidReason: null, code: '123456' })).toBe(false);
  });

  it('[F01] a caller who hangs up before the link goes live leaves an abandoned, void code', () => {
    const pairing = (payload: Record<string, unknown>) =>
      parses({ ...EVENTS.pairingChanged, payload });
    expect(pairing({ status: 'void', voidReason: 'abandoned' })).toBe(true);
    expect(pairing({ status: 'void', voidReason: 'laneReset' })).toBe(true);
    expect(pairing({ status: 'confirmed', voidReason: 'abandoned' })).toBe(false);
  });

  it('[F06] a blocked Ready or End names the open request', () => {
    const withoutRequestId: Record<string, unknown> = { ...EVENTS.closeBlocked };
    delete withoutRequestId.requestId;
    expect(parses(withoutRequestId)).toBe(false);
    expect(parses({ ...EVENTS.closeBlocked, payload: { action: 'end' } })).toBe(true);
    expect(parses({ ...EVENTS.closeBlocked, payload: { action: 'reset' } })).toBe(false);
  });

  it('[F07] every event schema is strict at every level', () => {
    const objects = objectSchemas(EventSchema);
    expect(objects.length).toBeGreaterThanOrEqual(16);
    for (const object of objects) expect(object.def.catchall instanceof z.ZodNever).toBe(true);
  });

  it('[F08] the event log carries no transcript, phone number, call identifier or pairing code', () => {
    for (const object of objectSchemas(EventSchema)) {
      for (const key of Object.keys(object.shape)) {
        expect(key).not.toMatch(/transcript|phone|caller|callSid|handle|utterance|code/i);
      }
    }
  });
});
