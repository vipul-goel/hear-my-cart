import { describe, expect, it, vi } from 'vitest';

import {
  COFFEE,
  MAKE_COFFEE_ONE,
  aboutItem,
  armReadback,
  cardsSent,
  coffeeReadback,
  dialIn,
  endConversationsAfterEach,
  latestReadback,
  press,
  readbacksOf,
  replyWith,
  say,
  sayOver,
  bargeIn,
  startSolo,
  timesOut,
  wait,
  type Conversation,
} from './conversation-call.js';
import { linesOf, linesWith } from '../voice-call.js';

/*
 * A question that takes longer than usual to work out, in a whole call: "One moment." is said once,
 * about a second and a half after the question, and is no part of the conversation
 * (docs/FEATURES.md, F08 and section 6.8; docs/TRD.md, section 11). The consent gate is the real
 * one.
 *
 * The line and the time are written out: the server package does not export them.
 */

endConversationsAfterEach();

const ONE_MOMENT = 'One moment.';
const AFTER_MS = 1_500;
const QUESTION = 'what is the total';
const TOTAL = 'Your current total is one thousand one hundred forty rupees.';
/** At the first failure: from the second in a row on, the line names the keys. */
const RECOVERY = "Sorry, I didn't catch that. Please say it again.";
const SLOW_MS = 2_500;

/** A solo call on the sample basket. The model answers the question after `delayMs`. */
async function soloCall(delayMs: number): Promise<Conversation> {
  const conversation = await dialIn();
  await startSolo(conversation);
  conversation.model.answer(QUESTION, replyWith({ kind: 'query', field: 'total' }, { delayMs }));
  return conversation;
}

/** What the call says from now on, each time it is asked. */
function listener({ call }: Conversation): () => string[] {
  let read = call.utterances().length;
  return () => {
    const said = call.utterances().slice(read);
    read += said.length;
    return said;
  };
}

describe('[F08] a question that takes longer than usual', () => {
  it('[F08] the caller hears "One moment." once, after a second and a half, and then the answer', async () => {
    const conversation = await soloCall(SLOW_MS);
    const heard = listener(conversation);
    await say(conversation, QUESTION);
    await wait(conversation, AFTER_MS - 1);
    expect(heard()).toEqual([]);
    await wait(conversation, 1);
    expect(heard()).toEqual([ONE_MOMENT]);
    await wait(conversation, SLOW_MS - AFTER_MS - 1);
    expect(heard()).toEqual([]);
    await wait(conversation, 1);
    expect(heard()).toEqual([TOTAL]);
    await wait(conversation, 60_000);
    expect(heard(), 'nothing more').toEqual([]);
  });

  it('[F08] an answer that comes sooner is heard alone', async () => {
    const conversation = await soloCall(AFTER_MS - 1);
    const heard = listener(conversation);
    await say(conversation, QUESTION);
    await wait(conversation, 10_000);
    expect(heard()).toEqual([TOTAL]);
  });

  it('[F08] an answer that comes with the end of the wait is heard once, and nothing follows it', async () => {
    const conversation = await soloCall(AFTER_MS);
    const heard = listener(conversation);
    await say(conversation, QUESTION);
    await wait(conversation, 10_000);
    expect(heard().filter((line) => line !== ONE_MOMENT)).toEqual([TOTAL]);
  });

  it('[T12] a question the model never answers in time gets "One moment." once and then the recovery line', async () => {
    const conversation = await dialIn();
    await startSolo(conversation);
    conversation.model.answer(QUESTION, timesOut(conversation.timing));
    const heard = listener(conversation);
    await say(conversation, QUESTION);
    await wait(conversation, conversation.timing.modelTimeoutMs);
    expect(heard()).toEqual([ONE_MOMENT, RECOVERY]);
  });

  it('[F08] each slow question gets the line once', async () => {
    const conversation = await soloCall(SLOW_MS);
    const heard = listener(conversation);
    for (let asked = 0; asked < 2; asked += 1) {
      await say(conversation, QUESTION);
      await wait(conversation, SLOW_MS);
      expect(heard()).toEqual([ONE_MOMENT, TOTAL]);
    }
  });
});

describe('[F08] a question that is over before the wait is', () => {
  const ENDINGS: readonly {
    readonly what: string;
    readonly act: (conversation: Conversation) => Promise<void>;
  }[] = [
    { what: 'a key', act: (conversation) => press(conversation, '3') },
    { what: 'a key with no action', act: (conversation) => press(conversation, '1') },
    { what: 'star, which pauses speech', act: (conversation) => press(conversation, '*') },
    { what: 'the hash key, which opens the menu', act: (conversation) => press(conversation, '#') },
    {
      what: 'an interruption',
      act: async (conversation) => {
        bargeIn(conversation);
        await wait(conversation, 0);
      },
    },
  ];

  it.each(ENDINGS)('[F08] after $what "One moment." is not said', async ({ act }) => {
    const conversation = await soloCall(SLOW_MS);
    await say(conversation, QUESTION);
    await wait(conversation, AFTER_MS - 1);
    const heard = listener(conversation);
    await act(conversation);
    await wait(conversation, 10_000);
    const said = heard();
    expect(said).not.toContain(ONE_MOMENT);
  });

  it.each(['stale', 'gap'] as const)(
    '[F09] when the bill cannot be checked (%s) before the wait is over, the question is given up and "One moment." is not said',
    async (reason) => {
      const conversation = await soloCall(SLOW_MS);
      await say(conversation, QUESTION);
      await wait(conversation, 1_000);
      const heard = listener(conversation);
      conversation.fake.register.setAvailability(reason);
      await wait(conversation, 10_000);
      const said = heard();
      expect(said).not.toContain(ONE_MOMENT);
      expect(said, 'no answer to the question either').not.toContain(TOTAL);
      // The next question has a wait of its own again.
      conversation.fake.register.setAvailability(null);
      await wait(conversation, 10_000);
      heard();
      await say(conversation, QUESTION);
      await wait(conversation, SLOW_MS);
      expect(heard()).toEqual([ONE_MOMENT, TOTAL]);
    },
  );

  it('[F08] a newer question starts the wait again: the line comes once, for the newer one', async () => {
    const conversation = await soloCall(SLOW_MS);
    const heard = listener(conversation);
    await say(conversation, QUESTION);
    await wait(conversation, 1_000);
    await say(conversation, QUESTION);
    await wait(conversation, AFTER_MS - 1);
    expect(heard()).toEqual([]);
    await wait(conversation, 1);
    expect(heard()).toEqual([ONE_MOMENT]);
    await wait(conversation, 10_000);
    expect(heard()).toEqual([TOTAL]);
  });

  it('[F08] once the caller has hung up nothing more is said', async () => {
    const conversation = await soloCall(SLOW_MS);
    await say(conversation, QUESTION);
    await wait(conversation, 1_000);
    const { call, app } = conversation;
    call.hangUp();
    await call.closed;
    await vi.waitFor(() => {
      expect(linesWith(app.capture, 'the conversation ended')).toBe(1);
    });
    const before = call.utterances().length;
    await app.scheduler.advanceByAsync(10_000);
    expect(call.utterances()).toHaveLength(before);
    // The server's own log agrees: it has one line for each text that was sent.
    expect(linesWith(app.capture, 'speech was sent')).toBe(before);
  });
});

describe('[F03] a repeat after "One moment."', () => {
  it.each(['7', 'spoken'] as const)(
    '[F03] asked for by %s while the question is open or after it, it never says the line again',
    async (how) => {
      const conversation = await soloCall(SLOW_MS);
      conversation.model.answer(
        'how much is the rice',
        aboutItem('rice', (ref) => ({ kind: 'query', field: 'unitPrice', ref })),
      );
      conversation.model.answer('say that again', replyWith({ kind: 'repeat' }));
      const again = (): Promise<void> =>
        how === '7' ? press(conversation, '7') : say(conversation, 'say that again');
      const heard = listener(conversation);

      await say(conversation, 'how much is the rice');
      const [rice = ''] = heard();
      expect(rice).toContain('rupees');

      await say(conversation, QUESTION);
      await wait(conversation, AFTER_MS);
      expect(heard()).toEqual([ONE_MOMENT]);
      await again();
      expect(heard(), 'the last answer, as before the line').toEqual([rice]);

      await say(conversation, QUESTION);
      await wait(conversation, SLOW_MS);
      expect(heard()).toEqual([ONE_MOMENT, TOTAL]);
      await again();
      expect(heard()).toEqual([TOTAL]);
    },
  );
});

describe('[F10] the reply latency of a slow question', () => {
  it('[F10] it is the time to the answer, not to "One moment."', async () => {
    const conversation = await soloCall(SLOW_MS);
    await say(conversation, QUESTION);
    await wait(conversation, SLOW_MS);
    const latencies = linesOf(conversation.app.capture, 'latency');
    expect(latencies.map(({ durationMs }) => durationMs)).toEqual([SLOW_MS]);
  });
});

describe('[T06] a slow question while a confirmation waits for its key', () => {
  it('[T06] said over the readback, it gets no "One moment.": the readback is read again at the same time as ever, and a fresh 1 after it sends one card', async () => {
    const conversation = await coffeeReadback();
    conversation.model.answer(
      QUESTION,
      replyWith({ kind: 'query', field: 'total' }, { delayMs: SLOW_MS }),
    );
    const heard = listener(conversation);
    const first = latestReadback(conversation, COFFEE);
    await sayOver(conversation, QUESTION);
    await wait(conversation, conversation.timing.alertQuietMs - 1);
    expect(heard()).toEqual([]);
    await wait(conversation, 1);
    expect(heard(), 'the readback alone, after the quiet window').toEqual([first.text]);
    await wait(conversation, SLOW_MS - conversation.timing.alertQuietMs);
    expect(heard(), 'the answer, and the question that waits again').toEqual([TOTAL, first.text]);
    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expect(cardsSent(conversation.fake)).toHaveLength(1);
  });

  it('[T06] asked while the confirmation is armed, it gets no "One moment."; after its answer the readback is read again, a 1 before that reading was heard sends nothing, and a fresh 1 after it sends one card', async () => {
    const conversation = await coffeeReadback();
    conversation.model.answer(
      QUESTION,
      replyWith({ kind: 'query', field: 'total' }, { delayMs: SLOW_MS }),
    );
    await armReadback(conversation, COFFEE);
    const heard = listener(conversation);
    await say(conversation, QUESTION);
    await wait(conversation, SLOW_MS);
    const readback = latestReadback(conversation, COFFEE).text;
    expect(heard()).toEqual([TOTAL, readback]);
    expect(readbacksOf(conversation, COFFEE)).toHaveLength(2);
    await press(conversation, '1');
    expect(cardsSent(conversation.fake), 'before it was heard').toEqual([]);
    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expect(cardsSent(conversation.fake)).toHaveLength(1);
  });

  it('[T06] a change that is slow to work out gets "One moment." before its readback, which arms and sends as ever, and a 1 pressed before that sends nothing', async () => {
    const conversation = await dialIn();
    await startSolo(conversation);
    conversation.model.answer(
      MAKE_COFFEE_ONE,
      aboutItem('coffee', (ref) => ({ kind: 'quantityDraft', ref, absoluteQuantity: 1 }), {
        delayMs: SLOW_MS,
      }),
    );
    const heard = listener(conversation);
    await say(conversation, MAKE_COFFEE_ONE);
    await wait(conversation, SLOW_MS);
    expect(heard()).toEqual([ONE_MOMENT, latestReadback(conversation, COFFEE).text]);
    await press(conversation, '1');
    expect(cardsSent(conversation.fake)).toEqual([]);
    await armReadback(conversation, COFFEE);
    await press(conversation, '1');
    expect(cardsSent(conversation.fake)).toHaveLength(1);
  });
});
