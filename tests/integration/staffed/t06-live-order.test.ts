import { describe, expect, it } from 'vitest';

import {
  NOTHING_HERE,
  OFFER_PLAYBACK_UNCERTAIN,
  ONE_COFFEE,
  ON_SCREEN,
  PLAYBACK_UNCERTAIN,
  SENDING,
  SPEECH_PAUSED,
  TWO_PACKETS_SHOWN,
  expectUntouched,
  markLane,
  menuActions,
  menuOpened,
  openTwoLanes,
  withdrawOffer,
  withdrawn,
  type LaneMark,
  type Party,
  type World,
} from './helpers/index.js';
import { KEYS_ALONE, withKeys } from './t06-spoken-support.js';

/*
 * Whole requests by the keypad on the app the server runs, with the platform's messages in the order
 * live calls have shown, the `interrupt` that comes after a key included. With the event tracker one
 * fresh 1 after a readback that was heard to its end sends one card. With the tracker a server has
 * when nothing is set, no card is ever sent. The platform's speaking events say `on` and `off`, as
 * on every live call whose log tells their values.
 */

/** The question for the new quantity in the keypad menu. As built. */
const NEW_QUANTITY = 'Enter the new quantity for instant coffee, then press the hash key.';
/** What the call says to words that ask for nothing it can do. As built. */
const CANNOT_HELP = "I can't help with that.";
/** How long a readback that was cut off waits at the most before it is read again. As built. */
const READ_AGAIN_MS = 5_000;
/** A key with no action gets its line at most once in this time (docs/FEATURES.md, section 6.2). */
const NOTHING_HERE_AGAIN_MS = 10_000;
/** Made-up words that hold a yes. */
const SPOKEN = 'Yes, marmalade.';

type TrackerChoice = 'event' | 'default';

interface Call {
  readonly world: World;
  readonly party: Party;
  readonly bystander: LaneMark;
  readonly pass: (ms: number) => Promise<void>;
}

async function openCall(tracker: TrackerChoice): Promise<Call> {
  const { world, a, b } = await openTwoLanes({
    app: 'failClosed',
    ...(tracker === 'event' ? { env: { PLAYBACK_TRACKER: 'event' } } : {}),
  });
  expect(world.config.playbackTracker).toBe(tracker === 'event' ? 'event' : 'fail-closed');
  const pass = (ms: number): Promise<void> => world.pass(ms);
  // The lines that linked the call were heard without a report. They are reported now.
  await a.caller.relay.playOut({ pass });
  return { world, party: a, bystander: markLane(world, b), pass };
}

function expectNoCardAnywhere(world: World, after: string): void {
  for (const cashier of world.cashiers()) {
    const frames = [...cashier.framesOf('Card'), ...cashier.framesOf('CardUpdate')];
    expect(frames, `${after}: cards sent to ${cashier.lane}`).toEqual([]);
    expect(world.services.requests.openCards(cashier.lane), after).toEqual([]);
  }
}

/** The register was sent one card for one packet, once, and the lane has this one request. */
function expectOneCard({ world, party: { cashier } }: Call): void {
  const card = cashier.card();
  expect(card).toMatchObject({ itemName: 'Instant coffee', requestedQuantity: 1 });
  expect(cashier.framesOf('Card').map((frame) => frame.card.requestId)).toEqual([card.requestId]);
  expect(world.services.requests.openCards(cashier.lane)).toEqual([card]);
}

/** The request of one coffee in the menu. Each menu line is cut off by the key that answers it. */
async function askOverTheMenu(
  { party: { caller }, pass }: Call,
  readback: string = ONE_COFFEE.readback,
): Promise<void> {
  expect(await caller.press('#')).toEqual([menuOpened('Instant coffee, two packets')]);
  await caller.relay.startPlaying({ pass, sentences: 1 });
  await caller.relay.cutWithKey('1', { pass, answered: 'before-stop' });
  expect(caller.heard()).toEqual([menuActions('instant coffee')]);
  await caller.relay.startPlaying({ pass, sentences: 1 });
  await caller.relay.cutWithKey('1', { pass, answered: 'after-stop' });
  expect(caller.heard()).toEqual([NEW_QUANTITY]);
  await caller.relay.playOut({ pass });
  expect(await caller.press('1#')).toEqual([readback]);
}

/** Hears everything to its end and lets the guard window pass. Nothing new is said. */
async function hearToTheEnd({ world, party: { caller }, pass }: Call): Promise<void> {
  await caller.relay.playOut({ pass });
  await pass(world.config.timing.consentGuardMs);
  expect(caller.heard(), 'nothing is said while the readback waits for its key').toEqual([]);
}

/** The readback is cut off once by a 1 and once by a spoken yes. It is being read again after. */
async function cutTwice(call: Call): Promise<void> {
  const {
    world,
    party: { caller },
    pass,
  } = call;
  await caller.relay.startPlaying({ pass, sentences: 1 });
  await caller.relay.cutWithKey('1', { pass, answered: 'before-stop' });
  expect(caller.heard()).toEqual([PLAYBACK_UNCERTAIN, ONE_COFFEE.readback]);
  expectNoCardAnywhere(world, 'a 1 over the readback');

  await caller.relay.startPlaying({ pass, sentences: 2 });
  await caller.relay.cutByVoice(SPOKEN, { pass });
  await world.settle();
  expect(caller.heard()).toEqual([CANNOT_HELP, ONE_COFFEE.readback]);
  expectNoCardAnywhere(world, 'a yes over the readback');
  await pass(READ_AGAIN_MS);
  expect(caller.heard(), 'the cut-off reading does not come as well').toEqual([]);
}

describe('[T06] a whole request in the order of live calls, cut off once by a key and once by the caller’s voice', () => {
  it('[T06] with the event tracker it ends in exactly one card, after one fresh 1 (EC-CONS-01, -09, -14)', async () => {
    const call = await openCall('event');
    const { world, party, bystander, pass } = call;
    const { caller } = party;
    await askOverTheMenu(call);
    await cutTwice(call);
    await hearToTheEnd(call);
    expectNoCardAnywhere(world, 'a readback heard to its end');

    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expectOneCard(call);
    // More ones, over what is said now and after it, send nothing more.
    await caller.relay.startPlaying({ pass });
    await caller.relay.cutWithKey('1', { pass });
    expect(caller.heard()).toEqual([NOTHING_HERE]);
    await caller.relay.playOut({ pass });
    // The key cut the news of the screen off, so that is said again.
    expect(caller.heard()).toEqual([ON_SCREEN]);
    await pass(NOTHING_HERE_AGAIN_MS);
    expect(await caller.press('1')).toEqual([NOTHING_HERE]);
    await caller.relay.playOut({ pass });
    expectOneCard(call);
    expect(world.capture.lines.join('\n')).not.toMatch(/marmalade/iu);
    expectUntouched(bystander, party);
  });

  it('[T06] with no tracker set, the same call never sends a card, however often the readback is heard to its end (EC-CONS-17, -18)', async () => {
    const call = await openCall('default');
    const { world, party, bystander } = call;
    await askOverTheMenu(call);
    await cutTwice(call);
    for (const time of ['first', 'second']) {
      await hearToTheEnd(call);
      expect(await party.caller.press('1'), `the ${time} 1`).toEqual([
        PLAYBACK_UNCERTAIN,
        ONE_COFFEE.readback,
      ]);
      expectNoCardAnywhere(world, `the ${time} 1`);
    }
    expect(world.capture.lines.join('\n')).not.toMatch(/marmalade/iu);
    expectUntouched(bystander, party);
  });
});

describe('[T06] the event tracker on the real server', () => {
  it.each([
    { on: 'ON', off: 'OFF' },
    { on: 'true', off: 'false' },
    { on: 'on', off: 'stopped' },
  ])(
    '[T06] a readback whose speaking events say $on and $off is never taken as heard, and a 1 sends no card (EC-CONS-17)',
    async ({ on, off }) => {
      const call = await openCall('event');
      const { world, party, bystander, pass } = call;
      const { caller } = party;
      await askOverTheMenu(call);
      caller.relay.sendInfo({ name: 'agentSpeaking', value: on });
      for (const value of ONE_COFFEE.readback.split(/(?<=[.?!])\s+/u)) {
        await pass(1_400);
        caller.relay.sendInfo({ name: 'tokensPlayed', value });
      }
      caller.relay.sendInfo({ name: 'agentSpeaking', value: off });
      await pass(world.config.timing.consentGuardMs * 4);
      expect(await caller.press('1')).toEqual([PLAYBACK_UNCERTAIN, ONE_COFFEE.readback]);
      expectNoCardAnywhere(world, 'a readback with other values');
      expectUntouched(bystander, party);
    },
  );

  it('[T06] with speech paused, a yes over the readback cuts nothing off, and one fresh 1 after its end sends one card', async () => {
    const call = await openCall('event');
    const { world, party, bystander, pass } = call;
    const { caller } = party;
    expect(await caller.press('*')).toEqual([SPEECH_PAUSED]);
    await caller.relay.playOut({ pass });
    await askOverTheMenu(call, withKeys(ONE_COFFEE.readback, KEYS_ALONE));
    await caller.relay.startPlaying({ pass, sentences: 1 });
    await caller.relay.speak(SPOKEN, { pass });
    expect(caller.heard()).toEqual([]);
    expectNoCardAnywhere(world, 'a yes with speech paused');
    await hearToTheEnd(call);
    expectNoCardAnywhere(world, 'the end of the readback');
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    expectOneCard(call);
    expectUntouched(bystander, party);
  });

  it('[T06] an offer to withdraw: a 1 over it withdraws nothing, and one fresh 1 after its end withdraws the request once (EC-CONS-19)', async () => {
    const call = await openCall('event');
    const { world, party, bystander, pass } = call;
    const { caller, cashier } = party;
    await askOverTheMenu(call);
    await hearToTheEnd(call);
    expect(await caller.press('1')).toEqual([SENDING, ON_SCREEN]);
    await caller.relay.playOut({ pass });

    const offer = withdrawOffer('instant coffee');
    expect(await caller.press('6')).toEqual([ON_SCREEN, offer]);
    // The news of the screen has played, and the offer is playing.
    await caller.relay.startPlaying({ pass, sentences: 1 });
    await caller.relay.cutWithKey('1', { pass });
    expect(caller.heard()).toEqual([OFFER_PLAYBACK_UNCERTAIN, offer]);
    expectOneCard(call);
    await hearToTheEnd(call);
    expectOneCard(call);

    expect(await caller.press('1')).toEqual([withdrawn('instant coffee', TWO_PACKETS_SHOWN)]);
    expect(cashier.card().status).toBe('WITHDRAWN');
    expect(world.services.requests.openCards(cashier.lane)).toEqual([]);
    expectUntouched(bystander, party);
  });
});
