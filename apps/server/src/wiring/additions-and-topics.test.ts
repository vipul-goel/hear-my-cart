/*
 * The two kinds of request that change no line, from the draft to the end, on a staffed lane: an
 * addition of an item of the store, which the cashier's approval puts on the bill, and a topic for
 * the cashier, which never writes there. The calls and the lanes are the app's own, composed over a
 * fake clock; each test drafts the request directly through the call's draft facade, sends it with a
 * consent like the consent gate's, and acts for the cashier through the cashier adapter. Every
 * command that reaches an executor is kept here, with the ledger that holds its one record.
 */
import {
  BASKET_MODES,
  BASKET_STATES,
  BASKET_STATE_CHANGE_REASONS,
  BLOCKED_CLOSE_ACTIONS,
  CARD_ACTIONS,
  CASHIER_DECISIONS,
  EVENT_KINDS,
  EXPIRED_REASONS,
  EventSchema,
  FAILED_REASONS,
  LANE_PAIRING_STATUSES,
  LINE_CHANGE_CAUSES,
  REQUEST_KINDS,
  REQUEST_STATUSES,
  REQUEST_TOPICS,
  RequestSchema,
  ServerEventSchema,
  VERIFIED_ORIGINS,
  isOpenRequestStatus,
  type CommandResult,
  type Event,
  type LineTopic,
  type Request,
  type RequestCard,
  type RequestStatus,
  type Sku,
} from '@hear-my-cart/contracts';
import { STANDARD_VARIANT } from '@hear-my-cart/domain/catalog';
import type { RegisterCommand } from '@hear-my-cart/domain/commands';
import type * as ExecutorModule from '@hear-my-cart/domain/executor';
import type {
  CommandExecutor,
  CommandLedger,
  ExecutorDeps,
  LedgerRecord,
} from '@hear-my-cart/domain/executor';
import { err } from '@hear-my-cart/domain/kernel';
import { PRE_APPROVAL_EXPIRY_MS, UNCERTAIN_AFTER_MS } from '@hear-my-cart/domain/requests';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { cardEventOf } from '../register/ws/frames.js';
import { expectQuietLines } from '../register/ws/test-support.js';
import { testCatalog } from '../services/bus/test-support.js';
import type { DraftFacts, TopicToRaise } from '../services/facade.js';
import {
  APPLIED,
  CALL_A,
  COFFEE,
  FILTER_COFFEE,
  LANE_A,
  TEA,
  createWiringWorld,
} from './test-support.js';

/** Every ledger and executor the register made, and every command handed to one. */
const probe = vi.hoisted(() => ({
  ledgers: [] as CommandLedger[],
  executors: [] as CommandExecutor[],
  commands: [] as RegisterCommand[],
}));

vi.mock('@hear-my-cart/domain/executor', async (importOriginal) => {
  const original = await importOriginal<typeof ExecutorModule>();
  return {
    ...original,
    createExecutor: (deps: ExecutorDeps): CommandExecutor => {
      const executor = original.createExecutor(deps);
      probe.ledgers.push(deps.ledger);
      probe.executors.push(executor);
      return Object.freeze({
        ...executor,
        execute(command: RegisterCommand, onRecorded?: (result: LedgerRecord) => void) {
          probe.commands.push(command);
          return executor.execute(command, onRecorded);
        },
      });
    },
  };
});

beforeEach(() => {
  probe.ledgers.length = 0;
  probe.executors.length = 0;
  probe.commands.length = 0;
});

const rejected = (reason: string): unknown => ({ outcome: 'rejected', reason });
const ITEM = { sku: FILTER_COFFEE, variant: STANDARD_VARIANT };
const TEA_NAME = 'Tea';

/* ------------------------------------------------------------------------------------------ *
 * Fixed words
 * ------------------------------------------------------------------------------------------ */

/** Every word that a card, an event or an announcement may carry. */
const FIXED_WORDS: ReadonlySet<string> = new Set([
  ...BASKET_MODES,
  ...BASKET_STATES,
  ...BASKET_STATE_CHANGE_REASONS,
  ...BLOCKED_CLOSE_ACTIONS,
  ...CARD_ACTIONS,
  ...CASHIER_DECISIONS,
  ...EVENT_KINDS,
  ...EXPIRED_REASONS,
  ...FAILED_REASONS,
  ...LANE_PAIRING_STATUSES,
  ...LINE_CHANGE_CAUSES,
  ...REQUEST_KINDS,
  ...REQUEST_STATUSES,
  ...REQUEST_TOPICS,
  ...VERIFIED_ORIGINS,
  // The names of a message, of a delivery of a card and of an announcement.
  ...['card', 'event', 'announcement', 'new', 'update'],
  ...['requestStatus', 'receiptOutstanding', 'approvedWaiting', 'closeBlocked'],
  ...['basketReady', 'laneEnded'],
  // The store's own words for its lane and its items.
  LANE_A,
  ...testCatalog().items.flatMap(({ sku, variant, name, size }) => [sku, variant, name, size]),
]);
/** The fields that hold an ID, each in the shape of one. */
const ID_FIELDS: ReadonlySet<string> = new Set([
  ...['requestId', 'basketId', 'lineId', 'eventId', 'commandId'],
]);
const ID = /^[A-Za-z0-9-]{1,64}$/;

/** The texts of a message that are neither a fixed word nor an ID. */
function otherTexts(value: unknown, field = ''): string[] {
  if (typeof value === 'string') {
    return FIXED_WORDS.has(value) || (ID_FIELDS.has(field) && ID.test(value)) ? [] : [value];
  }
  if (Array.isArray(value)) return value.flatMap((entry) => otherTexts(entry, field));
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([name, entry]) => otherTexts(entry, name));
}

/* ------------------------------------------------------------------------------------------ *
 * A call linked to lane A
 * ------------------------------------------------------------------------------------------ */

/** What a test looks at: a call linked to lane A with the sample on its bill, and no request yet. */
async function linkedCall() {
  const world = createWiringWorld();
  const at = world.openLane(LANE_A);
  const call = world.connect(CALL_A, 'a');
  await world.pair(LANE_A, call);
  await world.loadSample(LANE_A);
  probe.commands.length = 0;
  const from = world.timeline.length;
  const { draft, request } = call.facades;

  const basket = () => {
    const snapshot = world.services.store.current(LANE_A);
    if (snapshot === null) throw new Error('expected the basket');
    return snapshot.basket;
  };
  const opened = { revision: basket().revision, lines: basket().lines };

  const now = ({ requestId }: Request): Request => {
    const found = world.services.requests.request(at, requestId);
    if (found === null) throw new Error('expected the request');
    return found;
  };
  const submit = ({ draft: { draftId }, targetVersion }: DraftFacts) =>
    request.submit(world.consent(CALL_A, { kind: 'draft', draftId }, targetVersion));
  const sent = (facts: DraftFacts): Request => {
    const submitted = submit(facts);
    if (!submitted.ok) throw new Error(`expected a request, not ${submitted.error}`);
    return submitted.value;
  };
  const draftAddition = (quantity: number) => {
    const made = draft.createAddition(ITEM, quantity);
    if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
    return made.value;
  };
  const draftTopic = (topic: TopicToRaise) => {
    const made = draft.createTopic(topic);
    if (!made.ok) throw new Error(`expected a draft, not ${made.error}`);
    return made.value;
  };
  /** The messages the lane and the call got since the sample was loaded. */
  const messages = () => [
    ...world.laneMessages(LANE_A, from),
    ...world.callMessages(CALL_A, 'heard', from),
  ];
  const events = (): Event[] =>
    world
      .laneMessages(LANE_A, from)
      .flatMap((message) => (message.kind === 'event' ? [message.event] : []));
  const cards = (sentRequest: Request): RequestCard[] =>
    world.cardsOf(LANE_A, sentRequest.requestId, from);

  return {
    world,
    at,
    call,
    opened,
    basket,
    now,
    submit,
    draftAddition,
    draftTopic,
    events,
    cards,
    messages,
    add: (quantity: number): Request => sent(draftAddition(quantity)),
    raise: (topic: TopicToRaise): Request => sent(draftTopic(topic)),
    /** What the register has of the item of the additions, on the bill and off it. */
    itemLines: () => basket().lines.filter(({ sku }) => sku === FILTER_COFFEE),
    /** The cashier acts on a card at its version now. */
    press: (
      type: 'CardRendered' | 'Discuss' | 'ApplyRequest' | 'Decline' | 'CloseReview',
      of: Request,
    ): Promise<CommandResult> => world.onCard(LANE_A, type, now(of)),
    scan: (sku: Sku): Promise<CommandResult> => world.actNow(LANE_A, { type: 'Scan', sku }),
    withdraw: (of: Request) => {
      const { requestId, version } = now(of);
      return request.withdraw(world.consent(CALL_A, { kind: 'withdrawal', requestId }, version));
    },
    /** The statuses of a request, from the numbered events, the cards and what the call heard. */
    statuses: (of: Request): RequestStatus[] =>
      events().flatMap((event) =>
        event.kind === 'requestChanged' && event.requestId === of.requestId
          ? [event.payload.request.status]
          : [],
      ),
    cardStatuses: (of: Request): RequestStatus[] => cards(of).map(({ status }) => status),
    heard: (): string[] =>
      world.callMessages(CALL_A, 'heard', from).flatMap((message) => {
        if (message.kind !== 'announcement') return [];
        const { announcement } = message;
        return [
          announcement.kind === 'requestStatus' ? announcement.request.status : announcement.kind,
        ];
      }),
    /** The register commands handed to an executor for a request, none for a cashier's own. */
    commandsOf: ({ requestId }: Request): RegisterCommand[] =>
      probe.commands.filter((command) => command.requestId === requestId),
  };
}
type LinkedCall = Awaited<ReturnType<typeof linkedCall>>;

/**
 * Every event, card and announcement of the test passes its schema and carries no text but fixed
 * words, IDs and the store's own words for its items; and the log holds no line of any of them.
 */
function expectFixedWordsOnly({ world, messages, events }: LinkedCall): void {
  for (const event of events()) expect(EventSchema.safeParse(event).success).toBe(true);
  for (const message of messages()) {
    if (message.kind === 'card') {
      const frame = cardEventOf(message.delivery, message.card);
      expect(ServerEventSchema.parse(frame)).toEqual(frame);
    }
    if (message.kind === 'announcement' && message.announcement.kind === 'requestStatus') {
      const { request } = message.announcement;
      expect(RequestSchema.parse(request)).toEqual(request);
    }
    if (['card', 'event', 'announcement'].includes(message.kind)) {
      expect(otherTexts(message)).toEqual([]);
    }
  }
  expect(world.problems()).toEqual([]);
  expectQuietLines(world.capture, [LANE_A, FILTER_COFFEE, 'Filter coffee', TEA_NAME, '200 g']);
  const logged = world.capture.lines.join('');
  for (const word of ['addItem', ...REQUEST_TOPICS, ...REQUEST_STATUSES]) {
    expect(logged).not.toContain(`"${word}"`);
  }
}

/** Nothing of the bill changed since the sample was loaded, and no register command was asked for. */
function expectNothingWritten({ basket, opened, events }: LinkedCall): void {
  expect(probe.commands).toEqual([]);
  expect(basket().revision).toBe(opened.revision);
  expect(basket().lines).toEqual(opened.lines);
  expect(events().filter(({ kind }) => kind === 'lineChanged')).toEqual([]);
}

/* ------------------------------------------------------------------------------------------ *
 * Additions
 * ------------------------------------------------------------------------------------------ */

describe('[T07] an addition, from the draft to the bill', () => {
  it('[T07] is sent, shown, received and approved, and writes one line with one register command', async () => {
    const lane = await linkedCall();
    const request = lane.add(2);
    expect(request).toMatchObject({
      kind: 'addItem',
      ...ITEM,
      quantity: 2,
      status: 'QUEUED',
      sentAtRevision: lane.opened.revision,
      commandId: null,
      observed: null,
    });
    const [card] = lane.cards(request);
    if (card === undefined) throw new Error('expected a card');
    expect(cardEventOf('new', card)).toEqual({
      type: 'Card',
      card: {
        kind: 'addItem',
        requestId: request.requestId,
        generation: lane.at.generation,
        requestVersion: 1,
        itemName: 'Filter coffee',
        size: '200 g',
        unitPricePaise: 26_000,
        requestedQuantity: 2,
        status: 'QUEUED',
        origin: null,
        expiredReason: null,
        failedReason: null,
        actions: ['ApplyRequest', 'Discuss', 'Decline'],
      },
    });
    expect(await lane.press('CardRendered', request)).toEqual(APPLIED);
    expect(lane.now(request).status).toBe('DELIVERED');
    // Sent and received, and nothing of the bill has changed.
    expectNothingWritten(lane);

    expect(await lane.press('ApplyRequest', request)).toEqual(APPLIED);
    await lane.world.settle();

    const commands = lane.commandsOf(request);
    expect(probe.commands).toEqual(commands);
    expect(commands).toEqual([
      expect.objectContaining({ type: 'AddItem', ...ITEM, absoluteQuantity: 2, ...lane.at }),
    ]);
    const { commandId } = lane.now(request);
    expect(commands[0]?.commandId).toBe(commandId);
    const revision = lane.opened.revision + 1;
    expect(commandId === null ? null : probe.ledgers[0]?.get(commandId)).toEqual({
      outcome: 'applied',
      revision,
    });

    expect(lane.basket().revision).toBe(revision);
    expect(lane.basket().lines).toHaveLength(lane.opened.lines.length + 1);
    const [line] = lane.itemLines();
    expect(line).toMatchObject({ quantity: 2, unitPricePaise: 26_000, extendedNetPaise: 52_000 });
    expect(lane.now(request)).toMatchObject({
      status: 'VERIFIED',
      origin: 'COMMAND',
      observed: { revision, activeLine: { lineId: line?.lineId, quantity: 2, discountPaise: 0 } },
    });
    const path = ['QUEUED', 'DELIVERED', 'APPROVED_PENDING', 'VERIFIED'];
    expect(lane.statuses(request)).toEqual(path);
    expect(lane.cardStatuses(request)).toEqual(path);
    expect(lane.cards(request).at(-1)).toMatchObject({ origin: 'COMMAND', actions: [] });
    expect(lane.heard()).toEqual(['QUEUED', 'DELIVERED', 'VERIFIED']);
    expect(lane.events().filter(({ kind }) => kind === 'lineChanged')).toEqual([
      expect.objectContaining({
        payload: expect.objectContaining({
          cause: 'addItem',
          before: null,
          after: line,
        }) as unknown,
      }),
    ]);
    const view = lane.call.facades.query.view();
    expect(
      view.available && view.lines.find(({ item }) => item.sku === FILTER_COFFEE),
    ).toMatchObject({ quantity: 2, linePricePaise: 52_000 });
    expectFixedWordsOnly(lane);
  });

  it('[T07] two approvals at once, a later one and a replay of the command write no second time', async () => {
    const lane = await linkedCall();
    const request = lane.add(1);
    const pressed = lane.now(request);
    const both = await Promise.all([
      lane.world.onCard(LANE_A, 'ApplyRequest', pressed),
      lane.world.onCard(LANE_A, 'ApplyRequest', pressed),
    ]);
    expect(both[0]).toEqual(APPLIED);
    expect(both[1]).toMatchObject({ outcome: 'rejected' });
    await lane.world.settle();
    expect(lane.now(request).status).toBe('VERIFIED');
    expect(await lane.press('ApplyRequest', request)).toMatchObject({ outcome: 'rejected' });
    const commands = lane.commandsOf(request);
    expect(commands).toHaveLength(1);

    const [command] = commands;
    const [executor] = probe.executors;
    if (command === undefined || executor === undefined) throw new Error('expected one command');
    const after = lane.world.timeline.length;
    const first = executor.recorded(command.commandId);
    expect(await executor.execute(command)).toEqual(first);
    await lane.world.settle();

    expect(lane.world.timeline).toHaveLength(after);
    expect(lane.basket().revision).toBe(lane.opened.revision + 1);
    expect(lane.itemLines()).toEqual([expect.objectContaining({ quantity: 1 })]);
    expectFixedWordsOnly(lane);
  });

  it('[T07] a decision in discussion, and the cashier can still approve', async () => {
    const lane = await linkedCall();
    const request = lane.add(1);
    await lane.press('CardRendered', request);
    expect(await lane.press('Discuss', request)).toEqual(APPLIED);
    expect(lane.now(request)).toMatchObject({ status: 'DISCUSS', decision: 'discuss' });
    expectNothingWritten(lane);
    expect(await lane.press('ApplyRequest', request)).toEqual(APPLIED);
    await lane.world.settle();
    expect(lane.now(request)).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expectFixedWordsOnly(lane);
  });
});

describe('[T08] an approved addition whose write is not confirmed', () => {
  it('[T08] a write that was applied without an answer is UNCERTAIN at 10 s and VERIFIED from the bill', async () => {
    const lane = await linkedCall();
    const request = lane.add(2);
    lane.world.faults.setCommitFault(LANE_A, { kind: 'appliedUnconfirmed' });
    expect(await lane.press('ApplyRequest', request)).toEqual(APPLIED);
    await lane.world.advance(UNCERTAIN_AFTER_MS - 1);
    expect(lane.now(request).status).toBe('APPROVED_PENDING');
    await lane.world.advance(1);
    expect(lane.statuses(request)).toEqual(['QUEUED', 'APPROVED_PENDING', 'UNCERTAIN', 'VERIFIED']);
    expect(lane.heard()).toContain('approvedWaiting');
    expect(lane.commandsOf(request)).toHaveLength(1);
    expect(lane.itemLines()).toEqual([expect.objectContaining({ quantity: 2 })]);
    expectFixedWordsOnly(lane);
  });

  it('[T08] a write that was lost stays UNCERTAIN, is never sent again, and is settled by what comes on the bill', async () => {
    const lane = await linkedCall();
    const request = lane.add(1);
    lane.world.faults.setCommitFault(LANE_A, { kind: 'lost' });
    expect(await lane.press('ApplyRequest', request)).toEqual(APPLIED);
    await lane.world.advance(UNCERTAIN_AFTER_MS);
    await lane.world.advance(PRE_APPROVAL_EXPIRY_MS);
    expect(lane.now(request).status).toBe('UNCERTAIN');
    expect(lane.itemLines()).toEqual([]);
    expect(lane.commandsOf(request)).toHaveLength(1);

    lane.world.faults.clear(LANE_A);
    expect(await lane.scan(FILTER_COFFEE)).toEqual(APPLIED);
    expect(lane.now(request)).toMatchObject({
      status: 'VERIFIED',
      observed: { activeLine: { quantity: 1 } },
    });
    expect(lane.commandsOf(request)).toHaveLength(1);
    expect(lane.itemLines()).toHaveLength(1);
    expectFixedWordsOnly(lane);
  });

  it('[T08] a write the register refuses ends FAILED, and no line is made', async () => {
    const lane = await linkedCall();
    const request = lane.add(1);
    lane.world.faults.setCommitFault(LANE_A, { kind: 'reject', rejection: 'amountUnsafe' });
    expect(await lane.press('ApplyRequest', request)).toEqual(APPLIED);
    await lane.world.settle();
    const { status, failedReason } = lane.now(request);
    expect(status).toBe('FAILED');
    expect(failedReason).not.toBeNull();
    expect(lane.itemLines()).toEqual([]);
    expectFixedWordsOnly(lane);
  });
});

describe('[T09] the cashier puts the item on the bill by hand', () => {
  it.each([
    [1, 'VERIFIED', 'MANUAL'],
    [2, 'STALE', null],
  ] as const)(
    '[T09] one scan before the approval of %i is %s, and the approval after it writes nothing',
    async (quantity, status, origin) => {
      const lane = await linkedCall();
      const request = lane.add(quantity);
      await lane.press('CardRendered', request);
      const shown = lane.now(request);
      expect(await lane.scan(FILTER_COFFEE)).toEqual(APPLIED);

      expect(lane.now(request)).toMatchObject({
        status,
        origin,
        commandId: null,
        observed: { activeLine: { quantity: 1 } },
      });
      expect(await lane.world.onCard(LANE_A, 'ApplyRequest', shown)).toMatchObject({
        outcome: 'rejected',
      });
      await lane.world.settle();
      expect(lane.commandsOf(request)).toEqual([]);
      expect(lane.itemLines()).toEqual([expect.objectContaining({ quantity: 1 })]);
      expect(lane.heard()).toEqual(['QUEUED', 'DELIVERED', status]);
      expectFixedWordsOnly(lane);
    },
  );

  it.each([
    ['a scan just before the approval', 1, 'VERIFIED', true],
    ['a scan just before the approval', 2, 'STALE', true],
    ['a scan just after the approval', 1, 'VERIFIED', false],
    ['a scan just after the approval', 2, 'STALE', false],
  ] as const)(
    '[T09] %s of %i: one line, never two, and the request is %s by the cashier’s hand',
    async (_, quantity, status, scanFirst) => {
      const lane = await linkedCall();
      const request = lane.add(quantity);
      await lane.press('CardRendered', request);
      const shown = lane.now(request);
      // Both are pressed before either has taken effect: they wait in the lane's one queue.
      const approve = () => lane.world.onCard(LANE_A, 'ApplyRequest', shown);
      const scan = () => lane.scan(FILTER_COFFEE);
      const answers = scanFirst
        ? await Promise.all([scan(), approve()])
        : await Promise.all([approve(), scan()]);
      await lane.world.settle();

      expect(answers[0]).toEqual(APPLIED);
      // An approval behind the scan meets a request that the scan has settled; an approval before it
      // is taken, and its write is refused once the scan is on the bill.
      if (scanFirst) expect(answers[1]).toMatchObject({ outcome: 'rejected' });
      else expect(answers[1]).toEqual(APPLIED);
      expect(lane.commandsOf(request)).toHaveLength(scanFirst ? 0 : 1);
      expect(lane.itemLines()).toEqual([expect.objectContaining({ quantity: 1 })]);
      expect(lane.now(request)).toMatchObject({
        status,
        origin: status === 'VERIFIED' ? 'MANUAL' : null,
        observed: { activeLine: { quantity: 1 } },
      });
      expect(lane.basket().revision).toBe(lane.opened.revision + 1);
      expectFixedWordsOnly(lane);
    },
  );

  it('[T09] a scan after the write adds one to the same line, and the request stays VERIFIED', async () => {
    const lane = await linkedCall();
    const request = lane.add(2);
    await lane.press('ApplyRequest', request);
    await lane.world.settle();
    const settled = lane.now(request);
    expect(settled.status).toBe('VERIFIED');
    expect(await lane.scan(FILTER_COFFEE)).toEqual(APPLIED);
    expect(lane.itemLines()).toEqual([expect.objectContaining({ quantity: 3 })]);
    expect(lane.now(request)).toEqual(settled);
  });

  it('[T09] a change of another line leaves the request open and the same', async () => {
    const lane = await linkedCall();
    const request = lane.add(1);
    await lane.press('CardRendered', request);
    const before = lane.now(request);
    expect(await lane.scan(TEA)).toEqual(APPLIED);
    expect(lane.now(request)).toEqual(before);
    expect(await lane.press('ApplyRequest', request)).toEqual(APPLIED);
    await lane.world.settle();
    expect(lane.now(request)).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
  });
});

describe('[T06] the item of an addition comes on the bill before the request is sent', () => {
  it('[T06] between the draft and the consent there is no target left to consent to, and nothing is sent', async () => {
    const lane = await linkedCall();
    const facts = lane.draftAddition(1);
    const { draft } = lane.call.facades;
    expect(draft.targetVersion(facts.draft.draftId)).toBe(facts.targetVersion);

    expect(await lane.scan(FILTER_COFFEE)).toEqual(APPLIED);

    expect(draft.targetVersion(facts.draft.draftId)).toBeNull();
    expect(lane.world.services.requests.openRequest(lane.at)).toBeNull();
    expect(lane.messages().filter(({ kind }) => kind === 'card')).toEqual([]);
    expect(draft.createAddition(ITEM, 1)).toEqual(err('itemOnBill'));
    expectFixedWordsOnly(lane);
  });

  it('[T06] between the consent and the submit the answer is targetChanged: no request, no card, one line', async () => {
    const lane = await linkedCall();
    const facts = lane.draftAddition(1);
    const { draftId } = facts.draft;
    const consent = lane.world.consent(CALL_A, { kind: 'draft', draftId }, facts.targetVersion);
    expect(await lane.scan(FILTER_COFFEE)).toEqual(APPLIED);
    const from = lane.world.timeline.length;

    expect(lane.call.facades.request.submit(consent)).toEqual(err('targetChanged'));
    await lane.world.settle();

    expect(lane.world.services.requests.openRequest(lane.at)).toBeNull();
    expect(lane.world.services.requests.openCards(LANE_A)).toEqual([]);
    expect(lane.world.timeline).toHaveLength(from);
    expect(lane.itemLines()).toEqual([expect.objectContaining({ quantity: 1 })]);
    // The same consent sends nothing later either.
    expect(lane.call.facades.request.submit(consent)).toEqual(err('notConsented'));
    expectFixedWordsOnly(lane);
  });

  it('[T06] a consent for another number than the draft is bound to sends neither kind', async () => {
    const lane = await linkedCall();
    for (const facts of [
      () => lane.draftAddition(1),
      () => lane.draftTopic({ topic: 'bag', lineId: null }),
    ]) {
      const made = facts();
      expect(lane.submit({ ...made, targetVersion: made.targetVersion + 1 })).toEqual(
        err('targetChanged'),
      );
    }
    expect(lane.world.services.requests.openRequest(lane.at)).toBeNull();
    expectNothingWritten(lane);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Topics
 * ------------------------------------------------------------------------------------------ */

const TOPICS: readonly {
  readonly named: string;
  readonly topic: (lane: LinkedCall) => TopicToRaise;
  readonly card: (lane: LinkedCall) => object;
}[] = [
  {
    named: 'a topic about a line',
    topic: ({ world }) => ({
      topic: 'itemQuestion' satisfies LineTopic,
      lineId: world.line(LANE_A, TEA).lineId,
    }),
    card: ({ world }) => {
      const { lineId } = world.line(LANE_A, TEA);
      return { topic: 'itemQuestion', itemName: TEA_NAME, size: '250 g', lineId };
    },
  },
  {
    named: 'a topic alone',
    topic: () => ({ topic: 'packingHelp', lineId: null }),
    card: () => ({ topic: 'packingHelp' }),
  },
];

describe.each(TOPICS)('[F06] $named, from the draft to the end', ({ topic, card }) => {
  it('[F06] is sent and shown, discussed and marked as done, and the bill is as it was', async () => {
    const lane = await linkedCall();
    const shows = card(lane);
    const request = lane.raise(topic(lane));
    expect(request).toMatchObject({ kind: 'topic', status: 'QUEUED', version: 1 });
    const [shown] = lane.cards(request);
    if (shown === undefined) throw new Error('expected a card');
    expect(cardEventOf('new', shown)).toEqual({
      type: 'Card',
      card: {
        kind: 'topic',
        ...shows,
        requestId: request.requestId,
        generation: lane.at.generation,
        requestVersion: 1,
        status: 'QUEUED',
        origin: null,
        expiredReason: null,
        failedReason: null,
        actions: ['CloseReview', 'Discuss', 'Decline'],
      },
    });

    expect(await lane.press('CardRendered', request)).toEqual(APPLIED);
    expect(await lane.press('Discuss', request)).toEqual(APPLIED);
    expect(lane.now(request)).toMatchObject({ status: 'DISCUSS', decision: 'discuss' });
    expect(await lane.press('CloseReview', request)).toEqual(APPLIED);

    expect(lane.now(request)).toMatchObject({
      status: 'REVIEWED_NO_CHANGE',
      decision: 'reviewedNoChange',
    });
    const path = ['QUEUED', 'DELIVERED', 'DISCUSS', 'REVIEWED_NO_CHANGE'];
    expect(lane.statuses(request)).toEqual(path);
    expect(lane.cardStatuses(request)).toEqual(path);
    expect(lane.heard()).toEqual(path);
    expect(lane.cards(request).at(-1)).toMatchObject({ actions: [] });
    expect(lane.world.services.requests.openRequest(lane.at)).toBeNull();
    expectNothingWritten(lane);
    expectFixedWordsOnly(lane);
  });

  it('[F06] an approval of it is refused and changes nothing', async () => {
    const lane = await linkedCall();
    const request = lane.raise(topic(lane));
    await lane.press('CardRendered', request);
    const before = lane.now(request);
    const from = lane.world.timeline.length;
    expect(await lane.press('ApplyRequest', request)).toEqual(rejected('notAllowed'));
    await lane.world.advance(UNCERTAIN_AFTER_MS);
    expect(lane.now(request)).toEqual(before);
    expect(lane.world.timeline).toHaveLength(from);
    expectNothingWritten(lane);
  });
});

describe('[T09] the line of a topic changes and goes while the topic is open', () => {
  it('[T09] the topic is not ended or changed by it, and its card still names the item', async () => {
    const lane = await linkedCall();
    const { lineId } = lane.world.line(LANE_A, TEA);
    const request = lane.raise({ topic: 'itemReplacement', lineId });
    await lane.press('CardRendered', request);
    const before = lane.now(request);
    const shown = lane.cards(request);

    for (const absoluteQuantity of [3, 0]) {
      expect(
        await lane.world.actNow(LANE_A, {
          type: 'SetQuantity',
          lineId,
          expectedLineVersion: lane.world.line(LANE_A, TEA).version,
          absoluteQuantity,
        }),
      ).toEqual(APPLIED);
      await lane.world.settle();
      expect(lane.now(request)).toEqual(before);
      expect(lane.cards(request)).toEqual(shown);
      expect(lane.world.services.requests.openCards(LANE_A)).toEqual([
        expect.objectContaining({ itemName: TEA_NAME, lineId, status: 'DELIVERED' }),
      ]);
    }

    expect(await lane.press('CloseReview', request)).toEqual(APPLIED);
    expect(lane.cards(request).at(-1)).toMatchObject({
      itemName: TEA_NAME,
      status: 'REVIEWED_NO_CHANGE',
    });
    // The two register commands are the cashier's own.
    expect(probe.commands.map(({ type, requestId }) => [type, requestId])).toEqual([
      ['SetQuantity', null],
      ['SetQuantity', null],
    ]);
    expectFixedWordsOnly(lane);
  });
});

/* ------------------------------------------------------------------------------------------ *
 * Both
 * ------------------------------------------------------------------------------------------ */

const KINDS: readonly {
  readonly named: string;
  readonly send: (lane: LinkedCall) => Request;
}[] = [
  { named: 'an addition', send: (lane) => lane.add(2) },
  ...TOPICS.map(({ named, topic }) => ({
    named,
    send: (lane: LinkedCall) => lane.raise(topic(lane)),
  })),
];

describe.each(KINDS)('[F06] the other ends of $named', ({ send }) => {
  const ENDS: readonly [
    string,
    (lane: LinkedCall, request: Request) => Promise<unknown>,
    RequestStatus,
    string | null,
  ][] = [
    [
      'a decline',
      async (lane, request) => {
        expect(await lane.press('Decline', request)).toEqual(APPLIED);
      },
      'DECLINED',
      null,
    ],
    [
      'a withdrawal',
      async (lane, request) => {
        expect(await lane.withdraw(request)).toMatchObject({
          ok: true,
          value: { status: 'WITHDRAWN' },
        });
      },
      'WITHDRAWN',
      null,
    ],
    [
      '120 seconds without a decision',
      async (lane, request) => {
        await lane.world.advance(PRE_APPROVAL_EXPIRY_MS - 1);
        expect(isOpenRequestStatus(lane.now(request).status)).toBe(true);
        await lane.world.advance(1);
      },
      'EXPIRED',
      'timeout',
    ],
    [
      'the end of the call',
      async (lane) => {
        lane.world.hangUp(lane.call);
        await lane.world.settle();
      },
      'EXPIRED',
      'callEnded',
    ],
    [
      'a reset of the lane',
      async (lane) => {
        expect(await lane.world.actNow(LANE_A, { type: 'Reset' })).toEqual(APPLIED);
      },
      'EXPIRED',
      'laneReset',
    ],
    [
      'the end of a checkout that was not ready',
      async (lane) => {
        expect(await lane.world.actNow(LANE_A, { type: 'End', state: 'SCANNING' })).toEqual(
          APPLIED,
        );
      },
      'EXPIRED',
      'laneCancelled',
    ],
  ];

  it.each(ENDS)(
    '[F06] %s ends it, its last card says so, and nothing was written',
    async (_, end, status, expiredReason) => {
      const lane = await linkedCall();
      const request = send(lane);
      await lane.press('CardRendered', request);
      await end(lane, request);

      expect(lane.now(request)).toMatchObject({ status, expiredReason });
      expect(lane.statuses(request)).toEqual(['QUEUED', 'DELIVERED', status]);
      expect(lane.cards(request).at(-1)).toMatchObject({ status, expiredReason, actions: [] });
      expect(probe.commands).toEqual([]);
      expect(lane.events().filter(({ kind }) => kind === 'lineChanged')).toEqual([]);
      expect(await lane.press('Decline', request)).toMatchObject({ outcome: 'rejected' });
      await lane.world.advance(PRE_APPROVAL_EXPIRY_MS);
      expect(lane.now(request).status).toBe(status);
      expect(lane.itemLines()).toEqual([]);
      expectFixedWordsOnly(lane);
    },
  );

  it('[T09] while it is open the cashier cannot mark the checkout ready, and can once it has ended', async () => {
    const lane = await linkedCall();
    const request = send(lane);
    const ready = () => lane.world.actNow(LANE_A, { type: 'Ready' });
    expect(await ready()).toEqual(rejected('requestOpen'));
    expect(await ready()).toEqual(rejected('requestOpen'));
    expect(lane.basket().state).toBe('SCANNING');
    expect(lane.now(request)).toEqual(request);
    expect(lane.heard()).toEqual(['QUEUED', 'closeBlocked']);
    expectNothingWritten(lane);

    expect(await lane.press('Decline', request)).toEqual(APPLIED);
    expect(await ready()).toEqual(APPLIED);
    expect(lane.basket().state).toBe('READY');
    expectFixedWordsOnly(lane);
  });

  it('[T09] sent after the checkout was marked ready, it keeps the cashier from ending the checkout until it has ended', async () => {
    const lane = await linkedCall();
    expect(await lane.world.actNow(LANE_A, { type: 'Ready' })).toEqual(APPLIED);
    const request = send(lane);
    const end = () => lane.world.actNow(LANE_A, { type: 'End', state: 'READY' });
    expect(await end()).toEqual(rejected('requestOpen'));
    expect(lane.basket().state).toBe('READY');
    expect(lane.now(request)).toEqual(request);
    expect(probe.commands).toEqual([]);

    expect(await lane.withdraw(request)).toMatchObject({ ok: true });
    expect(await end()).toEqual(APPLIED);
    expect(lane.basket().state).toBe('CLOSED');
    expectFixedWordsOnly(lane);
  });

  it('[F05] while it is open the call can send nothing else, and can once it has ended', async () => {
    const lane = await linkedCall();
    const request = send(lane);
    const { draft } = lane.call.facades;
    const coffee = lane.world.line(LANE_A, COFFEE).lineId;
    expect(draft.create(coffee, { kind: 'remove' })).toEqual(err('requestOpen'));
    expect(draft.createAddition(ITEM, 1)).toEqual(err('requestOpen'));
    expect(draft.createTopic({ topic: 'wait', lineId: null })).toEqual(err('requestOpen'));
    expect(lane.call.facades.request.open()).toEqual(request);
    expect(await lane.withdraw(request)).toMatchObject({ ok: true });
    expect(draft.create(coffee, { kind: 'remove' }).ok).toBe(true);
  });
});

describe('[F06] the close of a review is not for an addition', () => {
  it('[F06] it is refused and changes nothing', async () => {
    const lane = await linkedCall();
    const request = lane.add(1);
    await lane.press('CardRendered', request);
    const before = lane.now(request);
    const from = lane.world.timeline.length;
    expect(await lane.press('CloseReview', request)).toEqual(rejected('notAllowed'));
    await lane.world.settle();
    expect(lane.now(request)).toEqual(before);
    expect(lane.world.timeline).toHaveLength(from);
    expectNothingWritten(lane);
  });
});
