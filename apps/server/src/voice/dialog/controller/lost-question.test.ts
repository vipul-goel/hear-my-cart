import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import { cutOff, inbound, prompt } from '../../session/playback/test-support.js';
import type { Turn } from '../../session/types.js';
import { BILL_LOST_WHILE_ASKED } from '../../templates/reading/index.js';
import { sessionPrompts } from '../../templates/session-prompts.js';
import type { Resolution, Resolver } from '../types.js';
import { draftRemoval, hearToTheEnd } from './key-lines-support.js';
import { createLostQuestion } from './lost-question.js';
import { soloCall, staffedCall, type ConversationHarness } from './test-support.js';
import { SAY_AGAIN } from './words.js';

/*
 * A question that was being worked out as the bill was lost, or came back (docs/FEATURES.md, F04 and
 * F09; `lost-question.ts`): the caller hears one line for it, unless the notice about that same loss
 * has told them already. First the part by itself, then whole calls with the resolver that a call is
 * built with, or one whose answer the test gives.
 */

const TOTAL_1140 = 'Your current total is one thousand one hundred forty rupees.';
const FEED_LOSS = sessionPrompts.feedLoss();
const ONE_MOMENT = 'One moment.';
/** Longer than any question is worked out. */
const LONG = 20_000;

describe('[F04] a question that the resolver gives up', () => {
  const turn = (current: () => boolean = () => true): Turn =>
    ({ isCurrent: current }) as unknown as Turn;

  function bench(): {
    readonly scheduler: ReturnType<typeof createFakeScheduler>;
    readonly part: ReturnType<typeof createLostQuestion>;
    readonly lost: Turn[];
  } {
    const scheduler = createFakeScheduler(1_000_000);
    const lost: Turn[] = [];
    const part = createLostQuestion(scheduler, (given) => {
      lost.push(given);
    });
    return { scheduler, part, lost };
  }

  it('[F04] with no answer in the same step: once, also when the resolver says so later', async () => {
    const { scheduler, part, lost } = bench();
    const asked = turn();
    part.billChanged(asked);
    expect(lost, 'not inside the notice').toEqual([]);
    await scheduler.advanceByAsync(0);
    expect(lost).toEqual([asked]);
    part.settled(asked, true);
    await scheduler.advanceByAsync(LONG);
    expect(lost).toEqual([asked]);
    expect(scheduler.pendingCount()).toBe(0);
  });

  it('[F04] the resolver says so at once: once, and no timer is left', async () => {
    const { scheduler, part, lost } = bench();
    const asked = turn();
    part.billChanged(asked);
    part.settled(asked, true);
    expect(lost).toEqual([asked]);
    expect(scheduler.pendingCount()).toBe(0);
    await scheduler.advanceByAsync(LONG);
    expect(lost).toEqual([asked]);
  });

  it('[F04] an answer in the same step, as after a read by the resolver itself: nothing', async () => {
    const { scheduler, part, lost } = bench();
    const asked = turn();
    part.billChanged(asked);
    part.settled(asked, false);
    await scheduler.advanceByAsync(LONG);
    expect(lost).toEqual([]);
  });

  it('[F04] two changes in one step are one', async () => {
    const { scheduler, part, lost } = bench();
    const asked = turn();
    part.billChanged(asked);
    part.billChanged(asked);
    await scheduler.advanceByAsync(LONG);
    expect(lost).toEqual([asked]);
  });

  it('[F04] the caller did something since, or the call stopped the part: nothing', async () => {
    const { scheduler, part, lost } = bench();
    let current = true;
    part.billChanged(turn(() => current));
    current = false;
    await scheduler.advanceByAsync(LONG);
    part.billChanged(turn());
    part.stop();
    expect(scheduler.pendingCount()).toBe(0);
    await scheduler.advanceByAsync(LONG);
    expect(lost).toEqual([]);
  });

  it('[F04] a question given up with no change of the bill, or after another one was asked: nothing', async () => {
    const { scheduler, part, lost } = bench();
    part.settled(turn(), true);
    const second = turn();
    part.billChanged(second);
    part.settled(turn(), true);
    expect(lost).toEqual([]);
    await scheduler.advanceByAsync(0);
    expect(lost).toEqual([second]);
  });
});

/** A resolver whose answer comes when the test gives it. */
function heldResolver(): Resolver & { readonly give: (resolution: Resolution) => void } {
  let answer: (resolution: Resolution) => void = () => undefined;
  return {
    resolve: () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
    reset: () => undefined,
    give: (resolution) => {
      answer(resolution);
    },
  };
}

/** A call that has long been silent, and whose next question waits for `give`. */
async function call(
  start: typeof staffedCall = staffedCall,
): Promise<{ readonly h: ConversationHarness; readonly give: (resolution: Resolution) => void }> {
  const resolver = heldResolver();
  const h = await start({ parts: (real) => ({ ...real, resolver }) });
  await h.settle(60_000);
  h.fresh();
  return { h, give: resolver.give };
}

const ABANDONED: Resolution = { kind: 'abandoned' };

describe('[F09] the bill is lost while a question is worked out', () => {
  it.each([
    { name: 'staffed', start: staffedCall },
    { name: 'solo', start: soloCall },
  ])(
    '[F09] $name, a gap: that the bill cannot be checked, at once and once, and no "One moment."',
    async ({ start }) => {
      const { h, give } = await call(start);
      h.speak('What is my total?');
      await h.settle(1_000);
      h.fakes.register.setAvailability('gap');
      await h.settle();
      expect(h.fresh()).toEqual([BILL_LOST_WHILE_ASKED]);
      give(ABANDONED);
      await h.settle(LONG);
      expect(h.fresh()).toEqual([]);
    },
  );

  it('[F09] after "One moment.": the same', async () => {
    const { h, give } = await call();
    h.speak('What is my total?');
    await h.settle(2_000);
    expect(h.fresh()).toEqual([ONE_MOMENT]);
    h.fakes.register.setAvailability('gap');
    give(ABANDONED);
    await h.settle(LONG);
    expect(h.fresh()).toEqual([BILL_LOST_WHILE_ASKED]);
  });

  it('[T13][F09] the register stops sending: the notice about it, and nothing beside it', async () => {
    const { h, give } = await call();
    h.speak('What is my total?');
    await h.settle(1_000);
    h.fakes.register.setAvailability('stale');
    give(ABANDONED);
    await h.settle(LONG);
    expect(h.fresh()).toEqual([FEED_LOSS]);
  });

  it('[T13][F09] asked after that notice, and then the loss is another one: the line, since nothing was said since the question', async () => {
    const { h, give } = await call();
    h.fakes.register.setAvailability('stale');
    await h.settle(LONG);
    expect(h.fresh()).toEqual([FEED_LOSS]);
    h.speak('What is my total?');
    await h.settle(1_000);
    h.fakes.register.setAvailability('gap');
    give(ABANDONED);
    await h.settle(LONG);
    expect(h.fresh()).toEqual([BILL_LOST_WHILE_ASKED]);
  });

  it('[F09] asked while the bill could not be checked, and it comes back: to say it again, as it can be answered now', async () => {
    const { h, give } = await call();
    h.fakes.register.setAvailability('stale');
    await h.settle(LONG);
    h.fresh();
    h.speak('What is my total?');
    await h.settle(1_000);
    h.fakes.register.setAvailability(null);
    give(ABANDONED);
    await h.settle(LONG);
    expect(h.fresh()).toEqual([SAY_AGAIN]);
  });

  it('[F03][F09] 7 after it says what holds then: the line, and once the bill is back to say it again', async () => {
    const { h } = await call();
    h.speak('What is my total?');
    await h.settle();
    h.fakes.register.setAvailability('gap');
    await h.settle(LONG);
    expect(h.fresh()).toEqual([BILL_LOST_WHILE_ASKED]);
    h.press('7');
    await h.settle(LONG);
    expect(h.fresh()).toEqual([BILL_LOST_WHILE_ASKED]);
    h.fakes.register.setAvailability(null);
    h.press('7');
    await h.settle(LONG);
    expect(h.fresh()).toEqual([SAY_AGAIN]);
  });

  it('[F09] it is no failure of the caller: the next words that are not caught are the first ones', async () => {
    const { h, give } = await call();
    h.speak('What is my total?');
    await h.settle();
    h.fakes.register.setAvailability('gap');
    await h.settle(LONG);
    h.fakes.register.setAvailability(null);
    h.fresh();
    h.speak('Something else.');
    await h.settle();
    give({ kind: 'recover', reason: 'timeout' });
    await h.settle(LONG);
    const [line] = h.fresh();
    expect(line).toBeDefined();
    expect(line).not.toMatch(/press|key/iu);
  });
});

describe('[F09] nothing is said for a question that something else has settled', () => {
  it.each([
    {
      name: 'a key',
      act: (h: ConversationHarness) => {
        h.press('3');
      },
      after: 1,
    },
    {
      name: 'the voice of the caller, whose words are still to come',
      act: (h: ConversationHarness) => {
        for (const wire of cutOff()) h.callSession.onMessage(inbound(wire));
      },
      after: 0,
    },
    {
      name: 'the end of the call',
      act: (h: ConversationHarness) => {
        h.hangUp();
      },
      after: 0,
    },
  ])('[F09] $name right after the loss', async ({ act, after }) => {
    const { h } = await call();
    h.speak('What is my total?');
    await h.settle(1_000);
    h.fakes.register.setAvailability('gap');
    act(h);
    await h.settle(4_000);
    const said = h.fresh();
    expect(said).not.toContain(BILL_LOST_WHILE_ASKED);
    expect(said).toHaveLength(after);
  });

  it('[F09] newer words: they are answered, and the line is not said for the older ones', async () => {
    const { h, give } = await call();
    h.speak('What is my total?');
    await h.settle(1_000);
    h.fakes.register.setAvailability('gap');
    h.callSession.onMessage(inbound(prompt('How much is the rice?')));
    await h.settle(500);
    expect(h.fresh()).toEqual([]);
    give({ kind: 'refuse', reason: 'unavailable', item: null });
    await h.settle(LONG);
    const said = h.fresh();
    expect(said).toHaveLength(1);
    expect(said).not.toContain(BILL_LOST_WHILE_ASKED);
  });

  it('[F08][F09] the lane ends: only the words for that', async () => {
    const { h, give } = await call();
    h.speak('What is my total?');
    await h.settle(1_000);
    h.fakes.pairing.endLink('laneReset');
    give(ABANDONED);
    await h.settle(LONG);
    const said = h.fresh();
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^The cashier reset this checkout/u);
  });

  it('[F05][T06][F09] while a request waits for its yes: not silence, and no yes sends it', async () => {
    const { h, give } = await call();
    await draftRemoval(h);
    await hearToTheEnd(h);
    h.fresh();
    h.speak('How much is it again?');
    await h.settle(500);
    h.fakes.register.setAvailability('gap');
    give(ABANDONED);
    await h.settle(LONG);
    expect(h.fresh(), 'the question that waits, as it can be read now').toEqual([
      expect.stringMatching(/^I cannot check the bill right now, .* Nothing was sent\./u),
    ]);
    h.press('1');
    await h.settle(LONG);
    expect(h.fakes.requests.sent()).toEqual([]);
  });
});

describe('[F09] a gap that the resolver’s own read closes', () => {
  it('[F09] the question is answered, and nothing is said of the gap', async () => {
    let h: ConversationHarness | null = null;
    const resolver: Resolver = {
      // The model has answered, and the read that checks its answer makes the bill whole again.
      resolve: async () => {
        await Promise.resolve();
        h?.fakes.register.setAvailability(null);
        return { kind: 'query', question: { field: 'total' } };
      },
      reset: () => undefined,
    };
    h = await staffedCall({ parts: (real) => ({ ...real, resolver }) });
    h.fakes.register.setAvailability('gap');
    await h.settle(60_000);
    h.fresh();
    h.speak('What is my total?');
    await h.settle(LONG);
    expect(h.fresh()).toEqual([TOTAL_1140]);
  });
});
