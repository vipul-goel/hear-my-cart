/*
 * Withdrawal and its race with approval, written from the request states and race rules of the
 * specification: the shopper can withdraw until approval; approval and withdrawal compete in one
 * serial order and only the first takes effect; a request for the current quantity is a no-op.
 */
import type { Line, Request } from '@hear-my-cart/contracts';
import { describe, expect, test } from 'vitest';

import {
  COFFEE,
  RequestHarness,
  START_MS,
  announcedStatuses,
  cardsIn,
  commandCount,
  effectsOf,
  expectApplied,
  expectNoChange,
  factsOf,
  lastCard,
  lineOf,
  reasonOf,
  type UnapprovedStatus,
} from './request-harness.js';

/** Sends "change instant coffee from two to one" at the harness's current time. */
function sendCoffee(h: RequestHarness): { readonly coffee: Line; readonly request: Request } {
  const coffee = lineOf(h.ids, COFFEE, 2);
  const request = h.send(coffee, { kind: 'setQuantity', quantity: 1 }, factsOf(COFFEE));
  return { coffee, request };
}

describe('[F06] withdrawal before approval', () => {
  test.each<UnapprovedStatus>(['QUEUED', 'DELIVERED', 'DISCUSS'])(
    '[F06] a withdrawal while the request is %s closes it as WITHDRAWN with no register command',
    (status) => {
      const h = new RequestHarness();
      const { request } = sendCoffee(h);
      h.bringTo(request.requestId, status);

      const step = h.withdraw(request.requestId);

      expectApplied(step, 'The withdrawal');
      expect(h.request(request.requestId)).toMatchObject({ status: 'WITHDRAWN', commandId: null });
      expect(h.book.open).toBeNull();
      const effects = effectsOf(step);
      expect(announcedStatuses(effects, request.requestId)).toEqual(['WITHDRAWN']);
      expect(lastCard(effects).card).toMatchObject({ status: 'WITHDRAWN', actions: [] });

      h.advanceTo(START_MS + 130_000);
      expect(h.request(request.requestId).status).toBe('WITHDRAWN');
      expect(commandCount(h.allEffects())).toBe(0);
    },
  );

  test.each(['APPROVED_PENDING', 'UNCERTAIN'] as const)(
    '[F06] a withdrawal is refused once the request is %s',
    (status) => {
      const h = new RequestHarness();
      const { coffee, request } = sendCoffee(h);
      expectApplied(h.receipt(request.requestId), 'The receipt');
      expectApplied(h.approve(request.requestId, coffee), 'Change to 1');
      if (status === 'UNCERTAIN') h.advanceBy(10_000);
      expect(h.request(request.requestId).status).toBe(status);

      const before = h.book;
      expectNoChange(h.withdraw(request.requestId), before, 'A withdrawal after approval');
      expect(h.request(request.requestId).status).toBe(status);
      expect(commandCount(h.allEffects())).toBe(1);
    },
  );
});

describe('[T09] approval and withdrawal in one serial order', () => {
  test('[T09] approval first: the withdrawal made against the same version changes nothing; one command', () => {
    const h = new RequestHarness();
    const { coffee, request } = sendCoffee(h);
    expectApplied(h.receipt(request.requestId), 'The receipt');
    const seen = h.version(request.requestId);

    expectApplied(h.approve(request.requestId, coffee, seen), 'Change to 1');
    const before = h.book;
    expectNoChange(h.withdraw(request.requestId, seen), before, 'The withdrawal that came second');

    expect(h.request(request.requestId).status).toBe('APPROVED_PENDING');
    expect(commandCount(h.allEffects())).toBe(1);
    expect(announcedStatuses(h.allEffects(), request.requestId)).not.toContain('WITHDRAWN');
  });

  test('[T09] withdrawal first: the approval made against the same version changes nothing; no command', () => {
    const h = new RequestHarness();
    const { coffee, request } = sendCoffee(h);
    expectApplied(h.receipt(request.requestId), 'The receipt');
    const seen = h.version(request.requestId);

    expectApplied(h.withdraw(request.requestId, seen), 'The withdrawal');
    const before = h.book;
    expectNoChange(
      h.approve(request.requestId, coffee, seen),
      before,
      'The approval that came second',
    );

    expect(h.request(request.requestId)).toMatchObject({ status: 'WITHDRAWN', commandId: null });
    expect(commandCount(h.allEffects())).toBe(0);
  });

  test('[T09] a second approval of the same version, as from a double click, changes nothing; one command', () => {
    const h = new RequestHarness();
    const { coffee, request } = sendCoffee(h);
    expectApplied(h.receipt(request.requestId), 'The receipt');
    const seen = h.version(request.requestId);

    expectApplied(h.approve(request.requestId, coffee, seen), 'Change to 1');
    const before = h.book;
    expectNoChange(h.approve(request.requestId, coffee, seen), before, 'The second click');

    expect(h.request(request.requestId).status).toBe('APPROVED_PENDING');
    expect(commandCount(h.allEffects())).toBe(1);
  });

  test('[T09] a request to set the quantity the line already has gives no draft and no card', () => {
    const h = new RequestHarness();
    const coffee = lineOf(h.ids, COFFEE, 2);
    const before = h.book;

    const step = h.dispatch({
      type: 'draft',
      line: coffee,
      proposal: { kind: 'setQuantity', quantity: 2 },
      facts: factsOf(COFFEE),
      basketState: 'SCANNING',
    });

    expect(reasonOf(step)).toBe('noChange');
    expect(step.state).toEqual(before);
    expect(effectsOf(step)).toEqual([]);
    expect(h.book.draft).toBeNull();
    expect(h.book.open).toBeNull();
    expect(cardsIn(h.allEffects())).toEqual([]);
  });
});
