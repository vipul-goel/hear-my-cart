import type { RequestId } from '@hear-my-cart/contracts';
import type { Catalog } from '@hear-my-cart/domain/catalog';
import { describe, expect, it } from 'vitest';

import type { BasketNotice, CallMessage } from '../services/facade.js';
import { createVoiceWiring } from './compose.js';
import {
  CALL_A,
  CALL_B,
  COFFEE,
  FILTER_COFFEE,
  LANE_A,
  LANE_B,
  TEA,
  callSidOf,
  countingBus,
  createTestCallStore,
  createWiringWorld,
  twoLinkedLanes,
} from './test-support.js';

/*
 * The facades the composition root gives one connected call, over the register's own services:
 * each call pairs, reads and sends through its own facades only, and reaches only the basket
 * generation pairing links it to.
 */

describe('[F01] the session facade of a call over pairing', () => {
  it('[F01] a call pairs through its own facades: the code, the store and lane readback, the shopper’s 1, and the cashier’s accept', async () => {
    const world = createWiringWorld();
    const at = world.openLane(LANE_A);
    const call = world.connect(CALL_A, 'a');
    const { session } = call.facades;
    expect(session.standing()).toEqual({ state: 'unpaired', failedAttempts: 0 });

    expect(await world.act(LANE_A, { type: 'IssueCode', generation: at.generation })).toEqual({
      outcome: 'applied',
    });
    const code = world.services.pairing.laneView(LANE_A)?.state.code;
    if (code === null || code === undefined) throw new Error('expected an issued code');
    const readback = { store: world.services.catalog.store.name, lane: LANE_A };
    expect(session.enterCode(code)).toEqual({ ok: true, value: readback });
    expect(session.standing()).toEqual({ state: 'reserved', readback });
    expect(session.confirmLane()).toEqual({ ok: true, value: null });
    expect(session.standing()).toEqual({ state: 'confirmed', readback });
    // Nothing reaches the call before the cashier accepts.
    expect(world.callMessages(CALL_A, 'heard')).toEqual([]);
    expect(call.facades.query.view()).toEqual({ available: false, reason: 'notLinked' });

    const offer = world.services.pairing.laneView(LANE_A)?.offer;
    if (offer === null || offer === undefined) throw new Error('expected an offer');
    await world.act(LANE_A, {
      type: 'AcceptPair',
      generation: at.generation,
      offerId: offer.offerId,
    });

    expect(session.standing()).toEqual({ state: 'linked', lane: LANE_A });
    const link = { lane: LANE_A, ...at };
    expect(world.callMessages(CALL_A, 'heard')).toEqual(world.callMessages(CALL_A, 'bus'));
    expect(world.callMessages(CALL_A, 'heard')).toContainEqual({ kind: 'link', link });
    expect(world.callMessages(CALL_A, 'heard')).toContainEqual({
      kind: 'announcement',
      announcement: { kind: 'pairingLinked' },
    });
    expect(call.facades.query.view()).toMatchObject({ available: true, state: 'SCANNING' });
    expect(world.problems()).toEqual([]);
  });

  it('[F01] a wrong code is refused and counted, and the shopper’s 2 at the readback voids the code and links nothing', async () => {
    const world = createWiringWorld();
    const at = world.openLane(LANE_A);
    const { session } = world.connect(CALL_A, 'a').facades;
    await world.act(LANE_A, { type: 'IssueCode', generation: at.generation });
    const code = world.services.pairing.laneView(LANE_A)?.state.code;
    if (code === null || code === undefined) throw new Error('expected an issued code');
    const wrong = code === '000000' ? '111111' : '000000';

    expect(session.enterCode(wrong)).toEqual({ ok: false, error: 'codeNotAccepted' });
    expect(session.standing()).toEqual({ state: 'unpaired', failedAttempts: 1 });
    expect(session.enterCode(code).ok).toBe(true);
    expect(session.rejectLane()).toEqual({ ok: true, value: null });
    expect(session.standing()).toMatchObject({ state: 'unpaired' });
    expect(world.services.pairing.linkOf(CALL_A)).toBeNull();
    expect(world.services.pairing.laneView(LANE_A)?.state.code).toBeNull();
    expect(world.problems()).toEqual([]);
  });

  it('[F01] a staffed call gets no solo demo: starting one is refused, and so is every solo signal', () => {
    const world = createWiringWorld();
    const { session } = world.connect(CALL_A, 'a').facades;
    expect(session.startSolo()).toEqual({ ok: false, error: 'callBusy' });
    expect(session.soloSignal('advance')).toEqual({ ok: false, error: 'notSolo' });
    expect(session.soloSignal('reviewTotal')).toEqual({ ok: false, error: 'notSolo' });
    expect(session.standing()).toEqual({ state: 'unpaired', failedAttempts: 0 });
  });

  it('[F01] a link goes first to the call’s view and then to its dialog, which finds the basket already there', async () => {
    const world = createWiringWorld();
    world.openLane(LANE_A);
    const call = world.connect(CALL_A, 'a');
    const seen: unknown[] = [];
    call.facades.session.onMessage((message) => {
      if (message.kind === 'link') seen.push(call.facades.query.view().available);
    });
    await world.pair(LANE_A, call);
    expect(seen).toEqual([true]);
  });
});

describe('[T01] two calls on two lanes, each through its own facades', () => {
  it('[T01] each call reads only its own lane’s basket and drafts only on its own lines', async () => {
    const world = createWiringWorld();
    const { callA, callB } = await twoLinkedLanes(world);
    expect(await world.actNow(LANE_B, { type: 'Scan', sku: FILTER_COFFEE })).toEqual({
      outcome: 'applied',
    });
    const skus = (view: ReturnType<typeof callA.facades.query.view>) =>
      view.available ? view.lines.map((line) => line.item.sku) : [];

    expect(skus(callB.facades.query.view())).toContain(FILTER_COFFEE);
    expect(skus(callA.facades.query.view())).not.toContain(FILTER_COFFEE);
    const onlyOnB = world.line(LANE_B, FILTER_COFFEE);
    expect(callA.facades.draft.create(onlyOnB.lineId, { kind: 'remove' })).toEqual({
      ok: false,
      error: 'notOnBill',
    });
    expect(callA.facades.draft.current()).toBeNull();
    expect(world.problems()).toEqual([]);
  });

  it('[T01] what one call sends and hears never reaches the other call or lane', async () => {
    const world = createWiringWorld();
    const { callA, callB } = await twoLinkedLanes(world);
    const noticesOfA: BasketNotice[] = [];
    callA.facades.query.onNotice((notice) => noticesOfA.push(notice));
    const from = world.timeline.length;

    const sent = world.send(callB, LANE_B, COFFEE, { kind: 'setQuantity', quantity: 1 });
    await world.onCard(LANE_B, 'CardRendered', sent);
    await world.actNow(LANE_B, { type: 'Scan', sku: TEA });

    expect(world.callMessages(CALL_B, 'heard', from).length).toBeGreaterThan(0);
    expect(world.callMessages(CALL_A, 'bus', from)).toEqual([]);
    expect(world.callMessages(CALL_A, 'heard', from)).toEqual([]);
    expect(noticesOfA).toEqual([]);
    expect(world.laneMessages(LANE_A, from)).toEqual([]);
    expect(callA.facades.request.open()).toBeNull();
    expect(callA.facades.request.latest()).toBeNull();
    expect(callB.facades.request.latest()?.requestId).toBe(sent.requestId);
  });
});

describe('[T06] a request is sent and withdrawn only with the call’s own fresh consent', () => {
  it('[T06] a consent of another call, for another kind of subject, not yet consumed, or used before sends nothing', async () => {
    const world = createWiringWorld();
    const { callA, atA } = await twoLinkedLanes(world);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const { draftId, lineVersion } = made.draft;
    const subject = { kind: 'draft', draftId } as const;
    const { request } = callA.facades;

    const refused = [
      world.consent(CALL_B, subject, lineVersion),
      { ...world.consent(CALL_A, subject, lineVersion), state: 'armed' as const },
      world.consent(CALL_A, { kind: 'withdrawal', requestId: 'reqa' as RequestId }, lineVersion),
    ];
    for (const consent of refused) {
      expect(request.submit(consent)).toEqual({ ok: false, error: 'notConsented' });
    }
    expect(world.services.requests.openRequest(atA)).toBeNull();
    expect(world.laneMessages(LANE_A).some((message) => message.kind === 'card')).toBe(false);

    const fresh = world.consent(CALL_A, subject, lineVersion);
    const sent = request.submit(fresh);
    if (!sent.ok) throw new Error(`expected a request, not ${sent.error}`);
    expect(sent.value.status).toBe('QUEUED');
    expect(request.submit(fresh)).toEqual({ ok: false, error: 'notConsented' });
    expect(world.cardsOf(LANE_A, sent.value.requestId)).toHaveLength(1);
    expect(world.problems()).toEqual([]);
  });

  it('[T06] a consent bound to another version of the target line sends nothing, and is used up', async () => {
    const world = createWiringWorld();
    const { callA, atA } = await twoLinkedLanes(world);
    const made = world.draft(callA, LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const subject = { kind: 'draft', draftId: made.draft.draftId } as const;
    const stale = world.consent(CALL_A, subject, made.draft.lineVersion + 1);

    expect(callA.facades.request.submit(stale)).toEqual({ ok: false, error: 'targetChanged' });
    expect(world.services.requests.openRequest(atA)).toBeNull();
    expect(
      callA.facades.request.submit({ ...stale, targetVersion: made.draft.lineVersion }),
    ).toEqual({ ok: false, error: 'notConsented' });
  });

  it('[T06] a call with no link of its lane’s current generation is refused notLinked', async () => {
    const world = createWiringWorld();
    world.openLane(LANE_A);
    const call = world.connect(CALL_A, 'a');
    const submit = call.facades.request.submit(
      world.consent(CALL_A, { kind: 'draft', draftId: 'drafta' as never }, 1),
    );
    expect(submit).toEqual({ ok: false, error: 'notLinked' });
    const withdraw = await call.facades.request.withdraw(
      world.consent(CALL_A, { kind: 'withdrawal', requestId: 'reqa' as RequestId }, 1),
    );
    expect(withdraw).toEqual({ ok: false, error: 'notLinked' });
    expect(call.facades.request.open()).toBeNull();
    expect(call.facades.request.latest()).toBeNull();
  });
});

describe('[F06] the request facade of a call', () => {
  it('[F06] the latest request is the one the call sent, as it stands now, and the open request is its basket’s', async () => {
    const world = createWiringWorld();
    const { callA } = await twoLinkedLanes(world);
    const sent = world.send(callA, LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    expect(callA.facades.request.latest()).toMatchObject({
      requestId: sent.requestId,
      status: 'QUEUED',
    });

    await world.onCard(LANE_A, 'CardRendered', sent);
    expect(callA.facades.request.latest()).toMatchObject({
      requestId: sent.requestId,
      status: 'DELIVERED',
    });
    expect(callA.facades.request.open()).toEqual(callA.facades.request.latest());
  });

  it('[F06] a withdrawal with the call’s consent withdraws its own request; another call cannot withdraw it', async () => {
    const world = createWiringWorld();
    const { callA, callB, atA } = await twoLinkedLanes(world);
    const sent = world.send(callA, LANE_A, COFFEE, { kind: 'setQuantity', quantity: 1 });
    const subject = { kind: 'withdrawal', requestId: sent.requestId } as const;

    expect(
      await callB.facades.request.withdraw(world.consent(CALL_B, subject, sent.version)),
    ).toEqual({ ok: false, error: 'notFound' });
    expect(world.status(atA, sent.requestId)).toBe('QUEUED');
    expect(
      await callA.facades.request.withdraw(world.consent(CALL_B, subject, sent.version)),
    ).toEqual({ ok: false, error: 'notConsented' });

    const withdrawn = await callA.facades.request.withdraw(
      world.consent(CALL_A, subject, sent.version),
    );
    expect(withdrawn).toMatchObject({ ok: true, value: { status: 'WITHDRAWN' } });
    expect(world.status(atA, sent.requestId)).toBe('WITHDRAWN');
    expect(world.problems()).toEqual([]);
  });
});

describe('[F05] deliveries to a call', () => {
  it('[F05] a listener that throws is logged, and the other listeners of the call still hear the message', async () => {
    const world = createWiringWorld();
    world.openLane(LANE_A);
    const call = world.connect(CALL_A, 'a');
    const after: CallMessage[] = [];
    call.facades.session.onMessage(() => {
      throw new Error('a failing listener');
    });
    call.facades.session.onMessage((message) => after.push(message));
    await world.pair(LANE_A, call);

    expect(after.length).toBeGreaterThan(0);
    expect(after).toEqual(world.callMessages(CALL_A, 'heard'));
    expect(world.problems().map((record) => record['msg'])).toEqual(
      after.map(() => 'A listener of a call failed; the other listeners still ran.'),
    );
  });

  it('[F05] a listener that unsubscribes stops hearing the call, and the others still hear it', async () => {
    const world = createWiringWorld();
    world.openLane(LANE_A);
    const call = world.connect(CALL_A, 'a');
    const first: CallMessage[] = [];
    const stop = call.facades.session.onMessage((message) => first.push(message));
    stop();
    stop();
    await world.pair(LANE_A, call);
    expect(first).toEqual([]);
    expect(world.callMessages(CALL_A, 'heard').length).toBeGreaterThan(0);
  });
});

describe('[T14] a call whose facades cannot be built', () => {
  it('[T14] keeps nothing subscribed to the bus and gets no teardown, and the next call still gets its own facades', async () => {
    const world = createWiringWorld();
    const watched = countingBus(world.services.bus);
    const real = world.services.catalog;
    // The query facade reads the catalog's items as it is built, after the call's subscription to
    // the bus is made.
    let readable = false;
    const catalog: Catalog = Object.freeze({
      store: real.store,
      currency: real.currency,
      completeness: real.completeness,
      get items(): Catalog['items'] {
        if (!readable) throw new Error('the catalog cannot be read');
        return real.items;
      },
      offers: real.offers,
      sampleLines: real.sampleLines,
      item: (...args: Parameters<Catalog['item']>) => real.item(...args),
      offerFor: (...args: Parameters<Catalog['offerFor']>) => real.offerFor(...args),
    });
    const store = createTestCallStore();
    const wiring = createVoiceWiring({
      services: () => Object.freeze({ ...world.services, bus: watched.bus, catalog }),
      scheduler: world.scheduler,
      logger: world.deps.logger,
    });
    wiring.attach(store);
    const broken = Object.freeze({ handle: CALL_A, callSid: callSidOf('a') });
    store.connected(broken);

    expect(() => wiring.facadesFor(broken)).toThrow('the catalog cannot be read');
    expect(watched.standing()).toBe(0);
    expect(store.end(broken.callSid, 'socket')).toBe('ended');
    await world.settle();
    expect(world.teardowns()).toEqual([]);

    readable = true;
    const next = Object.freeze({ handle: CALL_B, callSid: callSidOf('b') });
    store.connected(next);
    expect(wiring.facadesFor(next)).toBeDefined();
    expect(watched.standing()).toBeGreaterThan(0);
    expect(store.end(next.callSid, 'socket')).toBe('ended');
    expect(watched.standing()).toBe(0);
    expect(world.teardowns()).toEqual([{ call: CALL_B, source: 'socket', outcome: 'ended' }]);
  });
});
