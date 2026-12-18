import { describe, expect, it } from 'vitest';

import type { RequestFacade } from '../../../services/facade.js';
import { CHECKOUT_COMPLETED, laneEndedWords } from '../../templates/outcomes/index.js';
import { queryAnswer } from '../../templates/query/index.js';
import { createDraftDialog } from '../draft/index.js';
import { withdrawRefusalText } from '../draft/spoken.js';
import { createOutcomesDialog } from '../outcomes/index.js';
import type { OutcomeAnnouncement, OutcomeWords, OutcomesDialog } from '../outcomes/types.js';
import { answerArrives, hearToTheEnd, offerWithdrawal, sendRemoval } from './key-lines-support.js';
import { sendRemovalOfFirstItem, staffedCall, type ConversationHarness } from './test-support.js';

/*
 * The end of a call that the call itself asks for (docs/FEATURES.md, F06 and F08): once the
 * conversation, or a dialog through the session it was handed, has asked the session to end the
 * call, a line that would be said after the words that end it is not handed to the speech queue,
 * and each such line leaves one log line of fixed words; a repeat repeats nothing; an end asked
 * again keeps the words it was first asked with, and one the session refused leaves none asked;
 * and a lane's end whose words fail still ends the call.
 *
 * The calls are those of the conversation tests: the fake facades with instant coffee (two
 * packets), rice, bread and tea on the bill, and a real call session and speech queue.
 */

const RESET_ENDS = laneEndedWords('laneReset');
const CANCELLED_BY_RESET = 'Your request was cancelled, because the checkout was reset.';

type WithdrawResult = Awaited<ReturnType<RequestFacade['withdraw']>>;

function announce(h: ConversationHarness, announcement: OutcomeAnnouncement): void {
  h.fakes.pairing.deliver({ kind: 'announcement', announcement });
}

/** Fails unless the call was ended once, and the end is the last message sent. */
function endedOnce(h: ConversationHarness): void {
  expect(
    h.types().filter((type) => type === 'end'),
    'the end of the call',
  ).toHaveLength(1);
  expect(h.types().at(-1), 'the last message').toBe('end');
}

/** The log lines left for lines dropped because the end of the call was asked. */
function droppedLines(h: ConversationHarness): Record<string, unknown>[] {
  return h.capture.records().filter((record) => record.event === 'conversationLineDropped');
}

/** Fails unless each log line for a dropped line holds fixed words only: its event and priority. */
function fixedWordsOnly(lines: readonly Record<string, unknown>[]): void {
  for (const line of lines) {
    expect(line.msg).toBe('a line queued after the end of the call was asked was dropped');
    const own = Object.keys(line).filter((key) => !['level', 'time', 'call', 'msg'].includes(key));
    expect(own.sort()).toEqual(['event', 'priority']);
  }
}

function failures(h: ConversationHarness, step: string): number {
  return h.capture
    .records()
    .filter((record) => record.event === 'conversationFailed' && record.step === step).length;
}

/**
 * A staffed call with the removal of instant coffee sent, and its withdrawal asked for with 1 on
 * the offer heard to the end. The draft dialog's request facade holds the answer until the test
 * gives it.
 */
async function withdrawalAsked(): Promise<{
  readonly h: ConversationHarness;
  readonly answer: (result: WithdrawResult) => void;
}> {
  let answer: ((result: WithdrawResult) => void) | null = null;
  const h = await staffedCall({
    parts: (real, deps) => {
      const { request } = deps.facades;
      const withdraw: RequestFacade['withdraw'] = () =>
        new Promise<WithdrawResult>((resolve) => {
          answer = resolve;
        });
      const facades = { ...deps.facades, request: { ...request, withdraw } };
      return { ...real, draft: createDraftDialog({ ...deps, facades }) };
    },
  });
  await sendRemoval(h);
  await offerWithdrawal(h);
  await hearToTheEnd(h);
  h.press('1');
  await h.settle();
  h.fresh();
  return {
    h,
    answer: (result) => {
      if (answer === null) throw new Error('expected the withdrawal asked for');
      answer(result);
    },
  };
}

describe('[F08] lines after the words that end the call', () => {
  it('[F08] a refused withdrawal whose answer comes once the lane’s end was announced is not said after the words to pair again: those words, then the end, and one log line of fixed words for the line dropped; with no end, the same refusal is said', async () => {
    const ended = await withdrawalAsked();
    ended.h.fakes.pairing.endLink('laneReset');
    ended.answer({ ok: false, error: 'notLinked' });
    await answerArrives();
    await ended.h.settle(5_000);
    expect(ended.h.fresh(), 'what is said as the lane ends').toEqual([RESET_ENDS]);
    endedOnce(ended.h);
    const dropped = droppedLines(ended.h);
    expect(dropped.map((line) => line.priority)).toEqual(['answer']);
    fixedWordsOnly(dropped);

    const stays = await withdrawalAsked();
    stays.answer({ ok: false, error: 'notLinked' });
    await stays.h.settle(5_000);
    expect(stays.h.fresh(), 'with no end').toEqual([withdrawRefusalText('notLinked')]);
    expect(droppedLines(stays.h)).toEqual([]);
    expect(stays.h.types()).not.toContain('end');
  });

  it('[F08] the status of a request that the lane’s end expired, which comes after the words in the same step, is still said, before the words to pair again, and nothing is dropped', async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    const [sent] = h.fakes.requests.sent();
    if (sent === undefined) throw new Error('expected a request');
    h.fakes.requests.update(sent.requestId, { status: 'DELIVERED' });
    await h.settle();
    for (const line of h.tracker.sent()) h.tracker.finish(line.id);
    h.fresh();

    announce(h, { kind: 'laneEnded', reason: 'laneReset' });
    h.fakes.requests.update(sent.requestId, { status: 'EXPIRED', expiredReason: 'laneReset' });
    h.fakes.pairing.deliver({ kind: 'link', link: null });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([CANCELLED_BY_RESET, RESET_ENDS]);
    endedOnce(h);
    expect(droppedLines(h)).toEqual([]);
  });

  it('[F06] End from READY: 3, 0 and 7 pressed before the closing words are sent say nothing after them; each line they queue leaves one log line of fixed words', async () => {
    const h = await staffedCall();
    h.fakes.register.setState('READY');
    h.fakes.register.setState('CLOSED');
    announce(h, { kind: 'checkoutCompleted' });
    h.press('3');
    h.press('0');
    h.press('7');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([CHECKOUT_COMPLETED]);
    endedOnce(h);
    const dropped = droppedLines(h);
    expect(dropped.map((line) => line.priority)).toEqual(['answer', 'answer', 'answer']);
    fixedWordsOnly(dropped);
  });

  it('[F08] words that end the call whose least urgent line is an outcome: a later outcome, which would follow them, is dropped; a later safety line is said before them', async () => {
    const CLOSING_OUTCOME = 'These words end the call.';
    const LATER_OUTCOME = 'A later outcome.';
    const LATER_SAFETY = 'A later safety line.';
    const outcomes: OutcomesDialog = {
      heard(announcement) {
        if (announcement.kind === 'checkoutCompleted') {
          return { lines: [{ priority: 'outcome', render: () => CLOSING_OUTCOME }], then: 'end' };
        }
        return {
          lines: [
            { priority: 'outcome', render: () => LATER_OUTCOME },
            { priority: 'safety', render: () => LATER_SAFETY },
          ],
          then: 'stay',
        };
      },
    };
    const h = await staffedCall({ parts: (real) => ({ ...real, outcomes }) });
    announce(h, { kind: 'checkoutCompleted' });
    announce(h, { kind: 'basketReady' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([LATER_SAFETY, CLOSING_OUTCOME]);
    endedOnce(h);
    expect(droppedLines(h).map((line) => line.priority)).toEqual(['outcome']);
  });

  it('[F08] a dialog that asks for the end through the session it was handed: an answer it queues after is dropped, an outcome is said, then the end', async () => {
    const AFTER_END_ANSWER = 'An answer after the end.';
    const AFTER_END_OUTCOME = 'An outcome after the end.';
    const h = await staffedCall({
      parts: (real) => ({
        ...real,
        help: {
          ...real.help,
          repeat: (session) => {
            session.end();
            session.speech.say({ priority: 'answer', render: () => AFTER_END_ANSWER });
            session.speech.say({ priority: 'outcome', render: () => AFTER_END_OUTCOME });
          },
        },
      }),
    });
    h.press('7');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([AFTER_END_OUTCOME]);
    endedOnce(h);
    expect(droppedLines(h).map((line) => line.priority)).toEqual(['answer']);
  });

  it('[F08] the end asked a second time, as the lane ends just after the checkout was completed: the words to pair again, which would follow the closing words, are dropped, and the call ends once', async () => {
    const h = await staffedCall();
    announce(h, { kind: 'checkoutCompleted' });
    announce(h, { kind: 'laneEnded', reason: 'laneReset' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([CHECKOUT_COMPLETED]);
    endedOnce(h);
    const dropped = droppedLines(h);
    expect(dropped.map((line) => line.priority)).toEqual(['answer']);
    fixedWordsOnly(dropped);
  });

  it('[F08] an end asked a second time keeps the words it was first asked with: after words that end with an answer, an outcome that ends the call again and a later outcome are both said before those words', async () => {
    const CLOSING = 'These words end the call.';
    const ENDS_AGAIN = 'An outcome that ends the call again.';
    const LATER = 'A later outcome.';
    const outcomes: OutcomesDialog = {
      heard(announcement): OutcomeWords {
        switch (announcement.kind) {
          case 'checkoutCompleted':
            return { lines: [{ priority: 'answer', render: () => CLOSING }], then: 'end' };
          case 'basketReady':
            return { lines: [{ priority: 'outcome', render: () => ENDS_AGAIN }], then: 'end' };
          case 'reviewWithdrawn':
            return { lines: [{ priority: 'outcome', render: () => LATER }], then: 'stay' };
          default:
            return { lines: [], then: 'stay' };
        }
      },
    };
    const h = await staffedCall({ parts: (real) => ({ ...real, outcomes }) });
    announce(h, { kind: 'checkoutCompleted' });
    announce(h, { kind: 'basketReady' });
    announce(h, { kind: 'reviewWithdrawn' });
    await h.settle(5_000);
    expect(h.fresh()).toEqual([ENDS_AGAIN, LATER, CLOSING]);
    endedOnce(h);
    expect(droppedLines(h)).toEqual([]);
  });

  it('[F08] a line dropped once the end was asked cannot be withdrawn: the withdrawal drops nothing and gives false, and the line still waiting is said', async () => {
    const WAITING = 'An outcome queued before the end.';
    const DROPPED = 'An answer queued after the end.';
    const withdrawn: boolean[] = [];
    const h = await staffedCall({
      parts: (real) => ({
        ...real,
        help: {
          ...real.help,
          repeat: (session) => {
            session.speech.say({ priority: 'outcome', render: () => WAITING });
            session.end();
            const id = session.speech.say({ priority: 'answer', render: () => DROPPED });
            withdrawn.push(session.speech.cancel(id));
          },
        },
      }),
    });
    h.press('7');
    await h.settle(5_000);
    expect(withdrawn).toEqual([false]);
    expect(h.fresh()).toEqual([WAITING]);
    endedOnce(h);
    expect(droppedLines(h).map((line) => line.priority)).toEqual(['answer']);
  });

  it('[F08] once the end was asked, the session a dialog is handed repeats nothing: its repeat gives null and leaves no log line; 6 then leaves one log line, for its status answer, and nothing is said', async () => {
    const repeats: (string | null)[] = [];
    const h = await staffedCall({
      parts: (real) => ({
        ...real,
        help: {
          ...real.help,
          repeat: (session) => {
            session.end();
            repeats.push(session.speech.repeat());
          },
        },
      }),
    });
    h.press('7');
    expect(repeats).toEqual([null]);
    expect(droppedLines(h)).toEqual([]);
    h.press('6');
    await h.settle(5_000);
    expect(h.fresh()).toEqual([]);
    endedOnce(h);
    expect(droppedLines(h).map((line) => line.priority)).toEqual(['answer']);
  });

  it('[F08] a session that throws as it is asked to end the call leaves no end asked: the closing words and a later answer are said, the call goes on, and the failure is logged; a later end that works ends the call', async () => {
    const CLOSING = 'These words end the call.';
    const outcomes: OutcomesDialog = {
      heard: () => ({ lines: [{ priority: 'answer', render: () => CLOSING }], then: 'end' }),
    };
    let asked = 0;
    const h = await staffedCall({
      parts: (real) => ({ ...real, outcomes }),
      endThrows: () => {
        asked += 1;
        return asked === 1;
      },
    });
    announce(h, { kind: 'checkoutCompleted' });
    h.press('3');
    await h.settle(5_000);
    expect(h.fresh(), 'with no end asked').toEqual([
      CLOSING,
      queryAnswer(h.fakes.query.view(), { field: 'total' }),
    ]);
    expect(failures(h, 'end')).toBe(1);
    expect(h.types()).not.toContain('end');
    expect(droppedLines(h)).toEqual([]);

    announce(h, { kind: 'checkoutCompleted' });
    h.press('3');
    await h.settle(5_000);
    expect(h.fresh(), 'with the end asked').toEqual([CLOSING]);
    endedOnce(h);
    expect(droppedLines(h).map((line) => line.priority)).toEqual(['answer']);
  });
});

describe('[F08] the lane’s end whose words fail', () => {
  it('[F08] the request facade cannot be read as the lane ends: nothing is said for it, the call still ends, alerts stop and the resolver forgets, and the failure is logged', async () => {
    const h = await staffedCall({
      parts: (real, deps) => ({
        ...real,
        outcomes: createOutcomesDialog({
          ...deps,
          facades: {
            ...deps.facades,
            request: {
              ...deps.facades.request,
              open: () => {
                throw new Error('The request book cannot be read.');
              },
            },
          },
        }),
      }),
    });
    h.fakes.pairing.endLink('laneReset');
    await h.settle(5_000);
    expect(h.fresh(), 'what the caller hears').toEqual([]);
    endedOnce(h);
    expect(h.freshCalls()).toEqual([
      'alerts.stop',
      'resolver.reset',
      'alerts.stop',
      'resolver.reset',
    ]);
    expect(failures(h, 'message')).toBe(1);
    expect(failures(h, 'end')).toBe(0);
  });
});
