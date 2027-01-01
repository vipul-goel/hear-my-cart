import type { CommandId, RequestCard, RequestId } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  APPLIED,
  APPROVED_WAITING,
  BRISK_WORD_MS,
  ITEMS,
  NOTHING_HERE,
  NO_BREAD,
  ONE_COFFEE,
  TOTAL_A,
  UNCERTAIN_LINE,
  askAndSend,
  billNowShows,
  expectOutcomeOnce,
  expectUntouched,
  markLane,
  openTwoLanes,
  readyBlocked,
  registerRejected,
  removedFromBill,
  totalLine,
  type LaneMark,
  type Party,
  type RegisterCommand,
  type SpokenRequest,
  type World,
} from './helpers/index.js';
import { strayReadings, type LaneMoment } from './helpers/steps.js';

/*
 * Write outcomes (docs/TEST_PLAN.md, T08; docs/EDGE_CASES.md, EC-APPR): the cashier approves, and
 * the register is slow, refuses the change, or never confirms it. Each test is a whole call on lane
 * A, with another call linked to lane B, and the register's own fault switch.
 */

/** After an approval: when a slow register is told, and when the wait for it ends. */
const NOTICE_MS = 2_000;
const GIVE_UP_MS = 10_000;

const REQUEST_OPEN = { outcome: 'rejected', reason: 'requestOpen' } as const;

/** Any line that says the register has made a change. */
const CLAIM = /\b(?:bill (?:now|already) shows|no longer on|already removed|confirmed your)\b/i;

interface Checkout {
  readonly world: World;
  readonly a: Party;
  readonly other: LaneMark;
}

/** Two linked lanes; lane B is marked, and nothing of what follows may reach it. */
async function openCheckout(): Promise<Checkout> {
  const { world, a, b } = await openTwoLanes();
  return { world, a, other: markLane(world, b) };
}

/** The request is a card on the screen, and the caller has heard everything said so far. */
async function openCard(world: World, party: Party, request: SpokenRequest): Promise<RequestCard> {
  await askAndSend(world, party, request);
  await party.caller.hearOut();
  expect(party.caller.heard()).toEqual([]);
  expect(party.cashier.card().status).toBe('DELIVERED');
  return party.cashier.card();
}

/*
 * Every line that a call reads of its bill by itself is held against the register in each of these
 * tests and of the others that open their lanes in the same way (`watchTheReading`). That the check
 * sees what it is for is shown with lines made up here.
 */
describe('[T08][T09][F03] the check of what is read beside an outcome fails when it should', () => {
  const { sku: coffee } = ITEMS.coffee;
  const { sku: tea } = ITEMS.tea;
  const READ_COFFEE = 'Instant coffee. One packet now, two hundred forty rupees.';
  const READ_TEA = 'Tea again. Two boxes now, three hundred twenty rupees.';
  const OUTCOME = billNowShows('one packet', 90_000);
  const read = (line: string): LaneMoment => ({ kind: 'read', line });
  const said = (line: string): LaneMoment => ({ kind: 'said', line });
  const written = (sku: string, totalPaise: number): LaneMoment => ({
    kind: 'written',
    sku,
    totalPaise,
  });
  /** The sample bill was read out, and the request for one coffee was sent. */
  const SENT: readonly LaneMoment[] = [
    { kind: 'opened', skus: [coffee, tea], totalPaise: TOTAL_A },
    read('Instant coffee, two packets, four hundred eighty rupees.'),
    read('Tea, one box, one hundred sixty rupees.'),
    read(totalLine(TOTAL_A)),
    { kind: 'requested', sku: coffee },
  ];
  const CHANGED: readonly LaneMoment[] = [
    written(coffee, 90_000),
    { kind: 'closed', sku: coffee, verified: true },
  ];
  const REFUSED: LaneMoment = { kind: 'closed', sku: coffee, verified: false };

  it.each<[string, readonly LaneMoment[], RegExp]>([
    [
      'the change is read before the register has made it',
      [read(READ_COFFEE)],
      /nothing of the item/,
    ],
    ['its total is read before that', [read(totalLine(90_000))], /did not hold this total/],
    [
      'it is read after the register has refused it',
      [REFUSED, said(registerRejected('instant coffee')), read(READ_COFFEE)],
      /nothing of the item/,
    ],
    ['it is read between the change and the outcome', [...CHANGED, read(READ_COFFEE)], /nothing/],
    ['it is read after the outcome', [...CHANGED, said(OUTCOME), read(READ_COFFEE)], /nothing/],
    [
      'the total is read after an outcome that gave it',
      [...CHANGED, said(OUTCOME), read(totalLine(90_000))],
      /the total had been told/,
    ],
    [
      'a change by hand is read twice',
      [written(coffee, 90_000), read(READ_COFFEE), read(READ_COFFEE)],
      /nothing of the item/,
    ],
  ])('[T08][T09][F03] %s', (_what, moments, finding) => {
    expect(strayReadings([...SENT, ...moments]).join('\n')).toMatch(finding);
  });

  it.each<[string, readonly LaneMoment[]]>([
    [
      'another item and the new total',
      [written(tea, 130_000), read(READ_TEA), read(totalLine(130_000))],
    ],
    [
      'a change that is on the bill while the request is still open, and then its outcome',
      [written(coffee, 90_000), read(READ_COFFEE), ...CHANGED.slice(1), said(OUTCOME)],
    ],
    [
      'a change after the outcome',
      [
        ...CHANGED,
        said(OUTCOME),
        written(coffee, TOTAL_A),
        read(READ_COFFEE),
        read(totalLine(TOTAL_A)),
      ],
    ],
    [
      'a line that the caller cut off, again',
      [
        written(tea, 130_000),
        read(READ_TEA),
        read(totalLine(130_000)),
        { kind: 'cut', lines: [READ_TEA, totalLine(130_000)] },
        read(READ_TEA),
        read(totalLine(130_000)),
      ],
    ],
  ])('[T08][T09][F03] but not for %s', (_what, moments) => {
    expect(strayReadings([...SENT, ...moments])).toEqual([]);
  });

  it('[T08][F03] on a call: an outcome that the log gives as a line of the reading fails the next step of the test', async () => {
    const { world, a } = await openTwoLanes();
    await askAndSend(world, a, NO_BREAD);
    await a.caller.hearOut();
    expect(await a.cashier.approve()).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, removedFromBill('Bread', 104_000));
    // By hand: the last line sent is made one of the reading in the log, by which the two are told apart.
    const log = world.capture.lines as string[];
    const isOutcome = (line: string): boolean =>
      line.includes('"speechSent"') && line.includes(a.caller.handle);
    const at = log.findLastIndex(isOutcome);
    log[at] = (log[at] ?? '').replace('"priority":"outcome"', '"priority":"reading"');
    expect(log[at]).toContain('"priority":"reading"');
    await expect(a.caller.press('3')).rejects.toThrow(
      /should not have:\nnothing of the item had changed since it was told: "Bread is no longer/,
    );
  });
});

/** An approval that was taken, and the moment it was. */
interface Approval {
  readonly at: number;
  /** Checks that the bill has not changed since the approval, and that no line claimed it did. */
  readonly expectNoChange: () => void;
}

/** The cashier approves the card, and the approval is answered at once, before its write. */
async function approve(
  world: World,
  { cashier, caller }: Party,
  card: RequestCard,
): Promise<Approval> {
  const writes = cashier.writes().length;
  const lines = caller.lines().length;
  const { revision, totalPaise } = cashier.bill();
  const at = world.scheduler.now();
  expect(await cashier.approve(card)).toEqual(APPLIED);
  expect(world.scheduler.now(), 'the answer takes no time').toBe(at);
  const expectNoChange = (): void => {
    expect(cashier.writes().length - writes, 'changes since the approval').toBe(0);
    expect(cashier.bill()).toMatchObject({ revision, totalPaise });
    const since = caller.lines().slice(lines);
    expect(
      since.filter((line) => CLAIM.test(line)),
      'lines that claim a change the register has not made',
    ).toEqual([]);
    // Lines that the call read by itself claim it in words of their own: this has them looked at.
    caller.unobserved();
  };
  return { at, expectNoChange };
}

/**
 * From the approval to the end of the wait: nothing for two seconds, then that the call waits for
 * the register, then, ten seconds after the approval, once, that it cannot confirm the change. A
 * change that is on the bill by then is read too (F03), and a brisk voice says all of it in that time.
 */
async function waitInVain(world: World, { cashier, caller }: Party, at: number): Promise<void> {
  caller.wordMs = BRISK_WORD_MS;
  await world.passUntil(at + NOTICE_MS - 1);
  expect(caller.heard()).toEqual([]);
  await world.passUntil(at + NOTICE_MS);
  expect(caller.heard()).toEqual([APPROVED_WAITING]);
  await caller.hearOut();
  await world.passUntil(at + GIVE_UP_MS - 1);
  expect(caller.heard()).toEqual([]);
  expect(cashier.card()).toMatchObject({ status: 'APPROVED_PENDING', actions: [] });
  await world.passUntil(at + GIVE_UP_MS);
  expect(caller.heard()).toEqual([UNCERTAIN_LINE]);
}

/** A refusal is told at once and once: this line alone, and nothing after it has played. */
async function expectRefusalOnce(world: World, { caller }: Party, line: string): Promise<void> {
  expect(caller.heard()).toEqual([line]);
  await caller.hearOut();
  await world.pass(GIVE_UP_MS);
  expect(caller.heard(), 'nothing after the refusal').toEqual([]);
}

describe('[T08] an approved change the register is slow to make', () => {
  it('[T08] a change made one millisecond inside two seconds is told once, from the bill, with no line about waiting [EC-APPR-01]', async () => {
    const { world, a, other } = await openCheckout();
    const card = await openCard(world, a, ONE_COFFEE);
    const writes = a.cashier.writes().length;
    world.setCommitFault(a.cashier, { kind: 'delay', delayMs: NOTICE_MS - 1 });

    const approval = await approve(world, a, card);
    await world.passUntil(approval.at + NOTICE_MS - 2);
    expect(a.caller.heard()).toEqual([]);
    expect(a.cashier.card()).toMatchObject({ status: 'APPROVED_PENDING', actions: [] });
    approval.expectNoChange();

    await world.pass(1);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(a.cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(a.cashier.bill().totalPaise).toBe(90_000);
    expect(a.cashier.writes().length - writes).toBe(1);
    expectUntouched(other, a);
  });

  it('[T08] nothing is said for 1,999 ms, at two seconds the call says it is waiting, and the outcome comes once, only after the bill shows it [EC-APPR-01, EC-APPR-02]', async () => {
    const { world, a, other } = await openCheckout();
    const card = await openCard(world, a, ONE_COFFEE);
    const writes = a.cashier.writes().length;
    world.setCommitFault(a.cashier, { kind: 'delay', delayMs: 8_000 });

    const approval = await approve(world, a, card);
    await world.passUntil(approval.at + NOTICE_MS - 1);
    expect(a.caller.heard()).toEqual([]);
    await world.passUntil(approval.at + NOTICE_MS);
    expect(a.caller.heard()).toEqual([APPROVED_WAITING]);
    await a.caller.hearOut();
    await world.passUntil(approval.at + 7_999);
    expect(a.caller.heard(), 'nothing more while the register is slow').toEqual([]);
    expect(a.cashier.card().status).toBe('APPROVED_PENDING');
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(2);
    approval.expectNoChange();

    await world.passUntil(approval.at + 8_000);
    expect(a.cashier.quantityOf(ITEMS.coffee), 'the bill shows it first').toBe(1);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(a.cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(a.cashier.bill().totalPaise).toBe(90_000);
    expect(a.cashier.writes().length - writes).toBe(1);
    expectUntouched(other, a);
  });

  it('[T08] 6 while the register is slow gives the status with no offer to withdraw, a 1 after it withdraws nothing, and the change is still made and told once [EC-APPR-20]', async () => {
    const { world, a, other } = await openCheckout();
    const card = await openCard(world, a, ONE_COFFEE);
    const writes = a.cashier.writes().length;
    world.setCommitFault(a.cashier, { kind: 'delay', delayMs: 9_000 });

    const approval = await approve(world, a, card);
    expect(await a.caller.press('6')).toEqual([APPROVED_WAITING]);
    await a.caller.hearReadbackOut();
    expect(a.caller.heard(), 'the notice of two seconds').toEqual([APPROVED_WAITING]);
    expect(await a.caller.press('1')).toEqual([NOTHING_HERE]);
    expect(a.cashier.card().status).toBe('APPROVED_PENDING');
    approval.expectNoChange();

    await world.passUntil(approval.at + 9_000);
    await world.pass(world.config.timing.coalesceMs);
    await a.caller.hearEverythingOut();
    expect(a.caller.heard()).toEqual([billNowShows('one packet', 90_000)]);
    expect(a.cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(a.cashier.writes().length - writes).toBe(1);
    expectUntouched(other, a);
  });

  it('[T08] after ten seconds the call says once that it cannot confirm the change and the request stays open on the screen; when the late change arrives the bill closes it, changed once in all [EC-APPR-03]', async () => {
    const { world, a, other } = await openCheckout();
    const card = await openCard(world, a, ONE_COFFEE);
    const writes = a.cashier.writes().length;
    world.setCommitFault(a.cashier, { kind: 'delay', delayMs: 40_000 });

    const approval = await approve(world, a, card);
    await waitInVain(world, a, approval.at);
    expect(a.cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'UNCERTAIN',
      actions: [],
    });
    await a.caller.hearOut();
    await world.passUntil(approval.at + 39_999);
    expect(a.caller.heard(), 'said once').toEqual([]);
    expect(a.cashier.card().status).toBe('UNCERTAIN');
    approval.expectNoChange();

    await world.passUntil(approval.at + 40_000);
    expect(a.cashier.quantityOf(ITEMS.coffee), 'the bill shows it first').toBe(1);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(a.cashier.card()).toMatchObject({ status: 'VERIFIED', origin: 'COMMAND' });
    expect(a.cashier.bill().totalPaise).toBe(90_000);
    expect(a.cashier.writes().length - writes).toBe(1);
    expectUntouched(other, a);
  });

  it('[T08] Ready pressed while the call cannot confirm a change that is still on its way is refused, and the caller hears the reason [EC-APPR-03, EC-READY-03]', async () => {
    const { world, a, other } = await openCheckout();
    const card = await openCard(world, a, ONE_COFFEE);
    world.setCommitFault(a.cashier, { kind: 'delay', delayMs: 40_000 });
    const approval = await approve(world, a, card);
    await waitInVain(world, a, approval.at);
    await a.caller.hearOut();

    const ready = a.cashier.post(a.cashier.commands.ready());
    await world.settle();
    expect(a.cashier.card().status).toBe('UNCERTAIN');
    expect(ready.result()).toEqual(REQUEST_OPEN);
    expect(a.caller.heard()).toEqual([readyBlocked('instant coffee')]);
    await a.caller.hearOut();

    await world.passUntil(approval.at + 40_000);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(a.cashier.bill().state, 'the refused Ready takes no effect later').toBe('SCANNING');
    expectUntouched(other, a);
  });
});

describe('[T08] an approved change the register refuses', () => {
  it('[T08] the caller hears that the register rejected it and can ask again, the bill is as it was, and a fresh request then works [EC-APPR-04]', async () => {
    const { world, a, other } = await openCheckout();
    const card = await openCard(world, a, ONE_COFFEE);
    const writes = a.cashier.writes().length;
    world.setCommitFault(a.cashier, { kind: 'reject', rejection: 'lineNotFound' });

    const approval = await approve(world, a, card);
    expect(a.cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'FAILED',
      failedReason: 'registerRejected',
      actions: [],
    });
    await expectRefusalOnce(world, a, registerRejected('instant coffee'));
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expect(a.cashier.bill().totalPaise).toBe(TOTAL_A);
    world.clearFaults(a.cashier);
    expect((await a.cashier.approve(card)).outcome, 'the old card').toBe('rejected');
    expect((await a.cashier.approve()).outcome, 'the closed card').toBe('rejected');
    approval.expectNoChange();

    const fresh = await openCard(world, a, ONE_COFFEE);
    expect(fresh.requestId).not.toBe(card.requestId);
    expect(await a.cashier.approve(fresh)).toEqual(APPLIED);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    expect(a.cashier.card().status).toBe('VERIFIED');
    expect(a.cashier.writes().length - writes).toBe(1);
    expectUntouched(other, a);
  });

  it('[T08] a refusal that comes after the call could not confirm the change closes the request with its reason, and the coffee is as it was [EC-APPR-07]', async () => {
    const { world, a, other } = await openCheckout();
    const { cashier } = a;
    const card = await openCard(world, a, ONE_COFFEE);
    const writes = cashier.writes().length;

    // Two scans of tea, the second very slow. The approval is taken between them, so its own write
    // has to wait for the second, and the register refuses it when its turn comes.
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 100 });
    cashier.post(cashier.commands.scan(ITEMS.tea));
    await world.settle();
    const approval = cashier.post(cashier.commands.applyRequest(card));
    cashier.post(cashier.commands.scan(ITEMS.tea));
    await world.settle();
    world.setCommitFault(cashier, { kind: 'delay', delayMs: 20_000 });
    await world.pass(100);
    expect(approval.result()).toEqual(APPLIED);
    const at = world.scheduler.now();
    world.setCommitFault(cashier, { kind: 'reject', rejection: 'lineNotFound' });

    await waitInVain(world, a, at);
    expect(cashier.card().status).toBe('UNCERTAIN');
    await a.caller.hearOut();
    await world.passUntil(at + 19_999);
    expect(a.caller.heard()).toEqual([]);
    expect(cashier.card().status).toBe('UNCERTAIN');
    await world.passUntil(at + 20_000);
    expect(cashier.card()).toMatchObject({ status: 'FAILED', failedReason: 'registerRejected' });
    await expectRefusalOnce(world, a, registerRejected('instant coffee'));
    expect(cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expect(cashier.writes().length - writes, 'the two scans alone').toBe(2);
    expectUntouched(other, a);
  });
});

/** Longer than any of these tests: a write that takes this long is never done while one runs. */
const ONE_HOUR_MS = 3_600_000;

interface RepeatTrap {
  /** From now on a write that reaches the register holds it for an hour. */
  readonly set: () => void;
  /** Checks that none has reached it since, and lifts the trap. */
  readonly expectNoRepeat: () => Promise<void>;
}

/**
 * Shows a write that reaches the register again, also one it would refuse and which would leave no
 * mark on the bill. The trap is set by the lane's next change itself, inside that write, or by
 * `set`. A write caught in it holds up every later one, so `outdated`, a command for a line that has
 * changed since, is refused at once only if there was none.
 */
function trapRepeats(world: World, { cashier }: Party, outdated: RegisterCommand): RepeatTrap {
  const set = (): void => {
    world.setCommitFault(cashier, { kind: 'delay', delayMs: ONE_HOUR_MS });
  };
  const stop = world.services.bus.subscribeLane(cashier.lane, (message) => {
    if (message.kind === 'event' && message.event.kind === 'lineChanged') set();
  });
  const expectNoRepeat = async (): Promise<void> => {
    stop();
    world.clearFaults(cashier);
    const probe = cashier.post(outdated);
    await world.settle();
    expect(probe.result(), 'the register is free, so no write was repeated').toEqual({
      outcome: 'rejected',
      reason: 'staleVersion',
    });
  };
  return { set, expectNoRepeat };
}

describe('[T08] an approved change whose confirmation is lost', () => {
  it('[T08] the change was made: the call waits, says that it cannot confirm it, and then the bill itself closes the request, told once; no second write reaches the register, not even one it would refuse [EC-APPR-05]', async () => {
    const { world, a, other } = await openCheckout();
    const card = await openCard(world, a, ONE_COFFEE);
    const writes = a.cashier.writes().length;
    const trap = trapRepeats(world, a, a.cashier.commands.setQuantity(ITEMS.coffee, 3));
    world.setCommitFault(a.cashier, { kind: 'appliedUnconfirmed' });

    const at = world.scheduler.now();
    expect(await a.cashier.approve(card)).toEqual(APPLIED);
    expect(a.cashier.writes().length - writes).toBe(1);
    await waitInVain(world, a, at);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    const statuses = a.cashier
      .framesOf('CardUpdate')
      .filter((frame) => frame.card.requestId === card.requestId)
      .map((frame) => frame.card.status);
    expect(statuses).toEqual(['DELIVERED', 'APPROVED_PENDING', 'UNCERTAIN', 'VERIFIED']);
    expect(a.cashier.card().origin).toBe('COMMAND');

    await world.pass(60_000);
    expect(a.caller.heard()).toEqual([]);
    await trap.expectNoRepeat();
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(a.cashier.bill().totalPaise).toBe(90_000);
    expect(a.cashier.writes().length - writes, 'changes of the bill').toBe(1);
    expectUntouched(other, a);
  });

  it('[T08] the change was not made: however long the call lasts nothing is written again, the request stays open and unconfirmed, and Ready stays refused, told once [EC-APPR-06, EC-READY-03]', async () => {
    const { world, a, other } = await openCheckout();
    const card = await openCard(world, a, ONE_COFFEE);
    world.setCommitFault(a.cashier, { kind: 'lost' });

    const approval = await approve(world, a, card);
    // The register works again, and the coffee is as it was: a second try now would change the bill.
    world.clearFaults(a.cashier);
    await waitInVain(world, a, approval.at);
    await a.caller.hearOut();

    expect(await a.cashier.ready()).toEqual(REQUEST_OPEN);
    expect(a.caller.heard()).toEqual([readyBlocked('instant coffee')]);
    await a.caller.hearOut();
    await world.pass(300_000);
    expect(a.caller.heard(), 'said once, and no outcome').toEqual([]);
    expect(a.cashier.card()).toMatchObject({
      requestId: card.requestId,
      status: 'UNCERTAIN',
      actions: [],
    });
    expect((await a.cashier.approve()).outcome, 'the card cannot be approved again').toBe(
      'rejected',
    );
    expect(await a.cashier.ready()).toEqual(REQUEST_OPEN);
    expect(a.caller.heard(), 'the second refusal is not told').toEqual([]);
    expect(await a.caller.press('6')).toEqual([UNCERTAIN_LINE]);
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(2);
    expect(a.cashier.bill()).toMatchObject({ state: 'SCANNING', totalPaise: TOTAL_A });
    approval.expectNoChange();
    expectUntouched(other, a);
  });
});

/** The command each request of the lane was approved with, as the lane's events record them. */
function watchCommands(world: World, { cashier }: Party): Map<RequestId, Set<CommandId>> {
  const commands = new Map<RequestId, Set<CommandId>>();
  world.services.bus.subscribeLane(cashier.lane, (message) => {
    if (message.kind !== 'event' || message.event.kind !== 'requestChanged') return;
    const { requestId, commandId } = message.event.payload.request;
    if (commandId === null) return;
    commands.set(requestId, (commands.get(requestId) ?? new Set()).add(commandId));
  });
  return commands;
}

describe('[T08] three approved changes, one after another', () => {
  it('[T08] one delayed, one rejected, one with its confirmation lost: each approval has one command of its own, which is not sent to the register again and changes the bill at most once, and no change is claimed before it is made [EC-APPR-08]', async () => {
    const { world, a, other } = await openCheckout();
    const commands = watchCommands(world, a);
    const before = a.cashier.writes().length;
    const outdated = a.cashier.commands.setQuantity(ITEMS.coffee, 3);

    const coffee = await openCard(world, a, ONE_COFFEE);
    const afterDelay = trapRepeats(world, a, outdated);
    world.setCommitFault(a.cashier, { kind: 'delay', delayMs: 1_500 });
    const first = await approve(world, a, coffee);
    await world.passUntil(first.at + 1_499);
    first.expectNoChange();
    await world.passUntil(first.at + 1_500);
    await expectOutcomeOnce(world, a, billNowShows('one packet', 90_000));
    await afterDelay.expectNoRepeat();

    const refused = await openCard(world, a, NO_BREAD);
    const afterRefusal = trapRepeats(world, a, outdated);
    world.setCommitFault(a.cashier, { kind: 'reject', rejection: 'lineNotFound' });
    const second = await approve(world, a, refused);
    // A refused write changes nothing, so it cannot set the trap itself.
    afterRefusal.set();
    await expectRefusalOnce(world, a, registerRejected('bread'));
    second.expectNoChange();
    await afterRefusal.expectNoRepeat();

    const bread = await openCard(world, a, NO_BREAD);
    expect(a.cashier.quantityOf(ITEMS.bread)).toBe(1);
    const afterLoss = trapRepeats(world, a, outdated);
    world.setCommitFault(a.cashier, { kind: 'appliedUnconfirmed' });
    const approvedAt = world.scheduler.now();
    expect(await a.cashier.approve(bread)).toEqual(APPLIED);
    await waitInVain(world, a, approvedAt);
    await expectOutcomeOnce(world, a, removedFromBill('Bread', 80_000));
    await world.pass(60_000);
    expect(a.caller.heard()).toEqual([]);
    await afterLoss.expectNoRepeat();

    expect(a.cashier.cards().map(({ requestId, status }) => [requestId, status])).toEqual([
      [coffee.requestId, 'VERIFIED'],
      [refused.requestId, 'FAILED'],
      [bread.requestId, 'VERIFIED'],
    ]);
    const commandsOf = (card: RequestCard): CommandId[] => [
      ...(commands.get(card.requestId) ?? []),
    ];
    expect([coffee, refused, bread].map((card) => commandsOf(card).length)).toEqual([1, 1, 1]);
    expect(
      a.cashier
        .writes()
        .slice(before)
        .map(({ payload }) => payload.commandId),
      'the commands that changed the bill: not the rejected one',
    ).toEqual([...commandsOf(coffee), ...commandsOf(bread)]);
    expect(new Set([coffee, refused, bread].flatMap(commandsOf)).size).toBe(3);
    expect(a.cashier.quantityOf(ITEMS.coffee)).toBe(1);
    expect(a.cashier.quantityOf(ITEMS.bread)).toBe(0);
    expect(a.cashier.bill().totalPaise).toBe(80_000);
    expectUntouched(other, a);
  });
});
