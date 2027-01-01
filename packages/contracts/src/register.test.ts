import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { parseEnv } from './env.js';
import {
  CARD_ACTIONS,
  CASHIER_COMMAND_TYPES,
  CashierCommandSchema,
  CommandRejectReasonSchema,
  CommandResultSchema,
  CreateLaneRequestSchema,
  CreateLaneResponseSchema,
  DEMO_LANES_PATH,
  LineRequestCardSchema,
  MAX_HEARTBEAT_MS,
  MIN_HEARTBEAT_MS,
  REGISTER_CLOSE_CODES,
  REGISTER_EVENTS_PATH,
  RegisterCatalogItemSchema,
  RequestCardSchema,
  SERVER_EVENT_TYPES,
  ServerAckSchema,
  ServerCardSchema,
  ServerCardUpdateSchema,
  ServerDeltaSchema,
  ServerEventSchema,
  ServerSnapshotSchema,
} from './register.js';
import { FAILED_REASONS, PAIRING_VOID_REASONS } from './records.js';

/** Every object schema reachable from `schema`, through unions, arrays, optionals and nullables. */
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

/** Every property name declared by any object schema reachable from `schema`. */
const keysOf = (schema: unknown): string[] =>
  objectSchemas(schema).flatMap((object) => Object.keys(object.shape));

const isStrict = (object: z.ZodObject): boolean => object.def.catchall instanceof z.ZodNever;

const ACTION = 'act-1';

const COMMANDS: Record<string, Record<string, unknown>> = {
  Scan: { type: 'Scan', actionId: ACTION, generation: 0, sku: 'BRD' },
  SetQuantity: {
    type: 'SetQuantity',
    actionId: ACTION,
    generation: 0,
    lineId: 'line-coffee',
    expectedLineVersion: 3,
    absoluteQuantity: 1,
  },
  ApplyRiceOffer: {
    type: 'ApplyRiceOffer',
    actionId: ACTION,
    generation: 0,
    lineId: 'line-rice',
    expectedLineVersion: 1,
  },
  IssueCode: { type: 'IssueCode', actionId: ACTION, generation: 0 },
  AcceptPair: { type: 'AcceptPair', actionId: ACTION, generation: 0, offerId: 'offer1' },
  RejectPair: { type: 'RejectPair', actionId: ACTION, generation: 0, offerId: 'offer1' },
  CardRendered: {
    type: 'CardRendered',
    actionId: ACTION,
    generation: 0,
    requestId: 'req1',
    requestVersion: 0,
  },
  ApplyRequest: {
    type: 'ApplyRequest',
    actionId: ACTION,
    generation: 0,
    requestId: 'req1',
    requestVersion: 1,
  },
  Discuss: {
    type: 'Discuss',
    actionId: ACTION,
    generation: 0,
    requestId: 'req1',
    requestVersion: 1,
  },
  Decline: {
    type: 'Decline',
    actionId: ACTION,
    generation: 0,
    requestId: 'req1',
    requestVersion: 1,
  },
  CloseReview: {
    type: 'CloseReview',
    actionId: ACTION,
    generation: 0,
    requestId: 'req1',
    requestVersion: 1,
  },
  Ready: { type: 'Ready', actionId: ACTION, generation: 0 },
  End: { type: 'End', actionId: ACTION, generation: 0, state: 'SCANNING' },
  Reset: { type: 'Reset', actionId: ACTION, generation: 0 },
  LoadSample: { type: 'LoadSample', actionId: ACTION, generation: 0 },
  ExtendSession: { type: 'ExtendSession', actionId: ACTION },
  Heartbeat: { type: 'Heartbeat', actionId: ACTION },
};

/** The versions each command must state, from the guarded command rules. */
const EXPECTED_VERSIONS: Record<string, string[]> = {
  Scan: ['generation'],
  SetQuantity: ['generation', 'lineId', 'expectedLineVersion'],
  ApplyRiceOffer: ['generation', 'lineId', 'expectedLineVersion'],
  IssueCode: ['generation'],
  AcceptPair: ['generation', 'offerId'],
  RejectPair: ['generation', 'offerId'],
  CardRendered: ['generation', 'requestId', 'requestVersion'],
  ApplyRequest: ['generation', 'requestId', 'requestVersion'],
  Discuss: ['generation', 'requestId', 'requestVersion'],
  Decline: ['generation', 'requestId', 'requestVersion'],
  CloseReview: ['generation', 'requestId', 'requestVersion'],
  Ready: ['generation'],
  End: ['generation', 'state'],
  Reset: ['generation'],
  LoadSample: ['generation'],
  ExtendSession: [],
  Heartbeat: [],
};

/** Every binding field some command carries, each with a value that would be valid there. */
const BINDING_FIELDS: Record<string, unknown> = {
  generation: 0,
  requestId: 'req1',
  requestVersion: 1,
  lineId: 'line-coffee',
  expectedLineVersion: 3,
  absoluteQuantity: 1,
  offerId: 'offer1',
  sku: 'BRD',
  state: 'SCANNING',
};

/** The exact keys of each command. Any added field fails. */
const COMMAND_KEYS: Record<string, string[]> = {
  Scan: ['type', 'actionId', 'generation', 'sku'],
  SetQuantity: [
    'type',
    'actionId',
    'generation',
    'lineId',
    'expectedLineVersion',
    'absoluteQuantity',
  ],
  ApplyRiceOffer: ['type', 'actionId', 'generation', 'lineId', 'expectedLineVersion'],
  IssueCode: ['type', 'actionId', 'generation'],
  AcceptPair: ['type', 'actionId', 'generation', 'offerId'],
  RejectPair: ['type', 'actionId', 'generation', 'offerId'],
  CardRendered: ['type', 'actionId', 'generation', 'requestId', 'requestVersion'],
  ApplyRequest: ['type', 'actionId', 'generation', 'requestId', 'requestVersion'],
  Discuss: ['type', 'actionId', 'generation', 'requestId', 'requestVersion'],
  Decline: ['type', 'actionId', 'generation', 'requestId', 'requestVersion'],
  CloseReview: ['type', 'actionId', 'generation', 'requestId', 'requestVersion'],
  Ready: ['type', 'actionId', 'generation'],
  End: ['type', 'actionId', 'generation', 'state'],
  Reset: ['type', 'actionId', 'generation'],
  LoadSample: ['type', 'actionId', 'generation'],
  ExtendSession: ['type', 'actionId'],
  Heartbeat: ['type', 'actionId'],
};

const parsesCommand = (value: unknown) => CashierCommandSchema.safeParse(value).success;

describe('cashier commands', () => {
  it('[T15] there are exactly the seventeen specified commands', () => {
    const expected = [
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
    ];
    expect([...CASHIER_COMMAND_TYPES].sort()).toEqual([...expected].sort());
    expect(CASHIER_COMMAND_TYPES).toHaveLength(17);
    const unionTypes = CashierCommandSchema.options.map((option) => option.shape.type.value);
    expect([...unionTypes].sort()).toEqual([...expected].sort());
    expect(Object.keys(COMMANDS).sort()).toEqual([...expected].sort());
  });

  for (const [type, command] of Object.entries(COMMANDS)) {
    it(`[T15] ${type} parses with its action ID and expected versions`, () => {
      expect(parsesCommand(command)).toBe(true);
    });

    it(`[T15] ${type} requires an action ID`, () => {
      const withoutAction: Record<string, unknown> = { ...command };
      delete withoutAction.actionId;
      expect(parsesCommand(withoutAction)).toBe(false);
      expect(parsesCommand({ ...command, actionId: '' })).toBe(false);
      expect(parsesCommand({ ...command, actionId: 7 })).toBe(false);
    });

    const bindings = EXPECTED_VERSIONS[type] ?? [];
    if (bindings.length > 0) {
      it(`[T15] ${type} requires each expected version it binds to`, () => {
        expect(bindings.length).toBeGreaterThan(0);
        for (const field of bindings) {
          const partial: Record<string, unknown> = { ...command };
          delete partial[field];
          expect(parsesCommand(partial), field).toBe(false);
        }
      });
    } else {
      it(`[T15] ${type} accepts exactly type and actionId and rejects every binding field`, () => {
        const option = CashierCommandSchema.options.find(
          (candidate) => candidate.shape.type.value === type,
        );
        expect(option).toBeDefined();
        expect(Object.keys(option?.shape ?? {}).sort()).toEqual(['actionId', 'type']);
        expect(Object.keys(command).sort()).toEqual(['actionId', 'type']);
        expect(parsesCommand(command)).toBe(true);
        for (const [field, value] of Object.entries(BINDING_FIELDS)) {
          expect(parsesCommand({ ...command, [field]: value }), field).toBe(false);
          const error = CashierCommandSchema.safeParse({ ...command, [field]: value }).error;
          expect(
            error?.issues.map((issue) => issue.code),
            field,
          ).toEqual(['unrecognized_keys']);
        }
      });
    }

    it(`[T15] ${type} with an added price, role, lane or unknown property is rejected`, () => {
      expect(parsesCommand({ ...command, price: 1 })).toBe(false);
      expect(parsesCommand({ ...command, unitPricePaise: 1 })).toBe(false);
      expect(parsesCommand({ ...command, role: 'cashier' })).toBe(false);
      expect(parsesCommand({ ...command, lane: 'Lane 7Q' })).toBe(false);
      expect(parsesCommand({ ...command, laneId: 'lane1' })).toBe(false);
      expect(parsesCommand({ ...command, basketId: 'basket1' })).toBe(false);
      expect(parsesCommand({ ...command, extra: true })).toBe(false);
    });
  }

  it('[T15] no command schema declares a price, role or lane field', () => {
    for (const option of CashierCommandSchema.options) {
      for (const key of keysOf(option)) {
        expect(key, `${option.shape.type.value}.${key}`).not.toMatch(/price|role|lane/i);
      }
    }
  });

  it('[T15] every command schema declares an action ID', () => {
    for (const option of CashierCommandSchema.options) {
      expect(Object.keys(option.shape), option.shape.type.value).toContain('actionId');
    }
  });

  it('[T15] every command declares exactly its listed keys', () => {
    expect(Object.keys(COMMAND_KEYS).sort()).toEqual([...CASHIER_COMMAND_TYPES].sort());
    for (const option of CashierCommandSchema.options) {
      const type = option.shape.type.value;
      expect(Object.keys(option.shape).sort(), type).toEqual(
        [...(COMMAND_KEYS[type] ?? [])].sort(),
      );
      expect(Object.keys(COMMANDS[type] ?? {}).sort(), type).toEqual(
        [...(COMMAND_KEYS[type] ?? [])].sort(),
      );
    }
  });

  it('[T15] Scan without its SKU and SetQuantity without its quantity are rejected', () => {
    const scan: Record<string, unknown> = { ...COMMANDS.Scan };
    delete scan.sku;
    expect(parsesCommand(scan)).toBe(false);
    const setQuantity: Record<string, unknown> = { ...COMMANDS.SetQuantity };
    delete setQuantity.absoluteQuantity;
    expect(parsesCommand(setQuantity)).toBe(false);
  });

  it('[T15] every command schema is strict at every level', () => {
    const objects = objectSchemas(CashierCommandSchema);
    expect(objects.length).toBeGreaterThanOrEqual(17);
    for (const object of objects) expect(isStrict(object)).toBe(true);
  });

  it('[T15] an unknown command type or a missing type is rejected', () => {
    expect(parsesCommand({ type: 'SetPrice', actionId: ACTION, generation: 0 })).toBe(false);
    expect(parsesCommand({ type: 'scan', actionId: ACTION, generation: 0, sku: 'BRD' })).toBe(
      false,
    );
    expect(parsesCommand({ actionId: ACTION, generation: 0 })).toBe(false);
    expect(parsesCommand(null)).toBe(false);
  });

  it('[F07] a quantity command sets an absolute quantity from 0 to 99', () => {
    const set = (absoluteQuantity: unknown) =>
      parsesCommand({ ...COMMANDS.SetQuantity, absoluteQuantity });
    expect(set(0)).toBe(true);
    expect(set(99)).toBe(true);
    expect(set(100)).toBe(false);
    expect(set(-1)).toBe(false);
    expect(set(1.5)).toBe(false);
    expect(parsesCommand({ ...COMMANDS.SetQuantity, delta: -1 })).toBe(false);
  });

  it('[T11] End names the state it was pressed in, SCANNING or READY: one with no state, with CLOSED or with any other is rejected', () => {
    const end = (state: unknown) => parsesCommand({ ...COMMANDS.End, state });
    expect(end('SCANNING')).toBe(true);
    expect(end('READY')).toBe(true);
    for (const state of ['CLOSED', 'DONE', 'ready', '', null, undefined, 0, ['READY']]) {
      expect(end(state), String(state)).toBe(false);
    }
    const missing: Record<string, unknown> = { ...COMMANDS.End };
    delete missing.state;
    expect(parsesCommand(missing)).toBe(false);
  });

  it('[F07] versions and generations are non-negative whole numbers', () => {
    expect(parsesCommand({ ...COMMANDS.ApplyRequest, requestVersion: -1 })).toBe(false);
    expect(parsesCommand({ ...COMMANDS.ApplyRequest, requestVersion: '1' })).toBe(false);
    expect(parsesCommand({ ...COMMANDS.Ready, generation: 0.5 })).toBe(false);
  });
});

const card = (overrides: Record<string, unknown> = {}) => ({
  requestId: 'req1',
  generation: 0,
  requestVersion: 1,
  kind: 'setQuantity',
  itemName: 'Instant coffee',
  size: '200 g',
  unitPricePaise: 24000,
  existingQuantity: 2,
  requestedQuantity: 1,
  offerDiscountPaise: null,
  lineId: 'line-coffee',
  expectedLineVersion: 3,
  status: 'DELIVERED',
  origin: null,
  expiredReason: null,
  failedReason: null,
  actions: ['ApplyRequest', 'Discuss', 'Decline'],
  ...overrides,
});

const line = {
  lineId: 'line-coffee',
  sku: 'COF-I',
  variant: 'std',
  version: 4,
  size: '200 g',
  quantity: 1,
  unitPricePaise: 24000,
  discountPaise: 0,
  extendedNetPaise: 24000,
};

const catalogItem = (overrides: Record<string, unknown> = {}) => ({
  sku: 'COF-I',
  variant: 'std',
  name: 'Instant coffee',
  size: '200 g',
  unitPricePaise: 24000,
  offerDiscountPaise: null,
  ...overrides,
});

const SERVER_EVENTS: Record<string, Record<string, unknown>> = {
  Snapshot: {
    type: 'Snapshot',
    basket: {
      id: 'basket1',
      generation: 0,
      mode: 'staffed',
      lane: 'Lane 7Q',
      revision: 5,
      state: 'SCANNING',
      lines: [line],
      totalPaise: 24000,
      sourceHealth: 'live',
    },
    catalog: [
      catalogItem(),
      catalogItem({
        sku: 'RIC',
        name: 'Rice',
        size: '5 kg',
        unitPricePaise: 40000,
        offerDiscountPaise: 4000,
      }),
    ],
    heartbeatMs: 5000,
    serverTime: 1_700_000_000_000,
  },
  Delta: {
    type: 'Delta',
    basketId: 'basket1',
    generation: 0,
    fromRevision: 4,
    revision: 5,
    lines: [line],
    totalPaise: 90000,
    state: 'SCANNING',
  },
  Card: { type: 'Card', card: card() },
  CardUpdate: {
    type: 'CardUpdate',
    card: card({ status: 'APPROVED_PENDING', requestVersion: 2, actions: [] }),
  },
  PairingOffer: {
    type: 'PairingOffer',
    generation: 0,
    offerId: 'offer1',
    expiresAt: 1_700_000_030_000,
  },
  PairingState: {
    type: 'PairingState',
    generation: 0,
    status: 'issued',
    code: '482913',
    codeExpiresAt: 1_700_000_090_000,
    voidReason: null,
  },
  Ack: { type: 'Ack', actionId: ACTION, result: { outcome: 'applied' } },
  SessionWarning: { type: 'SessionWarning', expiresAt: 1_700_000_120_000 },
  Error: { type: 'Error', reason: 'invalidMessage' },
};

const parsesEvent = (value: unknown) => ServerEventSchema.safeParse(value).success;

describe('server events', () => {
  it('[F07] there are exactly the nine specified server events', () => {
    const expected = [
      'Snapshot',
      'Delta',
      'Card',
      'CardUpdate',
      'PairingOffer',
      'PairingState',
      'Ack',
      'SessionWarning',
      'Error',
    ];
    expect([...SERVER_EVENT_TYPES].sort()).toEqual([...expected].sort());
    const unionTypes = ServerEventSchema.options.map((option) => option.shape.type.value);
    expect([...unionTypes].sort()).toEqual([...expected].sort());
    expect(Object.keys(SERVER_EVENTS).sort()).toEqual([...expected].sort());
  });

  for (const [type, event] of Object.entries(SERVER_EVENTS)) {
    it(`[F07] ${type} parses and rejects an unknown property`, () => {
      expect(parsesEvent(event)).toBe(true);
      expect(parsesEvent({ ...event, extra: 1 })).toBe(false);
    });
  }

  it('[F07] every server event schema is strict at every level', () => {
    const objects = objectSchemas(ServerEventSchema);
    // Nine events plus the nested basket, lines, cards and Ack results.
    expect(objects.length).toBeGreaterThanOrEqual(15);
    for (const object of objects) expect(isStrict(object)).toBe(true);
  });

  it('[T15] every server event, card, Ack result, basket and line declares exactly its listed keys', () => {
    const EVENT_KEYS: Record<string, string[]> = {
      Snapshot: ['type', 'basket', 'catalog', 'heartbeatMs', 'serverTime'],
      Delta: [
        'type',
        'basketId',
        'generation',
        'fromRevision',
        'revision',
        'lines',
        'totalPaise',
        'state',
      ],
      Card: ['type', 'card'],
      CardUpdate: ['type', 'card'],
      PairingOffer: ['type', 'generation', 'offerId', 'expiresAt'],
      PairingState: ['type', 'generation', 'status', 'code', 'codeExpiresAt', 'voidReason'],
      Ack: ['type', 'actionId', 'result'],
      SessionWarning: ['type', 'expiresAt'],
      Error: ['type', 'reason'],
    };
    const CARD_KEYS = [
      'requestId',
      'generation',
      'requestVersion',
      'kind',
      'itemName',
      'size',
      'unitPricePaise',
      'existingQuantity',
      'requestedQuantity',
      'offerDiscountPaise',
      'lineId',
      'expectedLineVersion',
      'status',
      'origin',
      'expiredReason',
      'failedReason',
      'actions',
    ];
    const ACK_RESULT_KEYS: Record<string, string[]> = {
      applied: ['outcome'],
      rejected: ['outcome', 'reason'],
      unknown: ['outcome'],
    };
    const BASKET_KEYS = [
      'id',
      'generation',
      'mode',
      'lane',
      'revision',
      'state',
      'lines',
      'totalPaise',
      'sourceHealth',
    ];
    const LINE_KEYS = [
      'lineId',
      'sku',
      'variant',
      'version',
      'size',
      'quantity',
      'unitPricePaise',
      'discountPaise',
      'extendedNetPaise',
    ];
    const sorted = (keys: string[]) => [...keys].sort();

    expect(Object.keys(EVENT_KEYS).sort()).toEqual([...SERVER_EVENT_TYPES].sort());
    for (const option of ServerEventSchema.options) {
      const type = option.shape.type.value;
      expect(Object.keys(option.shape).sort(), type).toEqual(sorted(EVENT_KEYS[type] ?? []));
    }
    expect(Object.keys(LineRequestCardSchema.shape).sort()).toEqual(sorted(CARD_KEYS));
    expect(ServerCardSchema.shape.card).toBe(RequestCardSchema);
    expect(ServerCardUpdateSchema.shape.card).toBe(RequestCardSchema);
    expect(Object.keys(ACK_RESULT_KEYS).sort()).toEqual(
      CommandResultSchema.options.map((option) => option.shape.outcome.value).sort(),
    );
    for (const option of CommandResultSchema.options) {
      const outcome = option.shape.outcome.value;
      expect(Object.keys(option.shape).sort(), outcome).toEqual(
        sorted(ACK_RESULT_KEYS[outcome] ?? []),
      );
    }
    expect(ServerAckSchema.shape.result).toBe(CommandResultSchema);
    expect(Object.keys(ServerSnapshotSchema.shape.basket.shape).sort()).toEqual(
      sorted(BASKET_KEYS),
    );
    expect(Object.keys(ServerDeltaSchema.shape.lines.element.shape).sort()).toEqual(
      sorted(LINE_KEYS),
    );
    expect(ServerSnapshotSchema.shape.basket.shape.lines.element).toBe(
      ServerDeltaSchema.shape.lines.element,
    );
    const CATALOG_ITEM_KEYS = [
      'sku',
      'variant',
      'name',
      'size',
      'unitPricePaise',
      'offerDiscountPaise',
    ];
    expect(ServerSnapshotSchema.shape.catalog.element).toBe(RegisterCatalogItemSchema);
    expect(Object.keys(RegisterCatalogItemSchema.shape).sort()).toEqual(sorted(CATALOG_ITEM_KEYS));
  });

  it('[T15] no server event carries a transcript, a phone number or a call identifier', () => {
    for (const key of keysOf(ServerEventSchema)) {
      expect(key).not.toMatch(/transcript|phone|caller|callSid|sid|handle|utterance|speech/i);
    }
  });

  it('[T15] a pairing code appears only in the pairing state, and only while issued', () => {
    for (const option of ServerEventSchema.options) {
      const keys = keysOf(option);
      if (option.shape.type.value === 'PairingState') {
        expect(keys).toContain('code');
      } else {
        expect(keys.filter((key) => /code/i.test(key))).toEqual([]);
      }
    }
    const issued = SERVER_EVENTS.PairingState;
    expect(parsesEvent({ ...issued, status: 'reserved' })).toBe(false);
    expect(parsesEvent({ ...issued, status: 'reserved', code: null, codeExpiresAt: null })).toBe(
      true,
    );
    expect(parsesEvent({ ...issued, code: null })).toBe(false);
    expect(parsesEvent({ ...issued, code: '12345' })).toBe(false);
    expect(
      parsesEvent({
        ...issued,
        status: 'void',
        code: null,
        codeExpiresAt: null,
        voidReason: 'expired',
      }),
    ).toBe(true);
    expect(parsesEvent({ ...issued, status: 'void', code: null, codeExpiresAt: null })).toBe(false);
  });

  it('[F01] a void code shows why, including an abandoned pairing and a lane reset', () => {
    expect([...PAIRING_VOID_REASONS]).toEqual([
      'expired',
      'shopperRejected',
      'cashierRejected',
      'notAccepted',
      'abandoned',
      'laneReset',
    ]);
    const voided = (voidReason: unknown) =>
      parsesEvent({
        ...SERVER_EVENTS.PairingState,
        status: 'void',
        code: null,
        codeExpiresAt: null,
        voidReason,
      });
    for (const reason of PAIRING_VOID_REASONS) expect(voided(reason), reason).toBe(true);
    expect(voided('hungUp')).toBe(false);
    expect(parsesEvent({ ...SERVER_EVENTS.PairingState, voidReason: 'abandoned' })).toBe(false);
  });

  it('[F07] an Ack reports applied, rejected with a reason code, or unknown', () => {
    const ack = (result: unknown) => parsesEvent({ type: 'Ack', actionId: ACTION, result });
    expect(ack({ outcome: 'applied' })).toBe(true);
    expect(ack({ outcome: 'unknown' })).toBe(true);
    expect(ack({ outcome: 'rejected', reason: 'staleVersion' })).toBe(true);
    expect(ack({ outcome: 'rejected' })).toBe(false);
    expect(ack({ outcome: 'rejected', reason: 'because' })).toBe(false);
    expect(ack({ outcome: 'applied', reason: 'staleVersion' })).toBe(false);
    expect(ack({ outcome: 'ok' })).toBe(false);
    expect(parsesEvent({ type: 'Ack', result: { outcome: 'applied' } })).toBe(false);
  });

  it('[T01] an Ack can reject an action on a basket that End closed with its own reason', () => {
    const ack = {
      type: 'Ack',
      actionId: ACTION,
      result: { outcome: 'rejected', reason: 'basketClosed' },
    };
    expect(parsesEvent(ack)).toBe(true);
    expect(ServerAckSchema.safeParse(ack).success).toBe(true);
  });

  it('[T14] an Ack can reject a pairing code while an approved request outlives its call, with its own reason', () => {
    const ack = {
      type: 'Ack',
      actionId: ACTION,
      result: { outcome: 'rejected', reason: 'requestSettling' },
    };
    expect(parsesEvent(ack)).toBe(true);
    expect(ServerAckSchema.safeParse(ack).success).toBe(true);
    expect(CommandRejectReasonSchema.safeParse('requestSettling').success).toBe(true);
  });

  it('[F07] a delta moves to a later revision and lists each line once', () => {
    expect(parsesEvent({ ...SERVER_EVENTS.Delta, revision: 4 })).toBe(false);
    expect(parsesEvent({ ...SERVER_EVENTS.Delta, lines: [line, line] })).toBe(false);
  });

  it('[F09] a snapshot carries the catalog the register sells from, each item once', () => {
    const snapshot = SERVER_EVENTS.Snapshot;
    const withCatalog = (catalog: unknown) => parsesEvent({ ...snapshot, catalog });
    expect(withCatalog([])).toBe(true);
    expect(withCatalog([catalogItem(), catalogItem()])).toBe(false);
    expect(withCatalog([catalogItem(), catalogItem({ variant: 'large' })])).toBe(true);
    expect(withCatalog([catalogItem({ offerDiscountPaise: 24001 })])).toBe(false);
    expect(withCatalog([catalogItem({ offerDiscountPaise: 0 })])).toBe(false);
    expect(withCatalog([catalogItem({ unitPricePaise: 0 })])).toBe(false);
    expect(withCatalog([catalogItem({ name: '' })])).toBe(false);
    expect(withCatalog([catalogItem({ name: 'x'.repeat(81) })])).toBe(false);
    expect(withCatalog([{ ...catalogItem(), spokenName: 'instant coffee' }])).toBe(false);
    const missing: Record<string, unknown> = { ...snapshot };
    delete missing.catalog;
    expect(parsesEvent(missing)).toBe(false);
  });

  it('[T13] a snapshot gives the heartbeat interval, within the bounds the configuration accepts', () => {
    const withInterval = (heartbeatMs: unknown) =>
      parsesEvent({ ...SERVER_EVENTS.Snapshot, heartbeatMs });
    expect(withInterval(MIN_HEARTBEAT_MS)).toBe(true);
    expect(withInterval(MAX_HEARTBEAT_MS)).toBe(true);
    expect(withInterval(MIN_HEARTBEAT_MS - 1)).toBe(false);
    expect(withInterval(MAX_HEARTBEAT_MS + 1)).toBe(false);
    expect(withInterval(5000.5)).toBe(false);
    expect(withInterval('5000')).toBe(false);

    // Every interval the server can be configured with is one a snapshot can carry, and no other.
    const configured = (heartbeat: number) =>
      parseEnv({ HEARTBEAT_MS: String(heartbeat), STALE_AFTER_MS: '3600000' }).ok;
    expect(configured(MIN_HEARTBEAT_MS)).toBe(true);
    expect(configured(MAX_HEARTBEAT_MS)).toBe(true);
    expect(configured(MIN_HEARTBEAT_MS - 1)).toBe(false);
    expect(configured(MAX_HEARTBEAT_MS + 1)).toBe(false);
  });

  it('[F01] a snapshot carries the server time, so countdowns follow the server clock', () => {
    const missing: Record<string, unknown> = { ...SERVER_EVENTS.Snapshot };
    delete missing.serverTime;
    expect(parsesEvent(missing)).toBe(false);
    expect(parsesEvent({ ...SERVER_EVENTS.Snapshot, serverTime: -1 })).toBe(false);
    expect(parsesEvent({ ...SERVER_EVENTS.Snapshot, serverTime: 1.5 })).toBe(false);
  });

  it('[F08] a session warning is withdrawn with a null expiry', () => {
    expect(parsesEvent({ type: 'SessionWarning', expiresAt: null })).toBe(true);
    expect(parsesEvent({ type: 'SessionWarning', expiresAt: 1_700_000_120_000 })).toBe(true);
    expect(parsesEvent({ type: 'SessionWarning' })).toBe(false);
    expect(parsesEvent({ type: 'SessionWarning', expiresAt: -1 })).toBe(false);
  });
});

describe('register endpoints', () => {
  it('[T15] the lane and socket paths carry no identifier, token or query', () => {
    expect(DEMO_LANES_PATH).toBe('/api/demo/lanes');
    expect(REGISTER_EVENTS_PATH).toBe('/register/events');
    for (const path of [DEMO_LANES_PATH, REGISTER_EVENTS_PATH]) {
      expect(path).toMatch(/^\/[a-z/]+$/);
    }
  });

  it('[T15] a lane request names nothing: a role, lane, price or any other field is rejected', () => {
    expect(CreateLaneRequestSchema.safeParse({}).success).toBe(true);
    for (const field of ['role', 'lane', 'laneId', 'price', 'sample', 'session']) {
      expect(CreateLaneRequestSchema.safeParse({ [field]: 'x' }).success, field).toBe(false);
    }
    expect(CreateLaneRequestSchema.safeParse(null).success).toBe(false);
    expect(CreateLaneRequestSchema.safeParse([]).success).toBe(false);
  });

  it('[T15] a lane reply gives the lane label and nothing else', () => {
    expect(Object.keys(CreateLaneResponseSchema.shape)).toEqual(['lane']);
    expect(CreateLaneResponseSchema.safeParse({ lane: 'Lane 7Q' }).success).toBe(true);
    expect(CreateLaneResponseSchema.safeParse({ lane: 'Lane 7Q', session: 'abc' }).success).toBe(
      false,
    );
    expect(CreateLaneResponseSchema.safeParse({ lane: '<b>7Q</b>' }).success).toBe(false);
    expect(CreateLaneResponseSchema.safeParse({}).success).toBe(false);
  });

  it('[T15] the server closes a socket without a live session with a code of its own', () => {
    expect(Object.keys(REGISTER_CLOSE_CODES)).toEqual(['sessionEnded']);
    // Codes 4000 to 4999 are left to applications by the WebSocket protocol.
    expect(REGISTER_CLOSE_CODES.sessionEnded).toBeGreaterThanOrEqual(4000);
    expect(REGISTER_CLOSE_CODES.sessionEnded).toBeLessThanOrEqual(4999);
  });
});

describe('request cards', () => {
  const parsesCard = (value: unknown) => RequestCardSchema.safeParse(value).success;

  it('[F06] a card shows item, size, unit price, quantities, status, actions and bindings', () => {
    const shape = Object.keys(LineRequestCardSchema.shape);
    for (const key of [
      'requestId',
      'itemName',
      'size',
      'unitPricePaise',
      'existingQuantity',
      'requestedQuantity',
      'status',
      'actions',
      'lineId',
      'expectedLineVersion',
      'requestVersion',
    ]) {
      expect(shape).toContain(key);
    }
    expect(parsesCard(card())).toBe(true);
  });

  it('[F06] each card type offers its specified actions', () => {
    expect([...CARD_ACTIONS].sort()).toEqual(['ApplyRequest', 'CloseReview', 'Decline', 'Discuss']);
    expect(
      parsesCard(card({ kind: 'remove', requestedQuantity: 0, itemName: 'Bread', size: '400 g' })),
    ).toBe(true);
    expect(
      parsesCard(
        card({
          kind: 'priceReview',
          requestedQuantity: null,
          actions: ['CloseReview', 'Discuss', 'Decline'],
        }),
      ),
    ).toBe(true);
    expect(
      parsesCard(
        card({
          kind: 'discountReview',
          requestedQuantity: null,
          offerDiscountPaise: 4000,
          actions: ['ApplyRequest', 'CloseReview', 'Discuss', 'Decline'],
        }),
      ),
    ).toBe(true);
  });

  it('[F06] a price review has no apply action and a quantity card has no review close', () => {
    expect(
      parsesCard(card({ kind: 'priceReview', requestedQuantity: null, actions: ['ApplyRequest'] })),
    ).toBe(false);
    expect(parsesCard(card({ actions: ['CloseReview'] }))).toBe(false);
  });

  it('[F06] a discount review with no fixture offer can only be closed with no change', () => {
    const review = card({
      kind: 'discountReview',
      requestedQuantity: null,
      offerDiscountPaise: null,
    });
    expect(parsesCard({ ...review, actions: ['CloseReview', 'Discuss', 'Decline'] })).toBe(true);
    expect(parsesCard({ ...review, actions: ['ApplyRequest', 'CloseReview'] })).toBe(false);
  });

  it('[F06] controls are disabled once approved or closed', () => {
    for (const status of [
      'APPROVED_PENDING',
      'UNCERTAIN',
      'DECLINED',
      'WITHDRAWN',
      'STALE',
      'FAILED',
    ]) {
      const reason = status === 'FAILED' ? { failedReason: 'registerRejected' } : {};
      expect(parsesCard(card({ status, actions: [], ...reason })), status).toBe(true);
      expect(parsesCard(card({ status, ...reason })), status).toBe(false);
    }
    expect(parsesCard(card({ status: 'EXPIRED', expiredReason: 'timeout', actions: [] }))).toBe(
      true,
    );
    expect(parsesCard(card({ status: 'EXPIRED', expiredReason: 'timeout' }))).toBe(false);
    expect(parsesCard(card({ status: 'VERIFIED', origin: 'MANUAL', actions: [] }))).toBe(true);
    expect(parsesCard(card({ status: 'VERIFIED', actions: [] }))).toBe(false);
  });

  it('[F06] actions are listed once each', () => {
    expect(parsesCard(card({ actions: ['Decline', 'Decline'] }))).toBe(false);
  });

  it('[F04] a card never asks to keep the current quantity', () => {
    expect(parsesCard(card({ requestedQuantity: 2 }))).toBe(false);
  });

  const cardPaths = (value: unknown) =>
    (RequestCardSchema.safeParse(value).error?.issues ?? []).map((issue) =>
      issue.path.map(String).join('.'),
    );

  it('[F07] a card requires each binding and identity field', () => {
    for (const field of [
      'requestId',
      'generation',
      'requestVersion',
      'lineId',
      'expectedLineVersion',
      'requestedQuantity',
    ]) {
      const partial: Record<string, unknown> = card();
      delete partial[field];
      expect(parsesCard(partial), field).toBe(false);
      expect(cardPaths(partial), field).toEqual([field]);
    }
  });

  it('[F06] a FAILED card shows why the write was rejected, and only then', () => {
    const failed = (failedReason: unknown) => card({ status: 'FAILED', actions: [], failedReason });
    for (const reason of FAILED_REASONS) expect(parsesCard(failed(reason)), reason).toBe(true);
    expect(cardPaths(failed(null))).toEqual(['failedReason']);
    expect(cardPaths(failed('timeout'))).toEqual(['failedReason']);
    expect(cardPaths(card({ failedReason: 'registerRejected' }))).toEqual(['failedReason']);
    expect(
      cardPaths(card({ status: 'STALE', actions: [], failedReason: 'registerRejected' })),
    ).toEqual(['failedReason']);
  });

  it('[F07] a card keeps the quantity the request was made against after the line changes', () => {
    // Coffee was at 2 when the shopper asked for 1. The cashier then set it to 1 by hand: the live
    // line now shows 1, but the card still shows 2 → 1.
    const manual = card({ status: 'VERIFIED', origin: 'MANUAL', actions: [], requestVersion: 2 });
    expect(parsesCard(manual)).toBe(true);
    // Filling the existing quantity from the live line would make the card contradict itself.
    expect(cardPaths({ ...manual, existingQuantity: 1 })).toEqual(['requestedQuantity']);

    // The cashier removed coffee by hand before approving a change to 1: the live line is at 0.
    const removedLine = card({ status: 'STALE', actions: [], requestVersion: 2 });
    expect(parsesCard(removedLine)).toBe(true);
    expect(parsesCard({ ...removedLine, existingQuantity: 0 })).toBe(false);

    // A removal of bread verified by hand: the line is a tombstone, the card still shows 1 → 0.
    const removal = card({
      kind: 'remove',
      itemName: 'Bread',
      size: '400 g',
      unitPricePaise: 10000,
      existingQuantity: 1,
      requestedQuantity: 0,
      lineId: 'line-bread',
      status: 'VERIFIED',
      origin: 'MANUAL',
      actions: [],
    });
    expect(parsesCard(removal)).toBe(true);
    expect(parsesCard({ ...removal, existingQuantity: 0 })).toBe(false);
  });
});
