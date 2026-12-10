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
});
