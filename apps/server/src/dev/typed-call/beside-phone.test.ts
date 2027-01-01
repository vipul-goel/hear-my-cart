import { afterEach, describe, expect, it } from 'vitest';

import {
  HandshakeRefusedError,
  createMockRelayCaller,
  type MockRelayCaller,
  type RelayCall,
} from '../../../../../tests/support/mock-relay-caller/index.js';
import { loadConfig } from '../../config/index.js';
import {
  ASK_ONE_COFFEE,
  DEMO_READ,
  GUARD_MS,
  SCANNED_BY_MS,
  WORDS,
  closeAll,
  dial,
  pass,
  settle,
  startListening,
  type LiveWorld,
  type Terminal,
} from './test-support.js';

/*
 * A phone call and a typed call side by side in one real app, with the default settings. A typed
 * call can be told that a readback was presented to its end, because its terminal says so. A phone
 * call cannot: its playback tracker is the configured one, which fails closed by default, and
 * nothing that a terminal reports reaches it.
 */

const PUBLIC_BASE_URL = 'https://example.com';
/** Test values, built at run time. */
const VALUES = { accountSid: 'AC' + 'd'.repeat(32), signingSecret: 'w'.repeat(40) } as const;

/** More than the readback takes to be read out, and well within the 45 seconds a request waits. */
const READBACK_MS = 12_000;

const UNCERTAIN =
  'I could not confirm that the message finished playing, so nothing was sent. I will read it again.';
const YES_OR_NO = 'Please say yes or no.';
const CANCELLED = 'Request cancelled. Nothing was sent.';
const NOTHING_WAITING = 'Nothing is waiting for the simulated cashier.';
const SAMPLE_TOTAL = 'Your current total is one thousand one hundred forty rupees.';

const callers = new Set<MockRelayCaller>();

afterEach(async () => {
  for (const caller of callers) caller.close();
  callers.clear();
  await closeAll();
});

/** A phone caller of this app, with the call identifier given or the caller's default one. */
function phoneCaller(world: LiveWorld, callSid?: string): MockRelayCaller {
  const caller = createMockRelayCaller({
    target: `http://127.0.0.1:${String(world.port)}`,
    publicBaseUrl: PUBLIC_BASE_URL,
    ...VALUES,
    ...(callSid === undefined ? {} : { callSid }),
  });
  callers.add(caller);
  return caller;
}

/** The real app with the default settings, and only what a phone call needs to be signed. */
async function startBoth() {
  const loaded = loadConfig(
    {
      PUBLIC_BASE_URL,
      TWILIO_ACCOUNT_SID: VALUES.accountSid,
      TWILIO_AUTH_TOKEN: VALUES.signingSecret,
    },
    { generateSessionSecret: () => 's'.repeat(48) },
  );
  if (!loaded.ok) throw new Error('expected a configuration');
  expect(loaded.config.mode).toBe('local');
  expect(loaded.config.playbackTracker).toBe('fail-closed');
  expect(loaded.config.timing.consentGuardMs).toBe(GUARD_MS);
  const world = await startListening(loaded.config);

  const caller = phoneCaller(world);
  await caller.dial();
  const phone = await caller.connect();
  const typed = await dial(world);
  let taken = 0;
  return {
    world,
    phone,
    typed,
    /** What the phone call said since this was last asked. */
    heard: (): string[] => {
      const all = phone.utterances();
      const since = all.slice(taken);
      taken = all.length;
      return since;
    },
  };
}

/** Lets the server read what either call sent, then lets the same time pass for both. */
async function passForBoth(
  world: LiveWorld,
  phone: RelayCall,
  typed: Terminal,
  ms = 0,
): Promise<void> {
  await phone.sync();
  await pass(world, ms, typed);
  await phone.sync();
  await settle(world, typed);
  await phone.sync();
}

describe('[T06] a phone call beside a typed call', () => {
  it('[T06] after the same readback and the same time, a fresh 1 sends the typed call’s request and not the phone call’s, whatever the terminal reports', async () => {
    const { world, phone, typed, heard } = await startBoth();
    const both = (ms = 0): Promise<void> => passForBoth(world, phone, typed, ms);
    await both(READBACK_MS);
    phone.press('1');
    typed.press('1');
    // The simulated cashier of each demo scans the items one by one while nobody speaks, and each call
    // reads them by itself.
    await both(SCANNED_BY_MS);
    // Both began to speak well after the demo started, and each call is told so before the words.
    typed.send({ type: 'typing' });
    await phone.speak(ASK_ONE_COFFEE, { pass: both });
    typed.say(ASK_ONE_COFFEE);
    await both();
    const sofar = [WORDS.welcome, WORDS.soloStarted, ...DEMO_READ, WORDS.coffeeReadback];
    expect(heard()).toEqual(sofar);
    expect(typed.fresh()).toEqual(sofar);

    // Both readbacks have had their time. The terminal reports its own one, which has the number
    // that the phone call's readback would have, and the lines before it.
    await both(READBACK_MS);
    const readback = typed.numberOf(WORDS.coffeeReadback);
    expect(readback).toBe(sofar.length);
    const reportLines = (): void => {
      for (let line = 1; line <= readback + 3; line += 1) typed.shown(line);
      typed.shown(Number.MAX_SAFE_INTEGER);
    };
    reportLines();
    await both(READBACK_MS);
    // Nobody spoke. The phone call cannot tell that its question was heard, says so and asks it
    // again. The typed call knows that its own was, and asks for the answer.
    expect(heard()).toEqual([UNCERTAIN, WORDS.coffeeReadback]);
    expect(typed.fresh()).toEqual([YES_OR_NO]);

    // The phone call's fresh 1, with reports of the terminal right before and right after it.
    reportLines();
    await both();
    phone.press('1');
    reportLines();
    await both();
    expect(heard()).toEqual([UNCERTAIN, WORDS.coffeeReadback]);

    // The typed call's fresh 1, at the same moment.
    typed.press('1');
    await both(2_000);
    expect(typed.fresh()).toEqual([WORDS.sending, WORDS.received]);
    expect(heard()).toEqual([]);

    // The request of the phone call still waits for a 1 that counts, so it was not sent: 2 cancels
    // it, the demo then has nothing for 9 to review, and the bill is the sample's.
    reportLines();
    phone.press('2');
    await both(2_000);
    expect(heard()).toEqual([CANCELLED]);
    phone.press('9');
    await both(READBACK_MS);
    expect(heard()).toEqual([NOTHING_WAITING]);
    phone.press('3');
    await both(2_000);
    expect(heard()).toEqual([SAMPLE_TOTAL]);

    // The typed call's 9 does have a request to review.
    typed.press('9');
    await both(2_000);
    expect(typed.fresh()[0]).toBe(WORDS.nowOnePacket);
    expect(heard()).toEqual([]);
    expect(phone.utterances()).not.toContain(WORDS.sending);
    expect(phone.utterances()).not.toContain(WORDS.received);
  });
});

describe('[T15] the phone line of an app with a typed call up', () => {
  it('[T15] a relay handshake with no signature is refused with 403, the same handshake signed is taken, and the typed call goes on', async () => {
    const { world, typed } = await startBoth();
    await settle(world, typed);
    expect(typed.fresh()).toEqual([WORDS.welcome]);

    // Another call, set up as it should be, so that only the signature is missing.
    const caller = phoneCaller(world, 'CA' + 'b'.repeat(32));
    await caller.dial();
    const refused = caller.connect({ signature: { kind: 'omit' } });
    await expect(refused).rejects.toBeInstanceOf(HandshakeRefusedError);
    await expect(refused).rejects.toMatchObject({ status: 403 });
    const second = await caller.connect();
    await passForBoth(world, second, typed);
    expect(second.utterances()).toEqual([WORDS.welcome]);

    expect(typed.isOpen()).toBe(true);
    typed.press('1');
    await pass(world, READBACK_MS, typed);
    expect(typed.fresh()).toEqual([WORDS.soloStarted]);
  });
});
