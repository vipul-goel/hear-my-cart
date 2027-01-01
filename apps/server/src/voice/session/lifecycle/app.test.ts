import { CallHandleSchema, type CommandResult } from '@hear-my-cart/contracts';
import type { FakeScheduler } from '@hear-my-cart/domain/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  closeAllTestApps,
  createTestApp,
  type TestApp,
} from '../../../../../../tests/support/harness.js';
import {
  createMockRelayCaller,
  type MockRelayCaller,
  type RelayCall,
} from '../../../../../../tests/support/mock-relay-caller/index.js';
import {
  APPLIED,
  COFFEE,
  LANE_A,
  linkThroughServices,
  servicesOfApp,
} from '../../../wiring/test-support.js';
import type { SoloMode } from '../../../services/facade.js';
import { SOLO_NOT_STARTED, SOLO_STARTED } from '../../dialog/controller/words.js';
import { apartFromTheReading, type SaidApart } from '../../dialog/reading/in-log/test-support.js';
import { notUnderstoodAtWelcome } from '../../dialog/welcome/words.js';
import { welcome, welcomeChoices } from '../../templates/index.js';
import { NOT_UNDERSTOOD, codePrompt } from '../../templates/pairing/index.js';
import { ENDED_CALL_MEMORY_MS, RELAY_TOKEN_TTL_MS, twiml } from '../../twilio/index.js';
import {
  SPEECH_PER_WORD_MS,
  WORDS_HANDED_OVER_MS,
  countSpokenWords,
} from '../call/certainly-after.js';

/*
 * Calls of the real app, through its signed webhook and relay socket, driven by the mock relay
 * caller: the composition root gives each connected call its facades over the register's
 * services, and whatever ends the call tears them down once. The app's solo demos are the real
 * ones, except where a test has them refuse every start, or their registers refuse scans.
 */

/** While `refuse` is true, the demos of every app refuse each start as one that cannot be built. */
const demos = vi.hoisted(() => ({ refuse: false }));

vi.mock('../../../solo/index.js', async (importOriginal) => {
  const original = await importOriginal<{
    readonly createSoloMode: (deps: unknown) => SoloMode;
  }>();
  return {
    ...original,
    createSoloMode: (deps: unknown): SoloMode => {
      const real = original.createSoloMode(deps);
      return {
        start: (call) => (demos.refuse ? { ok: false, error: 'unavailable' } : real.start(call)),
      };
    },
  };
});

/**
 * The register of every demo refuses each scan of the items in `refused`, or of every item for
 * `all`. `asked` holds the item of every scan it was asked for, in order.
 */
const scans = vi.hoisted(() => ({
  refused: [] as readonly string[] | 'all',
  asked: [] as string[],
}));

vi.mock('../../../solo/register.js', async (importOriginal) => {
  interface Action {
    readonly type: string;
    readonly sku?: string;
  }
  interface Authority {
    readonly act: (capability: unknown, action: Action) => Promise<CommandResult>;
  }
  const original = await importOriginal<{
    readonly openSoloRegister: (deps: unknown) => { readonly authority: Authority };
  }>();
  return {
    ...original,
    openSoloRegister: (deps: unknown) => {
      const register = original.openSoloRegister(deps);
      const { authority } = register;
      const act: Authority['act'] = (capability, action) => {
        const { type, sku } = action;
        if (type === 'Scan' && sku !== undefined) {
          scans.asked.push(sku);
          if (scans.refused === 'all' || scans.refused.includes(sku)) {
            return Promise.resolve({ outcome: 'rejected', reason: 'notAllowed' });
          }
        }
        return authority.act(capability, action);
      };
      return { ...register, authority: { ...authority, act } };
    },
  };
});

afterEach(() => {
  demos.refuse = false;
  scans.refused = [];
  scans.asked.length = 0;
});

const PUBLIC_BASE_URL = 'https://example.com';
/** Test values, built at run time. */
const VALUES = { accountSid: 'AC' + 'd'.repeat(32), signingSecret: 'w'.repeat(40) } as const;

function localEnv(voiceFlow: 'full' | 'probe' | null): Record<string, string> {
  return {
    PUBLIC_BASE_URL,
    TWILIO_ACCOUNT_SID: VALUES.accountSid,
    TWILIO_AUTH_TOKEN: VALUES.signingSecret,
    ...(voiceFlow === null ? {} : { VOICE_FLOW: voiceFlow }),
  };
}

const callers = new Set<MockRelayCaller>();

function callerFor(testApp: TestApp, callSid?: string): MockRelayCaller {
  const caller = createMockRelayCaller({
    target: testApp.origin,
    publicBaseUrl: PUBLIC_BASE_URL,
    accountSid: VALUES.accountSid,
    signingSecret: VALUES.signingSecret,
    ...(callSid === undefined ? {} : { callSid }),
  });
  callers.add(caller);
  return caller;
}

afterEach(async () => {
  for (const caller of callers) caller.close();
  callers.clear();
  await closeAllTestApps();
});

/**
 * So long after the 1 that started a demo its simulated cashier has nothing left to scan, for a
 * caller who stays quiet, also when each item is tried three times, and the bill was read out.
 */
const SCANNED_BY_MS = 90_000;

/** Lets the server handle what the call sent, run due timers, and send what it has. */
async function flush(call: RelayCall, scheduler: FakeScheduler, ms = 0): Promise<void> {
  await call.sync();
  await scheduler.advanceByAsync(0);
  if (ms > 0) await scheduler.advanceByAsync(ms);
  await call.sync();
}

/**
 * The caller speaks as on a phone, and so long after everything before that the words, once they
 * come, were certainly begun after it.
 */
async function speak(call: RelayCall, scheduler: FakeScheduler, words: string): Promise<void> {
  await flush(call, scheduler, WORDS_HANDED_OVER_MS + SPEECH_PER_WORD_MS * countSpokenWords(words));
  await call.speak(words, { pass: (ms) => scheduler.advanceByAsync(ms) });
}

function linesWith(testApp: TestApp, message: string): Record<string, unknown>[] {
  return testApp.capture.records().filter((record) => record.msg === message);
}

/** The teardown lines, without the logger's own fields. */
function teardowns(testApp: TestApp): Record<string, unknown>[] {
  return testApp.capture
    .records()
    .filter((record) => record.event === 'callTornDown')
    .map((record) => ({ call: record.call, source: record.source, outcome: record.outcome }));
}

function connectedHandle(testApp: TestApp): unknown {
  const handles = linesWith(testApp, 'relay call connected').map((record) => record.call);
  expect(handles).toHaveLength(1);
  return handles[0];
}

/** What the call has said, with what it read of the bill by itself apart from the rest. */
function heardOn(testApp: TestApp, handle: unknown, call: RelayCall): SaidApart {
  return apartFromTheReading(testApp.capture.records(), String(handle), call.utterances());
}

/** What a demo reads out as its simulated cashier scans, in the words that are read then. */
const NOTHING_YET = 'Nothing is scanned yet. I will read each item as it is scanned.';
const COFFEE_READ = 'Instant coffee, two hundred grams, two hundred forty rupees.';
const COFFEE_AGAIN = 'Instant coffee again. Two packets now, four hundred eighty rupees.';
const RICE_READ = 'Rice, five kilos, four hundred rupees.';
const BREAD_READ = 'Bread, four hundred grams, one hundred rupees.';
const TEA_READ = 'Tea, two hundred fifty grams, one hundred sixty rupees.';

async function connectedCall(testApp: TestApp, callSid?: string) {
  const caller = callerFor(testApp, callSid);
  await caller.dial();
  const call = await caller.connect({ closeOnEnd: false });
  await flush(call, testApp.scheduler);
  return { caller, call, handle: connectedHandle(testApp) };
}

describe('[F10] a call of the real app gets the composition root’s facades', () => {
  it.each([
    ['unset', null],
    ['full', 'full'],
  ] as const)(
    '[F10] with the voice flow %s, the call runs the conversation: its first line is the welcome, and the call goes on',
    async (_name, voiceFlow) => {
      const testApp = await createTestApp({ env: localEnv(voiceFlow) });
      expect(testApp.config.voiceFlow).toBe('full');
      const { call } = await connectedCall(testApp);

      expect(call.utterances()).toEqual([welcome()]);
      expect(call.endReceived()).toBe(false);
      expect(linesWith(testApp, 'the facades of a call could not be built')).toEqual([]);
      call.hangUp();
      await call.closed;
    },
  );

  it('[F01] on a phone call, 1 at the welcome starts a solo demo: it says that the cashier is simulated, 3 gives the total of the sample once its items were scanned, and the call goes on', async () => {
    const testApp = await createTestApp({ env: localEnv('full') });
    const { call, handle } = await connectedCall(testApp);

    call.press('1');
    await flush(call, testApp.scheduler);
    expect(call.utterances()).toEqual([welcome(), SOLO_STARTED]);
    await flush(call, testApp.scheduler, SCANNED_BY_MS);
    expect(scans.asked).toEqual(['COF-I', 'RIC', 'COF-I', 'BRD', 'TEA']);
    const { said, read } = heardOn(testApp, handle, call);
    expect(said, 'nothing but the reading is said by itself').toEqual([welcome(), SOLO_STARTED]);
    expect(read).toEqual([
      NOTHING_YET,
      COFFEE_READ,
      RICE_READ,
      COFFEE_AGAIN,
      BREAD_READ,
      TEA_READ,
      expect.stringMatching(/^Your current total is one thousand one hundred forty rupees\. /u),
      'You can ask me anything about it, or say only totals, or stop reading.',
    ]);
    call.press('3');
    await flush(call, testApp.scheduler);

    const heard = call.utterances().slice(said.length + read.length);
    expect(heard).toHaveLength(1);
    expect(heard[0]).toContain('one thousand one hundred forty rupees');
    expect(call.endReceived()).toBe(false);
    expect(call.closeInfo()).toBeNull();
    call.hangUp();
    await call.closed;
  });

  it.each([
    ['unset', null],
    ['full', 'full'],
  ] as const)(
    '[F01] with the voice flow %s, when the demo cannot be built 1 at the welcome says so, then the choices again; 2 then opens the code entry with its prompt, and choices still waiting are not said when 1 and 2 come in one burst',
    async (_name, voiceFlow) => {
      demos.refuse = true;
      const testApp = await createTestApp({ env: localEnv(voiceFlow) });
      expect(testApp.config.voiceFlow).toBe('full');
      const { call } = await connectedCall(testApp);

      call.press('1');
      await flush(call, testApp.scheduler);
      call.press('2');
      await flush(call, testApp.scheduler);

      const heard = call.utterances();
      expect(heard[0]).toBe(welcome());
      expect(heard.slice(1)).toEqual([SOLO_NOT_STARTED, welcomeChoices(), codePrompt()]);
      expect(call.endReceived()).toBe(false);
      call.hangUp();
      await call.closed;

      // Another call that sends each key together with words, and the two keys together.
      const caller = callerFor(testApp, 'CA' + 'b'.repeat(32));
      await caller.dial();
      const burst = await caller.connect({ closeOnEnd: false });
      burst.press('1');
      burst.say('what is the total');
      await flush(burst, testApp.scheduler);
      burst.press('12');
      burst.say('yes');
      await flush(burst, testApp.scheduler, 45_000);
      expect(burst.utterances()).toEqual([
        welcome(),
        SOLO_NOT_STARTED,
        welcomeChoices(),
        notUnderstoodAtWelcome(),
        SOLO_NOT_STARTED,
        codePrompt(),
        `${NOT_UNDERSTOOD} ${codePrompt()}`,
      ]);
      expect(burst.endReceived()).toBe(false);
      expect(burst.closeInfo()).toBeNull();
      expect(linesWith(testApp, 'intent proposal')).toEqual([]);
      expect(linesWith(testApp, 'a confirmation ended without consent')).toEqual([]);
      expect(linesWith(testApp, 'consent was given')).toEqual([]);
      burst.hangUp();
      await burst.closed;
      await vi.waitFor(() => {
        expect(linesWith(testApp, 'relay call ended')).toHaveLength(2);
      });
      // No key that was pressed is in any log line.
      expect(testApp.capture.textWithoutLoggerNumbers()).not.toMatch(/[0-9*#]/);
    },
  );

  /** The log lines on steps of a simulated cashier that failed, as written. */
  const failedSteps = (testApp: TestApp): string[] =>
    testApp.capture.lines.filter((line) =>
      line.includes('A step of the simulated cashier failed.'),
    );

  /** One such line for each place in the list, in fixed words: nothing in it tells the item. */
  function expectFailedScans(testApp: TestApp, places: number): void {
    const failed = failedSteps(testApp);
    expect(failed).toHaveLength(places);
    for (const line of failed) {
      expect(JSON.parse(line)).toMatchObject({ level: 50, step: 'Scan' });
      expect(line).not.toMatch(/COF-I|RIC|BRD|TEA|coffee|rice|bread|\btea\b/i);
    }
  }

  it('[F01] [F06] when the register of a demo refuses every scan, the call goes on with an empty bill and each refused place has one log line of fixed words; no line of the call holds an amount, a quantity or an item of a bill but the zero that the register shows, and after 8 the review total of the empty bill still comes', async () => {
    scans.refused = 'all';
    const testApp = await createTestApp({ env: localEnv('full') });
    const { call } = await connectedCall(testApp);

    for (const key of ['1', '3', '8', '9']) {
      call.press(key);
      await flush(call, testApp.scheduler);
    }
    for (const words of ['what is the total', 'how many packets of rice are on my bill']) {
      await speak(call, testApp.scheduler, words);
      await flush(call, testApp.scheduler);
    }
    // The caller is quiet until the simulated cashier has left out every item.
    for (let passed = 0; call.utterances().length < 8 && passed < 120_000; passed += 1_000) {
      await flush(call, testApp.scheduler, 1_000);
    }
    const heard = call.utterances();
    // What the store sells is no part of the bill: it is said of an item that the caller has named.
    const fromTheStore =
      'Rice is not on your bill. The store has it in a 5 kg bag, at four hundred rupees for one bag, before an offer of forty rupees off.';
    expect(heard).toEqual([
      welcome(),
      SOLO_STARTED,
      'No items are on the bill. Your current total is zero rupees.',
      'The simulated cashier scans the rest first. Then you will hear the review total.',
      'Nothing is waiting for the simulated cashier.',
      'No items are on the bill. Your current total is zero rupees.',
      fromTheStore,
      'Your basket is marked ready for checkout. No items are on the bill. Your current total is zero rupees. Say repeat to hear it again.',
    ]);

    // Apart from the keys to press, the zero of the empty bill and what the store sells, no line has
    // a number, a word of an amount or the name of an item.
    const ofTheBill =
      /\d|₹|\b(rupees?|paise|packets?|coffees?|rice|bread|tea|one|two|three|four|five|six|seven|eight|nine|ten|forty|hundred|thousand)\b/i;
    const ofTheLine = (line: string): string =>
      line
        .replace('Your current total is zero rupees.', '')
        .replace(/\b(press|or) \d\b/gi, '')
        .replace(fromTheStore, '');
    for (const line of heard) expect(ofTheLine(line)).not.toMatch(ofTheBill);
    expect(ofTheLine('Your current total is ₹1,140.')).toMatch(ofTheBill);
    expect(ofTheLine('Your current total is forty rupees.')).toMatch(ofTheBill);
    expect(ofTheLine('There are two packets of it.')).toMatch(ofTheBill);

    expect(call.endReceived()).toBe(false);
    expect(call.closeInfo()).toBeNull();
    expect(scans.asked, 'each of the five places three times').toHaveLength(15);
    expectFailedScans(testApp, 5);
    call.hangUp();
    await call.closed;
  });

  it.each([
    {
      name: 'one item, which has one place in the list',
      refused: ['RIC'],
      tries: 7,
      places: 1,
      total:
        'Three different items are on your bill, four units in all. Your current total is seven hundred forty rupees. Shall I read every item?',
      reads: [
        NOTHING_YET,
        COFFEE_READ,
        'Instant coffee, two packets now, four hundred eighty rupees, and bread, one hundred rupees, and tea, one hundred sixty rupees.',
      ],
    },
    {
      name: 'one item, which has two places in the list',
      refused: ['COF-I'],
      tries: 9,
      places: 2,
      total:
        'Three different items are on your bill, one of each. Your current total is six hundred sixty rupees. Shall I read every item?',
      reads: [
        NOTHING_YET,
        RICE_READ,
        'Bread, one hundred rupees, and tea, one hundred sixty rupees.',
      ],
      // The offer of the store that is not on the bill yet: told once, also after Ready.
      after: [
        'Your current total is six hundred sixty rupees. Rice has an offer of forty rupees off, which is not on your bill yet. You can ask the cashier for it.',
      ],
    },
    {
      name: 'every item',
      refused: 'all' as const,
      tries: 15,
      places: 5,
      total:
        'No items are on the bill. Your current total is zero rupees. Say repeat to hear it again.',
      reads: [NOTHING_YET],
    },
  ])(
    '[F06] a register that refuses $name every time does not keep a caller who said "I\'m finished" waiting: the review total of what is on the bill comes, once, and nothing is scanned after it',
    async ({ refused, tries, places, total, reads, after = [] }) => {
      scans.refused = refused;
      const testApp = await createTestApp({ env: localEnv('full') });
      const { scheduler } = testApp;
      const { call, handle } = await connectedCall(testApp);
      const heard = () => heardOn(testApp, handle, call);
      call.press('1');
      while (scans.asked.length === 0) await flush(call, scheduler, 1_000);
      await speak(call, scheduler, "I'm finished");
      await flush(call, scheduler);
      const before = [
        welcome(),
        SOLO_STARTED,
        'The simulated cashier scans the rest first. Then you will hear the review total.',
      ];
      expect(heard().said).toEqual(before);

      // What is on the bill is read out as it is scanned, and what was refused is not.
      const review = `Your basket is marked ready for checkout. ${total}`;
      for (let passed = 0; heard().said.length < 4 && passed < 60_000; passed += 1_000) {
        await flush(call, scheduler, 1_000);
      }
      expect(heard()).toEqual({ said: [...before, review], read: reads });
      expect(call.utterances().at(-1), 'the review total after all that was read').toBe(review);
      expect(call.endReceived()).toBe(false);
      expect(scans.asked).toHaveLength(tries);
      expectFailedScans(testApp, places);

      // The call then ends as every finished demo does.
      await flush(call, scheduler, 60_000);
      expect(heard()).toEqual({
        said: [
          ...before,
          review,
          'The solo demo is finished, so this call will end now. Thank you, and goodbye.',
        ],
        read: [...reads, ...after],
      });
      expect(call.endReceived()).toBe(true);
      expect(scans.asked, 'nothing is scanned any more').toHaveLength(tries);
      expectFailedScans(testApp, places);
      call.hangUp();
      await call.closed;
    },
  );
});

describe('[T14] the end of a call of the real app tears its facades down once', () => {
  it('[T14] the caller hangs up, then the status callbacks arrive: one teardown, from the socket (EC-CALL-09, EC-CALL-10)', async () => {
    const testApp = await createTestApp({ env: localEnv('full') });
    const { caller, call, handle } = await connectedCall(testApp);

    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(linesWith(testApp, 'relay call ended')).toHaveLength(1);
    });
    expect((await caller.postStatus({ SessionStatus: 'ended' })).status).toBe(200);
    expect((await caller.postStatus({ CallStatus: 'completed' })).status).toBe(200);
    await testApp.scheduler.advanceByAsync(0);

    expect(teardowns(testApp)).toEqual([{ call: handle, source: 'socket', outcome: 'ended' }]);
    expect(linesWith(testApp, 'call status received').map((record) => record.outcome)).toEqual([
      'already-ended',
      'already-ended',
    ]);
  });

  it('[T14] the Connect action’s callback reports a failed session during the call: one teardown, as for a hang-up, and the socket that closes after it changes nothing (EC-CALL-15)', async () => {
    const testApp = await createTestApp({ env: localEnv('full') });
    const { caller, call, handle } = await connectedCall(testApp);

    expect((await caller.postStatus({ SessionStatus: 'failed' })).status).toBe(200);
    await call.closed;
    expect((await caller.postStatus({ CallStatus: 'completed' })).status).toBe(200);
    await testApp.scheduler.advanceByAsync(0);

    expect(teardowns(testApp)).toEqual([{ call: handle, source: 'status', outcome: 'ended' }]);
    expect(linesWith(testApp, 'relay call ended')).toHaveLength(1);
  });

  it('[T14] a call that never connects expires with no facades, and its end changes nothing', async () => {
    const testApp = await createTestApp({ env: localEnv('full') });
    const caller = callerFor(testApp);
    await caller.dial();
    await testApp.scheduler.advanceByAsync(60_000);
    expect((await caller.postStatus({ CallStatus: 'completed' })).status).toBe(200);

    expect(linesWith(testApp, 'call status received').map((record) => record.outcome)).toEqual([
      'already-ended',
    ]);
    expect(teardowns(testApp)).toEqual([]);
  });

  it('[T14] a signed status callback for a call the store does not know, never admitted or already forgotten, is answered with a hang-up and reaches no teardown: no lane, link, draft or request of a linked call changes, nothing is delivered, and no teardown line is written', async () => {
    const testApp = await createTestApp({ env: localEnv('full') });
    const services = servicesOfApp(testApp.app.fastify);
    // A call that never connects expires, and the store forgets it later.
    const forgotten = callerFor(testApp, 'CA' + 'f'.repeat(32));
    expect((await forgotten.dial()).status).toBe(200);
    await testApp.scheduler.advanceByAsync(RELAY_TOKEN_TTL_MS);
    await testApp.scheduler.advanceByAsync(ENDED_CALL_MEMORY_MS);
    // A call that was never admitted.
    const stranger = callerFor(testApp, 'CA' + 'e'.repeat(32));

    // A connected call linked to lane A, with a draft in the book of the lane's generation.
    const at = services.openLane(LANE_A);
    expect(
      await services.cashier.act(
        { kind: 'lane', lane: LANE_A },
        { type: 'LoadSample', generation: at.generation },
      ),
    ).toEqual(APPLIED);
    const connected = await connectedCall(testApp);
    const { call } = connected;
    const handle = CallHandleSchema.parse(connected.handle);
    await linkThroughServices(services, LANE_A, handle);
    const coffee = services.store.current(LANE_A)?.basket.lines.find((line) => line.sku === COFFEE);
    if (coffee === undefined) throw new Error('expected the coffee line');
    const drafted = services.requests.draft(at, coffee.lineId, { kind: 'remove' });
    if (!drafted.ok) throw new Error(`expected a draft, not ${drafted.error}`);
    await flush(call, testApp.scheduler);

    const delivered: unknown[] = [];
    services.bus.subscribeLane(LANE_A, (message) => {
      delivered.push(message);
    });
    services.bus.subscribeCall(handle, (message) => {
      delivered.push(message);
    });
    const state = () => ({
      lane: services.store.current(LANE_A),
      link: services.pairing.linkOf(handle),
      pairing: services.pairing.callPairing(handle),
      laneView: services.pairing.laneView(LANE_A),
      open: services.requests.openRequest(at),
      cards: services.requests.openCards(LANE_A),
      heard: call.utterances(),
    });
    const before = state();
    expect(before.link).toEqual({ lane: LANE_A, ...at });
    expect(before.open).toBeNull();
    // The status route answers with a hang-up, except for a session reported failed while the call
    // is still in progress: one line in the platform's own voice then comes before the hang-up.
    // None of the callbacks here is that case: none says a session failed with the call going.
    const hangUp = { status: 200, contentType: twiml.TWIML_CONTENT_TYPE, body: twiml.HANGUP_TWIML };

    expect(await stranger.postStatus({ CallStatus: 'completed' })).toEqual(hangUp);
    expect(await forgotten.postStatus({ SessionStatus: 'ended' })).toEqual(hangUp);
    await flush(call, testApp.scheduler);

    expect(linesWith(testApp, 'call status received').map((record) => record.outcome)).toEqual([
      'unknown-call',
      'unknown-call',
    ]);
    expect(teardowns(testApp)).toEqual([]);
    expect(linesWith(testApp, 'relay call ended')).toEqual([]);
    expect(delivered).toEqual([]);
    expect(state()).toEqual(before);
    expect(call.endReceived()).toBe(false);
    // The draft is still in the book: it can be sent.
    const sent = services.requests.submit(at, drafted.value.draftId);
    if (!sent.ok) throw new Error(`expected a request, not ${sent.error}`);
    await flush(call, testApp.scheduler);

    // With a request open, another callback for the unknown call changes nothing either.
    const withRequest = state();
    const request = services.requests.request(at, sent.value.requestId);
    const from = delivered.length;
    expect(await stranger.postStatus({ SessionStatus: 'failed' })).toEqual(hangUp);
    await flush(call, testApp.scheduler);

    expect(linesWith(testApp, 'call status received').map((record) => record.outcome)).toEqual([
      'unknown-call',
      'unknown-call',
      'unknown-call',
    ]);
    expect(delivered.slice(from)).toEqual([]);
    expect(services.requests.request(at, sent.value.requestId)).toEqual(request);
    expect(state()).toEqual(withRequest);
    expect(teardowns(testApp)).toEqual([]);
    // The call's own end still tears it down, once.
    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(teardowns(testApp)).toEqual([
        { call: connected.handle, source: 'socket', outcome: 'ended' },
      ]);
    });
  });

  it('[T14] a probe call gets facades it never uses, and its hang-up tears them down once', async () => {
    const testApp = await createTestApp({ env: localEnv('probe') });
    const { call, handle } = await connectedCall(testApp);
    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(teardowns(testApp)).toEqual([{ call: handle, source: 'socket', outcome: 'ended' }]);
    });
  });
});
