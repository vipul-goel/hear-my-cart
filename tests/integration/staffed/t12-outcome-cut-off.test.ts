import { describe, expect, it } from 'vitest';

import { relayFrame } from '../../support/mock-relay-caller/index.js';
import {
  APPLIED,
  LANE_RESET,
  ONE_COFFEE,
  SPEECH_PAUSED,
  askAndSend,
  billNowShows,
  expectUntouched,
  hearUntilSilent,
  markLane,
  openTwoLanes,
  type Caller,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';

/*
 * The outcome of a request that the caller cuts off (docs/TEST_PLAN.md, T12; docs/FEATURES.md, section
 * 6.6; docs/EDGE_CASES.md, EC-SPEECH-12): it is said again at the next pause in the conversation, and
 * on 6 or 7. A caller who still speaks is no pause, for 10 seconds at most after the last sign of them.
 * An outcome that is said for the first time does not wait. Whole calls through the relay and the
 * register, with the reports that the platform gives of who speaks.
 */

const OUTCOME = billNowShows('one packet', 90_000);
/** The same when the bill cannot be read. */
const CONFIRMED_WITHOUT_BILL =
  'The register confirmed your request. Current bill details are unavailable right now.';
/** The caller has to have been quiet for so long, and is taken to speak for no longer than this. */
const QUIET_MS = 1_500;
const MOST_MS = 10_000;
const STEP_MS = 100;

interface Approved {
  readonly world: World;
  readonly a: Party;
  readonly other: LaneMark;
}

/** The platform reports that the caller began to speak, or has stopped. */
async function speaking(world: World, { relay }: Caller, state: 'on' | 'off'): Promise<void> {
  relay.sendFrame(relayFrame('callerSpeaking', { state }));
  await relay.sync();
  await world.settle();
}

/** The request for one coffee was approved, and its outcome is playing. */
async function outcomePlays({ paused = false } = {}): Promise<Approved> {
  const { world, a, b } = await openTwoLanes();
  const other = markLane(world, b);
  await askAndSend(world, a, ONE_COFFEE);
  await a.caller.hearOut();
  if (paused) {
    expect(await a.caller.press('*')).toEqual([SPEECH_PAUSED]);
    await a.caller.hearOut();
  }
  await hearUntilSilent(world, a.caller);
  expect(await a.cashier.approve()).toEqual(APPLIED);
  await world.pass(world.config.timing.coalesceMs);
  expect(a.caller.heard()).toEqual([OUTCOME]);
  await world.pass(500);
  expect(a.caller.playing()).toEqual([OUTCOME]);
  return { world, a, other };
}

/** The caller begins to speak over the outcome, which is cut off, and goes on speaking. */
async function spokenOver(): Promise<Approved> {
  const approved = await outcomePlays();
  const { world, a } = approved;
  await speaking(world, a.caller, 'on');
  expect(await a.caller.interrupt()).toEqual([]);
  return approved;
}

/** How long it takes until the call says something, and what. */
async function nextAfter(world: World, caller: Caller): Promise<readonly [number, string[]]> {
  for (let ms = 0; ms <= 2 * MOST_MS; ms += STEP_MS) {
    const lines = caller.heard();
    if (lines.length > 0) return [ms, lines];
    await world.pass(STEP_MS);
  }
  throw new Error('The outcome is not said again.');
}

/** The outcome is heard to its end now, and never comes again. */
async function expectHeardOnce({ world, a, other }: Approved): Promise<void> {
  await hearUntilSilent(world, a.caller);
  await world.pass(2 * MOST_MS);
  await hearUntilSilent(world, a.caller);
  expect(a.caller.heard(), 'not a third time').toEqual([]);
  expect(a.cashier.card().status).toBe('VERIFIED');
  expectUntouched(other, a);
}

describe('[T12] the outcome of a request is cut off', () => {
  it('[T12] by a caller who speaks on: nothing until they have stopped and been quiet, and then it is said again, once (EC-SPEECH-12)', async () => {
    const approved = await spokenOver();
    const { world, a } = approved;
    await world.pass(6_000);
    expect(a.caller.heard(), 'while the caller speaks').toEqual([]);
    await speaking(world, a.caller, 'off');
    const [ms, lines] = await nextAfter(world, a.caller);
    expect(lines).toEqual([OUTCOME]);
    expect(ms).toBeGreaterThanOrEqual(QUIET_MS - STEP_MS);
    expect(ms).toBeLessThanOrEqual(QUIET_MS + 2 * STEP_MS);
    await expectHeardOnce(approved);
  });

  it('[T12] and the platform never reports that the caller has stopped: it is said again 10 seconds after the last sign of them, and no later (EC-SPEECH-12)', async () => {
    const approved = await spokenOver();
    const { world, a } = approved;
    const [ms, lines] = await nextAfter(world, a.caller);
    expect(lines).toEqual([OUTCOME]);
    expect(ms).toBeGreaterThanOrEqual(MOST_MS - STEP_MS);
    expect(ms).toBeLessThanOrEqual(MOST_MS + 2 * STEP_MS);
    await expectHeardOnce(approved);
  });

  it.each(['6', '7'])(
    '[T12] and the caller presses %s while the platform still reports speech: the outcome is said at once, and not again by itself (EC-SPEECH-12)',
    async (key) => {
      const approved = await spokenOver();
      const { world, a } = approved;
      await world.pass(2_000);
      expect(a.caller.heard()).toEqual([]);
      const lines = await a.caller.press(key);
      // 6 also gives the status of the request, which has the same words once the change is made.
      expect(lines).toEqual(key === '6' ? [OUTCOME, OUTCOME] : [OUTCOME]);
      await expectHeardOnce(approved);
    },
  );

  it('[T12] and the register is reset while the caller still speaks: it is said at once, before the closing words, which are the last', async () => {
    const { world, a } = await spokenOver();
    await world.pass(1_000);
    expect(await a.cashier.reset()).toEqual(APPLIED);
    // The bill went with the reset, so the outcome says what the register confirmed and no more.
    expect(a.caller.heard()).toEqual([CONFIRMED_WITHOUT_BILL, LANE_RESET]);
    expect(a.caller.ended()).toBe(true);
    await a.caller.hearOut();
  });

  it('[T12] by a key while speech is paused: voices do not hold it, and it is said again at the next pause', async () => {
    const approved = await outcomePlays({ paused: true });
    const { world, a } = approved;
    await speaking(world, a.caller, 'on');
    // 3 cuts the outcome off, and is answered.
    expect(a.caller.playing()).toEqual([OUTCOME]);
    await a.caller.interrupt();
    const total = await a.caller.press('3');
    expect(total[0]).toBe('Your current total is nine hundred rupees.');
    await a.caller.hearOut();
    const [ms, lines] = total.length > 1 ? [0, total.slice(1)] : await nextAfter(world, a.caller);
    expect(lines).toEqual([OUTCOME]);
    expect(ms, 'no wait for the voices').toBeLessThan(MOST_MS / 2);
    await expectHeardOnce(approved);
  });
});

describe('[T12] an outcome that is said for the first time', () => {
  it('[T12] does not wait for a caller who speaks', async () => {
    const { world, a, b } = await openTwoLanes();
    const other = markLane(world, b);
    await askAndSend(world, a, ONE_COFFEE);
    await hearUntilSilent(world, a.caller);
    await speaking(world, a.caller, 'on');
    expect(await a.cashier.approve()).toEqual(APPLIED);
    await world.pass(world.config.timing.coalesceMs);
    expect(a.caller.heard()).toEqual([OUTCOME]);
    await expectHeardOnce({ world, a, other });
  });
});
