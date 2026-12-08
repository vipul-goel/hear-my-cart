/**
 * The command ledger: one record per command ID, written once and never overwritten. The rules are
 * in `api.ts`.
 *
 * Choices this implementation makes where the contract leaves room:
 * - A record is stored as a frozen copy holding exactly the fields of its outcome, so neither the
 *   caller's object nor the returned record can change what was recorded.
 * - `record` accepts only the three outcomes: `applied` with a revision (a whole number, zero or
 *   more, in the safe integer range), `rejected` with a `CommandRejection`, or `unknown`. Anything
 *   else is a programming mistake: it is thrown and nothing is recorded.
 * - When a command ID already has a record, `record` returns it without looking at the new result.
 * - The ledger is held in memory, by whoever created it, for as long as it is kept.
 */
import { RevisionSchema, type CommandId } from '@hear-my-cart/contracts';
import { COMMAND_REJECTIONS, type CommandRejection } from '../commands/api.js';
import type { CommandLedger, CreateLedger, LedgerRecord } from './api.js';

const REJECTIONS: ReadonlySet<string> = new Set(COMMAND_REJECTIONS);

/** The record of a write whose outcome could not be confirmed. */
export const UNKNOWN_RECORD: LedgerRecord = Object.freeze({ outcome: 'unknown' });

function isCommandRejection(value: unknown): value is CommandRejection {
  return typeof value === 'string' && REJECTIONS.has(value);
}

/**
 * A frozen copy of a well-formed record, holding only the fields of its outcome, or null for
 * anything else. Reads each field once.
 */
export function readLedgerRecord(value: unknown): LedgerRecord | null {
  if (typeof value !== 'object' || value === null) return null;
  const fields = value as {
    readonly outcome?: unknown;
    readonly revision?: unknown;
    readonly rejection?: unknown;
  };
  switch (fields.outcome) {
    case 'applied': {
      const revision = RevisionSchema.safeParse(fields.revision);
      if (!revision.success) return null;
      const record: LedgerRecord = { outcome: 'applied', revision: revision.data };
      return Object.freeze(record);
    }
    case 'rejected': {
      const rejection = fields.rejection;
      if (!isCommandRejection(rejection)) return null;
      const record: LedgerRecord = { outcome: 'rejected', rejection };
      return Object.freeze(record);
    }
    case 'unknown':
      return UNKNOWN_RECORD;
    default:
      return null;
  }
}

export const createLedger: CreateLedger = () => {
  const records = new Map<CommandId, LedgerRecord>();
  const ledger: CommandLedger = {
    get: (commandId) => records.get(commandId) ?? null,
    record: (commandId, result) => {
      const existing = records.get(commandId);
      if (existing !== undefined) return existing;
      const record = readLedgerRecord(result);
      if (record === null) {
        throw new TypeError(
          'A ledger record is applied with a revision, rejected with a reason, or unknown.',
        );
      }
      records.set(commandId, record);
      return record;
    },
  };
  return Object.freeze(ledger);
};
