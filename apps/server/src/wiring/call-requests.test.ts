import { LineIdSchema, type DraftId, type Request, type RequestId } from '@hear-my-cart/contracts';
import { err, ok } from '@hear-my-cart/domain/kernel';
import { describe, expect, it } from 'vitest';

import type { DraftFacts, RequestFacade } from '../services/facade.js';
import type { RequestService } from '../services/ports.js';
import { wireCall } from './call.js';
import {
  CALL_A,
  COFFEE,
  LANE_A,
  TEA,
  callSidOf,
  createWiringWorld,
  recordingDiscards,
  type ConnectedCall,
} from './test-support.js';

/*
 * What the wiring of one call adds to the request facade: which draft it still discards when the
 * call ends, and that a muted call sends and withdraws nothing. The wiring is built directly over
 * the register's own services, so that a test can mute the call, or close it, and nothing else. One
 * test is about the drafts of a connected call: a refused one takes nothing from the earlier one.
 */

type SubmitAnswer = ReturnType<RequestService['submit']>;

/** A call linked to lane A, which holds the sample, and what its wiring hands the request service. */
async function linkedCall() {
  const world = createWiringWorld();
  const at = world.openLane(LANE_A);
  const handed: unknown[][] = [];
  let answer: SubmitAnswer | null = null;
  const real = world.services.requests;
  const { requests, discards } = recordingDiscards({
    ...real,
    submit(...args) {
      handed.push(['submit', ...args]);
      return answer ?? real.submit(...args);
    },
    withdraw(...args) {
      handed.push(['withdraw', ...args]);
      return real.withdraw(...args);
    },
  });
  const wiring = wireCall({
    call: CALL_A,
    callerKey: null,
    services: { ...world.services, requests },
    scheduler: world.scheduler,
    logger: world.deps.logger,
    within: (work) => work(),
  });
  const call: ConnectedCall = {
    handle: CALL_A,
    callSid: callSidOf('a'),
    facades: wiring.facades,
  };
  await world.pair(LANE_A, call);
  await world.loadSample(LANE_A);
  const { request } = wiring.facades;

  return {
    world,
    at,
    wiring,
    request,
    handed,
    draft: (sku = COFFEE) => world.draft(call, LANE_A, sku, { kind: 'remove' }),
    /** A submit of a draft with a right consent of the call. */
    submit: ({ draft: { draftId }, targetVersion }: DraftFacts) =>
      request.submit(world.consent(CALL_A, { kind: 'draft', draftId }, targetVersion)),
    /** A withdrawal of a request with a right consent of the call. */
    withdraw: ({ requestId, version }: Request) =>
      request.withdraw(world.consent(CALL_A, { kind: 'withdrawal', requestId }, version)),
    /** The request service answers every later submit with this, and does nothing. */
    answerSubmits(fixed: SubmitAnswer): void {
      answer = fixed;
    },
    /** The call ends: its wiring closes, and the scheduler's next turn comes. */
    async end() {
      expect(discards).toEqual([]);
      wiring.close();
      await world.settle();
      expect(world.problems()).toEqual([]);
      return discards;
    },
  };
}

function sentRequest(result: ReturnType<RequestFacade['submit']>): Request {
  if (!result.ok) throw new Error('expected a request');
  return result.value;
}

describe('[F05] the draft a call leaves behind when it ends', () => {
  type LinkedCall = Awaited<ReturnType<typeof linkedCall>>;
  const discardOf = (call: LinkedCall, draftId: DraftId) => ({
    scope: call.at,
    draftId,
    reason: 'cancelled',
    answer: ok(null),
  });

  it('[F05] a call that sent its draft hands the request service no discard', async () => {
    const call = await linkedCall();
    sentRequest(call.submit(call.draft()));
    expect(await call.end()).toEqual([]);
  });

  it('[F05] a call whose submit was refused hands it one discard, of that draft', async () => {
    const call = await linkedCall();
    const made = call.draft();
    call.answerSubmits(err('notAllowed'));
    expect(call.submit(made)).toEqual(err('notAllowed'));
    expect(call.handed).toEqual([['submit', call.at, made.draft.draftId]]);
    expect(await call.end()).toEqual([discardOf(call, made.draft.draftId)]);
  });

  it('[F05] a call that sent a draft and then made a second one hands it one discard, of the second', async () => {
    const call = await linkedCall();
    const sent = sentRequest(call.submit(call.draft()));
    expect(await call.withdraw(sent)).toMatchObject({ ok: true });
    const second = call.draft(TEA);
    expect(await call.end()).toEqual([discardOf(call, second.draft.draftId)]);
  });

  it('[F05] a send of an earlier draft does not let go of the one the call holds', async () => {
    const call = await linkedCall();
    const first = call.draft();
    const second = call.draft(TEA);
    // The real book holds one draft and would refuse the first: only the wiring is asked here.
    call.answerSubmits(ok({ requestId: 'request-1' as RequestId } as Request));
    expect(call.submit(first)).toMatchObject({ ok: true });
    expect(await call.end()).toEqual([discardOf(call, second.draft.draftId)]);
  });
});

describe('[F05] the drafts of a linked call', () => {
  it('[F05] a change refused for its quantity, for changing nothing or for a line not on the bill leaves the earlier draft current, and it can still be sent', async () => {
    const world = createWiringWorld();
    world.openLane(LANE_A);
    const call = world.connect(CALL_A, 'a');
    await world.pair(LANE_A, call);
    await world.loadSample(LANE_A);
    const { draft, request } = call.facades;
    const coffee = world.line(LANE_A, COFFEE).lineId;
    const earlier = world.draft(call, LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });

    const refusals = [
      [coffee, { kind: 'setQuantity', quantity: 2 }, 'noChange'],
      [coffee, { kind: 'setQuantity', quantity: 100 }, 'quantityOutOfRange'],
      [LineIdSchema.parse('nosuchline'), { kind: 'remove' }, 'notOnBill'],
    ] as const;
    for (const [lineId, proposal, error] of refusals) {
      expect(draft.create(lineId, proposal)).toEqual(err(error));
      expect(draft.current()).toBe(earlier);
    }

    const { draftId, lineVersion } = earlier.draft;
    const sent = request.submit(world.consent(CALL_A, { kind: 'draft', draftId }, lineVersion));
    expect(sent).toMatchObject({ ok: true, value: { kind: 'setQuantity', proposedQuantity: 1 } });
  });
});

describe('[T06] a call that is muted while it is still linked', () => {
  it.each([false, true])(
    '[T06] a submit with a right consent, muted: %s, goes through only for a call that is not muted',
    async (muted) => {
      const call = await linkedCall();
      const made = call.draft();
      if (muted) call.wiring.mute();
      expect(call.wiring.link()).toEqual({ lane: LANE_A, ...call.at });

      const submitted = call.submit(made);

      const openNow = call.world.services.requests.openRequest(call.at);
      if (muted) {
        expect(submitted).toEqual(err('notLinked'));
        expect(call.handed).toEqual([]);
        expect(openNow).toBeNull();
      } else {
        expect(submitted).toMatchObject({ ok: true, value: { status: 'QUEUED' } });
        expect(call.handed).toEqual([['submit', call.at, made.draft.draftId]]);
        expect(openNow).not.toBeNull();
      }
      expect(call.world.problems()).toEqual([]);
    },
  );

  it.each([false, true])(
    '[T06] a withdrawal of the call’s open request with a right consent, muted: %s, goes through only for a call that is not muted, and so does reading it as open',
    async (muted) => {
      const call = await linkedCall();
      const sent = sentRequest(call.submit(call.draft()));
      call.handed.length = 0;
      expect(call.request.open()).toEqual(sent);
      if (muted) call.wiring.mute();
      expect(call.wiring.link()).toEqual({ lane: LANE_A, ...call.at });
      expect(call.request.open()).toEqual(muted ? null : sent);

      const withdrawn = await call.withdraw(sent);

      const { requestId, version } = sent;
      if (muted) {
        expect(withdrawn).toEqual(err('notLinked'));
        expect(call.handed).toEqual([]);
        expect(call.world.status(call.at, requestId)).toBe('QUEUED');
      } else {
        expect(withdrawn).toMatchObject({ ok: true, value: { status: 'WITHDRAWN' } });
        expect(call.handed).toEqual([['withdraw', call.at, requestId, version]]);
      }
      expect(call.world.problems()).toEqual([]);
    },
  );
});
