/**
 * Reconciliation where the server does it, through the real requests reducer, serial queue,
 * executor and ledger, with the fault-injecting register over an in-memory register and the fake
 * scheduler: inside `onRecorded` after every write of the basket generation, the cashier's own and
 * the request's command, when the request turns UNCERTAIN, when the lane is reset and when the
 * register source turns live again. Every settlement goes to `settle`, and every effect of the
 * settle step is performed. Each flow ends by
 * checking that the register port received one write per command ID, and only the writes the flow
 * sent.
 */
import type { RequestObservedLine, RequestStatus } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';
import { COMMAND_REJECTIONS, classifyRejection } from '../commands/index.js';
import { BREAD, COFFEE, RICE, TEA, lineById } from '../commands/test-support.js';
import { flush } from '../executor/test-support.js';
import { APPROVED_NOTICE_MS, UNCERTAIN_AFTER_MS } from '../requests/index.js';
import { RICE_OFFER_PAISE, commandsOf, effectsOf, refusalOf } from '../requests/test-support.js';
import { reconcile, type Verdict } from './index.js';
import {
  COFFEE_TO_ONE,
  Checkout,
  REMOVE_BREAD,
  RICE_OFFER_REVIEW,
  TEA_PRICE_REVIEW,
} from './test-support.js';

const UNCONFIRMED: Verdict = { verdict: 'pending', reason: 'unconfirmed' };
const AWAITING: Verdict = { verdict: 'pending', reason: 'awaitingResult' };

function observed(
  revision: number,
  lineVersion: number,
  quantity: number,
  discountPaise = 0,
): RequestObservedLine {
  return { revision, lineVersion, quantity, discountPaise };
}

/** The statuses the shopper's call is told about, in order. */
function spokenStatuses(rig: Checkout): RequestStatus[] {
  return rig.driver
    .announcements()
    .flatMap(({ announcement }) =>
      announcement.kind === 'requestStatus' ? [announcement.request.status] : [],
    );
}

describe('a manual fix before approval', () => {
  it('[T09] coffee set to one by hand verifies the request (MANUAL) and invalidates the queued approval: no command for it reaches the register, and coffee stays at one, not zero', async () => {
    const rig = new Checkout();
    const { request } = rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    expect(coffee).toMatchObject({ quantity: 2, version: 1 });

    // The cashier sets coffee to one by hand; an approval of the card as it was waits behind it.
    const fix = rig.send(rig.s.setQuantity(coffee, 1));
    const approval = rig.queueApproval(request.version);
    expect(await fix).toEqual({ outcome: 'applied', revision: 2 });
    const refused = await approval;

    const manual = observed(2, 2, 1);
    expect(rig.calls).toEqual([
      {
        trigger: 'cashier SetQuantity recorded',
        status: 'QUEUED',
        verdict: { verdict: 'verified', origin: 'MANUAL', observed: manual },
        writesBefore: 1,
        writesAfter: 1,
      },
    ]);
    expect(rig.latest).toMatchObject({
      requestId: request.requestId,
      status: 'VERIFIED',
      origin: 'MANUAL',
      observed: manual,
      commandId: null,
    });
    expect(refusalOf(refused)).toBe('staleVersion');
    expect(commandsOf(effectsOf(refused))).toEqual([]);

    // An approval at the closed request's own version is refused too.
    const late = rig.driver.run({
      type: 'approve',
      requestId: request.requestId,
      expectedVersion: rig.latest.version,
      line: rig.line(coffee.lineId),
    });
    expect(refusalOf(late)).toBe('notAllowed');

    expect(rig.line(coffee.lineId)).toMatchObject({ quantity: 1, version: 2 });
    expect(rig.register.basket.totalPaise).toBe(90_000);
    expect(rig.faulty.received.filter((command) => command.requestId !== null)).toEqual([]);
    rig.expectOneWritePerCommand();
  });

  it('[T09] the cashier removing bread by hand verifies a remove-bread request (MANUAL); bread scanned again is a new line the closed request never touches', async () => {
    const rig = new Checkout();
    const first = rig.submit(REMOVE_BREAD);
    const bread = rig.active(BREAD);

    const removal = rig.send(rig.s.setQuantity(bread, 0));
    const approval = rig.queueApproval(first.request.version);
    expect(await removal).toEqual({ outcome: 'applied', revision: 2 });
    expect(refusalOf(await approval)).toBe('staleVersion');
    expect(rig.line(bread.lineId)).toMatchObject({ quantity: 0, version: 2 });
    const settled = observed(2, 2, 0);
    expect(rig.latest).toMatchObject({ status: 'VERIFIED', origin: 'MANUAL', observed: settled });

    // Bread is scanned again: a new line with a new ID, and no request is open to reconcile.
    const callsBefore = rig.calls.length;
    expect(await rig.send(rig.s.scan(BREAD))).toEqual({ outcome: 'applied', revision: 3 });
    const again = rig.active(BREAD);
    expect(again.lineId).not.toBe(bread.lineId);
    expect(again).toMatchObject({ quantity: 1, version: 1 });
    expect(rig.calls).toHaveLength(callsBefore);
    const closed = rig.driver.book.closed.at(-1);
    if (closed === undefined) throw new Error('the request did not close');
    expect(
      reconcile({
        entry: closed,
        snapshot: rig.register.basket,
        command: null,
        sourceHealth: rig.sourceHealth,
      }),
    ).toEqual({ verdict: 'pending', reason: 'notOpen' });

    // The new line needs its own request, bound to its own line ID and carried out by its own command.
    const second = rig.submit(REMOVE_BREAD);
    expect(second.request.lineId).toBe(again.lineId);
    const command = await rig.approve();
    expect(command).toMatchObject({
      type: 'SetQuantity',
      requestId: second.request.requestId,
      lineId: again.lineId,
      absoluteQuantity: 0,
    });
    expect(await rig.send(command)).toEqual({ outcome: 'applied', revision: 4 });
    expect(rig.driver.book.closed.map((entry) => entry.request)).toMatchObject([
      {
        requestId: first.request.requestId,
        status: 'VERIFIED',
        origin: 'MANUAL',
        observed: settled,
      },
      {
        requestId: second.request.requestId,
        status: 'VERIFIED',
        origin: 'COMMAND',
        observed: observed(4, 2, 0),
      },
    ]);
    expect(
      rig.faulty.received.filter((sent) => sent.requestId === first.request.requestId),
    ).toEqual([]);
    rig.expectOneWritePerCommand();
  });

  it('[T09] an unrelated tea scan changes the revision but not the request, which the approved command then carries out', async () => {
    const rig = new Checkout();
    rig.submit(COFFEE_TO_ONE);
    expect(await rig.send(rig.s.scan(TEA))).toEqual({ outcome: 'applied', revision: 2 });
    expect(rig.calls.map((call) => [call.status, call.verdict])).toEqual([
      ['QUEUED', { verdict: 'pending', reason: 'unchanged' }],
    ]);
    expect(rig.latest.status).toBe('QUEUED');

    const command = await rig.approve();
    expect(await rig.send(command)).toEqual({ outcome: 'applied', revision: 3 });
    expect(rig.latest).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observed(3, 2, 1),
    });
    rig.expectOneWritePerCommand();
  });
});

describe('a manual change while the request is APPROVED_PENDING', () => {
  const cases = [
    { quantity: 1, status: 'VERIFIED', origin: 'MANUAL' },
    { quantity: 3, status: 'STALE', origin: null },
  ] as const;
  for (const { quantity, status, origin } of cases) {
    it(`[T09] coffee set to ${String(quantity)} by hand before the approved command arrives: the command is rejected and changes nothing, and the request is ${status}`, async () => {
      const rig = new Checkout();
      rig.submit(COFFEE_TO_ONE);
      const coffee = rig.active(COFFEE);
      const command = await rig.approve();
      expect(rig.latest.status).toBe('APPROVED_PENDING');

      // The cashier's own edit reaches the register before the approved command does.
      const edit = rig.send(rig.s.setQuantity(coffee, quantity));
      const approved = rig.send(command);
      expect(await edit).toEqual({ outcome: 'applied', revision: 2 });
      const left = rig.register.basket;
      expect(await approved).toEqual({ outcome: 'rejected', rejection: 'lineChanged' });
      expect(rig.register.basket).toBe(left);

      const settledLine = observed(2, 2, quantity);
      const settlement: Verdict =
        status === 'VERIFIED'
          ? { verdict: 'verified', origin: 'MANUAL', observed: settledLine }
          : { verdict: 'stale', observed: settledLine };
      expect(rig.calls.map((call) => [call.trigger, call.status, call.verdict])).toEqual([
        ['cashier SetQuantity recorded', 'APPROVED_PENDING', AWAITING],
        ['request SetQuantity recorded', 'APPROVED_PENDING', settlement],
      ]);
      expect(rig.latest).toMatchObject({ status, origin, observed: settledLine });
      expect(rig.line(coffee.lineId)).toMatchObject({ quantity, version: 2 });
      rig.expectOneWritePerCommand();
    });
  }

  it('[T09] a coffee line removed and scanned again before the approved command arrives: the command touches neither line, and the tombstone makes the request STALE', async () => {
    const rig = new Checkout();
    rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    const command = await rig.approve();

    const removal = rig.send(rig.s.setQuantity(coffee, 0));
    const rescan = rig.send(rig.s.scan(COFFEE));
    const approved = rig.send(command);
    await removal;
    await rescan;
    const again = rig.active(COFFEE);
    expect(again.lineId).not.toBe(coffee.lineId);
    // The new line shows the quantity the shopper asked for; it is a different line.
    expect(again).toMatchObject({ quantity: 1, version: 1 });
    expect(await approved).toEqual({ outcome: 'rejected', rejection: 'lineChanged' });

    expect(rig.calls.map((call) => call.verdict)).toEqual([
      AWAITING,
      AWAITING,
      { verdict: 'stale', observed: observed(3, 2, 0) },
    ]);
    expect(rig.latest).toMatchObject({ status: 'STALE', observed: observed(3, 2, 0) });
    expect(rig.active(COFFEE)).toEqual(again);
    expect(rig.line(coffee.lineId)).toMatchObject({ quantity: 0, version: 2 });
    rig.expectOneWritePerCommand();
  });
});

describe('a delayed write', () => {
  it('[T08] settles nothing before the write commits, then is verified (COMMAND) on the basket the write left', async () => {
    const rig = new Checkout();
    const { request } = rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    const command = await rig.approve();
    const approvedAt = rig.now;

    const result = await rig.sendWith({ kind: 'delay', delayMs: 3_000 }, command);
    await rig.advance(2_999);
    expect(result.status).toBe('pending');
    expect(rig.reconcileOpen('test')).toEqual(AWAITING);
    expect(rig.latest.status).toBe('APPROVED_PENDING');
    expect(rig.line(coffee.lineId)).toEqual(coffee);
    expect(rig.driver.announcements()).toContainEqual({
      at: approvedAt + APPROVED_NOTICE_MS,
      announcement: { kind: 'approvedWaiting', requestId: request.requestId },
    });

    await rig.advance(1);
    expect(result).toMatchObject({
      status: 'fulfilled',
      value: { outcome: 'applied', revision: 2 },
    });
    const committed = observed(2, 2, 1);
    expect(rig.calls.at(-1)).toMatchObject({
      trigger: 'request SetQuantity recorded',
      status: 'APPROVED_PENDING',
      verdict: { verdict: 'verified', origin: 'COMMAND', observed: committed },
    });
    expect(rig.latest).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: committed,
      timestamps: { closedAt: approvedAt + 3_000 },
    });
    expect(rig.changes()).toEqual([
      'none > QUEUED',
      'QUEUED > APPROVED_PENDING',
      'APPROVED_PENDING > VERIFIED',
    ]);
    rig.expectOneWritePerCommand();
  });

  it('[T08] a write delayed past 10 seconds leaves the request UNCERTAIN until it commits, then verifies it (COMMAND) from UNCERTAIN', async () => {
    const rig = new Checkout();
    rig.submit(COFFEE_TO_ONE);
    const command = await rig.approve();
    const approvedAt = rig.now;

    const result = await rig.sendWith({ kind: 'delay', delayMs: 12_000 }, command);
    await rig.advance(UNCERTAIN_AFTER_MS);
    expect(rig.latest.status).toBe('UNCERTAIN');
    expect(rig.calls).toMatchObject([
      { trigger: 'uncertain', status: 'UNCERTAIN', verdict: AWAITING },
    ]);
    await rig.advance(1_999);
    expect(result.status).toBe('pending');
    expect(rig.latest.status).toBe('UNCERTAIN');

    await rig.advance(1);
    expect(result).toMatchObject({ status: 'fulfilled', value: { outcome: 'applied' } });
    expect(rig.latest).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observed(2, 2, 1),
      timestamps: { closedAt: approvedAt + 12_000 },
    });
    expect(rig.changes()).toEqual([
      'none > QUEUED',
      'QUEUED > APPROVED_PENDING',
      'APPROVED_PENDING > UNCERTAIN',
      'UNCERTAIN > VERIFIED',
    ]);
    expect(spokenStatuses(rig)).toEqual(['QUEUED', 'UNCERTAIN', 'VERIFIED']);
    rig.expectOneWritePerCommand();
  });
});

describe('a forced rejection', () => {
  it('[T08] a rejection that is not a line change makes the request FAILED with the classified reason, and the register is unchanged', async () => {
    const failures = COMMAND_REJECTIONS.filter(
      (rejection) => classifyRejection(rejection) !== 'lineChanged',
    );
    // Three rejections read as a line change: a changed line, a removed line, an item on the bill.
    expect(failures).toHaveLength(COMMAND_REJECTIONS.length - 3);
    for (const rejection of failures) {
      const rig = new Checkout();
      rig.submit(COFFEE_TO_ONE);
      const command = await rig.approve();
      const before = rig.register.basket;
      const result = await rig.sendWith({ kind: 'reject', rejection }, command);
      await flush();
      expect(result).toMatchObject({
        status: 'fulfilled',
        value: { outcome: 'rejected', rejection },
      });
      expect(rig.calls.map((call) => call.verdict)).toEqual([
        { verdict: 'failed', reason: classifyRejection(rejection) },
      ]);
      expect(rig.latest).toMatchObject({
        status: 'FAILED',
        failedReason: classifyRejection(rejection),
        origin: null,
      });
      expect(rig.register.basket).toBe(before);
      expect(rig.register.writes).toEqual([]);
      rig.expectOneWritePerCommand();
    }
  });
});

describe('a lost confirmation', () => {
  it('[T08] a write applied but reported unknown stays APPROVED_PENDING until 10 seconds, turns UNCERTAIN, then is verified (COMMAND) from the fresh snapshot, with no second write', async () => {
    const rig = new Checkout();
    rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    const command = await rig.approve();

    const result = await rig.sendWith({ kind: 'appliedUnconfirmed' }, command);
    await flush();
    expect(result).toMatchObject({ status: 'fulfilled', value: { outcome: 'unknown' } });
    // The register did apply it, and the snapshot already meets the request: still no claim.
    expect(rig.line(coffee.lineId)).toMatchObject({ quantity: 1, version: 2 });
    expect(rig.calls.at(-1)).toMatchObject({ status: 'APPROVED_PENDING', verdict: UNCONFIRMED });

    // An unrelated scan at 5 seconds is reconciled too, and settles nothing.
    await rig.advance(5_000);
    expect(await rig.send(rig.s.scan(TEA))).toEqual({ outcome: 'applied', revision: 3 });
    expect(rig.calls.at(-1)).toMatchObject({
      trigger: 'cashier Scan recorded',
      status: 'APPROVED_PENDING',
      verdict: UNCONFIRMED,
    });
    await rig.advance(UNCERTAIN_AFTER_MS - 5_000 - 1);
    expect(rig.latest.status).toBe('APPROVED_PENDING');

    await rig.advance(1);
    expect(rig.calls.at(-1)).toMatchObject({
      trigger: 'uncertain',
      status: 'UNCERTAIN',
      verdict: { verdict: 'verified', origin: 'COMMAND', observed: observed(3, 2, 1) },
    });
    expect(rig.latest).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(rig.changes()).toEqual([
      'none > QUEUED',
      'QUEUED > APPROVED_PENDING',
      'APPROVED_PENDING > UNCERTAIN',
      'UNCERTAIN > VERIFIED',
    ]);
    expect(spokenStatuses(rig)).toEqual(['QUEUED', 'UNCERTAIN', 'VERIFIED']);
    expect(rig.faulty.writesFor(command.commandId)).toBe(1);
    expect(rig.register.writesFor(command.commandId)).toBe(1);
    rig.expectOneWritePerCommand();
  });

  it('[T08] a write lost before it reached the register stays UNCERTAIN however often it is reconciled, and is never sent again', async () => {
    const rig = new Checkout();
    rig.register.lose = (sent) => sent.requestId !== null;
    rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    const command = await rig.approve();

    expect(await rig.send(command)).toEqual({ outcome: 'unknown' });
    expect(rig.register.lost).toEqual([command]);
    expect(rig.line(coffee.lineId)).toEqual(coffee);
    expect(rig.calls.map((call) => call.verdict)).toEqual([UNCONFIRMED]);

    await rig.advance(UNCERTAIN_AFTER_MS);
    expect(rig.latest.status).toBe('UNCERTAIN');
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(rig.reconcileOpen('test')).toEqual(UNCONFIRMED);
    }
    // The cashier goes on scanning; every write of the generation is reconciled, and nothing settles.
    expect(await rig.send(rig.s.scan(TEA))).toMatchObject({ outcome: 'applied' });
    expect(await rig.send(rig.s.scan(RICE))).toMatchObject({ outcome: 'applied' });
    await rig.advance(10 * 60_000);
    expect(rig.reconcileOpen('test')).toEqual(UNCONFIRMED);

    expect(rig.latest.status).toBe('UNCERTAIN');
    const whileUncertain = rig.calls.filter((call) => call.status === 'UNCERTAIN');
    expect(whileUncertain.map((call) => call.verdict)).toEqual(Array(9).fill(UNCONFIRMED));
    expect(rig.line(coffee.lineId)).toEqual(coffee);
    expect(rig.executor.recorded(command.commandId)).toEqual({ outcome: 'unknown' });
    expect(rig.faulty.writesFor(command.commandId)).toBe(1);
    rig.expectOneWritePerCommand();
  });
});

describe('a stale register source', () => {
  const SOURCE_STALE: Verdict = { verdict: 'pending', reason: 'sourceStale' };

  it('[T08] a write that commits while the source is stale is not verified, and settle is never called, until the source is live again', async () => {
    const rig = new Checkout();
    rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    const command = await rig.approve();
    expect(rig.setSourceHealth('stale')).toBeNull();

    expect(await rig.send(command)).toEqual({ outcome: 'applied', revision: 2 });
    // The basket the write left meets the request and, built by the basket module, says live.
    expect(rig.register.basket.sourceHealth).toBe('live');
    expect(rig.line(coffee.lineId)).toMatchObject({ quantity: 1, version: 2 });
    expect(rig.calls.map((call) => [call.trigger, call.status, call.verdict])).toEqual([
      ['request SetQuantity recorded', 'APPROVED_PENDING', SOURCE_STALE],
    ]);
    expect(rig.settles).toEqual([]);

    // Ten seconds on the request is UNCERTAIN, and still nothing settles while the source is stale.
    await rig.advance(UNCERTAIN_AFTER_MS);
    expect(rig.latest.status).toBe('UNCERTAIN');
    expect(rig.calls.at(-1)).toMatchObject({ trigger: 'uncertain', verdict: SOURCE_STALE });
    expect(rig.reconcileOpen('test')).toEqual(SOURCE_STALE);
    expect(rig.settles).toEqual([]);

    // The source turns live again: the request is reconciled at once and verified by its command.
    const settled = observed(2, 2, 1);
    expect(rig.setSourceHealth('live')).toEqual({
      verdict: 'verified',
      origin: 'COMMAND',
      observed: settled,
    });
    expect(rig.settles).toHaveLength(1);
    expect(rig.latest).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND', observed: settled });
    expect(rig.changes()).toEqual([
      'none > QUEUED',
      'QUEUED > APPROVED_PENDING',
      'APPROVED_PENDING > UNCERTAIN',
      'UNCERTAIN > VERIFIED',
    ]);
    expect(spokenStatuses(rig)).toEqual(['QUEUED', 'UNCERTAIN', 'VERIFIED']);
    rig.expectOneWritePerCommand();
  });

  it('[T13] a manual fix made while the source is stale is not verified (MANUAL) until the source is live again', async () => {
    const rig = new Checkout();
    const { request } = rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    rig.setSourceHealth('stale');

    expect(await rig.send(rig.s.setQuantity(coffee, 1))).toEqual({
      outcome: 'applied',
      revision: 2,
    });
    expect(rig.calls.map((call) => [call.status, call.verdict])).toEqual([
      ['QUEUED', SOURCE_STALE],
    ]);
    expect(rig.settles).toEqual([]);
    expect(rig.latest).toMatchObject({ requestId: request.requestId, status: 'QUEUED' });

    rig.setSourceHealth('live');
    expect(rig.latest).toMatchObject({
      requestId: request.requestId,
      status: 'VERIFIED',
      origin: 'MANUAL',
      observed: observed(2, 2, 1),
    });
    rig.expectOneWritePerCommand();
  });

  it('[T08] a request whose generation was reset while the source was stale is settled from the kept basket once the source is live again, not left UNCERTAIN', async () => {
    const rig = new Checkout();
    rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    const command = await rig.approve();
    rig.setSourceHealth('stale');
    expect(await rig.send(command)).toEqual({ outcome: 'applied', revision: 2 });

    // The lane is reset while the source is stale: the request's generation closes and is kept.
    const { last, next } = rig.resetLane();
    expect(last).toMatchObject({ revision: 3, state: 'CLOSED', sourceHealth: 'live' });
    expect(lineById(last, coffee.lineId)).toMatchObject({ quantity: 1, version: 2 });
    await rig.advance(UNCERTAIN_AFTER_MS);
    expect(rig.latest.status).toBe('UNCERTAIN');
    expect(rig.calls.map((call) => [call.trigger, call.status, call.verdict])).toEqual([
      ['request SetQuantity recorded', 'APPROVED_PENDING', SOURCE_STALE],
      ['lane reset', 'APPROVED_PENDING', SOURCE_STALE],
      ['uncertain', 'UNCERTAIN', SOURCE_STALE],
    ]);
    expect(rig.settles).toEqual([]);

    // The kept basket no longer changes, so it is judged with the source health at the time of the
    // call: stale, as when the generation closed, settles nothing; live, the command's change counts.
    const open = rig.driver.open;
    const record = rig.executor.recorded(command.commandId);
    const settled = observed(3, 2, 1);
    const verified: Verdict = { verdict: 'verified', origin: 'COMMAND', observed: settled };
    const kept = { entry: open, snapshot: last, command: record };
    expect(reconcile({ ...kept, sourceHealth: 'stale' })).toEqual(SOURCE_STALE);
    expect(reconcile({ ...kept, sourceHealth: 'live' })).toEqual(verified);

    // The source turns live again: the open request is reconciled against the kept basket.
    expect(rig.setSourceHealth('live')).toEqual(verified);
    expect(rig.calls.at(-1)).toMatchObject({ trigger: 'source live', status: 'UNCERTAIN' });
    expect(rig.settles).toHaveLength(1);
    expect(rig.latest).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND', observed: settled });
    expect(rig.changes()).toEqual([
      'none > QUEUED',
      'QUEUED > APPROVED_PENDING',
      'APPROVED_PENDING > UNCERTAIN',
      'UNCERTAIN > VERIFIED',
    ]);
    // The new generation is never written.
    expect(rig.register.basket).toBe(next);
    expect(rig.register.writes).toEqual([command]);
    rig.expectOneWritePerCommand();
  });
});

describe('a lane reset while the approved write is in flight', () => {
  it("[T08] the delayed write reaches the register after the reset, is rejected and changes nothing in the new generation; the request is FAILED (basketClosed) against its own generation's last basket, CLOSED", async () => {
    const rig = new Checkout();
    const { request } = rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    const command = await rig.approve();
    const approvedAt = rig.now;

    const result = await rig.sendWith({ kind: 'delay', delayMs: 3_000 }, command);
    await rig.advance(1_000);
    const { last, next } = rig.resetLane();
    expect(last).toMatchObject({
      id: request.basketId,
      generation: request.generation,
      revision: 2,
      state: 'CLOSED',
    });
    expect(lineById(last, coffee.lineId)).toEqual(coffee);
    expect(next).toMatchObject({
      id: request.basketId,
      generation: request.generation + 1,
      state: 'SCANNING',
    });
    expect(rig.calls).toEqual([
      {
        trigger: 'lane reset',
        status: 'APPROVED_PENDING',
        verdict: AWAITING,
        writesBefore: 1,
        writesAfter: 1,
      },
    ]);
    const open = rig.driver.open;
    expect(result.status).toBe('pending');

    await rig.advance(2_000);
    expect(result).toMatchObject({
      status: 'fulfilled',
      value: { outcome: 'rejected', rejection: 'staleGeneration' },
    });
    // The write changed nothing in the new generation's basket.
    expect(rig.register.basket).toBe(next);
    expect(rig.register.writes).toEqual([command]);
    expect(rig.calls.at(-1)).toEqual({
      trigger: 'request SetQuantity recorded',
      status: 'APPROVED_PENDING',
      verdict: { verdict: 'failed', reason: 'basketClosed' },
      writesBefore: 1,
      writesAfter: 1,
    });
    // Only the request's own generation decides: its last basket fails it, the new one settles nothing.
    const record = rig.executor.recorded(command.commandId);
    const sourceHealth = rig.sourceHealth;
    expect(reconcile({ entry: open, snapshot: last, command: record, sourceHealth })).toEqual({
      verdict: 'failed',
      reason: 'basketClosed',
    });
    expect(reconcile({ entry: open, snapshot: next, command: record, sourceHealth })).toEqual({
      verdict: 'pending',
      reason: 'otherBasket',
    });
    expect(rig.latest).toMatchObject({
      requestId: request.requestId,
      status: 'FAILED',
      failedReason: 'basketClosed',
      origin: null,
      timestamps: { closedAt: approvedAt + 3_000 },
    });
    expect(rig.changes()).toEqual([
      'none > QUEUED',
      'QUEUED > APPROVED_PENDING',
      'APPROVED_PENDING > FAILED',
    ]);
    rig.expectOneWritePerCommand();
  });

  it("[T08] a write applied before the reset but reported unknown turns UNCERTAIN at 10 seconds and is verified (COMMAND) from its generation's last basket, CLOSED, while the new generation is never written", async () => {
    const rig = new Checkout();
    rig.submit(COFFEE_TO_ONE);
    const coffee = rig.active(COFFEE);
    const command = await rig.approve();

    const result = await rig.sendWith({ kind: 'appliedUnconfirmed' }, command);
    await flush();
    expect(result).toMatchObject({ status: 'fulfilled', value: { outcome: 'unknown' } });
    expect(rig.line(coffee.lineId)).toMatchObject({ quantity: 1, version: 2 });

    await rig.advance(1_000);
    const { last, next } = rig.resetLane();
    expect(last).toMatchObject({ revision: 3, state: 'CLOSED' });
    expect(lineById(last, coffee.lineId)).toMatchObject({ quantity: 1, version: 2 });
    expect(rig.calls.map((call) => [call.trigger, call.status, call.verdict])).toEqual([
      ['request SetQuantity recorded', 'APPROVED_PENDING', UNCONFIRMED],
      ['lane reset', 'APPROVED_PENDING', UNCONFIRMED],
    ]);

    await rig.advance(UNCERTAIN_AFTER_MS - 1_000 - 1);
    expect(rig.latest.status).toBe('APPROVED_PENDING');
    await rig.advance(1);
    const settled = observed(3, 2, 1);
    expect(rig.calls.at(-1)).toMatchObject({
      trigger: 'uncertain',
      status: 'UNCERTAIN',
      verdict: { verdict: 'verified', origin: 'COMMAND', observed: settled },
    });
    expect(rig.latest).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND', observed: settled });
    expect(rig.changes()).toEqual([
      'none > QUEUED',
      'QUEUED > APPROVED_PENDING',
      'APPROVED_PENDING > UNCERTAIN',
      'UNCERTAIN > VERIFIED',
    ]);
    expect(rig.register.basket).toBe(next);
    expect(rig.register.writes).toEqual([command]);
    rig.expectOneWritePerCommand();
  });
});

describe('each kind of request carried out by its approved command', () => {
  it('[T10] removing bread sets its quantity to zero once, keeps the tombstone, lowers the total by 10000 paise and is verified (COMMAND)', async () => {
    const rig = new Checkout();
    rig.submit(REMOVE_BREAD);
    const bread = rig.active(BREAD);
    const total = rig.register.basket.totalPaise;
    const command = await rig.approve();
    expect(command).toMatchObject({
      type: 'SetQuantity',
      lineId: bread.lineId,
      expectedLineVersion: 1,
      absoluteQuantity: 0,
    });
    expect(await rig.send(command)).toEqual({ outcome: 'applied', revision: 2 });
    expect(rig.line(bread.lineId)).toMatchObject({ quantity: 0, version: 2 });
    expect(rig.register.basket.totalPaise).toBe(total - 10_000);
    expect(rig.latest).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observed(2, 2, 0),
    });
    rig.expectOneWritePerCommand();
  });

  it('[T10] an approved rice review applies the 4000 paise offer once and is verified (COMMAND) with exactly that discount', async () => {
    const rig = new Checkout();
    rig.submit(RICE_OFFER_REVIEW);
    const rice = rig.active(RICE);
    const total = rig.register.basket.totalPaise;
    const command = await rig.approve();
    expect(command).toMatchObject({ type: 'ApplyRiceOffer', lineId: rice.lineId });
    expect(await rig.send(command)).toEqual({ outcome: 'applied', revision: 2 });
    expect(rig.register.basket.totalPaise).toBe(total - RICE_OFFER_PAISE);
    expect(rig.latest).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: observed(2, 2, 1, RICE_OFFER_PAISE),
    });
    rig.expectOneWritePerCommand();
  });

  it('[F07] the rice offer applied by hand before approval is verified (MANUAL) with the exact discount observed', async () => {
    const rig = new Checkout();
    rig.submit(RICE_OFFER_REVIEW);
    const rice = rig.active(RICE);
    expect(await rig.send(rig.s.applyOffer(rice))).toEqual({ outcome: 'applied', revision: 2 });
    expect(rig.latest).toMatchObject({
      status: 'VERIFIED',
      origin: 'MANUAL',
      observed: observed(2, 2, 1, RICE_OFFER_PAISE),
    });
    rig.expectOneWritePerCommand();
  });

  it('[T10] a price review is never verified: a change to its line by hand makes it STALE', async () => {
    const rig = new Checkout();
    rig.submit(TEA_PRICE_REVIEW);
    expect(await rig.send(rig.s.scan(TEA))).toEqual({ outcome: 'applied', revision: 2 });
    expect(rig.latest).toMatchObject({
      status: 'STALE',
      origin: null,
      observed: observed(2, 2, 2),
    });
    rig.expectOneWritePerCommand();
  });
});
