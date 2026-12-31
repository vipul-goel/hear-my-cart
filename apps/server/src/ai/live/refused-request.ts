import { BadRequestError } from '@anthropic-ai/sdk';

/*
 * On a call every error of the provider is one thing, `unavailable`: the caller hears the same words
 * whatever went wrong. A program that measures the provider needs one of them apart. A request that
 * was refused as malformed fails for every sentence in the same way, and says nothing about how well
 * the model reads: the reply format is the part of the request that can be at fault, since the rest
 * is plain text and fixed settings.
 *
 * What is told of it is the status and the provider's own word for the class of error. The message is
 * left behind: it can quote the request.
 */

export interface RefusedRequest {
  readonly status: number;
  /** The provider's word for the class of error, or null when it gave none that reads as one. */
  readonly type: string | null;
}

/** What a class of error looks like. Anything else in its place is not passed on. */
const ERROR_TYPE = /^[a-z][a-z_]{0,63}$/;

/** What to tell of an error by which the provider refused a request as malformed, else null. */
export function refusedRequest(error: unknown): RefusedRequest | null {
  if (!(error instanceof BadRequestError)) return null;
  const type: unknown = error.type;
  return Object.freeze({
    status: error.status,
    type: typeof type === 'string' && ERROR_TYPE.test(type) ? type : null,
  });
}
