import { describe, expect, it } from 'vitest';

import type { CallFlowDeps } from '../../session/index.js';
import { fullFlowUnavailable, probeGreeting } from '../../templates/index.js';
import { welcome } from '../../templates/welcome.js';
import { SOLO_STARTED } from '../controller/words.js';
import { conversationHarness } from '../controller/test-support.js';
import type { DialogDeps } from '../types.js';
import { createCallFlow } from './index.js';

/*
 * Which flow a connected call gets (F10): the configured voice flow decides first, then whether the
 * call has its facades. Each case runs on a real call session with the fake facades, so the first
 * words show which flow answered.
 */

/** The call flow's dependencies without the facades. */
function withoutFacades(deps: DialogDeps): CallFlowDeps {
  return {
    call: deps.call,
    config: deps.config,
    logger: deps.logger,
    clock: deps.clock,
    scheduler: deps.scheduler,
    intents: deps.intents,
  };
}

describe('[F10] the flow of a connected call', () => {
  it.each([
    ['full', { VOICE_FLOW: 'full' }],
    ['unset', {}],
  ] as const)(
    "[F10] with the voice flow %s and the call's facades, the call runs the conversation",
    async (_name, env) => {
      const h = conversationHarness({ env, flow: (deps) => createCallFlow(deps) });
      expect(h.config.voiceFlow).toBe('full');
      await h.settle();
      expect(h.said()).toEqual([welcome()]);
      h.press('1');
      await h.settle();
      expect(h.said()).toEqual([welcome(), SOLO_STARTED]);
      expect(h.fakes.session.standing().state).toBe('solo');
      expect(h.types()).not.toContain('end');
      expect(h.intents.calls).toBe(0);
    },
  );

  it('[F10] the probe flow runs only when the voice flow is probe, even for a call with its facades', async () => {
    const h = conversationHarness({
      env: { VOICE_FLOW: 'probe' },
      flow: (deps) => createCallFlow(deps),
    });
    expect(h.config.voiceFlow).toBe('probe');
    await h.settle();
    expect(h.said()).toEqual([probeGreeting()]);
    h.press('1');
    await h.settle();
    expect(h.said()).not.toContain(SOLO_STARTED);
    expect(h.fakes.calls).toEqual([]);
    expect(h.fakes.session.standing().state).toBe('unpaired');
  });

  it.each([
    ['full', { VOICE_FLOW: 'full' }],
    ['unset', {}],
  ] as const)(
    '[F10] with the voice flow %s and no facades, the caller hears the conversation is not available and the call ends',
    async (_name, env) => {
      const h = conversationHarness({
        env,
        flow: (deps) => createCallFlow(withoutFacades(deps)),
      });
      await h.settle();
      h.press('1');
      h.speak('what is the total');
      await h.settle(5_000);
      expect(h.said()).toEqual([fullFlowUnavailable()]);
      expect(h.types()).toEqual(['text', 'end']);
      expect(h.fakes.calls).toEqual([]);
      expect(h.intents.calls).toBe(0);
    },
  );
});
