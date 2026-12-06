import { describe, expect, it } from 'vitest';
import {
  ActionIdSchema,
  BasketIdSchema,
  CallHandleSchema,
  CallSidSchema,
  CommandIdSchema,
  DraftIdSchema,
  EpochMsSchema,
  EventIdSchema,
  GenerationSchema,
  LaneLabelSchema,
  LineIdSchema,
  PaiseSchema,
  PairingCodeSchema,
  PairingOfferIdSchema,
  QuantitySchema,
  RequestIdSchema,
  RevisionSchema,
  SequenceSchema,
  SkuSchema,
  TurnIdSchema,
  VariantSchema,
  VersionSchema,
} from './ids.js';
import type { LineId, RequestId } from './ids.js';

const ID_SCHEMAS = {
  basket: BasketIdSchema,
  line: LineIdSchema,
  request: RequestIdSchema,
  draft: DraftIdSchema,
  command: CommandIdSchema,
  event: EventIdSchema,
  action: ActionIdSchema,
  call: CallHandleSchema,
  pairingOffer: PairingOfferIdSchema,
};

describe('identifiers', () => {
  for (const [name, schema] of Object.entries(ID_SCHEMAS)) {
    it(`[F07] ${name} ID accepts an opaque random string`, () => {
      expect(schema.safeParse('k3J9_x-Qa8').success).toBe(true);
    });

    it(`[F07] ${name} ID rejects empty, over-long, markup and non-string values`, () => {
      expect(schema.safeParse('').success).toBe(false);
      expect(schema.safeParse('a'.repeat(65)).success).toBe(false);
      expect(schema.safeParse('<b>x</b>').success).toBe(false);
      expect(schema.safeParse('has space').success).toBe(false);
      expect(schema.safeParse(42).success).toBe(false);
      expect(schema.safeParse(null).success).toBe(false);
    });
  }

  it('[F07] branded IDs are not interchangeable at compile time', () => {
    const takesRequestId = (id: RequestId): string => id;
    const lineId: LineId = LineIdSchema.parse('line1');
    const requestId: RequestId = RequestIdSchema.parse('req1');
    expect(takesRequestId(requestId)).toBe('req1');
    // @ts-expect-error a line ID is not a request ID
    expect(takesRequestId(lineId)).toBe('line1');
    // @ts-expect-error a plain string is not a request ID
    expect(takesRequestId('req2')).toBe('req2');
  });

  it('[F01] the call SID has the telephony format and is distinct from the internal handle', () => {
    const sid = 'CA' + 'f'.repeat(32);
    expect(CallSidSchema.safeParse(sid).success).toBe(true);
    expect(CallSidSchema.safeParse('CA' + 'f'.repeat(31)).success).toBe(false);
    expect(CallSidSchema.safeParse('AC' + 'f'.repeat(32)).success).toBe(false);
    expect(CallSidSchema.safeParse('CA' + 'g'.repeat(32)).success).toBe(false);
  });

  it('[F01] a pairing code is exactly six digits', () => {
    expect(PairingCodeSchema.safeParse('012345').success).toBe(true);
    expect(PairingCodeSchema.safeParse('12345').success).toBe(false);
    expect(PairingCodeSchema.safeParse('1234567').success).toBe(false);
    expect(PairingCodeSchema.safeParse('12345a').success).toBe(false);
    expect(PairingCodeSchema.safeParse(123456).success).toBe(false);
  });

  it('[F01] a lane label is short readable text', () => {
    expect(LaneLabelSchema.safeParse('Lane 7Q').success).toBe(true);
    expect(LaneLabelSchema.safeParse('').success).toBe(false);
    expect(LaneLabelSchema.safeParse('<script>').success).toBe(false);
    expect(LaneLabelSchema.safeParse('L'.repeat(33)).success).toBe(false);
  });
});

describe('shared scalars', () => {
  it('[F02] money is whole, non-negative paise in the safe integer range', () => {
    expect(PaiseSchema.safeParse(0).success).toBe(true);
    expect(PaiseSchema.safeParse(114000).success).toBe(true);
    expect(PaiseSchema.safeParse(Number.MAX_SAFE_INTEGER).success).toBe(true);
    expect(PaiseSchema.safeParse(-1).success).toBe(false);
    expect(PaiseSchema.safeParse(100.5).success).toBe(false);
    expect(PaiseSchema.safeParse(Number.MAX_SAFE_INTEGER + 1).success).toBe(false);
    expect(PaiseSchema.safeParse('100').success).toBe(false);
  });

  it('[F02] a quantity is a whole number from 0 to 99', () => {
    expect(QuantitySchema.safeParse(0).success).toBe(true);
    expect(QuantitySchema.safeParse(99).success).toBe(true);
    expect(QuantitySchema.safeParse(100).success).toBe(false);
    expect(QuantitySchema.safeParse(-1).success).toBe(false);
    expect(QuantitySchema.safeParse(1.5).success).toBe(false);
  });

  it('[F07] versions, revisions, generations, sequences, turns and times are non-negative safe integers', () => {
    for (const schema of [
      VersionSchema,
      RevisionSchema,
      GenerationSchema,
      SequenceSchema,
      TurnIdSchema,
      EpochMsSchema,
    ]) {
      expect(schema.safeParse(0).success).toBe(true);
      expect(schema.safeParse(1_700_000_000_000).success).toBe(true);
      expect(schema.safeParse(-1).success).toBe(false);
      expect(schema.safeParse(0.5).success).toBe(false);
      expect(schema.safeParse(Number.MAX_SAFE_INTEGER + 2).success).toBe(false);
    }
  });

  it('[F02] SKU and variant accept the catalog forms and reject other text', () => {
    expect(SkuSchema.safeParse('COF-I').success).toBe(true);
    expect(VariantSchema.safeParse('std').success).toBe(true);
    expect(SkuSchema.safeParse('').success).toBe(false);
    expect(SkuSchema.safeParse('-COF').success).toBe(false);
    expect(VariantSchema.safeParse('st d').success).toBe(false);
  });
});
