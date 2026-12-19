import { afterEach, describe, expect, it } from 'vitest';

import basket from '../../../../../fixtures/basket.json' with { type: 'json' };
import {
  closeAllTestApps,
  createTestApp,
  type TestApp,
} from '../../../../../tests/support/harness.js';
import { sampleTotalLine } from '../../voice/dialog/probe/sample.js';
import {
  probeConsentReadback,
  probeConsentResult,
  probeGoodbye,
  probeGreeting,
  probeUnderstood,
} from '../../voice/templates/index.js';
import { MOCK_CALL_LABEL } from './label.js';
import { MORE_MARK } from './pace.js';
import { runPiped, startTerminal, type RunningTerminal } from './real-server/test-support.js';
import { agentLine as agent, keyboard, labelled } from './test-support.js';

/*
 * A typed call runs the flow that the server's configuration names: here the short test flow
 * (VOICE_FLOW=probe), over the real server. full-flow.test.ts has the default, the full
 * conversation.
 */

afterEach(closeAllTestApps);

const QUESTION = 'what is the total';
const AGENT_ENDED = labelled('The agent ended the call.');

/** What the call says from the start to the end of the keypad test's readback. */
const ANSWERED = [
  agent(probeUnderstood('query')),
  agent(sampleTotalLine(basket)),
  agent(probeConsentReadback()),
];

const probeServer = (): Promise<TestApp> => createTestApp({ env: { VOICE_FLOW: 'probe' } });

/** What was printed after the banner, with the sentences of each line of the agent put together. */
function spokenWhole(terminal: RunningTerminal): string[] {
  return terminal
    .spoken()
    .join('\n')
    .replaceAll(`${MORE_MARK}\n${agent('')}`, ' ')
    .split('\n');
}

describe('a typed call on a server with the short test flow', () => {
  it('[F10] speaks first, answers the question and reads the keypad test back; 2 cancels it, the agent ends the call, and no later line is read', async () => {
    const server = await probeServer();
    expect(server.config.voiceFlow).toBe('probe');
    const typed = [QUESTION, '/2', QUESTION, '/1'];
    const { terminal, input, code } = await runPiped(server, typed);
    expect(spokenWhole(terminal)).toEqual([
      agent(probeGreeting()),
      labelled(`You said: ${QUESTION}`),
      ...ANSWERED,
      labelled('You pressed: 2'),
      agent(probeConsentResult('cancelled')),
      agent(probeGoodbye()),
      AGENT_ENDED,
    ]);
    expect(code).toBe(0);
    expect(input.taken()).toBe(2);
    expect(input.stopped()).toBe(true);
    for (const line of terminal.out.lines()) expect(line.startsWith(MOCK_CALL_LABEL)).toBe(true);
    expect(terminal.err.text()).toBe('');
    expect(terminal.timers()).toBe(0);
  });

  it('[F10] a 1 while the readback is still being shown does not count, and a 1 after it was shown to its end does', async () => {
    const typing = keyboard();
    const terminal = await startTerminal(await probeServer(), {
      lines: typing.lines,
      atKeyboard: true,
    });
    const shows = (line: string) => (): boolean => spokenWhole(terminal).at(-1) === line;
    await terminal.until(shows(agent(probeGreeting())), 'the greeting');
    typing.type(QUESTION);
    // The first sentence of the readback is on the screen, and more is to come.
    const begun = agent(`This is a keypad test.${MORE_MARK}`);
    await terminal.until(shows(begun), 'the start of the readback');
    typing.type('/1');
    await terminal.until(shows(agent(probeConsentResult('early'))), 'the answer to the first 1');
    await terminal.pass(5_000);
    expect(terminal.code()).toBeNull();
    const before = spokenWhole(terminal).length;

    typing.type('/1');
    expect(await terminal.finish()).toBe(0);
    expect(spokenWhole(terminal).slice(before)).toEqual([
      labelled('You pressed: 1'),
      agent(probeConsentResult('fresh')),
      agent(probeGoodbye()),
      AGENT_ENDED,
    ]);
    expect(terminal.timers()).toBe(0);
  });
});
