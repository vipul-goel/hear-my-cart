import {
  BasketIdSchema,
  CommandIdSchema,
  DraftIdSchema,
  EventIdSchema,
  LineIdSchema,
  PairingOfferIdSchema,
  RequestIdSchema,
} from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  ID_PREFIXES,
  ID_RANDOM_LETTERS,
  MAX_ID_LENGTH,
  createIdSource,
  createSeededRandom,
  type IdSource,
} from './index.js';

const KINDS = Object.keys(ID_PREFIXES) as (keyof IdSource)[];

const SCHEMAS = {
  basketId: BasketIdSchema,
  lineId: LineIdSchema,
  requestId: RequestIdSchema,
  draftId: DraftIdSchema,
  commandId: CommandIdSchema,
  eventId: EventIdSchema,
  pairingOfferId: PairingOfferIdSchema,
} as const;

describe('identifier source', () => {
  it('[F01] every kind is its prefix, a hyphen and sixteen lower-case letters', () => {
    const ids = createIdSource(createSeededRandom(11));
    for (const kind of KINDS) {
      const id: string = ids[kind]();
      expect(id).toMatch(new RegExp(`^${ID_PREFIXES[kind]}-[a-z]{${String(ID_RANDOM_LETTERS)}}$`));
      expect(id.length).toBeLessThanOrEqual(MAX_ID_LENGTH);
      expect(SCHEMAS[kind].safeParse(id).success).toBe(true);
    }
  });

  it('[F01] no identifier contains a digit, so a log line keeps it', () => {
    const ids = createIdSource(createSeededRandom(5));
    for (let round = 0; round < 50; round += 1) {
      for (const kind of KINDS) expect(ids[kind]()).not.toMatch(/[0-9]/);
    }
  });

  it('[F01] the longest identifier is exactly the stated maximum', () => {
    const longestPrefix = Math.max(...Object.values(ID_PREFIXES).map((prefix) => prefix.length));
    expect(MAX_ID_LENGTH).toBe(longestPrefix + 1 + ID_RANDOM_LETTERS);
    expect(MAX_ID_LENGTH).toBeLessThanOrEqual(31);
  });

  it('[F01] the same seed gives the same identifiers and different seeds differ', () => {
    const first = createIdSource(createSeededRandom(42));
    const second = createIdSource(createSeededRandom(42));
    const third = createIdSource(createSeededRandom(43));
    const a = Array.from({ length: 10 }, () => first.lineId());
    const b = Array.from({ length: 10 }, () => second.lineId());
    const c = Array.from({ length: 10 }, () => third.lineId());
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it('[F01] a thousand draws give a thousand distinct identifiers', () => {
    const ids = createIdSource(createSeededRandom(7));
    const drawn = new Set(Array.from({ length: 1000 }, () => ids.requestId()));
    expect(drawn.size).toBe(1000);
  });

  it('[F01] the source is frozen', () => {
    const ids = createIdSource(createSeededRandom(1));
    expect(Object.isFrozen(ids)).toBe(true);
  });
});
