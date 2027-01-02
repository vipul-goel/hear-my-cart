/*
 * The two kinds of request that change no line, in a solo demo: an addition of an item of the store
 * and a topic for the cashier. The demo is a real one, with its own register and facades and the
 * simulated cashier as the app builds it; each request is drafted directly through the demo's draft
 * facade. Every action the simulated cashier asks for is recorded on its way to the register.
 */
import type { Request, RequestStatus } from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import { describe, expect, it } from 'vitest';

import { callHandle, serviceDeps } from '../../services/bus/test-support.js';
import type { CallMessage, DraftFacts, TopicToRaise } from '../../services/facade.js';
import { RECEIPT_DELAY_MS, createSimulatedCashier } from '../actor/index.js';
import { SOLO_SCANS } from '../scan-list.js';
import { SOLO_ACTION_TYPES, type SimulatedCashierDeps, type SoloAction } from '../types.js';
import { createSoloMode } from './index.js';
import { SAMPLE_PAISE, consentTo, consentToWithdraw, refused } from './test-support.js';

const CALL = callHandle('callera');
const TEA = 'TEA';
const OK = { ok: true, value: null };
/** An item of the store that is not on the list of the simulated cashier. */
const ITEM = { sku: 'COF-F', variant: STANDARD_VARIANT };
const ITEM_PAISE = 26_000;

/** A demo with every item of the list on its bill, or only the first ones. */
async function openDemo(scanned = SOLO_SCANS.length) {
  const { deps, scheduler, capture } = serviceDeps();
  const asked: SoloAction[] = [];
  const given: SimulatedCashierDeps[] = [];
  const mode = createSoloMode({
    ...deps,
    createCashier: (cashier) => {
      given.push(cashier);
      const { authority } = cashier;
      return createSimulatedCashier({
        ...cashier,
        authority: {
          capability: authority.capability,
          act(capability, action) {
            asked.push(action);
            return authority.act(capability, action);
          },
        },
      });
    },
  });
  const started = mode.start(CALL);
  const [cashierDeps] = given;
  if (!started.ok || cashierDeps === undefined) throw new Error('expected a demo');
  const demo = started.value;
  const messages: CallMessage[] = [];
  demo.onMessage((message) => messages.push(message));
  const settle = (): Promise<void> => scheduler.advanceByAsync(0);
  for (let count = 0; count < scanned; count += 1) {
    expect(demo.signal('scanNext')).toEqual(OK);
    await settle();
  }
  asked.length = 0;
  const facts = () => {
    const view = demo.query.view();
    if (!view.available) throw new Error(`expected the bill, not ${view.reason}`);
    return view;
  };
  if (scanned === SOLO_SCANS.length) expect(facts().totalPaise).toBe(SAMPLE_PAISE);

  const sent = (made: { readonly ok: boolean; readonly value?: DraftFacts }): Request => {
    if (made.value === undefined) throw new Error('expected a draft');
    const submitted = demo.request.submit(consentTo(CALL, made.value));
    if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
    return submitted.value;
  };
  const add = (quantity: number, sku: string = ITEM.sku): Request =>
    sent(demo.draft.createAddition({ ...ITEM, sku }, quantity));
  return {
    demo,
    facts,
    settle,
    authority: cashierDeps.authority,
    /** The types of all that the simulated cashier asked of the register since the scans. */
    asked: () => asked.map(({ type }) => type),
    add,
    /** The items that the simulated cashier has scanned since the first ones, in order. */
    scanned: (): string[] =>
      asked.flatMap((action) => (action.type === 'Scan' ? [action.sku] : [])),
    /** An addition that the simulated cashier has approved and that is on the bill. */
    async added(quantity: number, sku: string): Promise<void> {
      add(quantity, sku);
      expect(demo.signal('advance')).toEqual(OK);
      await settle();
      expect(demo.request.latest()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    },
    /** Signals the next scan until nothing is left to scan, as a call does; how many scans there were. */
    async scanToTheEnd(): Promise<number> {
      for (let signals = 0; signals <= SOLO_SCANS.length; signals += 1) {
        const answer = demo.signal('scanNext');
        if (!answer.ok) {
          expect(answer.error).toBe('allScanned');
          return signals;
        }
        await settle();
      }
      throw new Error('the list did not come to its end');
    },
    /** Each item on the bill, in the order of its lines, and how many of it. */
    bill: () => facts().lines.map(({ item, quantity }) => [item.sku, quantity]),
    raise: (topic: TopicToRaise): Request => sent(demo.draft.createTopic(topic)),
    quantityOf: (sku: string): number =>
      facts().lines.find(({ item }) => item.sku === sku)?.quantity ?? 0,
    lineOf: (sku: string) => {
      const line = facts().lines.find(({ item }) => item.sku === sku);
      if (line === undefined) throw new Error(`expected a ${sku} line`);
      return line.lineId;
    },
    /** The delay after which the simulated cashier acknowledges a card. */
    receive: (): Promise<void> => scheduler.advanceByAsync(RECEIPT_DELAY_MS),
    statuses: (): RequestStatus[] =>
      messages.flatMap((message) =>
        message.kind === 'announcement' && message.announcement.kind === 'requestStatus'
          ? [message.announcement.request.status]
          : [],
      ),
    problems: () => capture.records().filter((record) => Number(record['level']) >= 40),
  };
}
type Demo = Awaited<ReturnType<typeof openDemo>>;

describe('[F06] an addition in a solo demo', () => {
  it('[F06] is acknowledged by itself and approved at the signal: the item is on the bill, though it is not on the list', async () => {
    const demo = await openDemo();
    expect(SOLO_SCANS).not.toContain(ITEM.sku);
    const request = demo.add(2);
    expect(request).toMatchObject({ kind: 'addItem', quantity: 2, status: 'QUEUED' });
    await demo.receive();
    expect(demo.statuses()).toEqual(['QUEUED', 'DELIVERED']);
    expect(demo.quantityOf(ITEM.sku)).toBe(0);

    expect(demo.demo.signal('advance')).toEqual(OK);
    await demo.settle();
    expect(demo.demo.request.latest()).toMatchObject({
      requestId: request.requestId,
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: { activeLine: { quantity: 2 } },
    });
    expect(demo.statuses()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
    expect(demo.quantityOf(ITEM.sku)).toBe(2);
    expect(demo.facts().totalPaise).toBe(SAMPLE_PAISE + 2 * ITEM_PAISE);
    expect(demo.asked()).toEqual(['CardRendered', 'ApplyRequest']);

    // A further signal finds nothing that waits, and the checkout can be marked ready.
    expect(demo.demo.signal('advance')).toEqual(refused('nothingWaiting'));
    expect(demo.demo.signal('reviewTotal')).toEqual(OK);
    await demo.settle();
    expect(demo.facts()).toMatchObject({
      state: 'READY',
      totalPaise: SAMPLE_PAISE + 2 * ITEM_PAISE,
    });
    for (const type of demo.asked()) expect(SOLO_ACTION_TYPES).toContain(type);
    expect(demo.problems()).toEqual([]);
  });

  it('[F06] approved before its receipt was due: the receipt comes first, and there is one of each', async () => {
    const demo = await openDemo();
    demo.add(1);
    expect(demo.demo.signal('advance')).toEqual(OK);
    expect(demo.demo.signal('advance')).toEqual(OK);
    await demo.settle();
    await demo.receive();
    expect(demo.asked()).toEqual(['CardRendered', 'ApplyRequest']);
    expect(demo.quantityOf(ITEM.sku)).toBe(1);
  });

  it('[T02] gives the simulated cashier no scan of such an item, before, during or after it', async () => {
    const demo = await openDemo();
    const { authority } = demo;
    const { capability } = authority;
    const scan = () =>
      authority.act(capability, {
        type: 'Scan',
        generation: capability.scope.generation,
        sku: ITEM.sku,
      });
    const notAllowed = { outcome: 'rejected', reason: 'notAllowed' };
    expect(await scan()).toEqual(notAllowed);
    demo.add(1);
    expect(await scan()).toEqual(notAllowed);
    demo.demo.signal('advance');
    await demo.settle();
    expect(await scan()).toEqual(notAllowed);
    expect(demo.quantityOf(ITEM.sku)).toBe(1);
  });
});

describe('[T02] an item added by a request while the simulated cashier still has it to scan', () => {
  const COFFEE = 'COF-I';
  const RICE = 'RIC';
  const BREAD = 'BRD';
  /** The sample bill, in the order of its lines when nothing but the list was scanned. */
  const SAMPLE = [
    [COFFEE, 2],
    [RICE, 1],
    [BREAD, 1],
    [TEA, 1],
  ];
  const sorted = (bill: readonly (string | number)[][]) =>
    [...bill].sort(([a = ''], [b = '']) => String(a).localeCompare(String(b)));
  const expectTheSample = (demo: Demo): void => {
    expect(sorted(demo.bill())).toEqual(sorted(SAMPLE));
    expect(demo.facts().totalPaise).toBe(SAMPLE_PAISE);
    expect(demo.problems()).toEqual([]);
  };

  it('[T02] with no request the list is scanned whole, in its order, to the sample bill', async () => {
    const demo = await openDemo(0);
    expect(await demo.scanToTheEnd()).toBe(SOLO_SCANS.length);
    expect(demo.scanned()).toEqual(SOLO_SCANS);
    expect(demo.bill()).toEqual(SAMPLE);
    expectTheSample(demo);
  });

  it.each([0, 1, 2, 3, 4])(
    '[T02] a tea after %i scans, before its own: there is one tea at the end, and every other item was scanned in its order',
    async (before) => {
      const demo = await openDemo(before);
      await demo.added(1, TEA);
      expect(demo.quantityOf(TEA)).toBe(1);
      await demo.scanToTheEnd();
      expect(demo.scanned()).toEqual(SOLO_SCANS.slice(before, -1));
      expectTheSample(demo);
      expect(demo.demo.signal('reviewTotal')).toEqual(OK);
      await demo.settle();
      expect(demo.facts()).toMatchObject({ state: 'READY', totalPaise: SAMPLE_PAISE });
    },
  );

  it('[T02] when its scan was the last one to come, the checkout can be marked ready at once', async () => {
    const demo = await openDemo(4);
    expect(demo.demo.signal('reviewTotal')).toEqual(refused('stillScanning'));
    await demo.added(1, TEA);
    expect(demo.demo.signal('reviewTotal')).toEqual(OK);
    await demo.settle();
    expect(demo.facts()).toMatchObject({ state: 'READY', totalPaise: SAMPLE_PAISE });
    expect(demo.scanned()).toEqual([]);
  });

  it('[T02] an item that the list scans twice: one unit added leaves out one of its scans, two units both', async () => {
    const one = await openDemo(0);
    await one.added(1, COFFEE);
    await one.scanToTheEnd();
    expect(one.scanned()).toEqual([RICE, COFFEE, BREAD, TEA]);
    expectTheSample(one);

    const two = await openDemo(0);
    await two.added(2, COFFEE);
    await two.scanToTheEnd();
    expect(two.scanned()).toEqual([RICE, BREAD, TEA]);
    expectTheSample(two);
  });

  it('[T02] more units than the list still has scans of: they stay on the bill, and no scan of another item is left out', async () => {
    const demo = await openDemo(1);
    await demo.added(3, TEA);
    await demo.scanToTheEnd();
    expect(demo.scanned()).toEqual(SOLO_SCANS.slice(1, -1));
    expect(demo.quantityOf(TEA)).toBe(3);
    expect(demo.quantityOf(COFFEE)).toBe(2);
  });

  it('[T02] an item that the list does not have: added, and every scan of the list follows', async () => {
    const demo = await openDemo(2);
    await demo.added(1, ITEM.sku);
    await demo.scanToTheEnd();
    expect(demo.scanned()).toEqual(SOLO_SCANS.slice(2));
    expect(demo.facts().totalPaise).toBe(SAMPLE_PAISE + ITEM_PAISE);
  });

  it('[T02] once an item was scanned it is no addition any more, and the rest of the list is scanned as it is', async () => {
    const demo = await openDemo(1);
    expect(demo.demo.draft.createAddition({ ...ITEM, sku: COFFEE }, 1)).toEqual(
      refused('itemOnBill'),
    );
    await demo.scanToTheEnd();
    expect(demo.scanned()).toEqual(SOLO_SCANS.slice(1));
    expectTheSample(demo);
  });

  it('[T02] two additions, one after the other: each leaves out a scan of its own item', async () => {
    const demo = await openDemo(0);
    await demo.added(1, TEA);
    await demo.added(1, BREAD);
    await demo.scanToTheEnd();
    expect(demo.scanned()).toEqual([COFFEE, RICE, COFFEE]);
    expectTheSample(demo);
  });

  it('[T02] one that the caller withdrew, or that is only received, leaves out nothing', async () => {
    const demo = await openDemo(2);
    const { requestId } = demo.add(1, TEA);
    await demo.receive();
    expect(demo.demo.signal('scanNext')).toEqual(refused('requestOpen'));
    const version = demo.demo.request.latest()?.version;
    if (version === undefined) throw new Error('expected a request');
    expect(
      await demo.demo.request.withdraw(consentToWithdraw(CALL, requestId, version)),
    ).toMatchObject({ ok: true, value: { status: 'WITHDRAWN' } });
    await demo.scanToTheEnd();
    expect(demo.scanned()).toEqual(SOLO_SCANS.slice(2));
    expectTheSample(demo);
  });

  it('[T02] a topic leaves out nothing, also one about an item that is still to be scanned again', async () => {
    const demo = await openDemo(2);
    demo.raise({ topic: 'itemQuestion', lineId: demo.lineOf(COFFEE) });
    expect(demo.demo.signal('advance')).toEqual(OK);
    await demo.settle();
    await demo.scanToTheEnd();
    expect(demo.scanned()).toEqual(SOLO_SCANS.slice(2));
    expectTheSample(demo);
  });
});

const TOPICS: readonly [string, (demo: Demo) => TopicToRaise][] = [
  ['a topic about a line', (demo) => ({ topic: 'itemQuestion', lineId: demo.lineOf(TEA) })],
  ['a topic alone', () => ({ topic: 'bag', lineId: null })],
];

describe('[F06] a topic in a solo demo', () => {
  it.each(TOPICS)(
    '[F06] %s is acknowledged by itself and marked as seen at the signal, and the bill is as it was',
    async (_, topic) => {
      const demo = await openDemo();
      const before = demo.facts();
      const request = demo.raise(topic(demo));
      await demo.receive();
      expect(demo.demo.signal('advance')).toEqual(OK);
      await demo.settle();

      expect(demo.demo.request.latest()).toMatchObject({
        requestId: request.requestId,
        kind: 'topic',
        status: 'REVIEWED_NO_CHANGE',
        decision: 'reviewedNoChange',
      });
      expect(demo.statuses()).toEqual(['QUEUED', 'DELIVERED', 'REVIEWED_NO_CHANGE']);
      expect(demo.asked()).toEqual(['CardRendered', 'CloseReview']);
      const { revision, lines, totalPaise, changes } = demo.facts();
      expect({ revision, lines, totalPaise, changes }).toEqual({
        revision: before.revision,
        lines: before.lines,
        totalPaise: before.totalPaise,
        changes: before.changes,
      });
      expect(demo.problems()).toEqual([]);
    },
  );
});

describe('[F06] either of them while it is open in a solo demo', () => {
  const KINDS: readonly [string, (demo: Demo) => Request][] = [
    ['an addition', (demo) => demo.add(1)],
    ...TOPICS.map(([named, topic]): [string, (demo: Demo) => Request] => [
      named,
      (demo) => demo.raise(topic(demo)),
    ]),
  ];

  it.each(KINDS)(
    '[F06] %s holds up the review total, and without the signal the cashier only acknowledges it; the caller can withdraw it',
    async (_, send) => {
      const demo = await openDemo();
      const request = send(demo);
      expect(demo.demo.signal('reviewTotal')).toEqual(refused('requestOpen'));
      await demo.receive();
      await demo.receive();
      expect(demo.asked()).toEqual(['CardRendered']);
      const { requestId, version } = demo.demo.request.latest() ?? request;
      expect(
        await demo.demo.request.withdraw(consentToWithdraw(CALL, requestId, version)),
      ).toMatchObject({ ok: true, value: { status: 'WITHDRAWN' } });
      expect(demo.demo.signal('advance')).toEqual(refused('nothingWaiting'));
      expect(demo.demo.signal('reviewTotal')).toEqual(OK);
      await demo.settle();
      expect(demo.facts()).toMatchObject({ state: 'READY', totalPaise: SAMPLE_PAISE });
    },
  );

  it('[T02] a demo that ends while an addition is open leaves no timer, and nothing is asked of it again', async () => {
    const demo = await openDemo();
    demo.add(1);
    demo.demo.close();
    await demo.receive();
    expect(demo.asked()).toEqual([]);
    expect(demo.demo.draft.createAddition(ITEM, 1)).toEqual(refused('notLinked'));
    expect(demo.demo.draft.createTopic({ topic: 'bag', lineId: null })).toEqual(
      refused('notLinked'),
    );
  });
});
