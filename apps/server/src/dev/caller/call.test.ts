import { createSeededRandom } from '@hear-my-cart/domain/kernel';
import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import basket from '../../../../../fixtures/basket.json' with { type: 'json' };
import { loadConfig, type AppConfig } from '../../config/index.js';
import { createLineCapture, createLogger } from '../../logging/index.js';
import { loadCatalog } from '../../services/index.js';
import { sampleTotalLine } from '../../voice/dialog/probe/sample.js';
import {
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeUnderstood,
  sessionPrompts,
} from '../../voice/templates/index.js';
import { SETTLE_QUIET_MS, createTypedCall, type TypedCall } from './call.js';
import { readTypedLine } from './input.js';
import { MOCK_CALL_LABEL } from './label.js';
import { START_MS, labelled, productionEnv } from './test-support.js';

/*
 * These tests run the short test flow (VOICE_FLOW=probe) in the real call session;
 * full-flow.test.ts runs the full conversation.
 */

function configOf(env: Record<string, string>): AppConfig {
  const loaded = loadConfig(env);
  if (!loaded.ok) throw new Error('the test configuration was refused');
  return loaded.config;
}

interface Printed {
  readonly at: number;
  readonly line: string;
}

function typedCall(config: AppConfig = configOf({ VOICE_FLOW: 'probe' })) {
  const scheduler = createFakeScheduler(START_MS);
  const printed: Printed[] = [];
  const logs = createLineCapture();
  const call = createTypedCall({
    config,
    logger: createLogger({ level: 'trace', destination: logs.destination }),
    clock: scheduler,
    scheduler,
    random: createSeededRandom(11),
    catalog: loadCatalog(),
    out: {
      write(text: string): void {
        for (const line of text.split('\n')) {
          if (line.length > 0) printed.push({ at: scheduler.now(), line });
        }
      },
    },
  });
  /** Every printed line, as printed. */
  const lines = (): string[] => printed.map((entry) => entry.line);
  /** What the agent said, without the label and the speaker. */
  const agent = (): string[] =>
    lines()
      .filter((line) => line.startsWith(`${MOCK_CALL_LABEL} Agent: `))
      .map((line) => line.slice(`${MOCK_CALL_LABEL} Agent: `.length));
  return { call, scheduler, printed, lines, agent, logs };
}

/** Lets the call run until `settle` resolves, and gives the time it resolved at. */
async function settle(
  call: TypedCall,
  scheduler: ReturnType<typeof createFakeScheduler>,
): Promise<number> {
  const settled: { at: number | null } = { at: null };
  void call.settle().then(() => {
    settled.at = scheduler.now();
  });
  for (let step = 0; step < 200 && settled.at === null; step += 1) {
    await scheduler.advanceByAsync(50);
  }
  if (settled.at === null) throw new Error('the call never settled');
  return settled.at;
}

describe('a typed call', () => {
  it('[F10] runs the configured flow in a call session: the flow speaks first, and nothing before start', async () => {
    const { call, scheduler, agent, lines } = typedCall();
    await scheduler.advanceByAsync(1_000);
    expect(lines()).toEqual([]);
    call.start();
    await settle(call, scheduler);
    expect(agent()).toEqual([probeGreeting()]);
    expect(lines()).toEqual([labelled(`Agent: ${probeGreeting()}`)]);
    expect(call.ended).toBe(false);
    call.dispose();
  });

  it('[F10] a typed sentence is a question to the flow, which answers and reads the keypad test back', async () => {
    const { call, scheduler, agent, lines } = typedCall();
    call.start();
    await settle(call, scheduler);

    call.send(readTypedLine('what is the total'));
    await settle(call, scheduler);
    expect(lines()).toContain(labelled('You said: what is the total'));
    expect(agent()).toEqual([
      probeGreeting(),
      probeUnderstood('query'),
      sampleTotalLine(basket),
      probeConsentReadback(),
    ]);
    call.dispose();
  });

  it('[F10] a typed key reaches the consent gate: with no playback report a 1 confirms nothing, and the readback is read again', async () => {
    const { call, scheduler, agent, lines } = typedCall();
    call.start();
    await settle(call, scheduler);
    call.send(readTypedLine('what is the total'));
    await settle(call, scheduler);
    const before = agent().length;

    call.send(readTypedLine('/1'));
    await settle(call, scheduler);
    expect(lines()).toContain(labelled('You pressed: 1'));
    expect(agent().slice(before)).toEqual([
      sessionPrompts.consentUncertain(),
      probeConsentReadback(),
    ]);
    expect(agent()).not.toContain(probeConsentResult('fresh'));
    expect(call.ended).toBe(false);
    call.dispose();
  });

  it('[F10] the agent ending the call ends the typed call: the end is printed and the call is over', async () => {
    const { call, scheduler, agent, lines } = typedCall();
    let over = false;
    void call.over.then(() => {
      over = true;
    });
    call.start();
    await settle(call, scheduler);
    call.send(readTypedLine('what is the total'));
    await settle(call, scheduler);
    const before = agent().length;

    call.send(readTypedLine('/2'));
    await settle(call, scheduler);
    expect(agent().slice(before)).toEqual([probeConsentResult('cancelled'), probeGoodbye()]);
    expect(lines().at(-1)).toBe(labelled('The agent ended the call.'));
    expect(call.ended).toBe(true);
    expect(over).toBe(true);

    const printed = lines().length;
    call.send(readTypedLine('what is the total'));
    call.hangUp();
    await scheduler.advanceByAsync(5_000);
    expect(lines()).toHaveLength(printed);
    call.dispose();
  });

  it('[F10] hanging up closes the call at once, and nothing typed afterwards reaches it', async () => {
    const { call, scheduler, lines, agent } = typedCall();
    call.start();
    await settle(call, scheduler);

    call.hangUp();
    expect(call.ended).toBe(true);
    await expect(call.over).resolves.toBeUndefined();
    expect(lines().at(-1)).toBe(labelled('You hung up.'));

    const printed = lines().length;
    call.hangUp();
    call.send(readTypedLine('what is the total'));
    call.send(readTypedLine('/1'));
    await scheduler.advanceByAsync(10_000);
    expect(lines()).toHaveLength(printed);
    expect(agent()).toEqual([probeGreeting()]);
    call.dispose();
  });

  it('[F10] settle waits for the answer and then for the quiet, and resolves at once once the call is over', async () => {
    const { call, scheduler, printed } = typedCall();
    call.start();
    await settle(call, scheduler);

    call.send(readTypedLine('what is the total'));
    const settledAt = await settle(call, scheduler);
    const lastSpoken = printed.filter((entry) => entry.line.includes(' Agent: ')).at(-1);
    expect(lastSpoken).toBeDefined();
    expect(settledAt - (lastSpoken?.at ?? settledAt)).toBeGreaterThanOrEqual(SETTLE_QUIET_MS);
    expect(settledAt - (lastSpoken?.at ?? settledAt)).toBeLessThan(SETTLE_QUIET_MS + 100);

    call.hangUp();
    let resolved = false;
    void call.settle().then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(true);
    call.dispose();
  });

  it('[F10] keys and blank input wait only for the quiet, and a line that stands for nothing prints nothing', async () => {
    const { call, scheduler, lines } = typedCall();
    call.start();
    await settle(call, scheduler);
    const printed = lines().length;

    call.send(readTypedLine(''));
    call.send(readTypedLine('/hangup'));
    call.send(readTypedLine('/x'));
    expect(lines()).toHaveLength(printed);
    expect(call.ended).toBe(false);

    const from = scheduler.now();
    call.send(readTypedLine('/7'));
    const settledAt = await settle(call, scheduler);
    expect(settledAt - from).toBeLessThan(SETTLE_QUIET_MS + 100);
    expect(lines()).toContain(labelled('You pressed: 7'));
    call.dispose();
  });

  it('[F10] dispose ends the call and leaves no timer behind', async () => {
    const { call, scheduler } = typedCall();
    call.start();
    await settle(call, scheduler);
    call.send(readTypedLine('what is the total'));
    await settle(call, scheduler);
    expect(scheduler.pendingCount()).toBeGreaterThan(0);

    call.dispose();
    expect(call.ended).toBe(true);
    expect(scheduler.pendingCount()).toBe(0);
    call.dispose();
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F10] every printed line carries the mocked-call label', async () => {
    const { call, scheduler, lines } = typedCall();
    call.start();
    await settle(call, scheduler);
    for (const typed of ['what is the total', '/1', '/*', '/*', '/2']) {
      call.send(readTypedLine(typed));
      await settle(call, scheduler);
    }
    expect(lines().length).toBeGreaterThan(8);
    for (const line of lines()) expect(line.startsWith(MOCK_CALL_LABEL)).toBe(true);
    call.dispose();
  });

  it('[F10] is refused in production mode, before anything is built', () => {
    const scheduler = createFakeScheduler(START_MS);
    const written: string[] = [];
    expect(() =>
      createTypedCall({
        config: configOf(productionEnv()),
        logger: createLogger({ level: 'trace', destination: createLineCapture().destination }),
        clock: scheduler,
        scheduler,
        random: createSeededRandom(11),
        catalog: loadCatalog(),
        out: {
          write(text: string): void {
            written.push(text);
          },
        },
      }),
    ).toThrow(/production/);
    expect(written).toEqual([]);
    expect(scheduler.pendingCount()).toBe(0);
  });
});
