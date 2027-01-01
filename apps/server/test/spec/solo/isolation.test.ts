/*
 * Two solo demos never meet: each call has a basket of its own, empty at its start and scanned to
 * the sample by a simulated cashier of its own, and nothing one call does, and no end of it, is seen
 * or heard by the other (docs/FEATURES.md, F01 and F06; T02 in docs/TEST_PLAN.md).
 */
import type { DraftId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  BREAD,
  CALL_A,
  CALL_B,
  CALL_C,
  COFFEE,
  DONE,
  ONE_COFFEE,
  ONE_COFFEE_PAISE,
  RECEIPT_MS,
  SAMPLE_PAISE,
  TEA,
  consentOf,
  consentToDraft,
  consentToWithdraw,
  createSoloWorld,
  onCard,
  refusedAs,
  type WatchedDemo,
} from './demo.js';

/** Two demos started at the same moment, each then scanned to the sample by its own cashier. */
async function twoDemos() {
  const world = createSoloWorld();
  const first = world.start(CALL_A);
  const second = world.start(CALL_B);
  await world.scanAll(first);
  await world.scanAll(second);
  return { world, first, second };
}

/** The latest changes of a bill, without the scans of its simulated cashier. */
const changesMade = ({ bill }: WatchedDemo) =>
  bill().changes.filter(({ cause }) => cause !== 'scan');

/** Runs a step and shows that nothing at all was seen or heard of the demos given. */
async function expectUntouched(
  demos: readonly WatchedDemo[],
  settle: () => Promise<void>,
  step: () => unknown,
): Promise<void> {
  const before = demos.map((demo) => demo.seen());
  await step();
  await settle();
  expect(demos.map((demo) => demo.seen())).toEqual(before);
}

describe('[T02] two solo demos at the same time', () => {
  it('[T02] each of two calls that start together has an empty bill that can be read at once, and is scanned to 114000 paise by itself: a scan on one is neither seen nor heard by the other, also while the other has a request waiting', async () => {
    const world = createSoloWorld();
    const [first, second] = [world.start(CALL_A), world.start(CALL_B)];
    const demos = [first, second];
    for (const demo of demos) {
      expect(demo.bill()).toMatchObject({
        mode: 'solo',
        state: 'SCANNING',
        lines: [],
        totalPaise: 0,
        removed: [],
        changes: [],
      });
    }

    await expectUntouched([second], world.settle, async () => {
      expect(first.scan()).toEqual(DONE);
      await world.settle();
      expect(first.total()).toBe(24_000);
      first.send(COFFEE, { kind: 'remove' });
      await world.receive();
    });
    // The request of the first holds its own scans back, and none of the second's.
    expect(first.scan()).toEqual(refusedAs('requestOpen'));
    await expectUntouched([first], world.settle, () => world.scanAll(second));
    expect([first.total(), second.total()]).toEqual([24_000, SAMPLE_PAISE]);
    expect(first.open().status).toBe('DELIVERED');

    // The first request is taken back, and the rest of its list is scanned.
    await expectUntouched([second], world.settle, async () => {
      expect((await first.demo.request.withdraw(consentToWithdraw(CALL_A, first.open()))).ok).toBe(
        true,
      );
      await world.scanAll(first);
    });
    for (const demo of demos) {
      expect(demo.bill()).toMatchObject({
        mode: 'solo',
        state: 'SCANNING',
        totalPaise: SAMPLE_PAISE,
        removed: [],
      });
      expect(demo.bill().lines.map(({ item, quantity }) => [item.sku, quantity])).toEqual([
        ['COF-I', 2],
        ['RIC', 1],
        ['BRD', 1],
        ['TEA', 1],
      ]);
      expect(demo.messages).toEqual([]);
    }
  });

  it('[T02] a change on one leaves the other untouched, which can then be changed by itself, and a later call is scanned to 114000', async () => {
    const { world, first, second } = await twoDemos();

    await expectUntouched([second], world.settle, async () => {
      const before = first.seen();
      first.send(COFFEE, ONE_COFFEE);
      await world.receive();
      expect(first.nine()).toEqual(DONE);
      await world.settle();
      // The same means show the change where it was made.
      expect(first.seen()).not.toEqual(before);
    });
    expect([first.total(), second.total()]).toEqual([ONE_COFFEE_PAISE, SAMPLE_PAISE]);
    expect(changesMade(first)).toHaveLength(1);
    expect(changesMade(second)).toEqual([]);

    await expectUntouched([first], world.settle, async () => {
      const before = second.seen();
      second.send(BREAD, { kind: 'remove' });
      await world.receive();
      expect(second.nine()).toEqual(DONE);
      await world.settle();
      expect(second.seen()).not.toEqual(before);
    });
    expect([first.total(), second.total()]).toEqual([ONE_COFFEE_PAISE, 104_000]);

    await expectUntouched([first, second], world.settle, async () => {
      const third = await world.open(CALL_C);
      expect(third.total()).toBe(SAMPLE_PAISE);
      expect(changesMade(third)).toEqual([]);
    });
  });

  it('[T02] no basket, line, request or draft identifier appears in two demos', async () => {
    const { world, first, second } = await twoDemos();
    const third = await world.open(CALL_C);
    const demos = [first, second, third];
    for (const demo of demos) demo.send(COFFEE, ONE_COFFEE);
    await world.receive();

    const all = demos.flatMap((demo) => {
      const { basket, lines, drafts, requests } = demo.identifiers();
      expect([basket, lines, drafts, requests].map((ids) => ids.length)).toEqual([1, 4, 1, 1]);
      expect(requests).toEqual([demo.open().requestId]);
      return [...basket, ...lines, ...drafts, ...requests];
    });
    expect(all).toHaveLength(21);
    expect(new Set(all).size).toBe(21);
  });
});

describe('[T02] what one demo can do to another', () => {
  it('[T02] 9 and 8 on one demo do nothing on another that has a request waiting', async () => {
    const { world, first, second } = await twoDemos();
    second.send(COFFEE, ONE_COFFEE);
    await world.receive();
    expect(second.open().status).toBe('DELIVERED');

    await expectUntouched([second], world.settle, () => {
      expect(first.nine()).toEqual(refusedAs('nothingWaiting'));
    });
    await expectUntouched([second], world.settle, async () => {
      expect(first.eight()).toEqual(DONE);
      await world.settle();
      expect(first.bill().state).toBe('READY');
    });
    expect([first.total(), second.bill().state]).toEqual([SAMPLE_PAISE, 'SCANNING']);

    // The second demo's own 9 decides what was waiting there.
    expect(second.nine()).toEqual(DONE);
    await world.settle();
    expect([first.total(), second.total()]).toEqual([SAMPLE_PAISE, ONE_COFFEE_PAISE]);
  });

  it('[T02] 9 decides the request of its own demo only, when both have one waiting', async () => {
    const { world, first, second } = await twoDemos();
    for (const demo of [first, second]) demo.send(COFFEE, ONE_COFFEE);
    await world.receive();

    await expectUntouched([second], world.settle, async () => {
      expect(first.nine()).toEqual(DONE);
      await world.settle();
      expect(first.demo.request.latest()?.status).toBe('VERIFIED');
    });
    expect(second.open().status).toBe('DELIVERED');
  });

  it('[T02] a consent or a draft of one demo sends nothing on another', async () => {
    const { world, first, second } = await twoDemos();
    const ownDraft = first.draft(COFFEE, ONE_COFFEE);
    const otherDraft = second.draft(COFFEE, ONE_COFFEE);
    const both = [first, second];

    // Each of the other call's consent, the other demo's draft, and the two together.
    for (const consent of [
      consentToDraft(CALL_B, ownDraft),
      consentToDraft(CALL_A, otherDraft),
      consentToDraft(CALL_B, otherDraft),
    ]) {
      await expectUntouched(both, world.settle, () => {
        expect(first.demo.request.submit(consent).ok).toBe(false);
      });
    }
    await expectUntouched(both, world.settle, () => {
      first.demo.draft.discard(otherDraft.draft.draftId, 'cancelled');
      expect(first.demo.draft.targetVersion(otherDraft.draft.draftId)).toBeNull();
      expect(first.demo.draft.create(otherDraft.line.lineId, ONE_COFFEE).ok).toBe(false);
    });

    // Both drafts still stand, and each is sent by the consent of its own call on its own demo.
    for (const [demo, facts] of [
      [first, ownDraft],
      [second, otherDraft],
    ] as const) {
      const before = demo.seen();
      expect(demo.confirm(facts).ok).toBe(true);
      await world.receive();
      expect(demo.open().status).toBe('DELIVERED');
      expect(demo.seen()).not.toEqual(before);
    }
  });

  it('[T02] a consent or a request of one demo withdraws and decides nothing on another', async () => {
    const { world, first, second } = await twoDemos();
    for (const demo of [first, second]) demo.send(COFFEE, ONE_COFFEE);
    await world.receive();
    const [own, other] = [first.open(), second.open()];
    const both = [first, second];

    for (const consent of [
      consentToWithdraw(CALL_B, own),
      consentToWithdraw(CALL_A, other),
      consentToWithdraw(CALL_B, other),
      // A consent to send is none to withdraw, whichever demo its request is of.
      consentOf(CALL_A, { kind: 'draft', draftId: 'draft-1' as DraftId }, own.version),
    ]) {
      await expectUntouched(both, world.settle, async () => {
        expect((await first.demo.request.withdraw(consent)).ok).toBe(false);
      });
    }
    const { authority } = first.backstage;
    for (const type of ['CardRendered', 'ApplyRequest', 'CloseReview'] as const) {
      await expectUntouched(both, world.settle, async () => {
        const result = await authority.act(authority.capability, onCard(type, other));
        expect(result.outcome).toBe('rejected');
      });
    }

    await expectUntouched([first], world.settle, async () => {
      const withdrawn = await second.demo.request.withdraw(consentToWithdraw(CALL_B, other));
      expect(withdrawn).toMatchObject({ ok: true, value: { status: 'WITHDRAWN' } });
    });
    expect(first.nine()).toEqual(DONE);
    await world.settle();
    expect([first.total(), second.total()]).toEqual([ONE_COFFEE_PAISE, SAMPLE_PAISE]);
  });
});

describe('[T02] the end of one demo', () => {
  it.each([
    [
      'muted',
      ({ demo }: WatchedDemo) => {
        demo.mute();
      },
    ],
    [
      'closed',
      ({ demo }: WatchedDemo) => {
        demo.close();
      },
    ],
    [
      'muted, then closed twice',
      ({ demo }: WatchedDemo) => {
        demo.mute();
        demo.close();
        demo.close();
      },
    ],
  ] as const)(
    '[T02] one demo %s leaves the other as it was, its expiry at 120 seconds included',
    async (_, end) => {
      const { world, first, second } = await twoDemos();
      for (const demo of [first, second]) demo.send(COFFEE, ONE_COFFEE);
      await world.receive();
      await world.advance(60_000);

      await expectUntouched([second], world.settle, () => {
        end(first);
      });
      const heard = [first.messages.length, first.notices.length];
      await expectUntouched([second], world.settle, () => {
        first.nine();
        first.eight();
      });
      await expectUntouched([second], world.settle, () => world.advance(59_999 - RECEIPT_MS));
      expect(second.open().status).toBe('DELIVERED');

      // The same request expires where the demo goes on; where it ended, the call hears nothing.
      await world.advance(1);
      expect(second.demo.request.latest()).toMatchObject({
        status: 'EXPIRED',
        expiredReason: 'timeout',
      });
      expect(second.told()).toEqual(['QUEUED', 'DELIVERED', 'EXPIRED']);
      expect([first.messages.length, first.notices.length]).toEqual(heard);

      // And the other demo goes on.
      expect(second.total()).toBe(SAMPLE_PAISE);
      second.send(TEA, { kind: 'setQuantity', quantity: 2 });
      await world.receive();
      expect(second.nine()).toEqual(DONE);
      await world.settle();
      expect(second.total()).toBe(130_000);
      expect([first.messages.length, first.notices.length]).toEqual(heard);
    },
  );
});
