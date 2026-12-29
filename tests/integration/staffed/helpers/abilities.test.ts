import { describe, expect, it, vi } from 'vitest';

import { SAY_YES_OR_NO } from '../t06-spoken-support.js';
import {
  APPLIED,
  APPROVED_WAITING,
  BREAD_PRICE,
  BREAD_PRICE_REVIEWED,
  CODE_NOT_ACCEPTED,
  CODE_PROMPT,
  CONNECTION_LOST,
  DISCUSS_LINE,
  FEED_LOST,
  ITEMS,
  LANE_RESET,
  NO_BREAD,
  NUMBER_B,
  NUMBER_C,
  ONE_COFFEE,
  ONE_FILTER_COFFEE,
  ON_SCREEN,
  PLAYBACK_UNCERTAIN,
  RECEIPT_OUTSTANDING,
  RECOVERY_PROMPT,
  RECOVERY_PROMPT_WITH_KEYS,
  RICE_DISCOUNT,
  SENDING,
  TOTAL_A,
  TOTAL_AFTER_GAP,
  TOTAL_STALE,
  TWO_PACKETS_SHOWN,
  UNCERTAIN_LINE,
  aboutItem,
  askAndSend,
  askFor,
  billNowShows,
  closedAsStale,
  declined,
  expectNothingCrossed,
  expectOutcomeOnce,
  expectUntouched,
  expired,
  inventedItemAnswer,
  malformedAnswer,
  markLane,
  menuActions,
  menuItem,
  menuOpened,
  openParty,
  openTwoLanes,
  registerRejected,
  removedFromBill,
  requestLane,
  riceDiscountApplied,
  totalLine,
  unreachableAnswer,
  type HangUp,
} from './index.js';

/* What else the helpers can do to a checkout, each ability used once (docs/TEST_PLAN.md). */

/** Said once when a question has had no answer for this long (docs/FEATURES.md, section 6.8). */
const ONE_MOMENT = 'One moment.';
const ONE_MOMENT_AFTER_MS = 1_500;

describe('[T07] receipts', () => {
  it('[T07] a receipt sent by hand decides when the caller hears that the request is on the screen', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    a.cashier.receipts = 'manual';
    const card = await askAndSend(world, a, ONE_COFFEE);
    expect(card.status).toBe('QUEUED');
    await world.pass(5_000);
    expect(a.caller.heard()).toEqual([RECEIPT_OUTSTANDING]);
    expect(await a.cashier.rendered(card)).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([ON_SCREEN]);
    await a.cashier.rendered(card);
    expect(a.caller.heard(), 'a second receipt says nothing').toEqual([]);

    // The card of lane A, reported by the cashier of lane B.
    expect((await b.cashier.rendered(card)).outcome).not.toBe('applied');
    expectUntouched(bystander, a);
  });

  it('[T07] a receipt the server loses, and one it holds back', async () => {
    const { world, a } = await openTwoLanes();
    world.setReceiptFault(a.cashier, { kind: 'drop' });
    await askAndSend(world, a, ONE_COFFEE);
    expect(a.cashier.card().status).toBe('QUEUED');
    world.setReceiptFault(a.cashier, { kind: 'delay', delayMs: 1_000 });
    const late = a.cashier.post(a.cashier.commands.cardRendered());
    await world.pass(999);
    expect(a.caller.heard()).toEqual([]);
    await world.pass(1);
    expect(await late.done()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([ON_SCREEN]);
  });

  it('[T07] a receipt the server loses without the test having asked for it fails the step that sends a request, also once a fault the test set is cleared', async () => {
    const { world, a, b } = await openTwoLanes();
    // Not through the world, so nothing the test has set up accounts for the missing line.
    world.services.faults?.setReceiptFault(a.cashier.lane, { kind: 'drop' });
    await expect(askAndSend(world, a, ONE_COFFEE)).rejects.toThrow(/what is said of the screen/);
    expect(a.cashier.card().status).toBe('QUEUED');

    world.setReceiptFault(b.cashier, { kind: 'drop' });
    world.clearFaults(b.cashier);
    world.services.faults?.setReceiptFault(b.cashier.lane, { kind: 'drop' });
    await expect(askAndSend(world, b, ONE_FILTER_COFFEE)).rejects.toThrow(
      /what is said of the screen/,
    );
    // Lane B's readback took longer to play than the caller of lane A waits for the screen.
    expect(a.caller.heard()).toEqual([RECEIPT_OUTSTANDING]);
  });
});

describe('[T09] one approval sent more than once', () => {
  it('[T09] two approvals at once, and one approval sent again under its own ID, are one write', async () => {
    const { world, a } = await openTwoLanes();
    const card = await askAndSend(world, a, ONE_COFFEE);
    const before = a.cashier.writes().length;
    const approve = a.cashier.commands.applyRequest(card);
    const first = a.cashier.post(approve);
    const second = a.cashier.post(approve);
    const again = a.cashier.post(approve, { actionId: first.actionId });
    expect(await first.done()).toEqual(APPLIED);
    expect((await second.done()).outcome).not.toBe('applied');
    expect(await again.done()).toEqual(await first.done());
    await world.settle();
    expect(a.cashier.writes().length - before).toBe(1);
    await a.caller.hearOut();
    expect(a.caller.heard()).toEqual([billNowShows('one packet', 90_000)]);
  });
});

describe('[T01] both lanes at once', () => {
  it('[T01] the requests of both lanes at once stay apart, in a second tab as well', async () => {
    const { world, a, b } = await openTwoLanes();
    const tab = await a.cashier.openTab();
    await askFor(world, a, NO_BREAD);
    await askFor(world, b, ONE_FILTER_COFFEE);
    await a.caller.hearReadbackOut();
    await b.caller.hearReadbackOut();
    // The first caller said nothing while the second one heard the readback out.
    expect(a.caller.heard()).toEqual([SAY_YES_OR_NO]);
    a.caller.relay.press('1');
    b.caller.relay.press('1');
    await world.settle();
    expect(a.caller.heard()).toEqual([SENDING, ON_SCREEN]);
    expect(b.caller.heard()).toEqual([SENDING, ON_SCREEN]);
    await a.caller.hearOut();
    await b.caller.hearOut();
    expect(tab.card().requestId).toBe(a.cashier.card().requestId);

    expect(await tab.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, removedFromBill('Bread', 104_000));
    expect(await b.cashier.decline()).toEqual(APPLIED);
    expect(b.caller.heard()).toEqual([declined('filter coffee', TWO_PACKETS_SHOWN)]);
    expectNothingCrossed(world, a, b);
    expectNothingCrossed(world, b, a);
  });
});

describe('[T09] commands that are not of the present', () => {
  it('[T09][T01] a foreign card, an old version and a frame that is no command change nothing', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const old = a.cashier.commands.setQuantity(ITEMS.bread, 3);
    const card = await askAndSend(world, a, ONE_COFFEE);
    expect((await b.cashier.approve(card)).outcome).toBe('rejected');
    expect((await b.cashier.act(old)).outcome).toBe('rejected');
    expectUntouched(bystander, a);

    expect(await a.cashier.setQuantity(ITEMS.bread, 2)).toEqual(APPLIED);
    expect((await a.cashier.act(old)).outcome).toBe('rejected');
    a.cashier.sendRaw('not a command');
    await world.settle();
    expect(a.cashier.framesOf('Error')).toHaveLength(1);
    expect(a.cashier.quantityOf(ITEMS.bread)).toBe(2);
  });
});

describe('[T10] the ways a request ends', () => {
  it('[T10] the rice offer, a review with no change, the check with the shopper, and a change by hand', async () => {
    const { world, a } = await openTwoLanes();
    await askAndSend(world, a, RICE_DISCOUNT);
    await a.caller.hearOut();
    expect(await a.cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, riceDiscountApplied(110_000));

    await askAndSend(world, a, BREAD_PRICE);
    await a.caller.hearOut();
    expect(await a.cashier.discuss()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([DISCUSS_LINE]);
    await a.caller.hearOut();
    expect(await a.cashier.closeReview()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([BREAD_PRICE_REVIEWED]);
    await a.caller.hearOut();

    await askAndSend(world, a, ONE_COFFEE);
    await a.caller.hearOut();
    expect(await a.cashier.setQuantity(ITEMS.coffee, 3)).toEqual(APPLIED);
    await world.pass(world.config.timing.coalesceMs);
    expect(a.caller.heard()).toEqual([closedAsStale('instant coffee')]);
  });
});

describe('[T11] a request that expires', () => {
  it('[T11] two minutes with no decision', async () => {
    const { world, a } = await openTwoLanes();
    await askAndSend(world, a, ONE_COFFEE);
    const sentAt = world.scheduler.now();
    await a.caller.hearOut();
    await world.passUntil(sentAt + 120_000 - 1);
    expect(a.caller.heard()).toEqual([]);
    await world.pass(1);
    expect(a.caller.heard()).toEqual([expired('instant coffee')]);
    expect(a.cashier.card().status).toBe('EXPIRED');
  });
});

describe('[T08] the faults of a write', () => {
  it('[T08] a write held back, refused, or lost', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    const card = await askAndSend(world, a, ONE_COFFEE);
    await a.caller.hearOut();
    world.setCommitFault(a.cashier, { kind: 'delay', delayMs: 1_000 });
    const before = a.cashier.writes().length;
    expect(await a.cashier.approve(card), 'an approval is answered before its write').toEqual(
      APPLIED,
    );
    const byHand = a.cashier.post(a.cashier.commands.setQuantity(ITEMS.tea, 2));
    await world.pass(999);
    expect(byHand.result()).toBeNull();
    expect(a.cashier.writes().length).toBe(before);
    expect(a.caller.heard()).toEqual([]);
    await world.pass(1);
    expect(a.cashier.writes().length).toBe(before + 1);
    await world.pass(1_000);
    expect(await byHand.done()).toEqual(APPLIED);
    expect(a.cashier.writes().length).toBe(before + 2);
    await world.pass(world.config.timing.coalesceMs);
    expect(a.caller.heard()).toEqual([billNowShows('one packet', 90_000)]);
    await a.caller.hearEverythingOut();
    expect(a.caller.heard(), 'the new total, with the tea').toEqual([totalLine(106_000)]);

    world.setCommitFault(a.cashier, { kind: 'reject', rejection: 'lineNotFound' });
    await askAndSend(world, a, NO_BREAD);
    await a.caller.hearOut();
    await a.cashier.approve();
    await world.pass(world.config.timing.coalesceMs);
    expect(a.caller.heard()).toEqual([registerRejected('bread')]);
    expect(a.cashier.card().status).toBe('FAILED');
    await a.caller.hearOut();

    world.setCommitFault(a.cashier, { kind: 'lost' });
    await askAndSend(world, a, NO_BREAD);
    await a.caller.hearOut();
    await a.cashier.approve();
    await world.pass(10_000);
    expect(a.caller.heard()).toEqual([APPROVED_WAITING, UNCERTAIN_LINE]);
    expect(a.cashier.card().status).toBe('UNCERTAIN');
    expect(a.cashier.quantityOf(ITEMS.bread)).toBe(1);
    world.clearFaults(a.cashier);
    expectUntouched(bystander, a);
  });
});

describe('[T12] the language model', () => {
  it('[T12][T04] an answer past the time limit, a malformed one, an invented item and no service each prepare nothing', async () => {
    const { world, a } = await openTwoLanes();
    const { modelTimeoutMs } = world.config.timing;
    const remove = NO_BREAD.words;

    world.model.timesOutWhenAsked(remove);
    expect(await a.caller.say(remove)).toEqual([]);
    await world.pass(ONE_MOMENT_AFTER_MS - 1);
    expect(a.caller.heard()).toEqual([]);
    await world.pass(1);
    expect(a.caller.heard()).toEqual([ONE_MOMENT]);
    await world.pass(modelTimeoutMs - ONE_MOMENT_AFTER_MS - 1);
    expect(a.caller.heard()).toEqual([]);
    await world.pass(1);
    expect(a.caller.heard()).toEqual([RECOVERY_PROMPT]);
    for (const answer of [
      malformedAnswer(),
      inventedItemAnswer((ref) => ({ kind: 'removeDraft', ref })),
      unreachableAnswer(),
    ]) {
      await a.caller.hearOut();
      world.model.whenAsked(remove, answer);
      expect(await a.caller.say(remove)).toEqual([RECOVERY_PROMPT_WITH_KEYS]);
    }
    expect(world.model.asked()).toHaveLength(4);
    expect(a.cashier.cards()).toEqual([]);

    expect(await a.caller.press('#')).toEqual([menuOpened('Instant coffee, two packets')]);
    await a.caller.hearEverythingOut();
    expect(await a.caller.press('2')).toEqual([menuItem('Rice, one bag')]);
  });

  it('[T12] an answer that arrives inside the limit prepares its request when it comes', async () => {
    const { world, a } = await openTwoLanes();
    const bread = aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref }), { delayMs: 2_000 });
    world.model.whenAsked(NO_BREAD.words, bread);
    expect(await a.caller.say(NO_BREAD.words)).toEqual([]);
    await world.pass(ONE_MOMENT_AFTER_MS - 1);
    expect(a.caller.heard()).toEqual([]);
    await world.pass(1);
    expect(a.caller.heard()).toEqual([ONE_MOMENT]);
    await world.pass(1_999 - ONE_MOMENT_AFTER_MS);
    expect(a.caller.heard()).toEqual([]);
    await world.pass(1);
    expect(a.caller.heard()).toEqual([NO_BREAD.readback]);
    expect(await a.caller.press('1'), 'a 1 during the readback').toEqual([]);
    expect(a.cashier.cards()).toEqual([]);
  });

  it('[T12] an answer that comes although the question was given up reaches the call and is not used; without that, or past the time limit, none arrives', async () => {
    const { world, a } = await openTwoLanes();
    const { caller } = a;
    const remove = NO_BREAD.words;
    const { modelTimeoutMs } = world.config.timing;
    for (const { delayMs, evenIfAbandoned, late } of [
      { delayMs: 2_000, evenIfAbandoned: true, late: [remove] },
      { delayMs: 2_000, evenIfAbandoned: false, late: [] },
      { delayMs: modelTimeoutMs + 1_000, evenIfAbandoned: true, late: [] },
    ]) {
      const before = world.model.lateAnswers().length;
      world.model.whenAsked(
        remove,
        aboutItem('bread', (ref) => ({ kind: 'removeDraft', ref }), { delayMs, evenIfAbandoned }),
      );
      expect(await caller.say(remove)).toEqual([]);
      await world.pass(500);
      expect(await caller.press('3'), 'the key gives the question up').toEqual([
        totalLine(TOTAL_A),
      ]);
      await world.pass(1_499);
      expect(world.model.lateAnswers().slice(before)).toEqual([]);
      await world.pass(1);
      await world.settle();
      expect(world.model.lateAnswers().slice(before)).toEqual(late);
      await world.pass(delayMs);
      expect(world.model.lateAnswers().slice(before)).toEqual(late);
      await caller.hearEverythingOut();
      expect(caller.heard(), 'nothing comes of it').toEqual([]);
    }
    expect(a.cashier.cards()).toEqual([]);
  });
});

describe('[T14] calls that end', () => {
  const ways: readonly HangUp[] = [
    'socket',
    'status',
    'socketThenStatus',
    'statusThenSocket',
    'dropped',
  ];
  it.each(ways)(
    '[T14] a call hung up as "%s" leaves no link, and another can take its place',
    async (way) => {
      const { world, a, b } = await openTwoLanes();
      const bystander = markLane(world, b);
      const answer = await a.caller.hangUp(way);
      expect(answer === null).toBe(way === 'socket');
      expect(world.services.pairing.linkOf(a.caller.handle)).toBeNull();
      const next = await world.dial(NUMBER_C);
      const party = await world.pair(a.cashier, next);
      await next.hearEverythingOut();
      expect(await party.caller.press('3')).toEqual([totalLine(TOTAL_A)]);
      expectUntouched(bystander, party);
    },
  );

  it('[T14] a key pressed over the closing words reaches the server and gets no answer, and the call closes once they are heard out', async () => {
    const { world, a, b } = await openTwoLanes();
    const { cashier, caller } = a;
    const bystander = markLane(world, b);
    const keysReceived = (): number =>
      world.capture
        .records()
        .filter(({ relayType, call }) => relayType === 'dtmf' && call === caller.handle).length;

    expect(await cashier.reset()).toEqual(APPLIED);
    expect(caller.heard()).toEqual([LANE_RESET]);
    expect(caller.ended()).toBe(true);
    expect(caller.playing()).toEqual([LANE_RESET]);
    const before = keysReceived();
    expect(await caller.press('3')).toEqual([]);
    expect(keysReceived() - before, 'the server got the key').toBe(1);
    expect(caller.relay.closeInfo(), 'the last line is still playing').toBeNull();

    await caller.hearOut();
    expect(caller.heard()).toEqual([]);
    expect(caller.relay.closeInfo()).toMatchObject({ code: 1000 });
    expect(caller.over).toBe(true);
    expectUntouched(bystander, a);
  });

  it('[T14] whatever the caller does on a call that is closed throws, and so does a key pressed as it closes', async () => {
    const { world, a, b } = await openTwoLanes();
    expect(await a.cashier.reset()).toEqual(APPLIED);
    expect(a.caller.heard()).toEqual([LANE_RESET]);
    await a.caller.hearOut();
    const { caller } = a;
    for (const act of [
      () => caller.press('3'),
      () => caller.say('Is anybody there?'),
      () => caller.sayUnfinished('Is any'),
      () => caller.interrupt(),
    ]) {
      await expect(act()).rejects.toThrow('The call is closed: nothing can be sent on it.');
    }
    expect(() => {
      caller.relay.press('3');
    }).toThrow('The call is closed: nothing can be sent on it.');

    // The socket is closing and not closed yet: it takes the key and drops it.
    b.caller.relay.hangUp();
    await expect(b.caller.press('3')).rejects.toThrow('The server did not get');
    await b.caller.hangUp();
    await expect(b.caller.press('3')).rejects.toThrow('The call is closed');
    expect(world.callers().every(({ over }) => over)).toBe(true);
  });

  it('[T14] several keys pressed at once on a call that is closing throw as one key does, whichever side closes it', async () => {
    const { world, a, b } = await openTwoLanes();
    a.caller.relay.hangUp();
    await expect(a.caller.press('333')).rejects.toThrow('The server did not get');
    await a.caller.hangUp();
    await expect(a.caller.press('333')).rejects.toThrow('The call is closed');

    // Pressed the moment the server has ended the call, before the caller's side can know of it.
    const { destination } = world.capture;
    const write = destination.write.bind(destination);
    const outcomes: Promise<string>[] = [];
    const spy = vi.spyOn(destination, 'write').mockImplementation((line) => {
      write(line);
      if (!line.includes('relay call ended')) return;
      outcomes.push(b.caller.press('333').then(() => 'no error', String));
    });
    await b.caller.hangUp('status');
    spy.mockRestore();
    // Had the caller's side known of it, the error would be that the call is closed.
    expect(await Promise.all(outcomes)).toEqual([
      'Error: The server did not get what the caller sent: the call was closing.',
    ]);
    expect(world.callers().every(({ over }) => over)).toBe(true);
  });
});

describe('[T06] several keys in one press', () => {
  it('[T06] the server has read every key of a press before its clock runs on', async () => {
    const { world, a } = await openTwoLanes();
    const { caller } = a;
    const keysReceived = (): number =>
      world.capture
        .records()
        .filter(({ relayType, call }) => relayType === 'dtmf' && call === caller.handle).length;
    const before = keysReceived();
    const readAtEachRun: number[] = [];
    const advance = world.scheduler.advanceByAsync.bind(world.scheduler);
    const spy = vi.spyOn(world.scheduler, 'advanceByAsync').mockImplementation((ms) => {
      readAtEachRun.push(keysReceived() - before);
      return advance(ms);
    });
    expect(await caller.press('9898'), 'keys that do nothing on a staffed call').toEqual([]);
    spy.mockRestore();
    expect(readAtEachRun.length, 'the world was settled').toBeGreaterThan(0);
    expect(new Set(readAtEachRun), 'keys read whenever the clock ran').toEqual(new Set([4]));
  });
});

describe('[T13] a register that goes away', () => {
  it('[T13] a cashier who disconnects is out of date after the time of the last heartbeat, and back on reconnecting', async () => {
    const { world, a, b } = await openTwoLanes();
    const bystander = markLane(world, b);
    await a.cashier.disconnect();
    await world.pass(world.config.timing.staleAfterMs);
    expect(a.caller.heard()).toEqual([FEED_LOST]);
    await a.caller.hearOut();
    expect(await a.caller.press('3')).toEqual([TOTAL_STALE]);
    await a.cashier.connect();
    await a.caller.hearOut();
    expect(await a.caller.press('3')).toEqual([totalLine(TOTAL_A)]);
    expectUntouched(bystander, a);
  });
});

describe('[T06] the app with the tracker that never reports a finish', () => {
  it('[T06] on the real app a 1 after a readback never becomes a card', async () => {
    const { world, a, b } = await openTwoLanes({ app: 'failClosed' });
    const bystander = markLane(world, b);
    expect(() => {
      world.model.whenAsked('Anything', malformedAnswer());
    }).toThrow(/cannot be scripted/);
    const keys = [
      ['#', menuOpened('Instant coffee, two packets')],
      ['2', menuItem('Rice, one bag')],
      ['2', menuItem('Bread, one loaf')],
      ['1', menuActions('bread')],
      ['2', NO_BREAD.readback],
    ] as const;
    for (const [key, line] of keys) {
      await a.caller.hearOut();
      expect(await a.caller.press(key)).toEqual([line]);
    }
    await a.caller.hearReadbackOut();
    expect(a.caller.heard()).toEqual([]);
    expect(await a.caller.press('1')).toEqual([PLAYBACK_UNCERTAIN, NO_BREAD.readback]);
    expect(a.cashier.cards()).toEqual([]);
    expectUntouched(bystander, a);
  });
});

describe('[T14] a restart', () => {
  it('[T14] a restarted server knows neither the cookie, the relay token nor the code of the one before', async () => {
    const { world, a } = await openTwoLanes();
    const { cookie } = a.cashier;
    const { credentials } = a.caller;
    const card = await askAndSend(world, a, ONE_COFFEE);
    const spare = await world.openLane('empty');
    expect(await spare.issueCode()).toEqual(APPLIED);
    const code = spare.code();
    const next = await world.restart();
    expect(world.callers()[0]?.relay.closeInfo()).not.toBeNull();

    const socket = await next.presentCookie(cookie);
    expect(socket).toMatchObject({ accepted: false, frames: [] });
    const relay = await next.presentRelay(credentials);
    expect(relay).toMatchObject({ refusedStatus: null, close: { code: 1008 }, lines: [] });
    const answer = await a.caller.reportDropped(next.origin);
    expect(answer.status).toBe(200);
    expect(answer.body).toContain(CONNECTION_LOST);

    const caller = await next.dial(NUMBER_B);
    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await caller.press(code)).toEqual([CODE_NOT_ACCEPTED]);

    const party = await openParty(next, NUMBER_C);
    expect(party.cashier.lane).not.toBe(a.cashier.lane);
    expect(party.cashier.cards()).toEqual([]);
    expect((await party.cashier.approve(card)).outcome).toBe('rejected');
    expect(party.cashier.bill().totalPaise).toBe(TOTAL_A);
    expect((await requestLane(next.registerOrigin)).status).toBe(201);
  });
});

describe('[T13] the events of the register', () => {
  it('[T13] events held back, lost and repeated on their way to the call', async () => {
    const { world, a, b } = await openTwoLanes({ app: 'tappedEvents' });
    const bystander = markLane(world, b);
    const tap = world.eventsOf(a.cashier);

    // Held back: the register has changed and the call does not know yet.
    tap.hold();
    expect(await a.cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    expect(tap.waiting().map(({ kind }) => kind)).toContain('lineChanged');
    expect(await a.caller.press('3')).toEqual([totalLine(TOTAL_A)]);
    await a.caller.hearOut();
    const events = tap.waiting();
    tap.release();
    await world.settle();
    expect(await a.caller.press('3')).toEqual([totalLine(90_000)]);
    await a.caller.hearOut();

    // Repeated: nothing changes.
    tap.deliver(...events);
    await world.settle();
    expect(tap.snapshotsRefused()).toBe(0);
    expect(await a.caller.press('3')).toEqual([totalLine(90_000)]);
    await a.caller.hearOut();

    // Lost, and no snapshot to make it good: no total until there is one.
    tap.withholdSnapshots();
    tap.hold();
    expect(await a.cashier.setQuantity(ITEMS.coffee, 2)).toEqual(APPLIED);
    tap.drop();
    tap.release();
    expect(await a.cashier.setQuantity(ITEMS.coffee, 1)).toEqual(APPLIED);
    expect(tap.snapshotsRefused()).toBeGreaterThan(0);
    expect(await a.caller.press('3')).toEqual([TOTAL_AFTER_GAP]);
    await a.caller.hearOut();
    tap.giveSnapshots();
    expect(await a.caller.press('3')).toEqual([totalLine(90_000)]);
    expectUntouched(bystander, a);
  });
});
