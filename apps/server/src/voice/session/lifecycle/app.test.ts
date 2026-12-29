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
 * ones, except where a test has them refuse every start, or their registers refuse the sample.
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

/** While `refuse` is true, the register of every demo refuses its sample. */
const samples = vi.hoisted(() => ({ refuse: false }));

vi.mock('../../../solo/register.js', async (importOriginal) => {
  const original = await importOriginal<{
    readonly openSoloRegister: (deps: unknown) => {
      readonly loadSample: () => Promise<CommandResult>;
    };
  }>();
  return {
    ...original,
    openSoloRegister: (deps: unknown) => {
      const register = original.openSoloRegister(deps);
      return {
        ...register,
        loadSample: (): Promise<CommandResult> =>
          samples.refuse
            ? Promise.resolve({ outcome: 'rejected', reason: 'notAllowed' })
            : register.loadSample(),
      };
    },
  };
});

afterEach(() => {
  demos.refuse = false;
  samples.refuse = false;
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

  it('[F01] on a phone call, 1 at the welcome starts a solo demo: it says that the cashier is simulated, 3 then gives the total of the sample, and the call goes on', async () => {
    const testApp = await createTestApp({ env: localEnv('full') });
    const { call } = await connectedCall(testApp);

    call.press('1');
    await flush(call, testApp.scheduler);
    expect(call.utterances()).toEqual([welcome(), SOLO_STARTED]);
    call.press('3');
    await flush(call, testApp.scheduler);

    const heard = call.utterances();
    expect(heard).toHaveLength(3);
    expect(heard[2]).toContain('one thousand one hundred forty rupees');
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

  it('[F01] when the register refuses the sample of a demo that has started, the demo is closed with one log line, the call goes on, and apart from the example in the start line no line of it holds an amount, a quantity or an item of the bill', async () => {
    samples.refuse = true;
    const testApp = await createTestApp({ env: localEnv('full') });
    const { call, handle } = await connectedCall(testApp);

    for (const key of ['1', '3', '8', '9']) {
      call.press(key);
      await flush(call, testApp.scheduler);
    }
    for (const words of ['what is the total', 'how many packets of rice are on my bill']) {
      await speak(call, testApp.scheduler, words);
      await flush(call, testApp.scheduler);
    }
    await flush(call, testApp.scheduler, 45_000);
    const heard = call.utterances();
    expect(heard).toEqual([
      welcome(),
      SOLO_STARTED,
      'The total is unavailable right now, because this call is not connected to a bill.',
      'The demo checkout is closed.',
      'The demo checkout is closed.',
      'I cannot check the bill right now.',
      'I cannot check the bill right now.',
    ]);

    // Apart from the keys to press and the example in the start line, no line has a number, a word
    // of an amount or the name of an item.
    const ofTheBill =
      /\d|₹|\b(rupees?|paise|packets?|coffees?|rice|bread|tea|one|two|three|four|five|six|seven|eight|nine|ten|forty|hundred|thousand)\b/i;
    const ofTheLine = (line: string): string =>
      line.replace('for example, how many coffees.', '').replace(/\b(press|or) \d\b/gi, '');
    for (const line of heard) expect(ofTheLine(line)).not.toMatch(ofTheBill);
    expect(ofTheLine('Your current total is ₹1,140.')).toMatch(ofTheBill);
    expect(ofTheLine('There are two packets of it.')).toMatch(ofTheBill);

    expect(call.endReceived()).toBe(false);
    expect(call.closeInfo()).toBeNull();
    const closed = linesWith(testApp, 'A solo demo has no sample on its bill, so it was closed.');
    expect(closed.map((record) => [record.call, record.outcome])).toEqual([[handle, 'rejected']]);
    call.hangUp();
    await call.closed;
  });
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
