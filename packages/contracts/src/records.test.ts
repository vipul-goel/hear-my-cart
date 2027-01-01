import { describe, expect, it } from 'vitest';
import {
  BasketSchema,
  CallSchema,
  DraftSchema,
  EXPIRED_REASONS,
  FAILED_REASONS,
  LineSchema,
  OPEN_REQUEST_STATUSES,
  REQUEST_STATUSES,
  RequestSchema,
  RequestStatusSchema,
  TERMINAL_REQUEST_STATUSES,
  VERIFIED_ORIGINS,
  isOpenRequestStatus,
  isTerminalRequestStatus,
} from './records.js';

const line = (overrides: Record<string, unknown> = {}) => ({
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

const sampleLines = () => [
  line(),
  line({
    lineId: 'line-rice',
    sku: 'RIC',
    size: '5 kg',
    quantity: 1,
    unitPricePaise: 40000,
    extendedNetPaise: 40000,
  }),
  line({
    lineId: 'line-bread',
    sku: 'BRD',
    size: '400 g',
    quantity: 1,
    unitPricePaise: 10000,
    extendedNetPaise: 10000,
  }),
  line({
    lineId: 'line-tea',
    sku: 'TEA',
    size: '250 g',
    quantity: 1,
    unitPricePaise: 16000,
    extendedNetPaise: 16000,
  }),
];

const basket = (overrides: Record<string, unknown> = {}) => ({
  id: 'basket1',
  generation: 0,
  mode: 'staffed',
  lane: 'Lane 7Q',
  revision: 4,
  state: 'SCANNING',
  lines: sampleLines(),
  totalPaise: 114000,
  sourceHealth: 'live',
  ...overrides,
});

const call = (overrides: Record<string, unknown> = {}) => ({
  handle: 'call1',
  callSid: 'CA' + 'f'.repeat(32),
  basketId: 'basket1',
  generation: 0,
  pairingState: 'linked',
  inputMode: 'conversation',
  turnId: 7,
  preferences: { repeatAlerts: false, discountAlerts: true, speechPaused: false },
  watchedLineId: 'line-coffee',
  recentLineIds: ['line-coffee'],
  ...overrides,
});

const draft = (overrides: Record<string, unknown> = {}) => ({
  draftId: 'draft1',
  lineId: 'line-coffee',
  lineVersion: 3,
  kind: 'setQuantity',
  proposedQuantity: 1,
  expiresAt: 1_700_000_045_000,
  readback: 'reading',
  ...overrides,
});

const T0 = 1_700_000_000_000;

const request = (overrides: Record<string, unknown> = {}) => ({
  requestId: 'req1',
  version: 0,
  basketId: 'basket1',
  generation: 0,
  lineId: 'line-coffee',
  kind: 'setQuantity',
  expected: { lineVersion: 3, quantity: 2, unitPricePaise: 24000, discountPaise: 0 },
  proposedQuantity: 1,
  status: 'QUEUED',
  decision: null,
  commandId: null,
  origin: null,
  expiredReason: null,
  failedReason: null,
  observed: null,
  timestamps: { queuedAt: T0, approvedAt: null, closedAt: null, updatedAt: T0 },
  ...overrides,
});

type Parser = {
  safeParse: (value: unknown) => {
    error?: { issues: { path: PropertyKey[]; code: string; message: string }[] };
  };
};

/** The issues a rejected value raises, as dotted paths with their codes and messages. */
const issuesOf = (schema: Parser, value: unknown) =>
  (schema.safeParse(value).error?.issues ?? []).map((issue) => ({
    path: issue.path.map(String).join('.'),
    code: issue.code,
    message: issue.message,
  }));

/** The dotted paths of the issues a rejected value raises. */
const pathsOf = (schema: Parser, value: unknown) =>
  issuesOf(schema, value).map((issue) => issue.path);

const approvedTimestamps = {
  queuedAt: T0,
  approvedAt: T0 + 1000,
  closedAt: null,
  updatedAt: T0 + 1000,
};
const closedTimestamps = (approved: boolean) => ({
  queuedAt: T0,
  approvedAt: approved ? T0 + 1000 : null,
  closedAt: T0 + 2000,
  updatedAt: T0 + 2000,
});
const observed = { revision: 5, lineVersion: 4, quantity: 1, discountPaise: 0 };

describe('Line record', () => {
  it('[F02] accepts a line with consistent amounts', () => {
    expect(LineSchema.safeParse(line()).success).toBe(true);
  });

  it('[F02] accepts the rice line with the 4000-paise offer', () => {
    const rice = line({
      sku: 'RIC',
      quantity: 1,
      unitPricePaise: 40000,
      discountPaise: 4000,
      extendedNetPaise: 36000,
    });
    expect(LineSchema.safeParse(rice).success).toBe(true);
  });

  it('[F07] a removed line is a tombstone with quantity zero and no discount', () => {
    expect(LineSchema.safeParse(line({ quantity: 0, extendedNetPaise: 0 })).success).toBe(true);
    expect(
      LineSchema.safeParse(line({ quantity: 0, discountPaise: 4000, extendedNetPaise: 0 })).success,
    ).toBe(false);
  });

  it('[F02] rejects a net amount that does not match the arithmetic', () => {
    expect(LineSchema.safeParse(line({ extendedNetPaise: 47000 })).success).toBe(false);
  });

  it('[F02] rejects negative amounts, fractional paise and quantities outside 0 to 99', () => {
    // Each input keeps the arithmetic consistent, so only the named rule can fire.
    expect(LineSchema.safeParse(line({ unitPricePaise: -24000 })).success).toBe(false);
    expect(LineSchema.safeParse(line({ unitPricePaise: 240.5 })).success).toBe(false);
    expect(LineSchema.safeParse(line({ discountPaise: -1 })).success).toBe(false);
    expect(LineSchema.safeParse(line({ quantity: 100, extendedNetPaise: 2_400_000 })).success).toBe(
      false,
    );
    // Distinct path and code pairs: a negative price fails both the non-negative and the
    // positive check on the same field, which is one rule.
    const codesOf = (value: unknown) =>
      [...new Set(issuesOf(LineSchema, value).map(({ path, code }) => `${path}:${code}`))].map(
        (entry) => {
          const [path, code] = entry.split(':');
          return { path, code };
        },
      );
    expect(codesOf(line({ quantity: 0, unitPricePaise: -24000, extendedNetPaise: 0 }))).toEqual([
      { path: 'unitPricePaise', code: 'too_small' },
    ]);
    expect(codesOf(line({ quantity: 0, unitPricePaise: 240.5, extendedNetPaise: 0 }))).toEqual([
      { path: 'unitPricePaise', code: 'invalid_type' },
    ]);
    expect(codesOf(line({ discountPaise: -1, extendedNetPaise: 48001 }))).toEqual([
      { path: 'discountPaise', code: 'too_small' },
    ]);
    expect(codesOf(line({ quantity: 100, extendedNetPaise: 2_400_000 }))).toEqual([
      { path: 'quantity', code: 'too_big' },
    ]);
  });

  it('[F02] a line net amount is never negative', () => {
    expect(
      LineSchema.safeParse(line({ quantity: 1, discountPaise: 30000, extendedNetPaise: 0 }))
        .success,
    ).toBe(false);
  });

  it('[F07] rejects unknown properties', () => {
    expect(LineSchema.safeParse({ ...line(), note: 'x' }).success).toBe(false);
  });

  it('[F07] requires every field', () => {
    for (const key of Object.keys(line())) {
      const partial: Record<string, unknown> = line();
      delete partial[key];
      expect(LineSchema.safeParse(partial).success, key).toBe(false);
    }
  });
});

describe('Basket record', () => {
  it('[F02] accepts the sample basket at 114000 paise', () => {
    expect(BasketSchema.safeParse(basket()).success).toBe(true);
  });

  it('[F02] accepts an empty basket with a zero total', () => {
    expect(BasketSchema.safeParse(basket({ lines: [], totalPaise: 0, revision: 0 })).success).toBe(
      true,
    );
  });

  it('[F02] rejects a total that is not the sum of the line net amounts', () => {
    expect(BasketSchema.safeParse(basket({ totalPaise: 113000 })).success).toBe(false);
  });

  it('[F01] a solo basket has no lane and a staffed basket has one', () => {
    expect(BasketSchema.safeParse(basket({ mode: 'solo', lane: null })).success).toBe(true);
    expect(BasketSchema.safeParse(basket({ mode: 'solo' })).success).toBe(false);
    expect(BasketSchema.safeParse(basket({ mode: 'staffed', lane: null })).success).toBe(false);
  });

  it('[F07] state and source health take only their listed values', () => {
    for (const state of ['SCANNING', 'READY', 'CLOSED']) {
      expect(BasketSchema.safeParse(basket({ state })).success).toBe(true);
    }
    expect(BasketSchema.safeParse(basket({ state: 'PAID' })).success).toBe(false);
    expect(BasketSchema.safeParse(basket({ sourceHealth: 'stale' })).success).toBe(true);
    expect(BasketSchema.safeParse(basket({ sourceHealth: 'unknown' })).success).toBe(false);
    expect(BasketSchema.safeParse(basket({ mode: 'remote' })).success).toBe(false);
  });

  it('[F07] line IDs are unique and one SKU and variant has one active line', () => {
    const lines = sampleLines();
    const duplicateId = [...lines, line({ sku: 'TEA', quantity: 0, extendedNetPaise: 0 })];
    expect(BasketSchema.safeParse(basket({ lines: duplicateId })).success).toBe(false);

    const secondActive = [
      ...lines,
      line({ lineId: 'line-coffee-2', quantity: 1, extendedNetPaise: 24000 }),
    ];
    expect(
      BasketSchema.safeParse(basket({ lines: secondActive, totalPaise: 138000 })).success,
    ).toBe(false);

    const tombstoneAndNew = [
      ...lines.slice(1),
      line({ quantity: 0, extendedNetPaise: 0 }),
      line({ lineId: 'line-coffee-2', quantity: 1, extendedNetPaise: 24000 }),
    ];
    expect(
      BasketSchema.safeParse(basket({ lines: tombstoneAndNew, totalPaise: 90000 })).success,
    ).toBe(true);
  });

  it('[F07] rejects unknown properties on the basket and on nested lines', () => {
    expect(BasketSchema.safeParse({ ...basket(), paid: true }).success).toBe(false);
    const lines = sampleLines();
    const withExtra = [{ ...lines[0], price: 1 }, ...lines.slice(1)];
    expect(BasketSchema.safeParse(basket({ lines: withExtra })).success).toBe(false);
  });
});

describe('Call record', () => {
  it('[F01] accepts a linked call', () => {
    expect(CallSchema.safeParse(call()).success).toBe(true);
  });

  it('[F01] an unpaired call has no basket, watch or references', () => {
    const unpaired = call({
      pairingState: 'unpaired',
      inputMode: 'menu',
      basketId: null,
      generation: null,
      watchedLineId: null,
      recentLineIds: [],
    });
    expect(CallSchema.safeParse(unpaired).success).toBe(true);
    // Basket and generation both set, so only the rule tying a basket to pairing fires.
    expect(issuesOf(CallSchema, { ...unpaired, basketId: 'basket1', generation: 0 })).toEqual([
      {
        path: 'basketId',
        code: 'custom',
        message: 'a call has a basket exactly when it is linked or in solo mode',
      },
    ]);
    expect(pathsOf(CallSchema, { ...unpaired, watchedLineId: 'line-coffee' })).toEqual([
      'watchedLineId',
    ]);
    expect(pathsOf(CallSchema, { ...unpaired, recentLineIds: ['line-coffee'] })).toEqual([
      'recentLineIds',
    ]);
  });

  it('[F01] a linked or solo call has a basket and its generation', () => {
    // No watch and no references, so only the rule requiring a basket fires.
    const noBasket = call({
      basketId: null,
      generation: null,
      watchedLineId: null,
      recentLineIds: [],
    });
    expect(issuesOf(CallSchema, noBasket)).toEqual([
      {
        path: 'basketId',
        code: 'custom',
        message: 'a call has a basket exactly when it is linked or in solo mode',
      },
    ]);
    expect(issuesOf(CallSchema, call({ generation: null }))).toEqual([
      {
        path: 'generation',
        code: 'custom',
        message: 'a linked basket and its generation are set together',
      },
    ]);
    expect(CallSchema.safeParse(call({ pairingState: 'solo' })).success).toBe(true);
  });

  it('[F01] input mode and pairing state take only their listed values', () => {
    for (const inputMode of ['menu', 'codeDigits', 'quantityDigits', 'conversation']) {
      expect(CallSchema.safeParse(call({ inputMode })).success).toBe(true);
    }
    expect(CallSchema.safeParse(call({ inputMode: 'voice' })).success).toBe(false);
    expect(CallSchema.safeParse(call({ pairingState: 'paired' })).success).toBe(false);
  });

  it('[F03] preferences are strict booleans', () => {
    expect(
      CallSchema.safeParse(
        call({ preferences: { repeatAlerts: true, discountAlerts: true, speechPaused: true } }),
      ).success,
    ).toBe(true);
    expect(
      CallSchema.safeParse(
        call({
          preferences: { repeatAlerts: true, discountAlerts: true, speechPaused: false, extra: 1 },
        }),
      ).success,
    ).toBe(false);
    expect(
      CallSchema.safeParse(
        call({ preferences: { repeatAlerts: 'yes', discountAlerts: true, speechPaused: false } }),
      ).success,
    ).toBe(false);
  });

  it('[F01] the call SID must be a trusted telephony identifier', () => {
    expect(CallSchema.safeParse(call({ callSid: 'call1' })).success).toBe(false);
  });

  it('[F07] rejects unknown properties such as a transcript or a phone number', () => {
    expect(CallSchema.safeParse({ ...call(), transcript: 'hello' }).success).toBe(false);
    expect(CallSchema.safeParse({ ...call(), from: '+15005550006' }).success).toBe(false);
  });
});

describe('Draft record', () => {
  it('[F05] accepts each request kind with its proposed quantity rule', () => {
    expect(DraftSchema.safeParse(draft()).success).toBe(true);
    expect(DraftSchema.safeParse(draft({ kind: 'remove', proposedQuantity: 0 })).success).toBe(
      true,
    );
    expect(
      DraftSchema.safeParse(draft({ kind: 'priceReview', proposedQuantity: null })).success,
    ).toBe(true);
    expect(
      DraftSchema.safeParse(draft({ kind: 'discountReview', proposedQuantity: null })).success,
    ).toBe(true);
  });

  it('[F05] rejects a proposed quantity that does not fit the kind', () => {
    expect(DraftSchema.safeParse(draft({ proposedQuantity: null })).success).toBe(false);
    expect(DraftSchema.safeParse(draft({ kind: 'remove', proposedQuantity: 1 })).success).toBe(
      false,
    );
    expect(DraftSchema.safeParse(draft({ kind: 'priceReview', proposedQuantity: 1 })).success).toBe(
      false,
    );
    expect(DraftSchema.safeParse(draft({ proposedQuantity: 100 })).success).toBe(false);
  });

  it('[F05] the readback state is one of the consent gate states', () => {
    for (const readback of ['reading', 'armed', 'consumed', 'cancelled', 'expired']) {
      expect(DraftSchema.safeParse(draft({ readback })).success).toBe(true);
    }
    expect(DraftSchema.safeParse(draft({ readback: 'confirmed' })).success).toBe(false);
  });

  it('[F05] a draft is not a request and has no DRAFT status field', () => {
    expect(DraftSchema.safeParse({ ...draft(), status: 'DRAFT' }).success).toBe(false);
    expect(RequestStatusSchema.safeParse('DRAFT').success).toBe(false);
  });
});

describe('Request record', () => {
  it('[F06] the open and terminal status lists are exactly the specified states', () => {
    expect([...OPEN_REQUEST_STATUSES]).toEqual([
      'QUEUED',
      'DELIVERED',
      'DISCUSS',
      'APPROVED_PENDING',
      'UNCERTAIN',
    ]);
    expect([...TERMINAL_REQUEST_STATUSES].sort()).toEqual(
      [
        'VERIFIED',
        'REVIEWED_NO_CHANGE',
        'DECLINED',
        'WITHDRAWN',
        'STALE',
        'EXPIRED',
        'FAILED',
      ].sort(),
    );
    expect(REQUEST_STATUSES).toHaveLength(12);
    for (const status of OPEN_REQUEST_STATUSES) {
      expect(isOpenRequestStatus(status)).toBe(true);
      expect(isTerminalRequestStatus(status)).toBe(false);
    }
    for (const status of TERMINAL_REQUEST_STATUSES) {
      expect(isOpenRequestStatus(status)).toBe(false);
      expect(isTerminalRequestStatus(status)).toBe(true);
    }
  });

  it('[F06] accepts a QUEUED quantity request', () => {
    expect(RequestSchema.safeParse(request()).success).toBe(true);
  });

  it('[F06] the request kinds that are bound to a line are the four request types', () => {
    expect(RequestSchema.safeParse(request({ kind: 'remove', proposedQuantity: 0 })).success).toBe(
      true,
    );
    expect(
      RequestSchema.safeParse(request({ kind: 'priceReview', proposedQuantity: null })).success,
    ).toBe(true);
    expect(
      RequestSchema.safeParse(request({ kind: 'discountReview', proposedQuantity: null })).success,
    ).toBe(true);
    expect(RequestSchema.safeParse(request({ kind: 'relative' })).success).toBe(false);
  });

  it('[F04] a request to keep the current quantity is not a request', () => {
    expect(RequestSchema.safeParse(request({ proposedQuantity: 2 })).success).toBe(false);
  });

  it('[F06] an approved request carries its command ID and approval time', () => {
    const approved = request({
      status: 'APPROVED_PENDING',
      decision: 'approved',
      commandId: 'cmd1',
      timestamps: approvedTimestamps,
    });
    expect(RequestSchema.safeParse(approved).success).toBe(true);
    expect(pathsOf(RequestSchema, { ...approved, commandId: null })).toEqual(['commandId']);
    expect(pathsOf(RequestSchema, { ...approved, timestamps: request().timestamps })).toEqual([
      'timestamps.approvedAt',
    ]);
    // No command and no approval time, so only the status rule on the decision fires.
    const discussed = {
      ...approved,
      decision: 'discuss',
      commandId: null,
      timestamps: request().timestamps,
    };
    expect(issuesOf(RequestSchema, discussed)).toEqual([
      { path: 'decision', code: 'custom', message: 'APPROVED_PENDING follows an approval' },
    ]);
  });

  it('[F07] a VERIFIED request records its origin, the command or MANUAL, and the observed line', () => {
    expect([...VERIFIED_ORIGINS]).toEqual(['COMMAND', 'MANUAL']);
    const byCommand = request({
      status: 'VERIFIED',
      decision: 'approved',
      commandId: 'cmd1',
      origin: 'COMMAND',
      observed,
      timestamps: closedTimestamps(true),
    });
    expect(RequestSchema.safeParse(byCommand).success).toBe(true);

    const manualBeforeApproval = request({
      status: 'VERIFIED',
      origin: 'MANUAL',
      observed,
      timestamps: closedTimestamps(false),
    });
    expect(RequestSchema.safeParse(manualBeforeApproval).success).toBe(true);

    const manualWhileApproved = { ...byCommand, origin: 'MANUAL' };
    expect(RequestSchema.safeParse(manualWhileApproved).success).toBe(true);

    expect(RequestSchema.safeParse({ ...byCommand, origin: null }).success).toBe(false);
    expect(RequestSchema.safeParse({ ...byCommand, observed: null }).success).toBe(false);
    expect(RequestSchema.safeParse({ ...manualBeforeApproval, origin: 'COMMAND' }).success).toBe(
      false,
    );
    expect(RequestSchema.safeParse({ ...byCommand, origin: 'CASHIER' }).success).toBe(false);
  });

  it('[F06] an EXPIRED request records one of its four reasons', () => {
    expect([...EXPIRED_REASONS]).toEqual(['timeout', 'callEnded', 'laneReset', 'laneCancelled']);
    for (const expiredReason of EXPIRED_REASONS) {
      const expired = request({
        status: 'EXPIRED',
        expiredReason,
        timestamps: closedTimestamps(false),
      });
      expect(RequestSchema.safeParse(expired).success, expiredReason).toBe(true);
    }
    const noReason = request({ status: 'EXPIRED', timestamps: closedTimestamps(false) });
    expect(RequestSchema.safeParse(noReason).success).toBe(false);
    expect(RequestSchema.safeParse({ ...noReason, expiredReason: 'sessionExpired' }).success).toBe(
      false,
    );
    expect(RequestSchema.safeParse(request({ expiredReason: 'timeout' })).success).toBe(false);
  });

  it('[F06] an approved request is never expired', () => {
    const approvedThenExpired = request({
      status: 'EXPIRED',
      expiredReason: 'callEnded',
      decision: 'approved',
      commandId: 'cmd1',
      timestamps: closedTimestamps(true),
    });
    expect(RequestSchema.safeParse(approvedThenExpired).success).toBe(false);
  });

  it('[F06] terminal states record a close time and open states do not', () => {
    for (const status of ['DELIVERED', 'QUEUED']) {
      expect(RequestSchema.safeParse(request({ status })).success).toBe(true);
      expect(
        RequestSchema.safeParse(request({ status, timestamps: closedTimestamps(false) })).success,
      ).toBe(false);
    }
    const withdrawn = request({ status: 'WITHDRAWN', timestamps: closedTimestamps(false) });
    expect(RequestSchema.safeParse(withdrawn).success).toBe(true);
    expect(
      RequestSchema.safeParse({ ...withdrawn, timestamps: request().timestamps }).success,
    ).toBe(false);
  });

  it('[F06] each cashier outcome follows the matching decision', () => {
    expect(
      RequestSchema.safeParse(request({ status: 'DISCUSS', decision: 'discuss' })).success,
    ).toBe(true);
    expect(RequestSchema.safeParse(request({ status: 'DISCUSS' })).success).toBe(false);
    expect(
      RequestSchema.safeParse(
        request({ status: 'DECLINED', decision: 'declined', timestamps: closedTimestamps(false) }),
      ).success,
    ).toBe(true);
    expect(
      RequestSchema.safeParse(request({ status: 'DECLINED', timestamps: closedTimestamps(false) }))
        .success,
    ).toBe(false);
    expect(
      RequestSchema.safeParse(
        request({
          kind: 'priceReview',
          proposedQuantity: null,
          status: 'REVIEWED_NO_CHANGE',
          decision: 'reviewedNoChange',
          timestamps: closedTimestamps(false),
        }),
      ).success,
    ).toBe(true);
    expect(
      RequestSchema.safeParse(
        request({
          status: 'REVIEWED_NO_CHANGE',
          decision: 'reviewedNoChange',
          timestamps: closedTimestamps(false),
        }),
      ).success,
    ).toBe(false);
  });

  it('[F06] a price review cannot be approved; a discount review can', () => {
    const approvedReview = (kind: string) =>
      request({
        kind,
        proposedQuantity: null,
        status: 'APPROVED_PENDING',
        decision: 'approved',
        commandId: 'cmd1',
        timestamps: approvedTimestamps,
      });
    expect(RequestSchema.safeParse(approvedReview('discountReview')).success).toBe(true);
    expect(RequestSchema.safeParse(approvedReview('priceReview')).success).toBe(false);
  });

  it('[F07] UNCERTAIN and FAILED follow an approval', () => {
    for (const status of ['UNCERTAIN', 'FAILED']) {
      const timestamps = status === 'FAILED' ? closedTimestamps(true) : approvedTimestamps;
      const failedReason = status === 'FAILED' ? 'registerRejected' : null;
      expect(
        RequestSchema.safeParse(
          request({ status, decision: 'approved', commandId: 'cmd1', failedReason, timestamps }),
        ).success,
      ).toBe(true);
      const unapprovedTimestamps =
        status === 'FAILED' ? closedTimestamps(false) : request().timestamps;
      expect(
        issuesOf(
          RequestSchema,
          request({ status, failedReason, timestamps: unapprovedTimestamps }),
        ),
      ).toEqual([{ path: 'decision', code: 'custom', message: `${status} follows an approval` }]);
    }
  });

  it('[F06] a FAILED request records why the approved write was rejected', () => {
    expect([...FAILED_REASONS]).toEqual([
      'basketClosed',
      'quantityOutOfRange',
      'offerNotApplicable',
      'registerRejected',
    ]);
    const failed = (failedReason: unknown) =>
      request({
        status: 'FAILED',
        decision: 'approved',
        commandId: 'cmd1',
        failedReason,
        timestamps: closedTimestamps(true),
      });
    for (const reason of FAILED_REASONS) {
      expect(RequestSchema.safeParse(failed(reason)).success, reason).toBe(true);
    }
    expect(issuesOf(RequestSchema, failed(null))).toEqual([
      {
        path: 'failedReason',
        code: 'custom',
        message: 'a reason is recorded exactly when the request is FAILED',
      },
    ]);
    expect(pathsOf(RequestSchema, failed('lineChanged'))).toEqual(['failedReason']);
  });

  it('[F06] a failure reason is recorded only when the request is FAILED', () => {
    expect(issuesOf(RequestSchema, request({ failedReason: 'registerRejected' }))).toEqual([
      {
        path: 'failedReason',
        code: 'custom',
        message: 'a reason is recorded exactly when the request is FAILED',
      },
    ]);
    const stale = request({
      status: 'STALE',
      decision: 'approved',
      commandId: 'cmd1',
      failedReason: 'registerRejected',
      timestamps: closedTimestamps(true),
    });
    expect(pathsOf(RequestSchema, stale)).toEqual(['failedReason']);
    expect(RequestSchema.safeParse({ ...stale, failedReason: null }).success).toBe(true);
  });

  it('[F06] every status in the list parses and nothing else does', () => {
    for (const status of REQUEST_STATUSES) {
      expect(RequestStatusSchema.safeParse(status).success).toBe(true);
    }
    expect(RequestStatusSchema.safeParse('PAID').success).toBe(false);
    expect(RequestStatusSchema.safeParse('queued').success).toBe(false);
  });

  it('[F07] rejects unknown properties at every level', () => {
    expect(RequestSchema.safeParse({ ...request(), note: 'x' }).success).toBe(false);
    expect(
      RequestSchema.safeParse(request({ expected: { ...request().expected, price: 1 } })).success,
    ).toBe(false);
    expect(
      RequestSchema.safeParse(request({ timestamps: { ...request().timestamps, deliveredAt: T0 } }))
        .success,
    ).toBe(false);
    const verified = request({
      status: 'VERIFIED',
      origin: 'MANUAL',
      observed: { ...observed, extra: true },
      timestamps: closedTimestamps(false),
    });
    expect(RequestSchema.safeParse(verified).success).toBe(false);
  });

  it('[F07] malformed records are rejected without throwing', () => {
    const malformed: [{ safeParse: (value: unknown) => { success: boolean } }, unknown][] = [
      [BasketSchema, { ...basket(), lines: 'none' }],
      [BasketSchema, { ...basket(), lines: [{}] }],
      [
        BasketSchema,
        { ...basket(), lines: [line({ quantity: 100, extendedNetPaise: 2_400_000 })] },
      ],
      [LineSchema, { ...line(), unitPricePaise: '24000' }],
      [CallSchema, { ...call(), preferences: null }],
      [DraftSchema, { ...draft(), kind: 'other' }],
      [RequestSchema, { ...request(), expected: undefined }],
      [RequestSchema, { ...request(), timestamps: [] }],
      [RequestSchema, { ...request(), status: 'VERIFIED', origin: 'MANUAL', observed: 'x' }],
      [RequestSchema, 'request'],
    ];
    for (const [schema, value] of malformed) {
      expect(() => schema.safeParse(value)).not.toThrow();
      expect(schema.safeParse(value).success).toBe(false);
    }
  });

  it('[F04] a request is bound to a line that is on the bill', () => {
    expect(
      RequestSchema.safeParse(
        request({
          expected: { lineVersion: 3, quantity: 0, unitPricePaise: 24000, discountPaise: 0 },
        }),
      ).success,
    ).toBe(false);
  });
});
