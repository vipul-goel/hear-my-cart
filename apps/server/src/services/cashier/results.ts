/**
 * What the cashier adapter answers, as the register socket sends it in the `Ack`. The mapping of
 * every domain refusal onto a reason is the table on `CashierAdapter` in ../ports.ts; each table
 * below names every refusal of its module, so a refusal added later does not compile until it is
 * mapped.
 */
import type { CommandRejectReason, CommandResult } from '@hear-my-cart/contracts';
import { COMMAND_REJECTIONS, type CommandRejection } from '@hear-my-cart/domain/commands';
import type { LedgerRecord } from '@hear-my-cart/domain/executor';
import type { LaneRefusal } from '@hear-my-cart/domain/lane';
import type { RequestRefusal } from '@hear-my-cart/domain/requests';

import type { PairingServiceRefusal } from '../ports.js';

export const APPLIED: CommandResult = Object.freeze({ outcome: 'applied' });
export const UNKNOWN: CommandResult = Object.freeze({ outcome: 'unknown' });

export function rejected(reason: CommandRejectReason): CommandResult {
  return Object.freeze({ outcome: 'rejected', reason });
}

export const ALREADY_APPLIED = rejected('alreadyApplied');
export const SESSION_EXPIRED = rejected('sessionExpired');
export const STALE_GENERATION = rejected('staleGeneration');

/** Register write rejections, as the register reports them. */
export const COMMAND_REJECTION_REASONS: Readonly<Record<CommandRejection, CommandRejectReason>> =
  Object.freeze({
    staleGeneration: 'staleGeneration',
    basketClosed: 'basketClosed',
    notAtRevisionZero: 'notAllowed',
    emptySample: 'notAllowed',
    unknownItem: 'unknownItem',
    lineNotFound: 'notFound',
    lineChanged: 'staleVersion',
    lineRemoved: 'staleVersion',
    itemOnBill: 'staleVersion',
    quantityOutOfRange: 'outOfRange',
    noChange: 'alreadyApplied',
    offerNotApplicable: 'notAllowed',
    amountUnsafe: 'outOfRange',
  });

/** Request book refusals: card decisions and receipts. */
export const REQUEST_REFUSAL_REASONS: Readonly<Record<RequestRefusal, CommandRejectReason>> =
  Object.freeze({
    requestOpen: 'requestOpen',
    basketClosed: 'basketClosed',
    lineNotActive: 'notAllowed',
    itemOnBill: 'staleVersion',
    unknownItem: 'unknownItem',
    quantityOutOfRange: 'outOfRange',
    noChange: 'alreadyApplied',
    draftNotFound: 'notAllowed',
    draftExpired: 'notAllowed',
    targetChanged: 'notAllowed',
    notFound: 'notFound',
    staleVersion: 'staleVersion',
    notAllowed: 'notAllowed',
    lineChanged: 'staleVersion',
    unproven: 'notAllowed',
    wrongScope: 'notFound',
  });

/** Lane refusals: Ready, End and Reset. */
export const LANE_REFUSAL_REASONS: Readonly<Record<LaneRefusal, CommandRejectReason>> =
  Object.freeze({
    staleGeneration: 'staleGeneration',
    requestOpen: 'requestOpen',
    basketClosed: 'basketClosed',
  });

/** Pairing refusals: Issue code, accept and reject. */
export const PAIRING_REFUSAL_REASONS: Readonly<Record<PairingServiceRefusal, CommandRejectReason>> =
  Object.freeze({
    unknownLane: 'notFound',
    staleGeneration: 'staleGeneration',
    basketClosed: 'basketClosed',
    requestSettling: 'requestSettling',
    codeOpen: 'alreadyApplied',
    callLinked: 'callLinked',
    codeNotAccepted: 'notAllowed',
    attemptsExhausted: 'notAllowed',
    callBusy: 'notAllowed',
    notReserved: 'notAllowed',
    notConfirmed: 'notAllowed',
    staleOffer: 'staleVersion',
    rateLimited: 'notAllowed',
  });

const KNOWN_REJECTIONS: ReadonlySet<string> = new Set(COMMAND_REJECTIONS);

/** True for one of the domain's command rejections, and for nothing else. */
export function isCommandRejection(value: unknown): value is CommandRejection {
  return typeof value === 'string' && KNOWN_REJECTIONS.has(value);
}

/** The answer to a register write, from its one ledger record. */
export function writeResult(record: LedgerRecord): CommandResult {
  switch (record.outcome) {
    case 'applied':
      return APPLIED;
    case 'rejected':
      return rejected(COMMAND_REJECTION_REASONS[record.rejection]);
    case 'unknown':
      return UNKNOWN;
  }
}
