import { describe, expect, it } from 'vitest';

import type { DialogDeps } from '../types.js';
import { recoveryText } from '../resolve/spoken.js';
import { conversationParts, createConversation, type ConversationParts } from './index.js';
import {
  WELCOME_TO_GOODBYE_MS,
  conversationHarness,
  sendRemovalOfFirstItem,
  staffedCall,
} from './test-support.js';

/*
 * The end of the call, and modules that fail: the conversation never throws, says nothing once the
 * call is over, stops its timer and everything that follows the basket, and closes the query
 * facade.
 */

/** The same modules, every method of which throws. */
function brokenParts(real: ConversationParts): ConversationParts {
  const broken = <T extends object>(target: T): T => {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(target)) {
      copy[key] = (): never => {
        throw new Error('This module is broken.');
      };
    }
    return copy as T;
  };
  return {
    welcome: broken(real.welcome),
    resolver: broken(real.resolver),
    draft: broken(real.draft),
    guided: broken(real.guided),
    alerts: broken(real.alerts),
    help: broken(real.help),
    pause: broken(real.pause),
  };
}

/** The same dependencies, with a query facade that refuses every subscription. */
function refusingSubscriptions(deps: DialogDeps): DialogDeps {
  return {
    ...deps,
    facades: {
      ...deps.facades,
      query: {
        view: () => deps.facades.query.view(),
        onNotice: () => {
          throw new Error('No subscription.');
        },
        close: () => {
          deps.facades.query.close();
        },
      },
    },
  };
}

describe('[F01] the end of the call', () => {
  it('[F01] says nothing, stops what follows the basket, unsubscribes and closes the query facade', async () => {
    const h = await staffedCall();
    const queuedBefore = h.queued.length;
    const listeners = h.messageListeners();
    h.hangUp();
    await h.settle();
    expect(h.freshCalls()).toEqual([
      'welcome.stop',
      'alerts.stop',
      'resolver.reset',
      'guided.close',
    ]);
    expect(h.queued).toHaveLength(queuedBefore);
    expect(h.fakes.closed).toBe(true);
    expect(h.noticeListeners()).toBe(0);
    expect(h.messageListeners()).toBe(listeners - 1);
    // A second report of the end does nothing.
    h.flow.ended('socket', h.view());
    expect(h.freshCalls()).toEqual([]);
  });

  it('[F01] after the end, keys, speech and messages do nothing', async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    const [sent] = h.fakes.requests.sent();
    if (sent === undefined) throw new Error('expected a request');
    h.speak('what is the total');
    await h.settle(5_000);
    const [spoken] = h.turns;
    if (spoken === undefined) throw new Error('expected a speech turn');
    const modelCalls = h.intents.calls;
    h.hangUp();
    await h.settle();
    h.freshCalls();
    const queuedBefore = h.queued.length;
    const understoodBefore = h.understood.length;
    for (const key of ['0', '3', '6', '7', '*', '#'] as const) h.flow.key(key, h.view());
    // A turn that reaches the flow after the end is only worked out: no model, no words.
    h.flow.speech(spoken, h.view());
    h.fakes.requests.update(sent.requestId, { status: 'DELIVERED' });
    await h.settle(30_000);
    expect(h.queued).toHaveLength(queuedBefore);
    expect(h.freshCalls()).toEqual([]);
    expect(h.intents.calls).toBe(modelCalls);
    expect(h.understood.slice(understoodBefore)).toEqual([spoken.turn]);
    expect(h.fakes.requests.sent()).toHaveLength(1);
  });

  it('[F01] a call that ends at the welcome hears no repeat: the timer is stopped', async () => {
    const h = conversationHarness();
    await h.settle();
    h.hangUp();
    const queuedBefore = h.queued.length;
    await h.settle(WELCOME_TO_GOODBYE_MS * 2);
    expect(h.queued).toHaveLength(queuedBefore);
    expect(h.freshCalls()).toContain('welcome.stop');
  });
});

describe('[F01] modules that fail', () => {
  it('[F01] the conversation never throws when every module throws, and the call still ends cleanly', async () => {
    const h = conversationHarness({ start: 'linked', parts: brokenParts });
    await h.settle();
    for (const key of ['0', '1', '2', '3', '5', '6', '7', '9', '*', '#'] as const) {
      h.press(key);
      await h.settle();
    }
    h.speak('what is the total');
    await h.settle(5_000);
    h.fakes.pairing.deliver({ kind: 'link', link: null });
    expect(() => {
      h.hangUp();
    }).not.toThrow();
    expect(() => {
      h.flow.ended('socket', h.view());
    }).not.toThrow();
    await h.settle();
    expect(h.capture.records().filter((record) => record.event === 'flowFailed')).toEqual([]);
    expect(
      h.capture.records().filter((record) => record.event === 'conversationFailed').length,
    ).toBeGreaterThan(0);
    // The turn whose answering module threw (the welcome's: no mode could be chosen) is not
    // reported as worked out.
    expect(h.understood).toEqual([]);
    expect(h.fakes.closed).toBe(true);
    expect(h.intents.calls).toBe(0);
  });

  it('[F01] an answer that fails is dropped; the turn is not reported as worked out, and keys still work', async () => {
    const h = await staffedCall({
      parts: (real) => ({
        ...real,
        resolver: {
          resolve: () => Promise.reject(new Error('The resolver is broken.')),
          reset: () => undefined,
        },
      }),
    });
    h.speak('what is the total');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([]);
    expect(h.understood).toEqual([]);
    h.press('3');
    await h.settle();
    expect(h.fresh()).toHaveLength(1);
  });

  it('[T01] a resolver that cannot be built gives the recovery prompt with no model, first asking to say it again and then with the keypad options, and keys still work', async () => {
    const parts = conversationParts(refusingSubscriptions(conversationHarness().deps));
    await expect(
      parts.resolver.resolve({
        utterance: 'what is the total',
        signal: new AbortController().signal,
      }),
    ).resolves.toEqual({ kind: 'recover', reason: 'unavailable' });

    const h = await staffedCall({
      flow: (deps) => createConversation(refusingSubscriptions(deps)),
    });
    h.speak('what is the total');
    await h.settle(5_000);
    // The first failure names no key; the second in a row has the keypad options.
    expect(h.fresh()).toEqual(["Sorry, I didn't catch that. Please say it again."]);
    expect(recoveryText('unavailable', 'first')).toBe(
      "Sorry, I didn't catch that. Please say it again.",
    );
    expect(h.intents.calls).toBe(0);
    // Words answered with the recovery prompt are not worked out: the turn is not reported.
    expect(h.turns).toHaveLength(1);
    expect(h.understood).toEqual([]);
    h.speak('what is the total');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([recoveryText('unavailable')]);
    expect(recoveryText('unavailable')).toBe(
      "Sorry, I didn't catch that. Press the hash key for the keypad menu, or 0 for help.",
    );
    expect(h.understood).toEqual([]);
    h.press('3');
    await h.settle();
    expect(h.fresh()).toHaveLength(1);
  });
});
