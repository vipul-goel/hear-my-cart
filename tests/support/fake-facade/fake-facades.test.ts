import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import type { Clock } from '@hear-my-cart/domain/kernel';
import { DRAFT_EXPIRY_MS } from '@hear-my-cart/domain/requests';
import type { BasketNotice, CallMessage, Consent } from '@hear-my-cart/server/voice/dialog';
import { describe, expect, it } from 'vitest';

import { createFakeFacades, type FakeFacades } from './index.js';

/** A clock the test moves by hand. */
function manualClock(startMs = 1_000_000): Clock & { advance(ms: number): void } {
  let now = startMs;
  return {
    now: () => now,
    advance(ms) {
      now += ms;
    },
  };
}

function lineIdOf(facades: FakeFacades, sku: string) {
  const line = facades.register.line(sku);
  if (line === null) throw new Error(`no ${sku} on the bill`);
  return line.lineId;
}

/** An item of the store that the sample bill does not hold. */
const FILTER_COFFEE = { sku: 'COF-F', variant: STANDARD_VARIANT };

let consentCount = 0;
/** A consumed confirmation of the fake's call, as the consent gate would report it. */
function consentFor(
  facades: FakeFacades,
  subject: Consent['subject'],
  targetVersion: number,
): Consent {
  consentCount += 1;
  return {
    id: `consent-${String(consentCount)}`,
    call: facades.callHandle,
    subject,
    targetVersion,
    state: 'consumed',
  };
}

describe('[F10] the fake facades for dialog tests', () => {
  it('[F10] a linked call sees the sample basket; an unpaired call sees nothing', () => {
    const clock = manualClock();
    const linked = createFakeFacades({ clock });
    const view = linked.query.view();
    expect(view.available).toBe(true);
    if (!view.available) return;
    expect(view.mode).toBe('staffed');
    expect(view.totalPaise).toBe(114_000);
    expect(view.lines.map((line) => [line.item.sku, line.quantity])).toEqual([
      ['COF-I', 2],
      ['RIC', 1],
      ['BRD', 1],
      ['TEA', 1],
    ]);
    expect(view.catalog.map((item) => item.sku)).toContain('COF-F');

    const unpaired = createFakeFacades({ clock, start: 'unpaired' });
    expect(unpaired.query.view()).toEqual({ available: false, reason: 'notLinked' });
  });

  it('[F07] a line says whether the catalog has an offer for its item, as the real facade does: on the bill, with the offer on it, removed, and with a catalog that cannot be read', () => {
    const clock = manualClock();
    const facades = createFakeFacades({ clock });
    const offers = (from: FakeFacades) => {
      const view = from.query.view();
      if (!view.available) throw new Error('expected an available view');
      return [...view.lines, ...view.removed].map((line) => [line.item.sku, line.hasOffer]);
    };
    const onlyRice = [
      ['COF-I', false],
      ['RIC', true],
      ['BRD', false],
      ['TEA', false],
    ];
    expect(offers(facades)).toEqual(onlyRice);
    expect(facades.register.setDiscount('RIC', 4_000).hasOffer).toBe(true);
    expect(facades.register.setQuantity('RIC', 0).hasOffer).toBe(true);
    expect(facades.register.setQuantity('TEA', 0).hasOffer).toBe(false);
    expect(offers(facades)).toEqual([
      ['COF-I', false],
      ['BRD', false],
      ['RIC', true],
      ['TEA', false],
    ]);

    const unreadable = createFakeFacades({
      clock,
      catalog: {
        ...facades.catalog,
        offerFor: () => {
          throw new Error('the offers cannot be read');
        },
      },
    });
    expect(offers(unreadable)).toEqual(onlyRice.map(([sku]) => [sku, false]));
  });

  it('[F02] the view has the price and the offer of every item of the store, as the real facade does, and says that they are unknown when the catalog cannot be read', () => {
    const clock = manualClock();
    const facades = createFakeFacades({ clock });
    const store = (from: FakeFacades) => {
      const view = from.query.view();
      if (!view.available) throw new Error('expected an available view');
      return view.store?.map((each) => [each.item.sku, each.unitPricePaise, each.offerPaise]);
    };
    const whole = [
      ['COF-I', 24_000, null],
      ['RIC', 40_000, 4_000],
      ['BRD', 10_000, null],
      ['TEA', 16_000, null],
      ['COF-F', 26_000, null],
    ];
    expect(store(facades)).toEqual(whole);
    facades.register.setDiscount('RIC', 4_000);
    facades.register.setQuantity('BRD', 0);
    expect(store(facades)).toEqual(whole);

    const unreadable = createFakeFacades({
      clock,
      catalog: {
        ...facades.catalog,
        offerFor: () => {
          throw new Error('the offers cannot be read');
        },
      },
    });
    expect(unreadable.query.view()).toMatchObject({ available: true, store: null });
  });

  it('[F10] drafts are refused in order and a quantity of zero is a removal', () => {
    const clock = manualClock();
    const facades = createFakeFacades({ clock });
    const coffee = lineIdOf(facades, 'COF-I');
    expect(facades.draft.create(coffee, { kind: 'setQuantity', quantity: 2 })).toEqual({
      ok: false,
      error: 'noChange',
    });
    expect(facades.draft.create(coffee, { kind: 'setQuantity', quantity: 100 })).toEqual({
      ok: false,
      error: 'quantityOutOfRange',
    });
    const removal = facades.draft.create(coffee, { kind: 'setQuantity', quantity: 0 });
    expect(removal.ok && removal.value.draft.kind).toBe('remove');

    facades.register.setQuantity('BRD', 0);
    const bread = facades.query.view();
    expect(bread.available && bread.removed.map((line) => line.item.sku)).toEqual(['BRD']);
    const removedBread = bread.available ? bread.removed[0]?.lineId : undefined;
    expect(removedBread).toBeDefined();
    if (removedBread === undefined) return;
    expect(facades.draft.create(removedBread, { kind: 'remove' })).toEqual({
      ok: false,
      error: 'notOnBill',
    });

    facades.register.setAvailability('stale');
    expect(facades.draft.create(coffee, { kind: 'remove' })).toEqual({
      ok: false,
      error: 'unavailable',
    });
  });

  it('[F10] a consumed consent sends exactly one request and is used once', () => {
    const clock = manualClock();
    const facades = createFakeFacades({ clock });
    const messages: CallMessage[] = [];
    facades.session.onMessage((message) => messages.push(message));

    const made = facades.draft.create(lineIdOf(facades, 'COF-I'), {
      kind: 'setQuantity',
      quantity: 1,
    });
    if (!made.ok) throw new Error('the draft was refused');
    const { draftId, lineVersion } = made.value.draft;
    const consent = consentFor(facades, { kind: 'draft', draftId }, lineVersion);

    expect(facades.request.submit({ ...consent, state: 'armed' })).toEqual({
      ok: false,
      error: 'notConsented',
    });
    const sent = facades.request.submit(consent);
    expect(sent.ok && sent.value.status).toBe('QUEUED');
    expect(facades.request.submit(consent)).toEqual({ ok: false, error: 'notConsented' });
    expect(facades.requests.sent()).toHaveLength(1);
    expect(facades.draft.current()).toBeNull();
    expect(
      messages.map((message) => message.kind === 'announcement' && message.announcement.kind),
    ).toEqual(['requestStatus']);

    const second = facades.draft.create(lineIdOf(facades, 'TEA'), { kind: 'remove' });
    expect(second).toEqual({ ok: false, error: 'requestOpen' });
  });

  it('[F10] a draft expires after its life and a changed target sends nothing', () => {
    const clock = manualClock();
    const facades = createFakeFacades({ clock });
    const coffee = lineIdOf(facades, 'COF-I');

    const first = facades.draft.create(coffee, { kind: 'setQuantity', quantity: 1 });
    if (!first.ok) throw new Error('the draft was refused');
    clock.advance(DRAFT_EXPIRY_MS);
    expect(facades.draft.current()).toBeNull();
    const late = consentFor(
      facades,
      { kind: 'draft', draftId: first.value.draft.draftId },
      first.value.draft.lineVersion,
    );
    expect(facades.request.submit(late).ok).toBe(false);

    const second = facades.draft.create(coffee, { kind: 'setQuantity', quantity: 1 });
    if (!second.ok) throw new Error('the draft was refused');
    facades.register.scan('COF-I');
    expect(facades.draft.targetVersion(second.value.draft.draftId)).toBe(
      second.value.draft.lineVersion + 1,
    );
    const stale = consentFor(
      facades,
      { kind: 'draft', draftId: second.value.draft.draftId },
      second.value.draft.lineVersion,
    );
    expect(facades.request.submit(stale)).toEqual({ ok: false, error: 'targetChanged' });
    expect(facades.requests.sent()).toHaveLength(0);
  });

  it('[F05] an addition whose item came on the bill and went off again sends nothing: its number is no longer the one that was read back', () => {
    const facades = createFakeFacades({ clock: manualClock() });
    const made = facades.draft.createAddition(FILTER_COFFEE, 1);
    if (!made.ok) throw new Error('the draft was refused');
    const { draft, targetVersion } = made.value;
    expect(facades.draft.targetVersion(draft.draftId)).toBe(targetVersion);

    facades.register.scan('COF-F');
    expect(facades.draft.targetVersion(draft.draftId)).toBeNull();
    facades.register.setQuantity('COF-F', 0);
    expect(facades.draft.targetVersion(draft.draftId)).toBe(targetVersion + 1);
    const late = consentFor(facades, { kind: 'draft', draftId: draft.draftId }, targetVersion);
    expect(facades.request.submit(late)).toEqual({ ok: false, error: 'targetChanged' });
    expect(facades.requests.sent()).toHaveLength(0);

    // A new draft of the same item is bound to the number after the removed line.
    const again = facades.draft.createAddition(FILTER_COFFEE, 1);
    if (!again.ok) throw new Error('the draft was refused');
    expect(again.value.targetVersion).toBe(targetVersion + 1);
    const fresh = consentFor(
      facades,
      { kind: 'draft', draftId: again.value.draft.draftId },
      again.value.targetVersion,
    );
    expect(facades.request.submit(fresh).ok).toBe(true);
    expect(facades.requests.sent()).toHaveLength(1);
  });

  it('[F10] a withdrawal needs its own consent and only an unapproved request is withdrawn', async () => {
    const clock = manualClock();
    const facades = createFakeFacades({ clock });
    const made = facades.draft.create(lineIdOf(facades, 'COF-I'), {
      kind: 'setQuantity',
      quantity: 1,
    });
    if (!made.ok) throw new Error('the draft was refused');
    const sent = facades.request.submit(
      consentFor(
        facades,
        { kind: 'draft', draftId: made.value.draft.draftId },
        made.value.draft.lineVersion,
      ),
    );
    if (!sent.ok) throw new Error('the request was refused');
    const { requestId, version } = sent.value;

    const withdrawal = consentFor(facades, { kind: 'withdrawal', requestId }, version);
    const withdrawn = await facades.request.withdraw(withdrawal);
    expect(withdrawn.ok && withdrawn.value.status).toBe('WITHDRAWN');
    expect(facades.request.open()).toBeNull();
    expect(facades.request.latest()?.status).toBe('WITHDRAWN');
  });

  it('[F10] register changes reach listeners in order, and nothing is applied while the view is unavailable', () => {
    const clock = manualClock();
    const facades = createFakeFacades({ clock });
    const notices: BasketNotice[] = [];
    facades.query.onNotice((notice) => notices.push(notice));

    facades.register.scan('COF-I');
    facades.register.setAvailability('gap');
    facades.register.scan('TEA');
    facades.register.setAvailability(null);

    expect(notices.map((notice) => notice.kind)).toEqual([
      'applied',
      'availability',
      'availability',
    ]);
    const view = facades.query.view();
    expect(view.available && view.lines.find((line) => line.item.sku === 'TEA')?.quantity).toBe(2);
    expect(view.available && view.changes.map((change) => change.after.item.sku)).toEqual([
      'COF-I',
      'TEA',
    ]);
  });

  it('[F10] pairing reserves, waits for the cashier, then links and tells the call', () => {
    const clock = manualClock();
    const code = '0'.repeat(6);
    const facades = createFakeFacades({
      clock,
      start: 'unpaired',
      pairing: { code, lane: 'Lane B' },
    });
    const messages: CallMessage[] = [];
    facades.session.onMessage((message) => messages.push(message));

    expect(facades.session.enterCode('1'.repeat(6))).toEqual({
      ok: false,
      error: 'codeNotAccepted',
    });
    const reserved = facades.session.enterCode(code);
    expect(reserved.ok && reserved.value.lane).toBe('Lane B');
    expect(facades.session.confirmLane().ok).toBe(true);
    expect(facades.query.view().available).toBe(false);

    facades.pairing.accept();
    expect(facades.session.standing()).toEqual({ state: 'linked', lane: 'Lane B' });
    expect(facades.query.view().available).toBe(true);
    expect(messages.map((message) => message.kind)).toEqual(['link', 'announcement']);
  });

  it('[F10] a solo demo starts its own basket; 8 marks it ready and 9 needs a request', () => {
    const clock = manualClock();
    const facades = createFakeFacades({ clock, start: 'unpaired' });
    expect(facades.session.soloSignal('advance')).toEqual({ ok: false, error: 'notSolo' });
    expect(facades.session.startSolo().ok).toBe(true);
    expect(facades.session.startSolo()).toEqual({ ok: false, error: 'callBusy' });
    const view = facades.query.view();
    expect(view.available && view.mode).toBe('solo');

    expect(facades.session.soloSignal('advance')).toEqual({ ok: false, error: 'nothingWaiting' });
    expect(facades.session.soloSignal('reviewTotal').ok).toBe(true);
    const ready = facades.query.view();
    expect(ready.available && ready.state).toBe('READY');
  });

  it('[F10] 8 again on a ready checkout is refused as already ready, and changes and announces nothing; an open request is refused first, and a closed checkout before both', () => {
    const facades = createFakeFacades({ clock: manualClock(), start: 'solo' });
    const { session, query, draft, request } = facades;
    const heard: (CallMessage | BasketNotice)[] = [];
    session.onMessage((message) => heard.push(message));
    query.onNotice((notice) => heard.push(notice));
    expect(session.soloSignal('reviewTotal').ok).toBe(true);
    expect(heard).toContainEqual({ kind: 'announcement', announcement: { kind: 'basketReady' } });

    const refused = (error: string): void => {
      const view = query.view();
      const open = request.open();
      heard.length = 0;
      expect(session.soloSignal('reviewTotal')).toEqual({ ok: false, error });
      expect(heard, `told for ${error}`).toEqual([]);
      expect(query.view(), `the bill after ${error}`).toEqual(view);
      expect(request.open(), `the request after ${error}`).toEqual(open);
    };
    refused('alreadyReady');
    refused('alreadyReady');

    const made = draft.create(lineIdOf(facades, 'COF-I'), { kind: 'remove' });
    if (!made.ok) throw new Error('expected a draft');
    const { draftId, lineVersion } = made.value.draft;
    const sent = request.submit(consentFor(facades, { kind: 'draft', draftId }, lineVersion));
    expect(sent.ok, 'the request sent').toBe(true);
    const ready = query.view();
    expect(ready.available && ready.state).toBe('READY');
    refused('requestOpen');

    facades.register.setState('CLOSED');
    expect(request.open(), 'the request is still open').not.toBeNull();
    refused('basketClosed');
  });

  it('[F06] a solo demo has the lines the test gives it, and its simulated cashier then has nothing left to scan: refused each time, with nothing changed, told or recorded', () => {
    const facades = createFakeFacades({ clock: manualClock(), start: 'solo' });
    const heard: (CallMessage | BasketNotice)[] = [];
    facades.session.onMessage((message) => heard.push(message));
    facades.query.onNotice((notice) => heard.push(notice));
    const before = facades.query.view();
    expect(before.available && before.totalPaise).toBe(114_000);
    for (let time = 0; time < 2; time += 1) {
      expect(facades.session.soloSignal('scanNext')).toEqual({ ok: false, error: 'allScanned' });
    }
    expect(facades.query.view()).toEqual(before);
    expect(heard).toEqual([]);
    expect(facades.calls).toEqual([]);
  });

  it('[F06] a solo demo with items to scan: each signal scans the next one onto the bill; the review total waits for the last, an open request holds a scan back, and a closed checkout refuses it', () => {
    const toScan = ['COF-I', 'RIC', 'COF-I'] as const;
    const facades = createFakeFacades({ clock: manualClock(), start: 'solo', lines: [], toScan });
    const { session, query, draft, request } = facades;
    const bill = (): unknown => {
      const view = query.view();
      return view.available && view.lines.map((line) => [line.item.sku, line.quantity]);
    };
    expect(bill()).toEqual([]);
    expect(session.soloSignal('reviewTotal')).toEqual({ ok: false, error: 'stillScanning' });
    expect(session.soloSignal('scanNext').ok).toBe(true);
    expect(bill()).toEqual([['COF-I', 1]]);

    const made = draft.create(lineIdOf(facades, 'COF-I'), { kind: 'remove' });
    if (!made.ok) throw new Error('expected a draft');
    const { draftId, lineVersion } = made.value.draft;
    expect(request.submit(consentFor(facades, { kind: 'draft', draftId }, lineVersion)).ok).toBe(
      true,
    );
    for (const signal of ['scanNext', 'reviewTotal'] as const) {
      expect(session.soloSignal(signal), signal).toEqual({ ok: false, error: 'requestOpen' });
    }
    expect(bill()).toEqual([['COF-I', 1]]);
    const open = request.open();
    if (open === null) throw new Error('expected a request open');
    facades.requests.update(open.requestId, { status: 'WITHDRAWN' });

    expect(session.soloSignal('scanNext').ok).toBe(true);
    expect(session.soloSignal('scanNext').ok).toBe(true);
    expect(bill()).toEqual([
      ['COF-I', 2],
      ['RIC', 1],
    ]);
    expect(session.soloSignal('scanNext')).toEqual({ ok: false, error: 'allScanned' });
    expect(session.soloSignal('reviewTotal').ok).toBe(true);

    facades.register.setState('CLOSED');
    expect(session.soloSignal('scanNext')).toEqual({ ok: false, error: 'basketClosed' });
  });

  it('[F06] a staffed call and a call with no basket have no simulated cashier: every signal is refused', () => {
    for (const start of ['linked', 'unpaired'] as const) {
      const { session } = createFakeFacades({ clock: manualClock(), start, toScan: ['TEA'] });
      for (const signal of ['advance', 'reviewTotal', 'scanNext'] as const) {
        expect(session.soloSignal(signal), `${start}: ${signal}`).toEqual({
          ok: false,
          error: 'notSolo',
        });
      }
    }
  });
});

describe('[F01] the pairing steps of the fake session facade', () => {
  const CODE = '0'.repeat(6);
  const WRONG = '1'.repeat(6);
  const READBACK = { lane: 'Lane B' };
  const ONE_FAILED = { state: 'unpaired', failedAttempts: 1 };

  /** An unpaired call that can pair, and what it hears, each with where it stood as it heard it. */
  function pairingCall() {
    const facades = createFakeFacades({
      clock: manualClock(),
      start: 'unpaired',
      pairing: { code: CODE, lane: 'Lane B' },
    });
    const heard: string[] = [];
    facades.session.onMessage((message) => {
      const what =
        message.kind === 'announcement'
          ? message.announcement.kind
          : message.link === null
            ? 'link ended'
            : 'link live';
      heard.push(`${what}, ${facades.session.standing().state}`);
    });
    return { facades, session: facades.session, heard };
  }

  /** The same call after one refused code, with its lane reserved by the right one. */
  function reservedAfterOneFailure() {
    const call = pairingCall();
    expect(call.session.enterCode(WRONG)).toEqual({ ok: false, error: 'codeNotAccepted' });
    expect(call.session.enterCode(CODE).ok).toBe(true);
    expect(call.session.standing()).toMatchObject({ state: 'reserved', readback: READBACK });
    return call;
  }

  it('[F01] the third refused code is still codeNotAccepted; after it even the right code is attemptsExhausted and no attempt is added', () => {
    const { session, heard } = pairingCall();
    for (const failedAttempts of [1, 2, 3]) {
      expect(session.enterCode(WRONG)).toEqual({ ok: false, error: 'codeNotAccepted' });
      expect(session.standing()).toEqual({ state: 'unpaired', failedAttempts });
    }
    expect(session.enterCode(CODE)).toEqual({ ok: false, error: 'attemptsExhausted' });
    expect(session.standing()).toEqual({ state: 'unpaired', failedAttempts: 3 });
    expect(heard).toEqual([]);
  });

  it('[F01] a reject at the readback keeps the failed attempts, adds none and announces nothing', () => {
    const { session, heard } = reservedAfterOneFailure();
    expect(session.rejectLane()).toEqual({ ok: true, value: null });
    expect(session.standing()).toEqual(ONE_FAILED);
    expect(session.rejectLane()).toEqual({ ok: false, error: 'notReserved' });
    expect(heard).toEqual([]);
  });

  it('[F01] an accepted code is spent: entered again after a reject it is refused and uses an attempt', () => {
    const { session } = reservedAfterOneFailure();
    session.rejectLane();
    expect(session.enterCode(CODE)).toEqual({ ok: false, error: 'codeNotAccepted' });
    expect(session.standing()).toEqual({ state: 'unpaired', failedAttempts: 2 });
  });

  it('[F01] a code entered while the call holds a lane is callBusy and uses no attempt', () => {
    const { session } = reservedAfterOneFailure();
    expect(session.enterCode(WRONG)).toEqual({ ok: false, error: 'callBusy' });
    session.confirmLane();
    expect(session.enterCode(WRONG)).toEqual({ ok: false, error: 'callBusy' });
    session.rejectLane();
    expect(session.standing()).toEqual(ONE_FAILED);
  });

  it('[F01] a repeated confirmation is accepted and changes nothing', () => {
    const { session, heard } = reservedAfterOneFailure();
    expect(session.confirmLane()).toEqual({ ok: true, value: null });
    expect(session.confirmLane()).toEqual({ ok: true, value: null });
    expect(session.standing()).toMatchObject({ state: 'confirmed', readback: READBACK });
    expect(heard).toEqual([]);
  });

  it('[F01] a reject after the confirmation unpairs the call and tells it that pairing did not complete', () => {
    const { session, heard } = reservedAfterOneFailure();
    session.confirmLane();
    expect(session.rejectLane()).toEqual({ ok: true, value: null });
    expect(session.standing()).toEqual(ONE_FAILED);
    expect(heard).toEqual(['pairingNotCompleted, unpaired']);
  });

  it('[F01] a pairing that does not complete after the confirmation keeps the failed attempts and tells the call once', () => {
    const { facades, session, heard } = reservedAfterOneFailure();
    session.confirmLane();
    facades.pairing.notCompleted();
    expect(session.standing()).toEqual(ONE_FAILED);
    expect(() => {
      facades.pairing.notCompleted();
    }).toThrow('No pairing in progress.');
    expect(heard).toEqual(['pairingNotCompleted, unpaired']);
  });

  it('[F01] a pairing that ends while the lane is only reserved unpairs the call, keeps the failed attempts and announces nothing', () => {
    const { facades, session, heard } = reservedAfterOneFailure();
    facades.pairing.notCompleted();
    expect(session.standing()).toEqual(ONE_FAILED);
    expect(session.confirmLane()).toEqual({ ok: false, error: 'notReserved' });
    expect(heard).toEqual([]);
  });

  it.each(['laneCancelled', 'laneReset'] as const)(
    '[F01] at the end of a link by %s the call is told while linked, then the link ends, with the failed attempts kept',
    (reason) => {
      const { facades, session, heard } = reservedAfterOneFailure();
      session.confirmLane();
      facades.pairing.accept();
      facades.pairing.endLink(reason);
      expect(heard).toEqual([
        'link live, linked',
        'pairingLinked, linked',
        'laneEnded, linked',
        'link ended, unpaired',
      ]);
      expect(session.standing()).toEqual(ONE_FAILED);
    },
  );

  it('[F01] at the end of the lane’s session the link ends first, then the call is told, with the failed attempts kept', () => {
    const { facades, session, heard } = reservedAfterOneFailure();
    session.confirmLane();
    facades.pairing.accept();
    facades.pairing.endLink('sessionEnded');
    expect(heard.slice(2)).toEqual(['link ended, unpaired', 'laneEnded, unpaired']);
    expect(session.standing()).toEqual(ONE_FAILED);
  });
});
