import {
  BasketIdSchema,
  CommandIdSchema,
  DraftIdSchema,
  EventIdSchema,
  LineIdSchema,
  PairingOfferIdSchema,
  RequestIdSchema,
  type BasketId,
  type CommandId,
  type DraftId,
  type EventId,
  type LineId,
  type PairingOfferId,
  type RequestId,
} from '@hear-my-cart/contracts';
import type { RandomSource } from './random.js';

/**
 * Mints the identifiers the domain creates. Every domain function that needs a new ID takes one
 * of these, so tests can use a seeded source and production a cryptographic one.
 *
 * An identifier is a short prefix naming its kind, a hyphen and `ID_RANDOM_LETTERS` random lower-case
 * letters, for example `line-qhdkrmapzwtesjvb`. It has no digit and is at most
 * `MAX_ID_LENGTH` characters, so a log line can name it without the redaction rules removing it.
 */
export interface IdSource {
  basketId(): BasketId;
  lineId(): LineId;
  requestId(): RequestId;
  draftId(): DraftId;
  commandId(): CommandId;
  eventId(): EventId;
  pairingOfferId(): PairingOfferId;
}

/** How many random letters follow the prefix. 26^16 is about 2^75 values. */
export const ID_RANDOM_LETTERS = 16;

/** The longest identifier this source produces: the longest prefix, the hyphen and the letters. */
export const MAX_ID_LENGTH = 23;

const LETTERS = 'abcdefghijklmnopqrstuvwxyz';

/** The prefix of each kind of identifier. */
export const ID_PREFIXES = {
  basketId: 'basket',
  lineId: 'line',
  requestId: 'req',
  draftId: 'draft',
  commandId: 'cmd',
  eventId: 'evt',
  pairingOfferId: 'offer',
} as const satisfies Record<keyof IdSource, string>;

function randomLetters(random: RandomSource, count: number): string {
  let text = '';
  for (let index = 0; index < count; index += 1) {
    text += LETTERS.charAt(random.nextInt(LETTERS.length));
  }
  return text;
}

/**
 * An identifier source drawing from `random`. The same seeded source gives the same identifiers.
 * Uniqueness rests on the number of possible values; nothing is checked against earlier IDs.
 */
export function createIdSource(random: RandomSource): IdSource {
  const draw = (prefix: string): string => `${prefix}-${randomLetters(random, ID_RANDOM_LETTERS)}`;
  return Object.freeze({
    basketId: () => BasketIdSchema.parse(draw(ID_PREFIXES.basketId)),
    lineId: () => LineIdSchema.parse(draw(ID_PREFIXES.lineId)),
    requestId: () => RequestIdSchema.parse(draw(ID_PREFIXES.requestId)),
    draftId: () => DraftIdSchema.parse(draw(ID_PREFIXES.draftId)),
    commandId: () => CommandIdSchema.parse(draw(ID_PREFIXES.commandId)),
    eventId: () => EventIdSchema.parse(draw(ID_PREFIXES.eventId)),
    pairingOfferId: () => PairingOfferIdSchema.parse(draw(ID_PREFIXES.pairingOfferId)),
  });
}
