import {
  ServerEventSchema,
  type LanePairingStatus,
  type PairingVoidReason,
} from '@hear-my-cart/contracts';

import type { PairingOfferView, PairingView } from '../../state/view.js';
import { GENERATION } from '../basket/test-support.js';

/*
 * Pairing fixtures for the register's tests. Each is parsed from a server event with the protocol's
 * own schema, so it is one the server could send, on the generation of the panels' test basket.
 */

/** The code the fixtures issue. */
export const CODE = '482915';

/** When the fixtures' code stops being accepted, on the server's clock: 9 December 2026, 10:33:35 UTC. */
export const CODE_EXPIRES_AT = Date.UTC(2026, 11, 9, 10, 33, 35);

/** When the fixtures' pending caller must be accepted by, on the server's clock. */
export const OFFER_EXPIRES_AT = Date.UTC(2026, 11, 9, 10, 32, 5);

export interface PairingFields {
  readonly generation?: number;
  readonly voidReason?: PairingVoidReason;
  readonly code?: string;
  readonly codeExpiresAt?: number;
}

/** The lane's pairing in this status: with the code while it is issued, a reason when it is void. */
export function pairingOf(status: LanePairingStatus, fields: PairingFields = {}): PairingView {
  const issued = status === 'issued';
  const event = ServerEventSchema.parse({
    type: 'PairingState',
    generation: fields.generation ?? GENERATION,
    status,
    code: issued ? (fields.code ?? CODE) : null,
    codeExpiresAt: issued ? (fields.codeExpiresAt ?? CODE_EXPIRES_AT) : null,
    voidReason: status === 'void' ? (fields.voidReason ?? 'expired') : null,
  });
  if (event.type !== 'PairingState') throw new Error('expected a pairing state');
  const { generation, code, codeExpiresAt, voidReason } = event;
  return { generation, status: event.status, code, codeExpiresAt, voidReason };
}

/** A pending caller the cashier can accept or reject. */
export function offerOf(
  offerId = 'offer-pending',
  fields: { readonly generation?: number; readonly expiresAt?: number } = {},
): PairingOfferView {
  const event = ServerEventSchema.parse({
    type: 'PairingOffer',
    generation: fields.generation ?? GENERATION,
    offerId,
    expiresAt: fields.expiresAt ?? OFFER_EXPIRES_AT,
  });
  if (event.type !== 'PairingOffer') throw new Error('expected a pairing offer');
  const { generation, expiresAt } = event;
  return { generation, offerId: event.offerId, expiresAt };
}
