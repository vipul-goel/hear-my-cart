import { describe, expect, it } from 'vitest';

import { createLineCapture, createLogger } from '../../../logging/index.js';
import {
  createEventPlaybackTracker,
  createFailClosedPlaybackTracker,
  type SentUtterance,
} from '../../session/index.js';
import { relayMessages } from '../../twilio/messages/index.js';
import type { SoloCall, SoloDialog } from '../solo/index.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import {
  GUARD_MS,
  soloCall,
  staffedCall,
  type ConversationHarness,
  type ConversationHarnessOptions,
} from './test-support.js';

/*
 * The time by which the lines said so far have been spoken (`SoloCall.spokenBy`), once the call's
 * playback tracker reports lines as finished: it counts from the report, and the lines after the one
 * reported count by their estimates. The solo dialog is told each time, and nothing else comes of a
 * report. With no report, as on a phone call with the default tracker, the estimate stands.
 *
 * The solo dialog of these tests is a stand-in that only listens. What the call's own makes of it is
 * tested in its folder; the estimate without reports, in `solo-dialog.test.ts` here.
 */

const A = 'The first of three lines.';
const B = 'The second one, with some more words.';
const C = 'The third.';

const ms = (...lines: readonly string[]): number =>
  lines.reduce((sum, words) => sum + estimatedSpeakingMs(words), 0);

interface StandIn {
  readonly dialog: SoloDialog;
  /** How often the dialog was told of a report since the last call of this. */
  told(): number;
  call(): SoloCall;
}

function listening(does: () => void = () => undefined): StandIn {
  let given: SoloCall | null = null;
  let count = 0;
  return {
    dialog: {
      started(call) {
        given = call;
      },
      heard: () => undefined,
      reviewTotalSaid: () => undefined,
      lineFinished: () => {
        count += 1;
        does();
      },
      input: () => undefined,
      stop: () => undefined,
    },
    told() {
      const since = count;
      count = 0;
      return since;
    },
    call() {
      if (given === null) throw new Error('expected the solo dialog started');
      return given;
    },
  };
}

interface Call {
  readonly h: ConversationHarness;
  readonly solo: StandIn;
  /** Says the lines in one step, and gives what was sent for them. */
  readonly say: (...lines: readonly string[]) => Promise<readonly SentUtterance[]>;
  readonly spokenBy: () => number;
}

type Options = Omit<ConversationHarnessOptions, 'start' | 'parts' | 'flow'>;

/** The tracker reports this as finished. */
function finish(h: ConversationHarness, sent: SentUtterance | undefined): void {
  if (sent === undefined) throw new Error('expected a line sent');
  h.tracker.finish(sent.id);
}

/** A message of the platform, as the call's socket would hand it over. */
function platformSends(h: ConversationHarness, wire: Record<string, unknown>): void {
  const message = relayMessages.parseInbound(JSON.stringify(wire));
  if (message.type === 'setup') throw new Error('not a call message');
  h.callSession.onMessage(message);
}

/** A solo demo with a listening dialog, whose first lines have long been spoken. */
async function quietCall(options: Options = {}, does?: () => void): Promise<Call> {
  const solo = listening(does);
  const h = await soloCall({ ...options, parts: (real) => ({ ...real, solo: solo.dialog }) });
  await h.settle(60_000);
  const spokenBy = (): number => solo.call().spokenBy();
  expect(spokenBy()).toBeLessThan(h.scheduler.now());
  return {
    h,
    solo,
    say: async (...lines) => {
      const before = h.tracker.sent().length;
      solo.call().say({
        lines: lines.map((words) => ({ priority: 'answer', render: () => words })),
        then: 'stay',
      });
      await h.settle();
      const sent = h.tracker.sent().slice(before);
      expect(sent.map(({ text }) => text)).toEqual(lines);
      return sent;
    },
    spokenBy,
  };
}

describe('[F06][F10] when the lines said have been spoken, where the tracker reports them as finished', () => {
  it('[F06][F10] three lines sent in one step, each reported before its estimate is over: what is left is the estimates of the lines after it, counted from the report', async () => {
    const { h, solo, say, spokenBy } = await quietCall();
    const [a, b, c] = await say(A, B, C);
    const began = h.scheduler.now();
    expect(new Set([a?.sentAt, b?.sentAt, c?.sentAt]), 'one clock time').toEqual(new Set([began]));
    expect(spokenBy()).toBe(began + ms(A, B, C));
    expect(solo.told()).toBe(0);

    await h.settle(100);
    finish(h, a);
    expect(spokenBy()).toBe(began + 100 + ms(B, C));
    await h.settle(50);
    expect(spokenBy(), 'as time goes by').toBe(began + 100 + ms(B, C));
    finish(h, b);
    expect(spokenBy()).toBe(began + 150 + ms(C));
    await h.settle(7);
    finish(h, c);
    expect(spokenBy()).toBe(began + 157);
    expect(solo.told(), 'once for each').toBe(3);
  });

  it('[F06][F10] a report covers the lines sent before it: a later line first, then the older ones, which change nothing and are not told', async () => {
    const { h, solo, say, spokenBy } = await quietCall();
    const [a, b, c] = await say(A, B, C);
    await h.settle(100);
    finish(h, b);
    const by = h.scheduler.now() + ms(C);
    expect(spokenBy()).toBe(by);
    expect(solo.told()).toBe(1);
    await h.settle(100);
    finish(h, a);
    finish(h, b);
    expect(spokenBy(), 'an older line, and the same one again').toBe(by);
    expect(solo.told()).toBe(0);
    finish(h, c);
    expect(spokenBy()).toBe(h.scheduler.now());
  });

  it('[F06][F10] lines of the same words in one step are told apart: the report of the first leaves the others', async () => {
    const { h, say, spokenBy } = await quietCall();
    const [first, second] = await say(A, A, A);
    finish(h, first);
    expect(spokenBy()).toBe(h.scheduler.now() + ms(A, A));
    await h.settle(10);
    finish(h, second);
    expect(spokenBy()).toBe(h.scheduler.now() + ms(A));
  });

  it('[F06][F10] a report later than the estimate moves the time on, and so it does for the lines after it', async () => {
    const { h, say, spokenBy } = await quietCall();
    const [a, b] = await say(A, B);
    await h.settle(60_000);
    expect(spokenBy()).toBeLessThan(h.scheduler.now());
    finish(h, a);
    expect(spokenBy()).toBe(h.scheduler.now() + ms(B));
    await h.settle(60_000);
    finish(h, b);
    expect(spokenBy()).toBe(h.scheduler.now());
  });

  it('[F06][F10] a line said after a report counts from its own sending, or after the lines still being spoken', async () => {
    const { h, say, spokenBy } = await quietCall();
    const [a] = await say(A, B);
    finish(h, a);
    const by = h.scheduler.now() + ms(B);
    await h.settle(10);
    await say(C);
    expect(spokenBy()).toBe(by + ms(C));
    await h.settle(60_000);
    await say(C);
    expect(spokenBy()).toBe(h.scheduler.now() + ms(C));
  });

  it('[F06][F10] after 100 lines that nothing reported, a report of the last is enough', async () => {
    const { h, say, spokenBy } = await quietCall();
    const many = Array.from({ length: 100 }, () => B);
    const sent = await say(...many);
    expect(spokenBy()).toBe(h.scheduler.now() + 100 * ms(B));
    finish(h, sent[0]);
    expect(spokenBy(), 'a report too old to be told').toBe(h.scheduler.now() + 100 * ms(B));
    finish(h, sent.at(-1));
    expect(spokenBy()).toBe(h.scheduler.now());
  });
});

describe('[F06][F10] what is no report of a line said', () => {
  it('[F06][F10] a line that was cut off counts whole, also when it is then reported, until a later line is', async () => {
    const { h, solo, say, spokenBy } = await quietCall();
    const [a, b] = await say(A, B);
    const by = h.scheduler.now() + ms(A, B);
    await h.settle(100);
    if (a === undefined) throw new Error('expected a line sent');
    h.tracker.interrupt(a.id);
    expect(spokenBy()).toBe(by);
    finish(h, a);
    expect(spokenBy()).toBe(by);
    expect(solo.told()).toBe(0);
    finish(h, b);
    expect(spokenBy()).toBe(h.scheduler.now());
  });

  it('[F06][F10][T06] a readback is not counted: as it is reported, the lines before it still count whole, and the time is never before the report', async () => {
    const { h, say, spokenBy } = await quietCall();
    for (const key of '#12') {
      h.press(key);
      await h.settle();
    }
    const readback = h.tracker.lastSent();
    expect(h.callSession.gate.pending()?.utteranceId).toBe(readback?.id);
    const by = spokenBy();
    expect(by, 'the lines of the keypad menu').toBeGreaterThan(h.scheduler.now());
    finish(h, readback ?? undefined);
    expect(spokenBy()).toBe(by);

    // The lines of the menu have long been spoken, and then a later reading is heard to its end.
    await h.settle(GUARD_MS);
    h.press('7');
    await h.settle(30_000);
    expect(spokenBy()).toBe(by);
    finish(h, h.tracker.lastSent() ?? undefined);
    expect(spokenBy()).toBe(h.scheduler.now());
    await say(A);
    expect(spokenBy()).toBe(h.scheduler.now() + ms(A));
  });

  it('[F06] a notice of the session itself is not counted: as it is reported, the lines before it still count whole, and the line after it counts from then when that is later', async () => {
    for (const late of [false, true]) {
      const { h, say, spokenBy } = await quietCall();
      await say(A);
      // The first error has the line sent again; the third gives the notice, which goes first.
      for (let count = 0; count < 3; count += 1) {
        platformSends(h, { type: 'error', description: 'a fault' });
      }
      await h.settle();
      const [notice, copy] = h.tracker.sent().slice(-2);
      expect([notice?.priority, copy?.text]).toEqual(['safety', A]);
      const by = h.scheduler.now() + ms(A, A);
      expect(spokenBy()).toBe(by);
      if (late) await h.settle(60_000);
      finish(h, notice);
      expect(spokenBy()).toBe(late ? h.scheduler.now() + ms(A) : by);
      finish(h, copy);
      expect(spokenBy()).toBe(h.scheduler.now());
    }
  });

  it('[F06] a line whose send failed counts, and the report of any utterance after it covers it', async () => {
    let fails = false;
    const { h, solo, say, spokenBy } = await quietCall({ sendThrows: () => fails });
    fails = true;
    solo.call().say({ lines: [{ priority: 'answer', render: () => A }], then: 'stay' });
    await h.settle();
    fails = false;
    expect(spokenBy()).toBe(h.scheduler.now() + ms(A));
    const [b] = await say(B);
    expect(spokenBy()).toBe(h.scheduler.now() + ms(A, B));
    finish(h, b);
    expect(spokenBy()).toBe(h.scheduler.now());
  });
});

describe('[F06] the solo dialog is told of a report, and nothing else comes of it', () => {
  it('[F06][F10] no words, no log line, no call into another dialog, no move of the call, and no timer', async () => {
    const { h, solo, say } = await quietCall();
    const [a] = await say(A, B);
    await h.settle(60_000);
    h.fresh();
    h.freshCalls();
    const before = {
      queued: h.queued.length,
      types: h.types(),
      logged: h.capture.records().length,
      trace: h.trace.length,
      mode: h.inputMode(),
      timers: h.scheduler.pendingCount(),
    };
    finish(h, a);
    expect(solo.told()).toBe(1);
    await h.settle(60_000);
    expect({
      queued: h.queued.length,
      types: h.types(),
      logged: h.capture.records().length,
      trace: h.trace.length,
      mode: h.inputMode(),
      timers: h.scheduler.pendingCount(),
    }).toEqual(before);
  });

  it('[F06] a dialog that throws at it: one failed step with fixed words, and the call goes on', async () => {
    const { h, say, spokenBy } = await quietCall({}, () => {
      throw new Error('a fault whose words no log line may hold');
    });
    const [a] = await say(A);
    finish(h, a);
    expect(spokenBy()).toBe(h.scheduler.now());
    const failed = h.capture.records().filter(({ level }) => Number(level) >= 40);
    expect(failed).toMatchObject([
      { event: 'conversationFailed', step: 'solo', msg: 'the conversation failed at a step' },
    ]);
    expect(h.capture.lines.join('\n')).not.toContain('a fault whose');
    await say(B);
  });

  it('[F06][T02] a staffed call tells it nothing, nor does a solo call whose basket is gone or that is over', async () => {
    const staffed = listening();
    const s = await staffedCall({ parts: (real) => ({ ...real, solo: staffed.dialog }) });
    const sent = s.tracker.sent();
    expect(sent.length, 'lines sent').toBeGreaterThan(0);
    for (const { id } of sent) {
      s.tracker.finish(id);
      expect(s.tracker.answer(id), 'reported').toBe('finished');
    }
    expect(staffed.told()).toBe(0);

    const gone = await quietCall();
    const [a] = await gone.say(A);
    gone.h.fakes.pairing.deliver({ kind: 'link', link: null });
    finish(gone.h, a);
    expect(gone.solo.told()).toBe(0);

    const over = await quietCall();
    const [b] = await over.say(B);
    const by = over.spokenBy();
    over.h.hangUp();
    finish(over.h, b);
    expect(over.solo.told()).toBe(0);
    expect(over.spokenBy()).toBe(by);
  });

  it('[F06][T06] reports of every line but the readback never let a 1 send: the gate arms by the readback’s own report and its guard window alone', async () => {
    const { h } = await quietCall();
    h.press('#12');
    await h.settle();
    const readback = h.callSession.gate.pending()?.utteranceId;
    for (const sent of h.tracker.sent()) if (sent.id !== readback) h.tracker.finish(sent.id);
    await h.settle(GUARD_MS);
    expect(h.callSession.gate.pending()?.state).toBe('reading');
    h.press('1');
    await h.settle();
    expect(h.fakes.requests.sent()).toEqual([]);

    await h.armReadback();
    expect(h.callSession.gate.pending()?.state).toBe('armed');
    expect(h.fakes.requests.sent(), 'armed, and no key').toEqual([]);
    h.press('1');
    await h.settle();
    expect(h.fakes.requests.sent()).toHaveLength(1);
  });
});

describe('[F06] on a phone call the estimate stands', () => {
  const PHONE: readonly { name: string; track: NonNullable<Options['track']> }[] = [
    { name: 'the fail-closed tracker', track: () => createFailClosedPlaybackTracker() },
    {
      name: 'the event tracker',
      track: () =>
        createEventPlaybackTracker({
          clock: { now: () => 0 },
          logger: createLogger({ destination: createLineCapture().destination }),
        }),
    },
  ];

  it.each(PHONE)(
    '[F06] with $name, whatever the platform’s events say: every line counts by its estimate to the millisecond, and the solo dialog is told of no report',
    async ({ track }) => {
      const { h, solo, spokenBy } = await quietCall({ track });
      const events = (): void => {
        for (const name of ['agentSpeaking', 'tokensPlayed', 'playbackFinished']) {
          for (const value of ['on', 'off', A, true]) {
            platformSends(h, { type: 'info', name, value });
          }
        }
      };
      let by = 0;
      for (const [words, wait] of [
        [A, 100],
        [B, 60_000],
        [C, 0],
        [A, 2_000],
      ] as const) {
        solo.call().say({ lines: [{ priority: 'answer', render: () => words }], then: 'stay' });
        await h.settle();
        by = Math.max(by, h.scheduler.now()) + ms(words);
        expect(spokenBy()).toBe(by);
        events();
        await h.settle(wait);
        events();
        expect(spokenBy()).toBe(by);
      }
      expect(solo.told()).toBe(0);
    },
  );
});
