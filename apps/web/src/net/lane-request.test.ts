import { describe, expect, it } from 'vitest';

import type { LaneError } from '../state/view.js';
import { requestLane, type LaneResponse } from './lane-request.js';
import { PAGE_ORIGIN, laneResponse, unreadableResponse } from './test-support.js';

const origin = (): string => PAGE_ORIGIN;

describe('[F09] lane requests', () => {
  it('[F09] posts an empty JSON object to the lane route on the page origin, same-origin only', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const outcome = await requestLane((url, init) => {
      calls.push({ url, init });
      return Promise.resolve(laneResponse(201, { lane: 'Lane 7Q' }));
    }, origin);
    expect(outcome).toEqual({ ok: true, lane: 'Lane 7Q' });
    expect(calls).toEqual([
      {
        url: 'https://register.example.com/api/demo/lanes',
        init: {
          method: 'POST',
          mode: 'same-origin',
          credentials: 'same-origin',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        },
      },
    ]);
  });

  it('[F09] gives the reason for each failure', async () => {
    const cases: [string, () => Promise<LaneResponse>, LaneError][] = [
      ['429', () => Promise.resolve(laneResponse(429, {})), 'rateLimited'],
      ['403', () => Promise.resolve(laneResponse(403, {})), 'refused'],
      ['400', () => Promise.resolve(laneResponse(400, {})), 'refused'],
      ['404', () => Promise.resolve(laneResponse(404, {})), 'refused'],
      ['500', () => Promise.resolve(laneResponse(500, {})), 'unavailable'],
      ['503', () => Promise.resolve(laneResponse(503, {})), 'unavailable'],
      ['200', () => Promise.resolve(laneResponse(200, { lane: 'Lane 7Q' })), 'unavailable'],
      ['network failure', () => Promise.reject(new TypeError('Failed to fetch')), 'unavailable'],
      ['201 without JSON', () => Promise.resolve(unreadableResponse(201)), 'unavailable'],
      ['201 without a lane', () => Promise.resolve(laneResponse(201, {})), 'unavailable'],
      [
        '201 with a lane that is not a label',
        () => Promise.resolve(laneResponse(201, { lane: '<b>7Q</b>' })),
        'unavailable',
      ],
      [
        '201 with an unknown field',
        () => Promise.resolve(laneResponse(201, { lane: 'Lane 7Q', extra: 1 })),
        'unavailable',
      ],
    ];
    for (const [name, answer, error] of cases) {
      expect(await requestLane(answer, origin), name).toEqual({ ok: false, error });
    }
  });

  it('[F09] a fetch that throws, or a page origin that cannot be read, means unavailable', async () => {
    const throwing = (): Promise<LaneResponse> => {
      throw new TypeError('fetch is not available');
    };
    expect(await requestLane(throwing, origin)).toEqual({ ok: false, error: 'unavailable' });
    const noOrigin = (): string => {
      throw new Error('no page');
    };
    let fetched = false;
    const fetchLane = (): Promise<LaneResponse> => {
      fetched = true;
      return Promise.resolve(laneResponse(201, { lane: 'Lane 7Q' }));
    };
    expect(await requestLane(fetchLane, noOrigin)).toEqual({ ok: false, error: 'unavailable' });
    expect(fetched).toBe(false);
  });
});
