import { CallHandleSchema, CallSidSchema } from '@hear-my-cart/contracts';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { createFakeIntentProvider } from '../../../ai/index.js';
import { loadConfig } from '../../../config/index.js';
import { createLineCapture, createLogger } from '../../../logging/index.js';
import { createCallSession, createPlaybackTracker } from '../../session/index.js';
import { keyPress, playedOut, prompt, type Wire } from '../../session/playback/test-support.js';
import {
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
} from '../../templates/index.js';
import { probeReadbackStopped } from '../../templates/probe.js';
import { relayMessages } from '../../twilio/messages/index.js';
import { createCallFlow } from './index.js';

/*
 * The 1 of the keypad test after an unfinished prompt (docs/FEATURES.md, section 6.5;
 * docs/TEST_PLAN.md, T06), on the real call session with the tracker of a phone call. In the guard
 * window of the message such a prompt cuts it off, as any other sound of the caller does: the 1 gets
 * the line for that, and the message is read again.
 */

const TOTAL_LINE = 'The sample bill total is one thousand one hundred forty rupees.';
const READBACK = probeConsentReadback();
const INTERRUPTED = probeConsentResult('interrupted');
/** What the caller hears at once for a 1 that counts. */
const COUNTED = [`0 ${probeConsentResult('fresh')}`, `0 ${probeGoodbye()}`];
const UNFINISHED: Wire = prompt('um', false);

/** A key that asks nothing, to go on from the question to the keypad test. */
const GO_ON = keyPress('5');

function probeCall() {
  const scheduler = createFakeScheduler(1_000_000);
  const loaded = loadConfig(
    { VOICE_FLOW: 'probe', PLAYBACK_TRACKER: 'event' },
    { generateSessionSecret: () => 's'.repeat(48) },
  );
  if (!loaded.ok) throw new Error('expected a configuration');
  const { config } = loaded;
  expect(config.timing.consentGuardMs, 'the times below are for this guard window').toBe(300);
  const handle = CallHandleSchema.parse('probecall');
  const logger = createLogger({ destination: createLineCapture().destination });
  const intents = createFakeIntentProvider({
    clock: scheduler,
    scheduler,
    logger,
    timeoutMs: config.timing.modelTimeoutMs,
  });
  const spoken: string[] = [];
  let read = 0;
  const session = createCallSession({
    // Built at run time: a well-formed identifier, never a real one.
    call: { handle, callSid: CallSidSchema.parse('CA' + 'c'.repeat(32)) },
    port: {
      open: true,
      send: (message) => {
        if (message.type === 'text') spoken.push(message.token);
        return true;
      },
      close: () => undefined,
    },
    messages: relayMessages,
    clock: scheduler,
    scheduler,
    logger,
    timing: config.timing,
    tracker: createPlaybackTracker(config.playbackTracker, { clock: scheduler, logger }),
    flow: createCallFlow({ call: handle, config, logger, clock: scheduler, scheduler, intents }),
  });
  session.start();
  const call = {
    session,
    scheduler,
    hear(...wires: readonly Wire[]) {
      for (const wire of wires) {
        const message = relayMessages.parseInbound(JSON.stringify(wire));
        if (message.type === 'setup') throw new Error('not a call message');
        session.onMessage(message);
      }
    },
    fresh() {
      const more = spoken.slice(read);
      read = spoken.length;
      return more;
    },
  };
  call.scheduler.advanceBy(0);
  expect(call.fresh()).toEqual([probeGreeting()]);
  call.hear(...playedOut(probeGreeting()), GO_ON);
  call.scheduler.advanceBy(0);
  expect(call.fresh()).toEqual([TOTAL_LINE, READBACK]);
  return call;
}

type ProbeCall = ReturnType<typeof probeCall>;

/** The first message is played to its end, with the line before it. */
function heard(call: ProbeCall): void {
  call.hear(...playedOut(TOTAL_LINE, READBACK));
}

/**
 * Lets time go on for this long, and gives every line said with the time since `since`. No more timers
 * run than a few for each line.
 */
function linesFor(call: ProbeCall, ms: number, since: number): string[] {
  const until = call.scheduler.now() + ms;
  const said: string[] = [];
  const note = (): void => {
    const at = call.scheduler.now() - since;
    for (const line of call.fresh()) said.push(`${String(at)} ${line}`);
  };
  note();
  for (let timers = 0; timers < 50; timers += 1) {
    const next = call.scheduler.nextDeadline();
    if (next === undefined || next > until) break;
    call.scheduler.advanceTo(next);
    note();
  }
  call.scheduler.advanceTo(until);
  return said;
}

describe('[T06] the 1 of the keypad test after an unfinished prompt in the guard window of its message', () => {
  // Times in milliseconds after the message was over. The line about a key that did not count comes
  // 750 ms after the key, so that it is said once for several keys.
  it.each([
    { promptAt: 0, keyAt: 1, lineAt: 751, againAt: 5_000 },
    { promptAt: 0, keyAt: 299, lineAt: 1_049, againAt: 5_000 },
    { promptAt: 0, keyAt: 300, lineAt: 1_050, againAt: 5_000 },
    { promptAt: 150, keyAt: 299, lineAt: 1_049, againAt: 5_150 },
    { promptAt: 150, keyAt: 300, lineAt: 1_050, againAt: 5_150 },
    { promptAt: 150, keyAt: 4_000, lineAt: 4_750, againAt: 5_150 },
    { promptAt: 299, keyAt: 299, lineAt: 1_049, againAt: 5_299 },
    { promptAt: 299, keyAt: 300, lineAt: 1_050, againAt: 5_299 },
    { promptAt: 299, keyAt: 301, lineAt: 1_051, againAt: 5_299 },
    { promptAt: 299, keyAt: 1_000, lineAt: 1_750, againAt: 5_299 },
    { promptAt: 299, keyAt: 5_298, lineAt: 6_048, againAt: 6_048 },
  ])(
    '[T06] the prompt at $promptAt ms and the 1 at $keyAt ms: the caller hears that the message was cut off, and it is read again; a 1 after that reading counts',
    ({ promptAt, keyAt, lineAt, againAt }) => {
      const call = probeCall();
      const since = call.scheduler.now();
      heard(call);
      call.scheduler.advanceBy(promptAt);
      call.hear(UNFINISHED);
      expect(call.session.gate.pending()).toMatchObject({
        state: 'reading',
        utteranceId: null,
        interruptions: 1,
      });
      call.scheduler.advanceBy(keyAt - promptAt);
      expect(call.fresh()).toEqual([]);
      call.hear(keyPress('1'));
      expect(linesFor(call, 6_000, since)).toEqual([
        `${String(lineAt)} ${INTERRUPTED}`,
        `${String(againAt)} ${READBACK}`,
      ]);
      call.hear(...playedOut(INTERRUPTED, READBACK));
      call.scheduler.advanceBy(300);
      call.hear(keyPress('1'));
      expect(linesFor(call, 750, call.scheduler.now())).toEqual(COUNTED);
    },
  );

  it('[T06] once the guard window is over the prompt changes nothing: the 1 counts', () => {
    for (const promptAt of [300, 301, 1_000]) {
      const call = probeCall();
      heard(call);
      call.scheduler.advanceBy(promptAt);
      call.hear(UNFINISHED);
      expect(call.session.gate.pending()).toMatchObject({ state: 'armed', interruptions: 0 });
      call.hear(keyPress('1'));
      expect(linesFor(call, 750, call.scheduler.now())).toEqual(COUNTED);
    }
  });

  it('[T06] three such prompts, each with a 1: after the third the caller hears that the message was interrupted three times', () => {
    const call = probeCall();
    for (let lost = 1; lost <= 3; lost += 1) {
      const since = call.scheduler.now();
      if (lost === 1) heard(call);
      else call.hear(...playedOut(INTERRUPTED, READBACK));
      call.scheduler.advanceBy(299);
      call.hear(UNFINISHED);
      call.scheduler.advanceBy(201);
      call.hear(keyPress('1'));
      expect(linesFor(call, 5_000, since)).toEqual([
        `1250 ${INTERRUPTED}`,
        `5299 ${lost < 3 ? READBACK : probeReadbackStopped()}`,
      ]);
      expect(call.session.gate.pending()).toMatchObject({ state: 'reading', interruptions: lost });
    }
  });
});
