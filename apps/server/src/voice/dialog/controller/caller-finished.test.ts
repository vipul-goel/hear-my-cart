import type { IntentFailure } from '@hear-my-cart/contracts';
import { describe, expect, it } from 'vitest';

import {
  ANSWER_KEYS,
  ANSWER_TO_SEND,
  ANSWER_TO_WITHDRAW,
  draftReadback,
  withdrawOffer,
} from '../../templates/readback/index.js';
import { estimatedSpeakingMs } from '../welcome/index.js';
import {
  COFFEE,
  draftRemoval,
  hearToTheEnd,
  lineOf,
  offerWithdrawal,
  sendRemoval,
} from './key-lines-support.js';
import {
  sendRemovalOfFirstItem,
  soloCall,
  staffedCall,
  type ConversationHarness,
} from './test-support.js';

/*
 * A caller who says that they are finished (docs/FEATURES.md, F06 "Solo mode" and sections 6.2 and
 * 6.5; docs/TEST_PLAN.md, T02). In a solo demo the words do what 8 does: the same call is run once
 * with the key and once with the words, and says, signals and logs the same; only the way to get
 * the status of an open request is said in words to the words and with its key to 8. On a staffed call they
 * change nothing, and the call says who finishes the checkout. While a draft or an offer to
 * withdraw waits for its answer, they are answered as an unsupported request, its question is read
 * again, and nothing is ended by them.
 *
 * The words come two ways: a short sentence of the closed list, read before the model is asked, and
 * any other sentence that the model reads as finishing. The calls are on the sample basket (two
 * packets of instant coffee; rice, bread and tea, one each) with the fake facades.
 */

/** The review total is the call's own line: in words, after the words and after 8 alike. */
const READY_1140 =
  'Your basket is marked ready for checkout. Your current total is one thousand one hundred forty rupees. Say repeat to hear it again.';
/** That a request is still open is an answer: in words to the words, and with the key to 8. */
const WAITS =
  'A request is still open, so the review total cannot start yet. You can ask for its status.';
const WAITS_AFTER_KEY =
  'A request is still open, so the review total cannot start yet. Press 6 for its status.';
const CLOSED = 'The demo checkout is closed.';
const OVER = 'The solo demo is finished, so this call will end now. Thank you, and goodbye.';
const CASHIER_FINISHES = 'The cashier finishes the checkout.';
const CANNOT_HELP = "I can't help with that.";

/** One way the caller says it. */
interface Said {
  readonly how: string;
  readonly words: string;
  /** How often the model is asked for it. */
  readonly asked: 0 | 1;
}

const BY_LIST: Said = { how: 'by the closed list', words: "I'm finished.", asked: 0 };
const BY_MODEL: Said = { how: 'as the model reads it', words: 'No other questions.', asked: 1 };
const BOTH = [BY_LIST, BY_MODEL];

/** The signals that reached the simulated cashier, with what it answered. */
function signalsOf(h: ConversationHarness): { signal: string; answer: string }[] {
  return h.fakes.calls.flatMap((call) =>
    call.method === 'session.soloSignal'
      ? [{ signal: call.signal, answer: call.result.ok ? 'done' : call.result.error }]
      : [],
  );
}

/** What the call logged about a signal, in order, without the time of each line. */
function signalsLogged(h: ConversationHarness): unknown[] {
  return h.capture
    .records()
    .filter(({ event }) => event === 'soloSignalRefused')
    .map(({ event, reason, level }) => ({ event, reason, level }));
}

/** The words are said, and the call answers them. */
async function says(h: ConversationHarness, { words, asked }: Said): Promise<string[]> {
  h.fresh();
  const before = h.intents.calls;
  h.speak(words);
  await h.settle();
  expect(h.intents.calls - before, 'how often the model was asked').toBe(asked);
  return h.fresh();
}

/** Fails when a log line holds a word the caller said. */
function noWordLogged(h: ConversationHarness): void {
  expect(h.capture.textWithoutLoggerNumbers()).not.toMatch(/i'm finished|other questions/i);
}

/** A state of the demo in which the caller finishes. */
interface State {
  readonly name: string;
  readonly reach: (h: ConversationHarness) => Promise<void>;
  /** What the call says to the words. */
  readonly line: string;
  /** What it says to 8, where that differs: the same line, naming the key for the status. */
  readonly afterKey?: string;
  readonly answer: string;
}

const STATES: readonly State[] = [
  {
    name: 'nothing open',
    reach: () => Promise.resolve(),
    line: READY_1140,
    answer: 'done',
  },
  {
    name: 'a request open',
    reach: async (h) => {
      await sendRemoval(h);
    },
    line: WAITS,
    afterKey: WAITS_AFTER_KEY,
    answer: 'requestOpen',
  },
  {
    name: 'the basket already marked ready',
    reach: async (h) => {
      h.press('8');
      await h.settle();
    },
    line: READY_1140,
    answer: 'alreadyReady',
  },
  {
    name: 'the demo checkout closed',
    reach: async (h) => {
      h.fakes.register.setState('CLOSED');
      await h.settle();
    },
    line: CLOSED,
    answer: 'basketClosed',
  },
];

describe('[T02][F06] a caller who is finished in a solo demo gets what 8 does', () => {
  for (const said of BOTH) {
    it.each(STATES)(
      `[T02][F06] ${said.how}, with $name: the same line, which says in words what the line for 8 says with a key, the same signal and the same log as 8`,
      async ({ reach, line, afterKey, answer }) => {
        const h = await soloCall();
        await reach(h);
        const before = signalsOf(h).length;
        expect(await says(h, said)).toEqual([line]);
        expect(signalsOf(h).slice(before)).toEqual([{ signal: 'reviewTotal', answer }]);

        const byKey = await soloCall();
        await reach(byKey);
        byKey.fresh();
        byKey.press('8');
        await byKey.settle();
        expect(byKey.fresh()).toEqual([afterKey ?? line]);
        expect(signalsOf(h)).toEqual(signalsOf(byKey));
        expect(signalsLogged(h)).toEqual(signalsLogged(byKey));
        noWordLogged(h);
      },
    );

    it(`[T02][F06] ${said.how}: the quiet after the review total then ends the call, as after 8`, async () => {
      const h = await soloCall();
      await h.settle(60_000);
      expect(await says(h, said)).toEqual([READY_1140]);
      await h.settle(estimatedSpeakingMs(READY_1140) + h.config.timing.soloEndQuietMs - 1);
      expect(h.fresh()).toEqual([]);
      expect(h.types()).not.toContain('end');
      await h.settle(1);
      expect(h.fresh()).toEqual([OVER]);
      expect(h.types().at(-1)).toBe('end');
    });
  }

  it.each(['timeout', 'unavailable', 'invalid'] as IntentFailure[])(
    '[T12][F06] the model is down (%s): "I\'m finished." still gives the review total, as it is not asked',
    async (failure) => {
      const h = await soloCall();
      h.intents.script(BY_LIST.words, { kind: 'failure', failure });
      expect(await says(h, BY_LIST)).toEqual([READY_1140]);
      expect(h.intents.pendingSteps(), 'the failure was not met').toBe(1);
    },
  );

  it.each(["No, that's all, thank you.", "We're done.", 'Nothing else, thanks.', 'All done'])(
    '[T02][F06] so does "%s"',
    async (words) => {
      const h = await soloCall();
      expect(await says(h, { ...BY_LIST, words })).toEqual([READY_1140]);
    },
  );

  it.each(['Are you finished?', 'Are you finished scanning the rice?', "I'm finished with the"])(
    '[T02][F06] "%s" is not finishing: no review total starts',
    async (words) => {
      const h = await soloCall();
      h.speak(words);
      await h.settle();
      expect(signalsOf(h)).toEqual([]);
      expect(h.said()).not.toContain(READY_1140);
    },
  );

  it('[T02][F06] in the keypad menu the words finish nothing: the menu takes keys', async () => {
    const h = await soloCall();
    h.press('#');
    await h.settle();
    const [line] = await says(h, BY_LIST);
    expect(line).toContain('In the keypad menu, please use the keys.');
    expect(signalsOf(h)).toEqual([]);
    expect(h.inputMode()).toBe('menu');
  });

  it('[T02][F06] while speech is paused the words are dropped', async () => {
    const h = await soloCall();
    h.press('*');
    await h.settle();
    expect(await says(h, BY_LIST)).toEqual([]);
    expect(signalsOf(h)).toEqual([]);
  });

  it('[T02][F06] the resolver, which is not asked, is told once that the task has ended, so that a question back is not answered by the next words', async () => {
    const ended: string[] = [];
    const h = await soloCall({
      parts: (real) => ({
        ...real,
        resolver: {
          ...real.resolver,
          endTask: () => {
            ended.push('endTask');
            real.resolver.endTask?.();
          },
        },
      }),
    });
    expect(await says(h, BY_LIST)).toEqual([READY_1140]);
    expect(ended).toEqual(['endTask']);
  });
});

describe('[T02][F06] a caller who is finished on a staffed call changes nothing', () => {
  for (const said of BOTH) {
    it(`[T02][F06] ${said.how}: the call says that the cashier finishes the checkout, with no signal, no command, no timer and no end`, async () => {
      const h = await staffedCall();
      const made = h.fakes.calls.length;
      const view = h.fakes.query.view();
      const timers = h.scheduler.pendingCount();
      expect(await says(h, said)).toEqual([CASHIER_FINISHES]);
      expect(h.fakes.calls.slice(made)).toEqual([]);
      expect(h.fakes.query.view()).toEqual(view);
      expect(h.scheduler.pendingCount(), 'timers').toBeLessThanOrEqual(timers);
      await h.settle(600_000);
      expect(h.fresh()).toEqual([]);
      expect(h.types()).not.toContain('end');
      expect(h.trace.filter((entry) => entry.startsWith('facade'))).toEqual([]);
      noWordLogged(h);
    });
  }

  it('[T02][F06] also with a request open, which stays as it is', async () => {
    const h = await staffedCall();
    await sendRemovalOfFirstItem(h);
    const open = h.fakes.request.open();
    expect(await says(h, BY_LIST)).toEqual([CASHIER_FINISHES]);
    expect(h.fakes.request.open()).toEqual(open);
  });

  it('[T12][F06] 7 after it says it again', async () => {
    const h = await staffedCall();
    await says(h, BY_LIST);
    h.press('7');
    await h.settle();
    expect(h.fresh()).toEqual([CASHIER_FINISHES]);
  });
});

describe('[T02][F06] while a confirmation waits for its answer, "I\'m finished." ends nothing', () => {
  for (const mode of ['solo', 'staffed'] as const) {
    const call = (): Promise<ConversationHarness> => (mode === 'solo' ? soloCall() : staffedCall());

    for (const heard of [true, false]) {
      const when = heard ? 'heard to the end' : 'still being read';

      it(`[T02][F06] ${mode} call, a draft ${when}: the words are refused as ever, and the draft's question is read again, the second time with the keys; the draft waits on and nothing is sent, and a fresh 1 sends it once that reading is heard`, async () => {
        const h = await call();
        const facts = await draftRemoval(h);
        if (heard) await hearToTheEnd(h);
        const pending = h.callSession.gate.pending();
        const made = h.fakes.calls.length;
        for (const [index, said] of [BY_LIST, BY_MODEL].entries()) {
          const lines = await says(h, { ...said, asked: 1 });
          expect(lines).toEqual([
            CANNOT_HELP,
            draftReadback(facts, index === 1 ? ANSWER_KEYS : ANSWER_TO_SEND),
          ]);
        }
        expect(h.callSession.gate.pending()?.subject).toEqual(pending?.subject);
        expect(h.fakes.calls.slice(made)).toEqual([]);
        expect(h.fakes.requests.sent()).toEqual([]);
        noWordLogged(h);
        await h.settle(5_000);
        expect(h.fresh(), 'the question was read once for each').toEqual([]);
        h.press('1');
        await h.settle(5_000);
        expect(h.fakes.requests.sent(), 'a 1 while it is read').toEqual([]);
        h.fresh();
        await hearToTheEnd(h);
        h.press('1');
        await h.settle();
        expect(h.fakes.requests.sent()).toHaveLength(1);
      });

      it(`[T02][F06] ${mode} call, an offer to withdraw ${when}: the words are refused as ever, and the offer is read again, the second time with the keys; the offer waits on, and the request is neither withdrawn nor reviewed`, async () => {
        const h = await call();
        await sendRemoval(h);
        await offerWithdrawal(h);
        if (heard) await hearToTheEnd(h);
        const pending = h.callSession.gate.pending();
        const made = h.fakes.calls.length;
        const { item } = lineOf(h, COFFEE);
        for (const [index, said] of [BY_LIST, BY_MODEL].entries()) {
          const lines = await says(h, { ...said, asked: 1 });
          expect(lines).toEqual([
            CANNOT_HELP,
            withdrawOffer(item, index === 1 ? ANSWER_KEYS : ANSWER_TO_WITHDRAW),
          ]);
        }
        expect(h.callSession.gate.pending()?.subject).toEqual(pending?.subject);
        expect(h.fakes.calls.slice(made)).toEqual([]);
        expect(h.fakes.request.open()?.status).toBe('QUEUED');
      });
    }
  }
});
