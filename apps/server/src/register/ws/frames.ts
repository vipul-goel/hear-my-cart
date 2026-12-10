/*
 * What travels on the register socket: the command a text frame holds, and the server events the
 * socket sends, built from what the services hold. Nothing here reads a service or the clock.
 */
import { Buffer } from 'node:buffer';

import {
  CashierCommandSchema,
  type CashierCommand,
  type Generation,
  type RegisterCatalogItem,
  type RequestCard,
  type ServerEvent,
} from '@hear-my-cart/contracts';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import type { PairingScreen } from '@hear-my-cart/domain/effects';
import type { RawData } from 'ws';

/** The answer to a frame that is not a command: binary, not JSON, or not a valid command. */
export const INVALID_MESSAGE: ServerEvent = Object.freeze({
  type: 'Error',
  reason: 'invalidMessage',
});

/** What an open session's socket is sent before it is closed because its lane closed. */
export const SESSION_EXPIRED: ServerEvent = Object.freeze({
  type: 'Error',
  reason: 'sessionExpired',
});

/** The text of a text frame. The socket library has already checked that it is valid UTF-8. */
export function textOf(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/**
 * The command a text frame holds, or null. The frame must be JSON that passes the protocol's
 * strict schema, so a property the protocol does not name, such as a price, a role or a lane, is
 * refused rather than ignored.
 */
export function parseCommand(text: string): CashierCommand | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = CashierCommandSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The register's catalog: each item as the register sells it, with its offer's discount or null. */
export function registerCatalogOf(catalog: Catalog): readonly RegisterCatalogItem[] {
  return Object.freeze(
    catalog.items.map((item) =>
      Object.freeze({
        sku: item.sku,
        variant: item.variant,
        name: item.name,
        size: item.size,
        unitPricePaise: item.unitPricePaise,
        offerDiscountPaise: catalog.offerFor(item.sku, item.variant)?.discountPaise ?? null,
      }),
    ),
  );
}

/** What the register shows about pairing for one generation: its state, or the standing offer. */
export function pairingEventOf(generation: Generation, screen: PairingScreen): ServerEvent {
  if (screen.kind === 'offer') {
    return {
      type: 'PairingOffer',
      generation,
      offerId: screen.offerId,
      expiresAt: screen.expiresAt,
    };
  }
  return {
    type: 'PairingState',
    generation,
    status: screen.status,
    code: screen.code,
    codeExpiresAt: screen.codeExpiresAt,
    voidReason: screen.voidReason,
  };
}

/** A card to show (`new`) or a change to a card already shown (`update`). */
export function cardEventOf(delivery: 'new' | 'update', card: RequestCard): ServerEvent {
  return delivery === 'new' ? { type: 'Card', card } : { type: 'CardUpdate', card };
}
