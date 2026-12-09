import {
  CreateLaneRequestSchema,
  CreateLaneResponseSchema,
  type LaneLabel,
} from '@hear-my-cart/contracts';

import type { LaneError } from '../state/view.js';
import { laneRequestUrl } from './endpoints.js';

/** What the client reads of a `fetch` response. */
export interface LaneResponse {
  readonly status: number;
  json(): Promise<unknown>;
}

/** `fetch`, as the client uses it. */
export type LaneFetch = (url: string, init: RequestInit) => Promise<LaneResponse>;

/** A new lane, or why there is none. */
export type LaneOutcome =
  | { readonly ok: true; readonly lane: LaneLabel }
  | { readonly ok: false; readonly error: LaneError };

const CREATED = 201;
const TOO_MANY_REQUESTS = 429;

const failed = (error: LaneError): LaneOutcome => ({ ok: false, error });

/**
 * Asks the server for a new lane: a `POST` of an empty JSON object to the lane route on the page's
 * own origin, with same-origin credentials so that the reply can set the session cookie. A 201 with
 * a lane gives the lane; 429 means too many lanes from this address; 403 or another 4xx is a
 * refusal; anything else, a network failure or a body that does not parse means the server is
 * unavailable. Never rejects.
 */
export async function requestLane(
  fetchLane: LaneFetch,
  pageOrigin: () => string,
): Promise<LaneOutcome> {
  let response: LaneResponse;
  try {
    response = await fetchLane(laneRequestUrl(pageOrigin()), {
      method: 'POST',
      mode: 'same-origin',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CreateLaneRequestSchema.parse({})),
    });
  } catch {
    return failed('unavailable');
  }
  if (response.status === TOO_MANY_REQUESTS) return failed('rateLimited');
  if (response.status >= 400 && response.status < 500) return failed('refused');
  if (response.status !== CREATED) return failed('unavailable');
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return failed('unavailable');
  }
  const parsed = CreateLaneResponseSchema.safeParse(body);
  return parsed.success ? { ok: true, lane: parsed.data.lane } : failed('unavailable');
}
