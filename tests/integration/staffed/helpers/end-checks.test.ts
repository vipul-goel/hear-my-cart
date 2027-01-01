import { FakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { lineChange } from '../../../../apps/server/src/services/requests/test-support.js';
import { KEY_PART_LENGTH } from '../pairing/staffed-call.js';
import {
  APPLIED,
  CODE_PROMPT,
  FEED_LOST,
  ITEMS,
  NUMBER_A,
  ONE_COFFEE,
  TOTAL_A,
  TOTAL_STALE,
  askAndSend,
  endStaffedTest,
  expectCleanServerLog,
  expectEveryLineObserved,
  expectEveryQuestionAnswered,
  expectFramesInOrder,
  expectNoAccidentalStaleness,
  expectNoProductTextBeforeLink,
  expectNoReadingInAQuestion,
  expectRegistersApart,
  laneReadback,
  openTwoLanes,
  openWorld,
  totalLine,
  type World,
} from './index.js';
import { Pump } from './pump.js';
import { RegisterScreen } from './screen.js';

/*
 * Each check that runs at the end of every staffed test, made to fail once. `endStaffedTest` is what
 * `openWorld` has run by itself; called here, it has nothing left to check after the test.
 */

describe('[T01] the end checks of a staffed test fail when they should', () => {
  it('[T01] a line of a call that the test never asked for fails the end of the test', async () => {
    const { world, a } = await openTwoLanes();
    expectEveryLineObserved(world);
    a.caller.relay.press('3');
    await world.settle();
    expect(a.caller.unobserved()).toEqual([totalLine(TOTAL_A)]);
    await expect(endStaffedTest()).rejects.toThrow(/Lines of a call that no check observed/);
  });

  it('[T01] the number of a caller on a register fails the end', async () => {
    const { world, a } = await openTwoLanes();
    const card = await askAndSend(world, a, ONE_COFFEE);
    expectRegistersApart(world);
    // By hand: the card is sent again with the number where the item belongs.
    const requestVersion = card.requestVersion + 1;
    world.services.bus.card(a.cashier.lane, 'update', {
      ...card,
      requestVersion,
      itemName: a.caller.number,
    });
    await world.settle();
    expect(lineChange(a.cashier.card()).itemName).toBe(a.caller.number);
    await expect(endStaffedTest()).rejects.toThrow(/names of callers on the register/);
  });
});

describe('[T06][F03] the end check of what a call reads by itself fails when it should', () => {
  it('[T06][F03] a line of the reading between a question and its yes fails the end; one before the question or after the yes does not', async () => {
    const { world, a } = await openTwoLanes();
    // By hand: what the log of the call holds when lines are sent in this order.
    const sent = (entry: Readonly<Record<string, unknown>>): void => {
      const line = { level: 30, time: 1, msg: 'by hand', call: a.caller.handle, ...entry };
      world.capture.destination.write(`${JSON.stringify(line)}\n`);
    };
    const reading = { event: 'speechSent', priority: 'reading', gate: false };
    const question = { event: 'speechSent', priority: 'answer', gate: true };
    for (const entry of [reading, question, { event: 'consentGiven' }, reading]) sent(entry);
    expectNoReadingInAQuestion(world);
    for (const entry of [question, reading]) sent(entry);
    await expect(endStaffedTest()).rejects.toThrow(/between a question and its answer/);
  });
});

describe('[T13] the end checks of what a register shows fail when they should', () => {
  it('[T13] a lane that goes out of date while its cashier is beating fails the end; one whose heartbeats were stopped does not', async () => {
    const { world, a, b } = await openTwoLanes();
    const { staleAfterMs } = world.config.timing;
    await world.pass(10 * staleAfterMs);
    expect(a.caller.heard(), 'time alone never makes a lane stale').toEqual([]);

    a.cashier.stopHeartbeats();
    await world.pass(staleAfterMs - 1);
    expect(a.caller.heard()).toEqual([]);
    await world.pass(1);
    expect(a.caller.heard()).toEqual([FEED_LOST]);
    expect(b.caller.heard()).toEqual([]);
    await a.caller.hearOut();
    expect(await a.caller.press('3')).toEqual([TOTAL_STALE]);
    await a.cashier.startHeartbeats();
    await a.caller.hearOut();
    expect(await a.caller.press('3')).toEqual([totalLine(TOTAL_A)]);
    expectNoAccidentalStaleness(world);

    await world.scheduler.advanceByAsync(staleAfterMs);
    await world.settle();
    expect(a.caller.heard()).toEqual([FEED_LOST]);
    expect(b.caller.heard()).toEqual([FEED_LOST]);
    await expect(endStaffedTest()).rejects.toThrow(/went out of date/);
  });
});

describe('[T15] the end check of the server log fails when it should', () => {
  it('[T15] a value of a caller, a cookie, a code, a lane or an error in the log fails the end', async () => {
    const { world, a } = await openTwoLanes();
    expectCleanServerLog(world);
    const log = world.capture.destination;
    const code = a.cashier.framesOf('PairingState').find((frame) => frame.code !== null)?.code;
    const secrets = [
      code ?? 'no code was issued',
      a.caller.number,
      a.caller.callSid,
      a.caller.relayToken,
      a.cashier.cookie,
      a.cashier.lane.replace(/\D/g, ''),
    ];
    for (const value of secrets) {
      const before = world.capture.lines.length;
      log.write(`${JSON.stringify({ level: 30, time: 1, msg: value })}\n`);
      expect(() => {
        expectCleanServerLog(world);
      }).toThrow();
      (world.capture.lines as string[]).length = before;
      expectCleanServerLog(world);
    }
    log.write(`${JSON.stringify({ level: 50, time: 1, msg: 'something failed' })}\n`);
    await expect(endStaffedTest()).rejects.toThrow(/Errors in the server log/);
  });

  it('[T15] a prefix, a middle part and the end of a caller’s key in the log each fail its check and the last of them the end; the log without them passes', async () => {
    const { world, a } = await openTwoLanes();
    expectCleanServerLog(world);
    const key = world.services.pairing.callerKey(a.caller.number);
    const write = (part: string): void => {
      world.capture.destination.write(`${JSON.stringify({ level: 30, time: 1, msg: part })}\n`);
    };
    const end = key.slice(-KEY_PART_LENGTH);
    for (const part of [
      key.slice(0, KEY_PART_LENGTH),
      key.slice(27, 27 + KEY_PART_LENGTH),
      key.slice(22, 35),
      end,
    ]) {
      const before = world.capture.lines.length;
      write(part);
      expect(() => {
        expectCleanServerLog(world);
      }).toThrow();
      (world.capture.lines as string[]).length = before;
      expectCleanServerLog(world);
    }
    write(end);
    await expect(endStaffedTest()).rejects.toThrow(end);
  });

  it('[T15] what the caller said in the log fails the end', async () => {
    const { world, a } = await openTwoLanes();
    const words = 'Is the tea from the second shelf?';
    world.model.timesOutWhenAsked(words);
    expect(await a.caller.say(words)).toEqual([]);
    world.capture.destination.write(`${JSON.stringify({ level: 30, time: 1, msg: words })}\n`);
    await expect(endStaffedTest()).rejects.toThrow(/second shelf/);
  });
});

describe('[T04] the end check of the questions to the model fails when it should', () => {
  it('[T04] a question to the model with no script fails the end', async () => {
    const { world, a } = await openTwoLanes();
    expectEveryQuestionAnswered(world);
    expect(await a.caller.say('Is the tea from the second shelf?')).toHaveLength(1);
    expect(world.model.asked()).toHaveLength(1);
    await expect(endStaffedTest()).rejects.toThrow(/without a usable script/);
  });
});

describe('[T13] a screen that has lost its place', () => {
  it('[T13] a lost delta, a repeated one and a wrong total are each noted by the screen', async () => {
    const { a } = await openTwoLanes();
    expect(await a.cashier.setQuantity(ITEMS.bread, 2)).toEqual(APPLIED);
    expect(await a.cashier.setQuantity(ITEMS.bread, 1)).toEqual(APPLIED);
    const frames = a.cashier
      .received()
      .map(({ frame }) => frame)
      .filter(({ type }) => type === 'Snapshot' || type === 'Delta');
    const problemsOf = (shown: typeof frames): readonly string[] => {
      const screen = new RegisterScreen();
      for (const frame of shown) screen.receive(frame);
      return screen.problems;
    };
    expect(frames.length).toBeGreaterThanOrEqual(4);
    expect(problemsOf(frames)).toEqual([]);
    expect(problemsOf(frames.toSpliced(-2, 1))).toHaveLength(1);
    expect(problemsOf([...frames, ...frames.slice(-1)])).toHaveLength(1);
    // The last delta again, with the price of one loaf where the total of the bill belongs.
    const altered = frames.map((frame, index) =>
      index === frames.length - 1 && frame.type === 'Delta'
        ? { ...frame, totalPaise: frame.lines[0]?.unitPricePaise ?? frame.totalPaise }
        : frame,
    );
    expect(problemsOf(altered)).toEqual(['a total that is not the sum of the lines']);
  });

  it('[T13] a screen that does not show what its register holds fails the end', async () => {
    const { world, a } = await openTwoLanes();
    expectFramesInOrder(world);
    // By hand: the screen is made to show another revision than the register holds.
    const shown = a.cashier.bill();
    Object.defineProperty(a.cashier, 'bill', { value: () => ({ ...shown, revision: 40 }) });
    await expect(endStaffedTest()).rejects.toThrow(/does not show the bill its register holds/);
  });
});

describe('[T01] the check of what is said before the link fails when it should', () => {
  it('[T01] product text before the link fails its check: an item, an amount, a word of a bill, a number, or a lane whose code the caller did not enter', async () => {
    const world = await openWorld();
    const cashier = await world.openLane();
    const other = await world.openLane();
    const caller = await world.dial(NUMBER_A);
    expect(await caller.press('2')).toEqual([CODE_PROMPT]);
    expect(await cashier.issueCode()).toEqual(APPLIED);
    expect(await other.issueCode(), 'a code nobody enters').toEqual(APPLIED);
    expect(await caller.press(cashier.code())).toEqual([laneReadback(cashier.lane)]);
    expectNoProductTextBeforeLink(world);

    const lines = caller.lines();
    /** The same world, whose caller was told one line more. */
    const told = (line: string): World =>
      new Proxy(world, {
        get: (target, key) => {
          if (key === 'callers') {
            const entered = (keys: string): boolean => caller.entered(keys);
            return () => [{ lines: () => [...lines, line], entered }];
          }
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === 'function' ? (value.bind(target) as unknown) : value;
        },
      });
    expectNoProductTextBeforeLink(told(laneReadback(cashier.lane)));
    for (const [line, finding] of [
      ['The rice is here.', /an item before the link/],
      ['That makes nine hundred rupees.', /an amount before the link/],
      ['Your total is ready.', /a word of a bill before the link/],
      ['There are 12 waiting.', /a number in "There are 12 waiting\."/],
      [laneReadback(other.lane), /a number in "That is Lane/],
    ] as const) {
      expect(() => {
        expectNoProductTextBeforeLink(told(line));
      }, line).toThrow(finding);
    }
  });
});

describe('[T14] a wait for something that never comes', () => {
  it('[T14] a wait that cannot end names what it waited for', async () => {
    const pump = new Pump(new FakeScheduler(), 20);
    await pump.waitFor(() => true, 'nothing');
    await expect(pump.waitFor(() => false, 'a line nobody says')).rejects.toThrow(
      'Gave up waiting for a line nobody says.',
    );
  });
});
