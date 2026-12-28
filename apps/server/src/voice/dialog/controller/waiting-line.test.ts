import { createFakeScheduler } from '@hear-my-cart/domain/testing';
import { describe, expect, it } from 'vitest';

import type { Confirmation, FlowSession, Turn, UtteranceId } from '../../session/types.js';
import { WAITING_LINE_AFTER_MS, startWaitingLine } from './waiting-line.js';

/*
 * The timer behind "One moment." alone, on a session that only records what it is asked
 * (docs/FEATURES.md, F08). Whole calls are in tests/integration/voice/conversation.
 */

interface Asked {
  current: boolean;
  ended: boolean;
  paused: boolean;
  pending: () => Confirmation | null;
  say: () => UtteranceId;
}

function setUp(change: Partial<Asked> = {}) {
  const scheduler = createFakeScheduler(0);
  const controller = new AbortController();
  const said: string[] = [];
  const cancelled: string[] = [];
  const state: Asked = {
    current: true,
    ended: false,
    paused: false,
    pending: () => null,
    say: () => 'u-aside' as UtteranceId,
    ...change,
  };
  const session = {
    get ended() {
      return state.ended;
    },
    paused: () => state.paused,
    gate: { pending: () => state.pending() },
    speech: {
      sayAside: (render: () => string) => {
        said.push(render());
        return state.say();
      },
      cancel: (id: string) => cancelled.push(id) > 0,
    },
  } as unknown as FlowSession;
  const turn = { signal: controller.signal, isCurrent: () => state.current } as unknown as Turn;
  return { scheduler, controller, said, cancelled, session, turn, state };
}

describe('[F08] the wait for "One moment."', () => {
  it('[F08] says the line once, at the end of the wait, and takes it back if it is stopped then', () => {
    const { scheduler, session, turn, said, cancelled } = setUp();
    const stop = startWaitingLine(scheduler, session, turn);
    scheduler.advanceBy(WAITING_LINE_AFTER_MS - 1);
    expect(said).toEqual([]);
    scheduler.advanceBy(60_000);
    expect(said).toEqual(['One moment.']);
    stop();
    stop();
    expect(cancelled).toEqual(['u-aside']);
  });

  it('[F08] stopped, or with its turn aborted, it says nothing and leaves no timer', () => {
    const answered = setUp();
    startWaitingLine(answered.scheduler, answered.session, answered.turn)();
    expect(answered.scheduler.pendingCount()).toBe(0);
    const aborted = setUp();
    startWaitingLine(aborted.scheduler, aborted.session, aborted.turn);
    aborted.controller.abort();
    expect(aborted.scheduler.pendingCount()).toBe(0);
    const before = setUp();
    before.controller.abort();
    startWaitingLine(before.scheduler, before.session, before.turn);
    expect(before.scheduler.pendingCount()).toBe(0);
    expect([...answered.said, ...aborted.said, ...before.said]).toEqual([]);
  });

  it.each<readonly [string, Partial<Asked>]>([
    ['the turn is no longer current', { current: false }],
    ['the call is over', { ended: true }],
    ['speech is paused', { paused: true }],
    ['a confirmation is pending', { pending: () => ({}) as Confirmation }],
    [
      'the gate cannot be read',
      {
        pending: () => {
          throw new Error('no gate');
        },
      },
    ],
  ])('[F08] says nothing when %s', (_name, change) => {
    const { scheduler, session, turn, said } = setUp(change);
    startWaitingLine(scheduler, session, turn);
    scheduler.advanceBy(60_000);
    expect(said).toEqual([]);
  });

  it('[F08] a queue that throws never reaches the question', () => {
    const { scheduler, session, turn } = setUp({
      say: () => {
        throw new Error('no queue');
      },
    });
    const stop = startWaitingLine(scheduler, session, turn);
    expect(() => {
      scheduler.advanceBy(WAITING_LINE_AFTER_MS);
      stop();
    }).not.toThrow();
  });
});
