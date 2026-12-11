import { describe, expect, it } from 'vitest';

import { loadCatalog } from '../../services/index.js';
import {
  probeConsentReadback,
  probeGreeting,
  probeUnderstood,
} from '../../voice/templates/index.js';
import { HANG_UP_COMMAND, INPUT_SCHEME } from './input.js';
import { MOCK_CALL_LABEL } from './label.js';
import { PRODUCTION_REFUSAL, bannerLines } from './run.js';
import {
  agentLine as agent,
  labelled,
  productionEnv,
  runOnFakeClock as run,
} from './test-support.js';

/*
 * The console loop over typed input. A run that builds a call here uses the short test flow
 * (VOICE_FLOW=probe); full-flow.test.ts runs the full conversation.
 */

const PROBE = { VOICE_FLOW: 'probe' } as const;

function expectAllLabelled(lines: readonly string[]): void {
  for (const line of lines) expect(line.startsWith(MOCK_CALL_LABEL)).toBe(true);
}

describe('the typed caller', () => {
  it('[F10] refuses production mode with one labelled line, before it reads or builds anything', async () => {
    const { code, out, err, input, scheduler } = await run(productionEnv(), ['what is the total']);
    expect(code).not.toBe(0);
    expect(err.lines()).toEqual([labelled(PRODUCTION_REFUSAL)]);
    expect(PRODUCTION_REFUSAL).toMatch(/local development only/);
    expect(out.text()).toBe('');
    expect(input.taken()).toBe(0);
    expect(input.openedWith()).toBeNull();
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F10] refuses production mode the same way when the production configuration is incomplete', async () => {
    const { code, out, err, input } = await run({ APP_MODE: 'production' }, ['/1']);
    expect(code).not.toBe(0);
    expect(err.lines()).toEqual([labelled(PRODUCTION_REFUSAL)]);
    expect(out.text()).toBe('');
    expect(input.taken()).toBe(0);
  });

  it('[F10] names the refused keys of a local configuration, every line labelled, and starts nothing', async () => {
    const { code, out, err, input } = await run({ VOICE_FLOW: 'nonsense' }, ['/1']);
    expect(code).not.toBe(0);
    expect(err.lines()[0]).toBe(labelled('The configuration was refused:'));
    expect(err.lines().some((line) => line.startsWith(labelled('VOICE_FLOW: ')))).toBe(true);
    expectAllLabelled(err.lines());
    expect(out.text()).toBe('');
    expect(input.taken()).toBe(0);
  });

  it('[F10] prints the banner first: a mocked call, how to type keys and how to hang up', async () => {
    const { out } = await run(PROBE, []);
    const config = { voiceFlow: 'probe', playbackTracker: 'fail-closed' } as const;
    const expected = bannerLines(config, loadCatalog()).map(labelled);
    const banner = out.lines().slice(0, expected.length);
    expect(banner).toEqual(expected);
    expect(banner[0]).toBe(
      labelled('Mocked call for local development only. This is not a real phone call.'),
    );
    for (const line of INPUT_SCHEME) expect(banner).toContain(labelled(line));
    const text = banner.join('\n');
    expect(text).toContain('/1 presses 1');
    expect(text).toContain(`${HANG_UP_COMMAND} hangs up`);
    expectAllLabelled(out.lines());
  });

  it('[F10] starts reading the input before the call says anything, so no line typed or piped early is lost', async () => {
    const { input } = await run(PROBE, ['/hangup']);
    const before = input.openedWith();
    expect(before).not.toBeNull();
    expect(before).toContain(labelled('Mocked call for local development only.'));
    expect(before).not.toContain('Agent:');
  });

  it('[F10] hands typed lines to the call until the input ends, then hangs up and exits 0', async () => {
    const { code, out, err, input } = await run(PROBE, ['', 'what is the total']);
    expect(code).toBe(0);
    const lines = out.lines();
    const asked = lines.indexOf(labelled('You said: what is the total'));
    expect(lines.indexOf(agent(probeGreeting()))).toBeGreaterThan(0);
    expect(asked).toBeGreaterThan(lines.indexOf(agent(probeGreeting())));
    expect(lines.slice(asked)).toEqual(
      expect.arrayContaining([agent(probeUnderstood('query')), agent(probeConsentReadback())]),
    );
    expect(lines.slice(-2)).toEqual([labelled('End of input.'), labelled('You hung up.')]);
    expect(input.taken()).toBe(2);
    expectAllLabelled(lines);
    expectAllLabelled(err.lines());
  });

  it('[F10] the hang-up command hangs up and nothing after it is read', async () => {
    const { code, out, input } = await run(PROBE, ['/hangup', 'what is the total', '/1']);
    expect(code).toBe(0);
    expect(input.taken()).toBe(1);
    expect(input.stopped()).toBe(true);
    expect(out.lines().at(-1)).toBe(labelled('You hung up.'));
    expect(out.text()).not.toContain('You said');
  });

  it('[F10] stops reading when the agent ends the call, and exits 0', async () => {
    const typed = ['what is the total', '/2', 'what is the total', '/1'];
    const { code, out, input } = await run(PROBE, typed);
    expect(code).toBe(0);
    expect(input.taken()).toBe(2);
    expect(input.stopped()).toBe(true);
    expect(out.lines().at(-1)).toBe(labelled('The agent ended the call.'));
    expect(out.text()).not.toContain('End of input.');
    expectAllLabelled(out.lines());
  });

  it('[F10] prints the scheme again for the help command and for a line that is not a command', async () => {
    const { code, out } = await run(PROBE, ['/help', '/nope']);
    expect(code).toBe(0);
    const lines = out.lines();
    const greeting = lines.indexOf(agent(probeGreeting()));
    const after = lines.slice(greeting + 1);
    expect(after.filter((line) => line === labelled(INPUT_SCHEME[0] ?? ''))).toHaveLength(2);
    expect(after).toContain(labelled('That is not a command.'));
    expect(out.text()).not.toContain('You pressed');
    expectAllLabelled(lines);
  });

  it('[F10] leaves no timer behind once it returns', async () => {
    const { scheduler } = await run(PROBE, ['what is the total', '/1']);
    expect(scheduler.pendingCount()).toBe(0);
  });
});

describe('the banner', () => {
  it('[F10] names the demo basket of the full flow, and that it exists only in this process', () => {
    const config = { voiceFlow: 'full', playbackTracker: 'fail-closed' } as const;
    const text = bannerLines(config, loadCatalog()).join('\n');
    expect(text).toContain('instant coffee 2, rice 1, bread 1, tea 1');
    expect(text).toContain('only in this process');
    expect(text).not.toContain('filter coffee');
    expect(text).toContain('This is not a real phone call.');
  });
});
