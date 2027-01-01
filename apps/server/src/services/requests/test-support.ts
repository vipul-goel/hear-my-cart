/*
 * Test helpers for drafts and requests. Nothing here is used by production code.
 */
import {
  isLineChange,
  type LineRequestKind,
  type OfKind,
  type RequestKind,
} from '@hear-my-cart/contracts';

/**
 * A draft, a request or a card that a test knows to be of one of the four kinds that change or
 * review a line, with that line's fields to read. A record of any other kind is the test's mistake,
 * and throws.
 */
export function lineChange<T extends { readonly kind: RequestKind }>(
  record: T,
): OfKind<T, LineRequestKind> {
  if (!isLineChange(record)) {
    throw new Error(`expected a change or a review of a line, not one of kind ${record.kind}`);
  }
  return record;
}
