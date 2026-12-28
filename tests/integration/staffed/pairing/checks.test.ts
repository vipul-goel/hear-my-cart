import { KEYPAD_CHARACTER } from '@hear-my-cart/server/logging';
import { afterEach, describe, expect, it } from 'vitest';

import { closeAllTestApps } from '../../../support/harness.js';
import { checkWatchedLogs, closeCallers, linesWith, watchedLogs } from '../../voice/voice-call.js';
import {
  APPLIED,
  CODE_ATTEMPTS_USED,
  CODE_NOT_ACCEPTED,
  CODE_NOT_ACCEPTED_OR_TYPE,
  CODE_PROMPT,
  CODE_PROMPT_OR_TYPE,
  CONNECTED,
  KEY_PART_LENGTH,
  NOT_CONNECTED,
  PAIRING_NOT_COMPLETED,
  PAIRING_UNAVAILABLE,
  SPEECH_AT_WELCOME,
  SPEECH_IN_CODE_ENTRY,
  SPEECH_IN_CODE_ENTRY_OR_TYPE,
  TOO_MANY_CODES,
  WAITING_FOR_CASHIER,
  WELCOME,
  WELCOME_CHOICES,
  accept,
  advance,
  basketOf,
  createStaffedWorld,
  dial,
  expectCleanCalls,
  expectNoProductText,
  expectRevealsNothing,
  issueCode,
  loadSample,
  openLane,
  press,
  readbackOf,
  say,
  scan,
  settle,
  type StaffedWorld,
} from './staffed-call.js';

/*
 * The checks the staffed pairing tests rely on, shown to fail on what they must catch, so that a
 * passing test means something.
 */

const LANE = 'Lane 4821';
const OTHER_LANE = 'Lane 7356';
const CALLER = '+14155550141';

afterEach(async () => {
  closeCallers();
  await closeAllTestApps();
  checkWatchedLogs();
});

async function twoLanes(): Promise<StaffedWorld> {
  const world = await createStaffedWorld();
  const lane = openLane(world, LANE);
  const other = openLane(world, OTHER_LANE);
  await loadSample(world, lane);
  await scan(world, other, 'TEA');
  return world;
}

/** Every line the staffed path may say before the link, with the readback of each lane. */
function pathLines(world: StaffedWorld): string[] {
  return [
    WELCOME,
    WELCOME_CHOICES,
    SPEECH_AT_WELCOME,
    CODE_PROMPT,
    CODE_PROMPT_OR_TYPE,
    CODE_NOT_ACCEPTED,
    CODE_NOT_ACCEPTED_OR_TYPE,
    CODE_ATTEMPTS_USED,
    PAIRING_UNAVAILABLE,
    TOO_MANY_CODES,
    WAITING_FOR_CASHIER,
    NOT_CONNECTED,
    PAIRING_NOT_COMPLETED,
    SPEECH_IN_CODE_ENTRY,
    SPEECH_IN_CODE_ENTRY_OR_TYPE,
    ...world.lanes.map((lane) => readbackOf(lane)),
  ];
}

describe('[T01] the checks of the staffed pairing tests', () => {
  it('[T01] the product text check passes every line of the path before the link and fails on an item, an amount, a total or a number', async () => {
    const world = await twoLanes();
    expectNoProductText(world, pathLines(world));
    const [lane, other] = world.lanes;
    if (lane === undefined || other === undefined) throw new Error('expected two lanes');
    expect(basketOf(world, lane).totalPaise).toBe(114_000);
    expect(basketOf(world, other).totalPaise).toBe(16_000);
    const productLines = [
      'Your current total is one thousand one hundred forty rupees.',
      'The bill comes to one hundred sixty rupees.',
      'Two packets of instant coffee are on the register.',
      'One box of tea.',
      'The rice offer is applied.',
      'That is 1140 in all.',
      'That is 1,140 in all.',
      'One thousand one hundred forty, please.',
      'Each costs ₹240.',
      'Three items are on the register.',
    ];
    for (const line of productLines) {
      expect(() => {
        expectNoProductText(world, [line]);
      }, line).toThrow();
    }
  });

  it('[T01] the check that a refusal reveals nothing passes the refusal lines and fails on a readback, a lane, the store or the connected line', async () => {
    const world = await twoLanes();
    expectRevealsNothing(world, [
      CODE_PROMPT,
      CODE_PROMPT_OR_TYPE,
      CODE_NOT_ACCEPTED,
      CODE_NOT_ACCEPTED_OR_TYPE,
      CODE_ATTEMPTS_USED,
      WELCOME_CHOICES,
      PAIRING_UNAVAILABLE,
      TOO_MANY_CODES,
      NOT_CONNECTED,
      PAIRING_NOT_COMPLETED,
    ]);
    const [lane] = world.lanes;
    if (lane === undefined) throw new Error('expected a lane');
    const revealing = [
      readbackOf(lane),
      CONNECTED,
      'That code is for another lane.',
      'That code belongs to Hear My Cart Demo Store.',
      'That code was for checkout 4821.',
    ];
    for (const line of revealing) {
      expect(() => {
        expectRevealsNothing(world, [line]);
      }, line).toThrow();
    }
  });

  it('[T01] the count of intent proposals the tests expect to stay at zero before the link counts caller speech once the call is linked', async () => {
    const world = await twoLanes();
    const [lane] = world.lanes;
    if (lane === undefined) throw new Error('expected a lane');
    const code = await issueCode(world, lane);
    const staffed = await dial(world, CALLER);
    expect(await press(world, staffed, '2')).toEqual([CODE_PROMPT]);
    expect(await press(world, staffed, code)).toEqual([readbackOf(lane)]);
    expect(await press(world, staffed, '1')).toEqual([WAITING_FOR_CASHIER]);
    expect(await say(world, staffed, 'what is the total')).toEqual([WAITING_FOR_CASHIER]);
    expect(linesWith(world.testApp.capture, 'intent proposal')).toBe(0);
    expect(await accept(world, lane)).toEqual(APPLIED);
    await advance(world, 0);
    expect(staffed.call.utterances().at(-1)).toBe(CONNECTED);

    await say(world, staffed, 'what is the total');
    await advance(world, 0);
    expect(linesWith(world.testApp.capture, 'intent proposal')).toBeGreaterThan(0);
  });

  it('[T01] the checks every test ends with fail on a line the call heard that no exact check observed', async () => {
    const world = await twoLanes();
    const staffed = await dial(world, CALLER);
    expectCleanCalls(world);
    // 0 at the welcome repeats the choices; the test sends it without reading what it heard.
    staffed.call.press('0');
    await settle(world);
    expect(staffed.call.utterances().at(-1)).toBe(WELCOME_CHOICES);
    expect(() => {
      expectCleanCalls(world);
    }).toThrow();
  });

  it.each([
    ['a code', (world: StaffedWorld) => world.codes[0] ?? 'no code'],
    ['a lane label', () => LANE],
    ['a caller number', () => CALLER],
    [
      'a prefix of a caller key, of the shortest length looked for,',
      (world: StaffedWorld) => world.services.pairing.callerKey(CALLER).slice(0, KEY_PART_LENGTH),
    ],
    [
      'a middle part of a caller key, of the shortest length looked for,',
      (world: StaffedWorld) =>
        world.services.pairing.callerKey(CALLER).slice(27, 27 + KEY_PART_LENGTH),
    ],
    [
      'the last 16 characters of a caller key',
      (world: StaffedWorld) => world.services.pairing.callerKey(CALLER).slice(-16),
    ],
  ] as const)(
    '[T01] the log check fails on %s logged through the app’s logger',
    async (_name, value) => {
      const world = await twoLanes();
      const [lane] = world.lanes;
      if (lane === undefined) throw new Error('expected a lane');
      await issueCode(world, lane);
      await dial(world, CALLER);
      expectCleanCalls(world);
      world.testApp.app.fastify.log.info({ note: value(world) }, 'a value was logged');
      expect(() => {
        expectCleanCalls(world);
      }).toThrow();
      // This test logged the value on purpose, so it runs the strict keypad check here, where that
      // check throws when the logged line kept a digit, and the check after the test finds nothing.
      const { capture } = world.testApp;
      expect(watchedLogs()).toEqual([capture]);
      if (KEYPAD_CHARACTER.test(capture.textWithoutLoggerNumbers())) {
        expect(() => {
          checkWatchedLogs();
        }).toThrow();
      } else {
        checkWatchedLogs();
      }
      expect(watchedLogs()).toEqual([]);
    },
  );

  it('[T01] the log check passes a line whose time holds the digits of both lane labels and a code', async () => {
    const world = await twoLanes();
    const [lane, other] = world.lanes;
    if (lane === undefined || other === undefined) throw new Error('expected two lanes');
    const code = await issueCode(world, lane);
    await dial(world, CALLER);
    expectCleanCalls(world);
    // The logger writes the wall-clock time of every line, so a value of digits alone can turn up
    // inside it by chance. Such a line, written straight to the log, must not fail the check.
    const digits = `${lane.digits}${other.digits}${code}`;
    const time = Number(digits);
    expect(String(time)).toBe(digits);
    const { capture } = world.testApp;
    capture.destination.write(
      `${JSON.stringify({ level: 30, time, msg: 'a line written at a chosen time' })}\n`,
    );
    const last = capture.lines.at(-1);
    expect(last).toContain(lane.digits);
    expect(last).toContain(other.digits);
    expect(last).toContain(code);
    expectCleanCalls(world);
  });
});
